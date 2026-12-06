import type { ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";
import { workspaceConfig } from "../tools/lib/workspace.ts";
import { hostMessage, judgeInput, runOrigin, wakeId, type JudgeImage } from "./judge-input.ts";
import { unattendedRequest } from "./requests.ts";

// See NOTICE for the policy's attribution.
const policy = parse(
  v.string(),
  readFileSync(new URL("./judge-policy.md", import.meta.url), "utf8"),
  "judge policy",
);

export class JudgeImageUnsupported extends Error {}

type Review = () => ((usage: UsageRecord["usage"]) => void) | undefined;

export type Judge = (
  description: string,
  ctx: ExtensionContext,
  signal: AbortSignal,
  image?: JudgeImage,
  review?: Review,
) => Promise<string>;
export function modelJudge(root?: string): Judge {
  return async (description, ctx, signal, image, beginReview) => {
    const name = root && (await workspaceConfig(root)).gate?.model;
    const split = name?.indexOf("/") ?? -1;
    const model = name
      ? ctx.modelRegistry.find(name.slice(0, split), name.slice(split + 1))
      : ctx.model;
    if (!model) throw new Error("Judge unavailable");
    if (image && !model.input.includes("image"))
      throw new JudgeImageUnsupported("Judge cannot review images");
    const record = beginReview?.();
    const response = await ctx.modelRegistry.complete(
      model,
      {
        systemPrompt: policy,
        messages: [
          {
            role: "user",
            content: image ? [{ type: "text", text: description }, image] : description,
            timestamp: Date.now(),
          },
        ],
      },
      { signal },
    );
    record?.(response.usage);
    if (response.stopReason !== "stop") throw new Error("Incomplete verdict");
    const parts = response.content.filter((part) => part.type !== "thinking");
    return parse(
      v.strictTuple([v.object({ type: v.literal("text"), text: v.string() })]),
      parts,
      "judge response",
    )[0].text;
  };
}

export type Rule = readonly [
  action: "allow" | "ask" | "block",
  rule: string,
  description?: string,
  detail?: string,
  review?: "allow" | "deny" | "failed",
];

const verdict = v.strictObject({
  outcome: v.picklist(["allow", "deny"]),
  risk_level: v.optional(v.picklist(["low", "medium", "high", "critical"])),
  user_authorization: v.optional(v.picklist(["unknown", "low", "medium", "high"])),
  rationale: v.optional(v.string()),
});
const attempts = 3;
const reviewMs = 90_000;

async function review(
  judge: Judge,
  input: string,
  ctx: ExtensionContext,
  deadline: number,
  image?: JudgeImage,
  record?: Review,
) {
  for (let i = 0; i < attempts; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            controller.abort();
            reject(new Error("Judge timeout"));
          },
          Math.min(reviewMs / attempts, remaining),
        );
      });
      const text = (
        await Promise.race([timeout, judge(input, ctx, controller.signal, image, record)])
      ).trim();
      const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
      const answer = parse(verdict, JSON.parse(fenced?.[1] ?? text), "judge verdict");
      const risk = answer.risk_level ?? (answer.outcome === "allow" ? "low" : "high");
      const reason = answer.rationale
        ?.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
        .trim()
        .slice(0, 300);
      if (answer.outcome === "deny" && !reason) throw new Error("Incomplete verdict");
      if (risk === "critical" && answer.outcome === "allow") throw new Error("Conflicting verdict");
      if (Date.now() < deadline) return { outcome: answer.outcome, risk, reason };
    } catch (error) {
      if (error instanceof JudgeImageUnsupported) throw error;
      // Retry malformed answers and transport failures within the same deadline.
    } finally {
      clearTimeout(timer);
    }
  }
}

export function judgeSession(
  judge: Judge,
  root?: string,
  persona?: string,
  reviewCounter?: () => Review | undefined,
) {
  let due: { wake: string; text: string | null } | undefined;
  let priorLeaf: string | undefined;
  // True for a run with no message to tell who started it: one an extension started, or one
  // whose boundary could not be taken. It counts as started through the host's tools, and a
  // message queued into it later does not change that.
  let anonymous = false;
  const wakeOf = (ctx: ExtensionContext) =>
    anonymous ? undefined : wakeId(ctx.sessionManager.getBranch(), priorLeaf);
  const hostMessageOf = (ctx: ExtensionContext) =>
    anonymous ? undefined : hostMessage(ctx.sessionManager.getBranch(), priorLeaf);
  const hostStarted = (ctx: ExtensionContext) => anonymous || hostMessageOf(ctx) !== undefined;
  return {
    start(ctx: ExtensionContext, byExtension = false) {
      anonymous = true;
      due = undefined;
      priorLeaf = ctx.sessionManager.getBranch().at(-1)?.id;
      anonymous = byExtension;
    },
    originReader() {
      const leaf = priorLeaf;
      return anonymous
        ? () => "extension" as const
        : (ctx: ExtensionContext) => runOrigin(ctx.sessionManager.getBranch(), leaf);
    },
    unattended(ctx: ExtensionContext) {
      if (anonymous) return false;
      const origin = runOrigin(ctx.sessionManager.getBranch(), priorLeaf);
      return origin === "scheduler" || (origin === "host" && unattendedRequest(root, persona));
    },
    scheduled: (ctx: ExtensionContext) => wakeOf(ctx) !== undefined,
    hostStarted,
    hostMessage(ctx: ExtensionContext) {
      const message = hostMessageOf(ctx);
      return message && { ...message, entry: ctx.sessionManager.getSessionId() + ":" + message.id };
    },
    skillsRestricted(ctx: ExtensionContext) {
      if (anonymous) return true;
      const branch = ctx.sessionManager.getBranch();
      return (
        wakeId(branch, priorLeaf) !== undefined || hostMessage(branch, priorLeaf) !== undefined
      );
    },
    beginDue(ctx: ExtensionContext) {
      const wake = wakeOf(ctx);
      if (!wake || (due?.wake === wake && due.text !== null)) return;
      if (due?.wake !== wake) due = { wake, text: null };
      const current = due;
      return (text: string) => {
        current.text ??= text;
      };
    },
    async decide(
      call: Record<string, unknown>,
      ctx: ExtensionContext,
      pkg?: string,
      image?: JudgeImage,
    ): Promise<Rule> {
      const deadline = Date.now() + reviewMs;
      const description = JSON.stringify(call, null, 2);
      let failure = "Tool judge failed review";
      try {
        const branch = ctx.sessionManager.getBranch();
        const input = judgeInput(
          branch,
          due && due.wake === wakeId(branch, priorLeaf) ? due.text : null,
          call,
          root,
          persona,
          pkg,
        );
        if (input === undefined) failure += " (input exceeds judge limit)";
        else {
          const answer = await review(judge, input, ctx, deadline, image, reviewCounter?.());
          if (answer?.outcome === "allow")
            return ["allow", "Tool judge allowed", undefined, undefined, "allow"];
          if (answer)
            return [
              answer.risk === "critical" ? "block" : "ask",
              "Tool judge denied (" + answer.risk + ")",
              description,
              answer.reason,
              "deny",
            ];
        }
      } catch (error) {
        if (error instanceof JudgeImageUnsupported) return ["ask", error.message, description];
        // Unreadable rules or session context require an owner decision.
      }
      return ["ask", failure, description, undefined, "failed"];
    },
  };
}
