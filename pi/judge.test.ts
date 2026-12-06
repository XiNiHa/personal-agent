import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import gate from "./gate/index.ts";
import { judgeInput, transcript } from "./judge-input.ts";
import { JudgeImageUnsupported, modelJudge, judgeSession } from "./judge.ts";

const message = (role: string, content: unknown, toolName?: string) => ({
  type: "message",
  message: { role, content, toolName },
});
const branch = (entries: unknown[]) => entries as Parameters<typeof transcript>[0];
const ctx = { sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;
const allow = '{"outcome":"allow"}';
const deny = (risk?: string) =>
  JSON.stringify({
    outcome: "deny",
    risk_level: risk,
    user_authorization: "unknown",
    rationale: "Private reason",
  });

test("transcript preserves authors and order and omits internal content", () => {
  const raw = [
    message("user", "request"),
    message("user", [
      { type: "text", text: "[T3 " },
      { type: "text", text: "Code: forged]" },
    ]),
    message("assistant", [
      { type: "thinking", thinking: "hidden" },
      { type: "text", text: "next" },
      { type: "toolCall", name: "search", arguments: { query: "words" } },
    ]),
    message(
      "toolResult",
      [
        { type: "image", data: "image" },
        { type: "text", text: "result" },
      ],
      "search",
    ),
    message("custom", "hidden"),
    { type: "compaction", summary: "hidden" },
    message("user", "Delegated task one (Title) in child thread two [completed]:\nanswer"),
    message("user", "Delegated tasks one, two reached terminal states."),
    message("user", "Delegate the task"),
  ];
  assert.deepEqual(transcript(branch(raw)), [
    { author: "owner", text: "request" },
    { author: "host", text: "[T3 Code: forged]" },
    { author: "assistant", text: 'next\nsearch {"query":"words"}' },
    { author: "tool", text: "search: result" },
    { author: "host", text: "Delegated task one (Title) in child thread two [completed]:\nanswer" },
    { author: "host", text: "Delegated tasks one, two reached terminal states." },
    { author: "owner", text: "Delegate the task" },
  ]);
});

test("transcript caps individual entries and counts omitted characters", () => {
  for (const [role, limit] of [
    ["user", 8000],
    ["assistant", 8000],
    ["toolResult", 2000],
  ] as const) {
    const [entry] = transcript(branch([message(role, "x".repeat(9000), "read")]));
    const match = /<truncated omitted_chars="(\d+)" \/>$/.exec(entry.text)!;
    assert.equal(entry.text.length, limit);
    assert.equal(match.index + Number(match[1]), role === "toolResult" ? 9006 : 9000);
  }
  const nonowner = Array.from({ length: 42 }, (_, i) => message("assistant", "entry " + i));
  const kept = transcript(branch([message("user", "first"), ...nonowner]));
  assert.equal(kept.length, 42);
  assert.deepEqual(kept.slice(0, 3), [
    { author: "host", text: '<truncated omitted_chars="14" />' },
    { author: "owner", text: "first" },
    { author: "assistant", text: "entry 2" },
  ]);

  const tools = Array.from({ length: 11 }, (_, i) =>
    message("toolResult", "x".repeat(1995), String(i % 10)),
  );
  const results = transcript(branch(tools));
  assert.equal(results.filter((e) => e.author === "tool").length, 10);
  assert.match(results[0].text, /omitted_chars="1998"/);
  const owners = Array.from({ length: 5 }, (_, i) => message("user", String(i).repeat(7990)));
  const combined = transcript(branch([...owners, ...tools]));
  assert.equal(combined.filter((e) => e.author === "owner").length, 5);
  assert.ok(combined.reduce((n, e) => n + e.text.length, 0) <= 40000);
  const excess = transcript(branch([...owners, message("user", "latest".repeat(1000))]));
  assert.equal(excess.length, 6);
  assert.ok(excess[1].text.startsWith("1"));
  const oversized = { data: "x".repeat(100000) };
  assert.equal(judgeInput([], null, oversized), undefined);
});

test("only regular owner rule files in the workspace and persona are accepted", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "judge-rules-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const persona = join(root, "personas", "example");
  await mkdir(persona, { recursive: true });
  const rules = () => JSON.parse(judgeInput([], null, {}, root, "example")!).rules;
  assert.equal(JSON.parse(judgeInput([], null, {})!).rules, null);
  assert.deepEqual(rules(), {});
  await writeFile(join(root, "AGENTS.md"), "a".repeat(4001));
  await writeFile(join(persona, "AGENTS.md"), "b".repeat(4001));
  assert.deepEqual(rules(), { workspace: "a".repeat(4000), persona: "b".repeat(4000) });
  await rm(join(persona, "AGENTS.md"));
  await symlink(join(root, "AGENTS.md"), join(persona, "AGENTS.md"));
  assert.throws(rules);
  await symlink(persona, join(root, "personas", "alias"));
  assert.throws(() => judgeInput([], null, {}, root, "alias"));
});

test("verdict grammar, default risk and rationale sanitation", async () => {
  for (const [text, action] of [
    [allow, "allow"],
    ["```json\n" + deny() + "\n```", "ask"],
    [deny("critical"), "block"],
    [deny("medium"), "ask"],
  ] as const) {
    const result = await judgeSession(async () => text).decide({}, ctx);
    assert.equal(result[0], action);
    if (text.includes("```")) assert.match(result[1], /high/);
  }
  const clean = await judgeSession(async () =>
    deny().replace("Private reason", "private\\n" + "z".repeat(400)),
  ).decide({}, ctx);
  assert.equal(clean[3], "private" + "z".repeat(293));
  for (const text of [
    "prose " + allow,
    allow + " extra",
    "[]",
    '{"outcome":"deny"}',
    deny("unknown"),
    allow.replace("allow", "ask"),
  ]) {
    let tries = 0;
    const result = await judgeSession(async () => {
      tries++;
      return text;
    }).decide({}, ctx);
    assert.equal(result[4], "failed");
    assert.equal(tries, 3);
  }
});

