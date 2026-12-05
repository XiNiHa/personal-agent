import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";
import { calendarCall } from "../tools/lib/calendar-api.ts";
import { workspaceConfig, personaDevices, PersonaName } from "../tools/lib/workspace.ts";
import { PhoneError, phoneSession, registerPhone } from "./phone.ts";
import { browserSession, browserTool } from "./browser-gate.ts";
import { judgeSession, modelJudge, type Judge, type Rule } from "./judge.ts";
import calendar from "./google-calendar.ts";
import { classifySql } from "./sql-rule.ts";
import { sandboxTools } from "./sandbox-tools.ts";
import {
  SkillError,
  isSkillTool,
  registerSkillTools,
  skillChange,
  writtenSkills,
} from "./skill-tools.ts";
import { trustedTools } from "./trusted-tools.ts";

const hostPrefix = /^mcp__t3[-_]code__/;
const concealed = ["grep", "find", "ls", "powershell"];
const maxSummary = 8000;
const host = [
  "send_to_user",
  "request_secret",
  "orchestrator_capabilities",
  "task_status",
  "task_cancel",
  "t3_background_wait",
];
const message = v.strictObject({
  threadId: v.string(),
  message: v.string(),
  clientRequestId: v.optional(v.string()),
  mode: v.optional(v.picklist(["auto", "queue", "steer"])),
});
const inherited = v.strictObject({
  task: v.string(),
  title: v.optional(v.string()),
  clientRequestId: v.optional(v.string()),
  role: v.optional(v.string()),
  mode: v.optional(v.string()),
  timeoutMs: v.optional(v.number()),
  interactionMode: v.optional(v.string()),
  isolation: v.optional(v.literal("shared")),
  target: v.optional(v.strictObject({})),
});
export async function calendarDecision(
  name: string,
  args: unknown,
  root?: string,
  persona?: string,
): Promise<Rule> {
  if (!root || !v.is(PersonaName, persona)) return ["block", "Calendar requires a persona session"];
  if (!v.is(calendarCall, { name, args })) return ["block", "Invalid calendar arguments"];
  const call = parse(calendarCall, { name, args }, "calendar arguments");
  if (call.name === "calendar_list_calendars")
    return [
      "ask",
      "Calendar list",
      "List the calendars in the owner's Google Calendar, including ones other people share with the owner.",
    ];
  const id = call.args.calendarId ?? "primary";
  const config = await workspaceConfig(root).catch(() => undefined);
  if (config?.personas?.[persona]?.calendar?.read_without_asking?.includes(id))
    return ["allow", "Listed calendar"];
  return [
    "ask",
    "Calendar not listed",
    `Read events from the calendar ${JSON.stringify(id)}, which is not on this assistant's list of calendars it reads without asking.`,
  ];
}
export function decide(name: string, args: Record<string, unknown>, peers: string[] = []) {
  if (name === "sql") {
    if (!v.is(v.strictObject({ statement: v.string() }), args))
      return ["block", "Invalid SQL arguments"] as const;
    const kind = classifySql(args.statement);
    if (kind !== "change") return ["allow", `SQL ${kind}`] as const;
    return;
  }
  if (isSkillTool(name)) return;
  if (concealed.includes(name)) return ["block", "Use sandboxed bash instead."] as const;
  if (name === "vault") return ["allow", "Vault code requested by trusted tool"] as const;
  if (
    ["bash", "read", "edit", "write", "commit", "notify", "due", "done", "tool_search"].includes(
      name,
    )
  )
    return ["allow", "Scoped tool"] as const;
  if (name.startsWith("mcp__calendar_")) return ["allow", "Calendar approval"] as const;
  if (name === "fetch" || name === "search") {
    const text = args[name === "fetch" ? "url" : "query"];
    if (typeof text === "string" && text.length <= 200)
      return ["allow", "Short web request"] as const;
  }
  if (hostPrefix.test(name)) {
    const tool = name.replace(hostPrefix, "");
    if (tool === "html_preview" || tool === "html_render") {
      if ("path" in args)
        return ["block", "Pass the page inline as html so it can be reviewed."] as const;
      if (typeof args.html === "string") return;
    }
    if (host.includes(tool)) return ["allow", "Listed host tool"] as const;
    if (tool === "t3_thread_send" && v.is(message, args) && peers.includes(args.threadId))
      return ["allow", "Configured peer"] as const;
    if (tool === "delegate_task" && v.is(inherited, args))
      return ["allow", "Inherited delegation"] as const;
    return ["ask", "Owner approval required"] as const;
  }
  // A tool the gate knows nothing about may run code or call other tools. Only web requests and
  // MCP tools, whose calls show what they do, are left for the judge.
  if (name !== "fetch" && name !== "search" && !name.startsWith("mcp__"))
    return ["ask", "Owner approval required"] as const;
}
async function readPeers() {
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  try {
    return parse(
      v.array(v.string()),
      JSON.parse(await readFile(join(config, "personal-agent/peers.json"), "utf8")),
      "peer list",
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

const restart = "The harness was updated. Restart this session before using its tools.";
const unreadable = "The harness version cannot be read. Ask the owner to check the installation.";
const commit = v.pipe(v.string(), v.regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));

function harnessVersion() {
  const output = execFileSync(
    "/usr/bin/git",
    ["--git-dir=.git", "rev-parse", "--verify", "HEAD^{commit}"],
    {
      cwd: dirname(import.meta.dirname),
      env: {},
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    },
  );
  return parse(commit, output.trim(), "harness commit");
}

function turnBreaker() {
  // Thresholds from Codex ext/guardian-reviewer/src/circuit_breaker.rs.
  const recent: boolean[] = [];
  let consecutive = 0;
  return {
    stopped: false,
    record(review: NonNullable<Rule[4]>, allowed: boolean) {
      const denied = review === "deny" && !allowed;
      recent.push(denied);
      if (recent.length > 50) recent.shift();
      if (denied) consecutive++;
      else if (allowed && review !== "failed") consecutive = 0;
      this.stopped = consecutive >= 3 || recent.filter(Boolean).length >= 10;
      return this.stopped;
    },
  };
}

export default function gate(
  pi: ExtensionAPI,
  judge?: Judge,
  readVersion = harnessVersion,
  createPhone = phoneSession,
) {
  const version = () => {
    try {
      return readVersion();
    } catch {
      return undefined;
    }
  };
  const initial = version();
  let changed = initial === undefined;
  const checkVersion = () => (changed ||= version() !== initial);
  let shutdownRequested = false;
  let sessionCtx: ExtensionContext;
  let timer: NodeJS.Timeout | undefined;
  let quietSince = 0;
  let settled = false;
  function endWhenIdle() {
    if (shutdownRequested || !checkVersion() || (!settled && initial === undefined)) return;
    // The host records a turn as failed when Pi exits before it has finalized that turn.
    if (Date.now() - quietSince < 5000) return;
    try {
      if (!sessionCtx.isIdle() || sessionCtx.hasPendingMessages()) return;
      shutdownRequested = true;
      sessionCtx.shutdown();
    } catch {
      // Pi invalidates extension contexts on session replacement or reload.
      clearInterval(timer);
    }
  }
  pi.on("agent_settled", () => {
    quietSince = Date.now();
    settled = true;
  });
  const root = process.env.PERSONAL_AGENT_SESSION_ROOT || undefined;
  const log = join(root ? join(root, ".state") : getAgentDir(), "gate.log");
  const cwd = process.cwd();
  const profile =
    root && dirname(cwd) === join(root, "personas") ? "agent-" + basename(cwd) : undefined;
  const startSession = () => {
    const approver = judgeSession(
      judge ?? modelJudge(root),
      root,
      profile ? basename(cwd) : undefined,
    );
    return {
      approver,
      phone: undefined as ReturnType<typeof phoneSession> | undefined,
      browser: browserSession(approver, profile),
    };
  };
  const skills = profile && root ? writtenSkills(root, basename(cwd)) : undefined;
  type Change = ReturnType<typeof skillChange>;
  const approvals = new Map<string, { change: Change; expected?: boolean }>();
  if (skills)
    registerSkillTools(pi, (id, tool, args) => {
      const approval = approvals.get(id);
      approvals.delete(id);
      const change = skillChange(tool, args);
      if (
        !approval ||
        change.name !== approval.change.name ||
        change.document !== approval.change.document
      )
        throw new Error("No matching skill approval for this call.");
      return skills.apply(approval.change, approval.expected);
    });
  let session = startSession();
  const retired = new Set<() => Promise<void>>();
  async function cleanupPhones(idle = false) {
    const retries = [...retired].map(async (cleanup) => {
      try {
        await cleanup();
        retired.delete(cleanup);
      } catch {
        console.error("Device shutdown failed.");
      }
    });
    await Promise.all([
      ...retries,
      session.phone?.cleanup(idle).catch(() => console.error("Device shutdown failed.")),
    ]);
  }
  pi.on("session_shutdown", async () => {
    clearInterval(timer);
    await cleanupPhones();
  });
  let breaker = turnBreaker();
  pi.on("agent_start", (_event, ctx) => {
    approvals.clear();
    session.phone?.clear();
    breaker = turnBreaker();
    session.approver.start(ctx);
  });
  pi.on("tool_result", async (event) => {
    const tool = browserTool(event.toolName);
    if (tool) session.browser.observe(event, tool);
    if (hostPrefix.test(event.toolName))
      return session.phone?.observe(event, event.toolName.replace(hostPrefix, ""));
  });
  sandboxTools(pi, import.meta.dirname);
  trustedTools(pi, import.meta.dirname, root, undefined, (ctx) => session.approver.beginDue(ctx));
  calendar(pi);
  pi.on("session_start", async (_event, ctx) => {
    sessionCtx = ctx;
    quietSince = Date.now();
    settled = false;
    clearInterval(timer);
    timer = setInterval(() => {
      void session.phone?.keepAwake();
      endWhenIdle();
      try {
        if ((session.phone || retired.size) && ctx.isIdle() && !ctx.hasPendingMessages())
          void cleanupPhones(true);
      } catch {
        clearInterval(timer);
      }
    }, 10_000).unref();
    approvals.clear();
    const previous = session.phone;
    session = startSession();
    if (previous) {
      try {
        await previous.cleanup();
      } catch {
        retired.add(previous.cleanup);
        console.error("Device shutdown failed.");
      }
    }
    if (root && profile) {
      const config = await workspaceConfig(root).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          console.error("Cannot load agent.yaml. Phone access is disabled.");
      });
      if (config) {
        const grants = personaDevices(config, basename(cwd));
        if (grants.size) {
          session.phone = createPhone(grants, root, basename(cwd), session.approver);
          registerPhone(pi, grants, (id, args) => {
            if (!session.phone) throw new Error("No device grant.");
            return session.phone.execute(id, args);
          });
        }
      }
    }
    const active = pi
      .getActiveTools()
      .filter((name) => !concealed.includes(name) && name !== "phone");
    if (session.phone) active.push("phone");
    pi.setActiveTools(active);
  });
  pi.on("tool_call", async (event, ctx) => {
    let decision = "blocked",
      rule = "Invalid tool request",
      argsHash = "";
    let auditRule: string | undefined;
    const current = session;
    const turn = breaker;
    let reviewed: Rule[4], rationale: string | undefined;
    let change: Change | undefined;
    let expected: boolean | undefined;
    let approvePhone: ((id: string) => void) | undefined;
    const stopped = "This turn was stopped because too many calls were held.";
    try {
      const stale = checkVersion();
      const json = JSON.stringify(event.input);
      argsHash = createHash("sha256").update(json).digest("hex");
      const name = event.toolName;
      const calendarRule =
        !turn.stopped && !stale && name.startsWith("calendar_")
          ? await calendarDecision(name, event.input, root, profile ? basename(cwd) : undefined)
          : undefined;
      const args =
        calendarRule?.[0] === "block"
          ? {}
          : parse(v.record(v.string(), v.unknown()), event.input, "arguments");
      const tool = browserTool(name);
      const hostTool = hostPrefix.test(name) ? name.replace(hostPrefix, "") : "";
      let phoneRule: Rule | undefined;
      if (!turn.stopped && !stale && name === "phone") {
        const phone = await current.phone?.decide(args, ctx);
        phoneRule = phone?.rule ?? ["block", "No device grant."];
        approvePhone = phone?.approve;
      }
      const table: Rule | undefined = turn.stopped
        ? ["block", stopped]
        : stale
          ? ["block", initial === undefined ? unreadable : restart]
          : isSkillTool(name) && (!skills || current.approver.scheduled(ctx))
            ? ["block", "Skills can only change in an owner conversation in a persona session."]
            : tool
              ? await current.browser.decide(tool, args, ctx)
              : (calendarRule ??
                phoneRule ??
                current.phone?.hostDecision(hostTool, args, current.approver.scheduled(ctx)) ??
                decide(
                  name,
                  args,
                  hostPrefix.test(name) && name.replace(hostPrefix, "") === "t3_thread_send"
                    ? await readPeers()
                    : [],
                ));
      if (!table && isSkillTool(name)) change = skillChange(name, args);
      const [action, reason, description, detail, review] =
        table ??
        (await current.approver.decide(
          {
            tool: name,
            description:
              pi
                .getAllTools()
                .find((registered) => registered.name === name)
                ?.description.slice(0, 400) ?? null,
            arguments: args,
          },
          ctx,
        ));
      reviewed = review;
      rationale = detail;
      rule =
        review === "deny" && action === "block"
          ? "This call was rejected as too dangerous to offer for approval."
          : reason;
      if (tool || phoneRule || calendarRule || !table) auditRule = reason;
      if (action === "allow") decision = "allowed";
      if (action === "ask" && !ctx.hasUI)
        rule = "This call needs the owner's approval, and the owner is not present.";
      if (action === "ask" && ctx.hasUI) {
        const confirm = async (body: string) => {
          const summary = (
            (detail ? reason + "\n" + detail : auditRule ? reason : "") +
            "\n" +
            body
          )
            .trimStart()
            .replace(/[\p{Cf}\u007f-\u009f\u2028\u2029]/gu, "�");
          // The owner approves what the card shows, so a request the card cannot show whole is not asked.
          if (summary.length > maxSummary)
            rule = "This call is too long to show the owner for approval.";
          else if ((await ctx.ui.confirm("Allow " + name + " once?", summary)) === true)
            return true;
          else rule = "Owner declined this call.";
          return false;
        };
        if (change?.document !== undefined && skills) {
          const card = await skills.confirm(change, confirm);
          expected = card.exists;
          if (card.approved) decision = "approved";
        } else if (await confirm(description ?? JSON.stringify(args, null, 2)))
          decision = "approved";
      }
    } catch (e) {
      rule =
        e instanceof SkillError || e instanceof PhoneError
          ? e.message
          : "Gate failed. Ask the owner to check the gate configuration.";
    }
    if (current !== session && auditRule) {
      decision = "blocked";
      rule = "Session replaced. Retry in the current session.";
    }
    if (changed || (decision !== "blocked" && checkVersion())) {
      decision = "blocked";
      rule = initial === undefined ? unreadable : restart;
    }
    if (turn !== breaker || turn.stopped) {
      decision = "blocked";
      rule = turn.stopped ? stopped : "Review belongs to a previous turn.";
    }
    try {
      const entry = {
        at: new Date().toISOString(),
        tool: event.toolName,
        decision,
        rule: auditRule && auditRule !== rule ? auditRule + ": " + rule : rule,
        argsHash,
      };
      appendFileSync(log, JSON.stringify(entry) + "\n", { mode: 0o600 });
    } catch {
      return { block: true, reason: "Ask the owner to restore the gate audit log." };
    }
    if (reviewed && turn === breaker && current === session && !changed && !turn.stopped) {
      if (turn.record(reviewed, decision !== "blocked")) {
        ctx.abort();
        rule += " " + stopped;
      }
    }
    if (decision === "blocked") {
      if (reviewed === "deny") rule += "\nReason: " + rationale;
      if (reviewed === "failed")
        rule += "\nThe review failed. This is not a finding that the call is unsafe.";
      if (reviewed === "deny" || reviewed === "failed")
        rule +=
          "\nDo not bypass this through a workaround or indirect execution. Continue with a safer alternative and complete unaffected work. Report what remains blocked and why.";
      return { block: true, reason: rule };
    }
    approvePhone?.(event.toolCallId);
    if (
      (decision === "allowed" || decision === "approved") &&
      hostPrefix.test(event.toolName) &&
      event.toolName.replace(hostPrefix, "") === "device_open"
    )
      current.phone?.opened(event.toolCallId, event.input);
    if (change) approvals.set(event.toolCallId, { change, expected });
  });
}
