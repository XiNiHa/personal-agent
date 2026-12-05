import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import { parse } from "../../tools/lib/parse.ts";
import type { Rule } from "../judge.ts";
import { skillTools } from "../skill-tools.ts";
import { classifySql } from "../sql-rule.ts";
import { record, type Args, type Decider } from "./decider.ts";

export const hostPrefix = /^mcp__t3[-_]code__/;
export const concealed = ["grep", "find", "ls", "powershell"];
const scoped = ["bash", "read", "edit", "write", "commit", "notify", "due", "done", "tool_search"];
const listed = [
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

export function hostTool(name: string) {
  return hostPrefix.test(name) ? name.replace(hostPrefix, "") : "";
}

// A rule, or how the arguments decide it. Without a rule the judge decides.
type Entry = Rule | ((args: Args, peers: string[]) => Rule | undefined);

const allow = (reason: string): Rule => ["allow", reason];
const owner: Rule = ["ask", "Owner approval required"];
const judge: Entry = () => undefined;
const entries = (names: readonly string[], entry: Entry) =>
  names.map((name): [string, Entry] => [name, entry]);
const web =
  (key: string): Entry =>
  (args) => {
    const text = args[key];
    if (typeof text === "string" && text.length <= 200) return allow("Short web request");
  };
// A page has to come inline, where the judge can read it.
const page: Entry = (args) => {
  if ("path" in args) return ["block", "Pass the page inline as html so it can be reviewed."];
  if (typeof args.html !== "string") return owner;
};

const tools = new Map<string, Entry>([
  ...entries(concealed, ["block", "Use sandboxed bash instead."]),
  ...entries(scoped, allow("Scoped tool")),
  ...entries(skillTools, judge),
  ["vault", allow("Vault code requested by trusted tool")],
  ["fetch", web("url")],
  ["search", web("query")],
  [
    "sql",
    (args) => {
      if (!v.is(v.strictObject({ statement: v.string() }), args))
        return ["block", "Invalid SQL arguments"];
      const kind = classifySql(args.statement);
      if (kind !== "change") return allow(`SQL ${kind}`);
    },
  ],
]);

const hostTools = new Map<string, Entry>([
  ...entries(listed, allow("Listed host tool")),
  ["html_preview", page],
  ["html_render", page],
  [
    "t3_thread_send",
    (args, peers) =>
      v.is(message, args) && peers.includes(args.threadId) ? allow("Configured peer") : owner,
  ],
  ["delegate_task", (args) => (v.is(inherited, args) ? allow("Inherited delegation") : owner)],
]);

// The first prefix that matches counts.
const servers: [prefix: string, entry: Entry][] = [
  ["mcp__calendar_", () => allow("Calendar approval")],
  ["mcp__", judge],
];

// A tool the gate knows nothing about may run code or call other tools, so it goes to the owner.
// Only MCP tools, whose calls show what they do, are left for the judge.
export function decide(name: string, args: Args, peers: string[] = []) {
  const entry = hostPrefix.test(name)
    ? (hostTools.get(hostTool(name)) ?? owner)
    : (tools.get(name) ?? servers.find(([prefix]) => name.startsWith(prefix))?.[1] ?? owner);
  return typeof entry === "function" ? entry(args, peers) : entry;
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

export const staticTable: Decider = {
  family: "table",
  claims: () => true,
  async decide(call) {
    const args = record(call.input);
    const peers = call.hostTool === "t3_thread_send" ? await readPeers() : [];
    return { rule: decide(call.name, args, peers) };
  },
};