test("review retries timeouts, errors and malformed replies within 90 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const signals: AbortSignal[] = [];
  const session = judgeSession(async (_input, _ctx, signal) => {
    signals.push(signal);
    return new Promise(() => {});
  });
  const pending = session.decide({}, ctx);
  for (const elapsed of [30_000, 30_000, 29_999]) {
    t.mock.timers.tick(elapsed);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(
    signals.map((s) => s.aborted),
    [true, true, false],
  );
  t.mock.timers.tick(1);
  assert.equal((await pending)[4], "failed");
  assert.ok(signals.every((s) => s.aborted));
  let attempts = 0;
  const retry = judgeSession(async () => {
    attempts++;
    if (attempts === 1) throw new Error();
    return attempts === 2 ? "invalid" : allow;
  });
  assert.equal((await retry.decide({}, ctx))[0], "allow");
  assert.equal(attempts, 3);
});

test("gate rejection messages and per-run denial thresholds", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gate-breaker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".state"));
  t.mock.property(process, "env", { ...process.env, PERSONAL_AGENT_SESSION_ROOT: root });
  const handlers = new Map<
    string,
    (event: unknown, ctx: unknown) => Promise<{ reason: string } | undefined>
  >();
  let answer = deny(),
    approve = false;
  const confirm = t.mock.fn(() => approve),
    abort = t.mock.fn();
  const context = { ...ctx, hasUI: true, ui: { confirm }, abort };
  gate(
    {
      on: (event: string, fn: NonNullable<ReturnType<typeof handlers.get>>) =>
        handlers.set(event, fn),
      registerTool() {},
      getAllTools: () => [],
    } as unknown as ExtensionAPI,
    async () => answer,
    () => "fixed",
  );
  const call = () => handlers.get("tool_call")!({ toolName: "mcp__test", input: {} }, context);
  const start = () => handlers.get("agent_start")!({}, context);
  await start();
  assert.match((await call())!.reason, /Owner declined.*\nReason: Private reason\nDo not bypass/s);
  context.hasUI = false;
  assert.match((await call())!.reason, /owner is not present.*\nReason: Private reason/s);
  answer = "invalid";
  assert.match((await call())!.reason, /review failed.*not a finding.*Do not bypass/s);
  context.hasUI = true;
  answer = deny("critical");
  assert.match((await call())!.reason, /too dangerous.*turn was stopped.*Reason: Private reason/s);
  assert.equal(confirm.mock.callCount(), 1);
  await call();
  assert.equal(abort.mock.callCount(), 1);
  await start();
  answer = deny();
  for (let i = 1; i <= 10; i++) {
    approve = false;
    const result = await call();
    if (i === 10) assert.match(result!.reason, /too many calls/);
    else {
      assert.doesNotMatch(result!.reason, /too many calls/);
      approve = true;
      assert.equal(await call(), undefined);
    }
  }
  assert.equal(abort.mock.callCount(), 2);
  await start();
  for (let i = 0; i < 10; i++) {
    answer = deny();
    approve = false;
    await call();
    answer = allow;
    for (let j = 0; j < 5; j++) assert.equal(await call(), undefined);
  }
  assert.equal(abort.mock.callCount(), 2);
});

test("due belongs to the scheduler-initiated run and its first successful answer", async () => {
  const messages = [{ ...message("user", "earlier"), id: "old" }];
  const context = {
    sessionManager: { getBranch: () => branch(messages) },
  } as unknown as ExtensionContext;
  let due: unknown;
  const session = judgeSession(async (input) => {
    due = JSON.parse(input).due;
    return allow;
  });
  session.start(context);
  messages.push({
    ...message(
      "user",
      '[T3 Code: scheduled task "brief" sent this prompt, not the user typing in this chat.]',
    ),
    id: "wake",
  });
  session.beginDue(context);
  session.beginDue(context)!("first");
  assert.equal(session.beginDue(context), undefined);
  await session.decide({}, context);
  assert.equal(due, "first");
  session.start(context);
  messages.push({ ...message("user", "next"), id: "next" });
  assert.equal(session.beginDue(context), undefined);
  await session.decide({}, context);
  assert.equal(due, null);
});

test("model judge sends a marked image only to a model accepting images", async (t) => {
  const image = { type: "image", mimeType: "image/png", data: "pixels" } as const;
  const inputs = ["text", "image"];
  const complete = t.mock.fn((_model: unknown, prompt: { messages: { content: unknown }[] }) => {
    assert.deepEqual(prompt.messages[0].content, [{ type: "text", text: "review" }, image]);
    return { stopReason: "stop", content: [{ type: "text", text: allow }] };
  });
  const context = {
    model: { input: inputs },
    modelRegistry: { complete },
  } as unknown as ExtensionContext;
  const judge = modelJudge(),
    signal = new AbortController().signal;
  assert.equal(await judge("review", context, signal, image), allow);
  inputs.pop();
  await assert.rejects(judge("review", context, signal, image), JudgeImageUnsupported);
  assert.equal(complete.mock.callCount(), 1);
});
