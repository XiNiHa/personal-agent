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
import { browserSession, browserTool, modelJudge, type Judge, type Rule } from "./browser-gate.ts";
import calendar from "./google-calendar.ts";
import { sandboxTools } from "./sandbox-tools.ts";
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
export function decide(name: string, args: Record<string, unknown>, peers: string[] = []) {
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
    if (host.includes(tool)) return ["allow", "Listed host tool"] as const;
    if (tool === "t3_thread_send" && v.is(message, args) && peers.includes(args.threadId))
      return ["allow", "Configured peer"] as const;
    if (tool === "delegate_task" && v.is(inherited, args))
      return ["allow", "Inherited delegation"] as const;
  }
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

export default function gate(pi: ExtensionAPI, judge?: Judge, readVersion = harnessVersion) {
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
  pi.on("session_shutdown", () => clearInterval(timer));
  const root = process.env.PERSONAL_AGENT_SESSION_ROOT || undefined;
  const log = join(root ? join(root, ".state") : getAgentDir(), "gate.log");
  const cwd = process.cwd();
  const profile =
    root && dirname(cwd) === join(root, "personas") ? "agent-" + basename(cwd) : undefined;
  const startBrowser = () => browserSession(judge ?? modelJudge(root), profile);
  let browser = startBrowser();
  pi.on("tool_result", (event) => {
    const tool = browserTool(event.toolName);
    if (tool) browser.observe(event, tool);
  });
  sandboxTools(pi, import.meta.dirname);
  trustedTools(pi, import.meta.dirname, root);
  calendar(pi);
  pi.on("session_start", (_event, ctx) => {
    sessionCtx = ctx;
    quietSince = Date.now();
    settled = false;
    clearInterval(timer);
    timer = setInterval(endWhenIdle, 10_000).unref();
    browser = startBrowser();
    pi.setActiveTools(pi.getActiveTools().filter((name) => !concealed.includes(name)));
  });
  pi.on("tool_call", async (event, ctx) => {
    let decision = "blocked",
      rule = "Invalid tool request",
      argsHash = "";
    let auditRule: string | undefined;
    const session = browser;
    try {
      const stale = checkVersion();
      const json = JSON.stringify(event.input);
      argsHash = createHash("sha256").update(json).digest("hex");
      const args = parse(v.record(v.string(), v.unknown()), event.input, "arguments");
      const name = event.toolName;
      const tool = browserTool(name);
      const [action, reason, description, detail]: Rule = stale
        ? ["block", initial === undefined ? unreadable : restart]
        : tool
          ? await session.decide(tool, args, ctx)
          : decide(
              name,
              args,
              hostPrefix.test(name) && name.replace(hostPrefix, "") === "t3_thread_send"
                ? await readPeers()
                : [],
            );
      rule = reason;
      if (tool) auditRule = reason;
      if (action === "allow") decision = "allowed";
      if (action === "ask" && !ctx.hasUI)
        rule = "This call needs the owner's approval, and the owner is not present.";
      if (action === "ask" && ctx.hasUI) {
        const summary = (
          (detail ?? (tool ? reason : "")) +
          "\n" +
          (description ?? JSON.stringify(args, null, 2))
        )
          .trimStart()
          .replace(/[\p{Cf}\u007f-\u009f\u2028\u2029]/gu, "�");
        // The owner approves what the card shows, so a request the card cannot show whole is not asked.
        if (summary.length > maxSummary)
          rule = "This call is too long to show the owner for approval.";
        else if ((await ctx.ui.confirm("Allow " + name + " once?", summary)) === true)
          decision = "approved";
        else rule = "Owner declined this call.";
      }
    } catch {
      rule = "Gate failed. Ask the owner to check the gate configuration.";
    }
    if (session !== browser && browserTool(event.toolName)) {
      decision = "blocked";
      rule = "Browser session replaced. Retry in the current session.";
    }
    if (changed || (decision !== "blocked" && checkVersion())) {
      decision = "blocked";
      rule = initial === undefined ? unreadable : restart;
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
    if (decision === "blocked") return { block: true, reason: rule };
  });
}
