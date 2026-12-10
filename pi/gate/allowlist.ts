import * as v from "valibot";
import type { Rule } from "../judge.ts";
import { skillTools } from "../skill-tools.ts";
import { classifySql } from "../sql-rule.ts";
import { record, type Args, type Decider } from "./decider.ts";

export const hostPrefix = /^mcp__t3[-_]code__/;
export const concealed = ["grep", "find", "ls", "powershell"];
export const scoped = [
  "bash",
  "read",
  "edit",
  "write",
  "commit",
  "notify",
  "due",
  "done",
  "tool_search",
];
const listed = [
  "send_to_user",
  "request_secret",
  "orchestrator_capabilities",
  "task_status",
  "task_cancel",
  "t3_background_wait",
];
const sqlArgs = v.strictObject({ statement: v.string() });
// The host delivers a message that starts like a command or a skill mention without its sender
// line, and the session that such a message opens would read it as the owner typing.
export const attributed = v.pipe(v.string(), v.regex(/^[\p{L}\p{N}]/u));
export const unattributed: Rule = ["block", "Start the text with a letter or a digit."];
const inherited = v.strictObject({
  task: v.string(),
  title: v.optional(v.string()),
  clientRequestId: v.optional(v.string()),
  role: v.optional(v.string()),
  mode: v.optional(v.string()),
  timeoutMs: v.optional(v.number()),
  interactionMode: v.optional(v.string()),
  isolation: v.optional(v.literal("shared")),
  // A target that names a provider or a model could start the child outside this gate.
  target: v.optional(
    v.strictObject({ options: v.optional(v.strictObject({ thinking: v.string() })) }),
  ),
});

export function hostTool(name: string) {
  return hostPrefix.test(name) ? name.replace(hostPrefix, "") : "";
}

// A rule, or how the arguments decide it. Without a rule the judge decides.
type Entry = Rule | ((args: Args) => Rule | undefined);

const allow = (reason: string): Rule => ["allow", reason];
const owner: Rule = ["ask", "Owner approval required"];
const judge: Entry = () => undefined;
const entries = (names: readonly string[], entry: Entry) =>
  names.map((name): [string, Entry] => [name, entry]);
export const shortRequest =
  (key: string, reason: string) =>
  (args: Args): Rule | undefined => {
    const text = args[key];
    if (typeof text === "string" && text.length <= 200) return allow(reason);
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
  ["fetch", shortRequest("url", "Short web request")],
  ["search", shortRequest("query", "Short web request")],
  [
    "sql",
    (args) => {
      if (!v.is(sqlArgs, args)) return ["block", "Invalid SQL arguments"];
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
    "delegate_task",
    (args) => {
      if (!v.is(inherited, args)) return owner;
      return v.is(attributed, args.task) ? allow("Inherited delegation") : unattributed;
    },
  ],
]);

// The first prefix that matches counts.
const servers: [prefix: string, entry: Entry][] = [
  ["mcp__calendar_", () => allow("Calendar approval")],
  ["mcp__", judge],
];

// A tool the gate knows nothing about may run code or call other tools, so it goes to the owner.
// Only MCP tools, whose calls show what they do, are left for the judge.
export function decide(name: string, args: Args) {
  const entry = hostPrefix.test(name)
    ? (hostTools.get(hostTool(name)) ?? owner)
    : (tools.get(name) ?? servers.find(([prefix]) => name.startsWith(prefix))?.[1] ?? owner);
  return typeof entry === "function" ? entry(args) : entry;
}

export const staticTable: Decider = {
  family: "table",
  claims: () => true,
  decide(call) {
    const args = record(call.input);
    return { rule: decide(call.name, args) };
  },
};
