import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";

import { PackageName } from "../tools/lib/workspace.ts";

export type JudgeImage = { type: "image"; data: string; mimeType: "image/png" };

const limits = {
  message: 8_000,
  tool: 2_000,
  recent: 40,
  total: 40_000,
  toolTotal: 20_000,
  rules: 4_000,
  input: 100_000,
};
const marker = (count: number) => `<truncated omitted_chars="${count}" />`;
type Entry = { author: "owner" | "host" | "assistant" | "tool"; text: string };
type Branch = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;

function cut(text: string, limit: number) {
  if (text.length <= limit) return text;
  let keep = limit;
  while (keep + marker(text.length - keep).length > limit)
    keep = limit - marker(text.length - keep).length;
  return text.slice(0, keep) + marker(text.length - keep);
}

function userText(content: string | { type: string; text?: string }[]) {
  return typeof content === "string"
    ? content
    : content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
}

function startingMessage(branch: Branch, priorLeaf?: string) {
  const start = priorLeaf === undefined ? 0 : branch.findIndex((e) => e.id === priorLeaf) + 1;
  if (priorLeaf !== undefined && start === 0) return;
  for (let index = start; index < branch.length; index++) {
    const entry = branch[index]!;
    if (entry.type === "message" && entry.message.role === "user")
      return { index, id: entry.id, content: entry.message.content };
  }
}

const scheduledLine =
  /^\[T3 Code: scheduled task "[^\r\n]*" sent this prompt, not the user typing in this chat\.\](?:\r?\n|$)/;
const localSender =
  /^\[T3 Code: (?:this message came through T3 Code's tools, not from the user typing in this chat\.|the agent in T3 thread "([^"\r\n]+)" sent this message, not the user\.)\]\n\n/;

// The host's report on a delegated task has no line in front and can carry the child's answer.
const taskReport = /^Delegated tasks? /;
const fromHost = (text: string) =>
  text.trimStart().startsWith("[T3 Code: ") || taskReport.test(text.trimStart());

// Every line of the host's except the scheduler's marks a message that came through its tools.
// Only the two lines a thread started on this machine gets can carry an assistant's request.
export function hostMessage(branch: Branch, priorLeaf?: string) {
  const first = startingMessage(branch, priorLeaf);
  if (!first) return;
  const text = userText(first.content);
  if (!fromHost(text) || scheduledLine.test(text)) return;
  const local = localSender.exec(text);
  const textOnly =
    typeof first.content === "string" || first.content.every((part) => part.type === "text");
  return {
    id: first.id,
    sender: local?.[1] || undefined,
    body: local && textOnly ? text.slice(local[0].length) : undefined,
    opensThread: startingMessage(branch)?.id === first.id,
  };
}

export function wakeId(branch: Branch, priorLeaf?: string) {
  const first = startingMessage(branch, priorLeaf);
  if (first && scheduledLine.test(userText(first.content))) return first.id;
}

export function runOrigin(branch: Branch, priorLeaf?: string) {
  const first = startingMessage(branch, priorLeaf);
  if (!first) return;
  for (let i = first.index; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const text = userText(entry.message.content);
    if (scheduledLine.test(text)) return "scheduler";
    if (!fromHost(text)) return "owner";
  }
  return "host";
}

export function transcript(branch: Branch): Entry[] {
  const entries: (Entry & { length: number })[] = [];
  for (const e of branch) {
    if (e.type !== "message") continue;
    const m = e.message;
    let author: Entry["author"], text: string;
    if (m.role === "user") {
      text = userText(m.content);
      author = fromHost(text) ? "host" : "owner";
    } else if (m.role === "assistant") {
      author = "assistant";
      text =
        typeof m.content === "string"
          ? m.content
          : m.content
              .flatMap((p) =>
                p.type === "text"
                  ? [p.text]
                  : p.type === "toolCall"
                    ? [p.name + " " + JSON.stringify(p.arguments)]
                    : [],
              )
              .join("\n");
    } else if (m.role === "toolResult") {
      author = "tool";
      text = m.toolName + ": " + userText(m.content);
    } else continue;
    if (text)
      entries.push({
        author,
        text: cut(text, author === "tool" ? limits.tool : limits.message),
        length: text.length,
      });
  }
  let omitted = 0;
  function drop(entry: (typeof entries)[number]) {
    omitted += entry.length;
    entry.text = "";
  }
  let recent = entries.filter((e) => e.author !== "owner").length;
  for (const e of entries) {
    if (recent <= limits.recent) break;
    if (e.author !== "owner") {
      drop(e);
      recent--;
    }
  }
  let toolTotal = entries.reduce((n, e) => n + (e.author === "tool" ? e.text.length : 0), 0);
  for (const e of entries) {
    if (toolTotal <= limits.toolTotal) break;
    if (e.author === "tool" && e.text) {
      toolTotal -= e.text.length;
      drop(e);
    }
  }
  let total = entries.reduce((n, e) => n + e.text.length, 0);
  for (const owner of [false, true]) {
    for (const e of entries) {
      if (total + (omitted ? marker(omitted).length : 0) <= limits.total) break;
      if (e.text && (e.author === "owner") === owner) {
        total -= e.text.length;
        drop(e);
      }
    }
  }
  const result = entries.filter((e) => e.text).map(({ author, text }) => ({ author, text }));
  if (omitted) result.unshift({ author: "host", text: marker(omitted) });
  return result;
}

function ruleFile(root: string, path: string[], name = "AGENTS.md") {
  const handles: number[] = [];
  try {
    let dir = root;
    for (const component of [...path, name]) {
      const fd = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(fd);
      dir = join("/proc/self/fd", String(fd), component);
    }
    const fd = openSync(dir, constants.O_NOFOLLOW | constants.O_NONBLOCK);
    handles.push(fd);
    if (!fstatSync(fd).isFile()) throw new Error("Invalid rule file");
    const bytes = Buffer.alloc(limits.rules * 4);
    const length = readSync(fd, bytes);
    return parse(v.string(), bytes.toString("utf8", 0, length), "rules").slice(0, limits.rules);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  } finally {
    for (const fd of handles.toReversed()) closeSync(fd);
  }
}

export function appRules(root: string, persona: string | undefined, pkg: string) {
  const file = parse(PackageName, pkg, "package") + ".md";
  return {
    app: ruleFile(root, ["apps"], file),
    persona_app: persona ? ruleFile(root, ["personas", persona, "apps"], file) : undefined,
  };
}

export function judgeInput(
  branch: Branch,
  due: string | null,
  call: Record<string, unknown>,
  root?: string,
  persona?: string,
  pkg?: string,
) {
  const rules = root
    ? {
        ...(pkg ? appRules(root, persona, pkg) : {}),
        workspace: ruleFile(root, []),
        persona: persona ? ruleFile(root, ["personas", persona]) : undefined,
      }
    : null;
  const input = JSON.stringify({ rules, transcript: transcript(branch), due, call });
  if (input.length <= limits.input) return input;
}
