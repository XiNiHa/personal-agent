import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdtemp, mkdir, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import gate, { decide } from "./gate.ts";
import { cliArgs } from "./trusted-tools.ts";

const action = (name: string, args = {}) => decide(name, args, ["peer"])[0];

test("gate allowlist and defaults", () => {
  for (const name of [
    "read",
    "bash",
    "write",
    "edit",
    "done",
    "notify",
    "vault",
    "commit",
    "tool_search",
    "mcp__calendar_a__list",
  ])
    assert.equal(action(name), "allow");
  for (const name of ["grep", "ls", "find", "powershell"]) assert.equal(action(name), "block");
  for (const prefix of ["mcp__t3-code__", "mcp__t3_code__"]) {
    for (const name of [
      "send_to_user",
      "request_secret",
      "task_cancel",
      "task_status",
      "orchestrator_capabilities",
      "t3_background_wait",
    ])
      assert.equal(action(prefix + name), "allow");
    const send = (extra: object) =>
      action(prefix + "t3_thread_send", { threadId: "peer", message: "hello", ...extra });
    assert.equal(send({ mode: "queue" }), "allow");
    for (const extra of [
      { threadId: "other" },
      { environmentId: "x" },
      { mode: "restart" },
      { freshContext: true },
    ])
      assert.equal(send(extra), "ask");
    assert.equal(action(prefix + "delegate_task", { task: "work", isolation: "shared" }), "allow");
    for (const extra of [
      { target: { model: "x" } },
      { target: { environmentId: "x" } },
      { target: { providerInstanceId: "x" } },
      { runtimeMode: "inherit" },
      { isolation: "worktree" },
    ])
      assert.equal(action(prefix + "delegate_task", { task: "work", ...extra }), "ask");
    assert.equal(action(prefix + "new_tool"), "ask");
  }
  for (const [name, key] of [
    ["fetch", "url"],
    ["search", "query"],
  ]) {
    assert.equal(action(name, { [key]: "x".repeat(200) }), "allow");
    assert.equal(action(name, { [key]: "x".repeat(201) }), "ask");
  }
  assert.equal(action("unknown"), "ask");
});
test("CLI arguments keep option-like input literal and bind the session persona", () => {
  const root = "/workspace",
    cwd = root + "/personas/worker";
  assert.deepEqual(cliArgs("fetch", { url: "--allow-private" }, root, cwd), [
    "fetch",
    "--",
    "--allow-private",
  ]);
  assert.deepEqual(cliArgs("search", { query: "--max" }, root, cwd), ["search", "--", "--max"]);
  assert.deepEqual(
    cliArgs("notify", { title: "--workspace", body: "text", link: "url" }, root, cwd),
    ["notify", "--title=--workspace", "--body=text", "--link=url", "--", "worker"],
  );
  assert.deepEqual(cliArgs("done", { id: "--workspace" }, root, cwd), [
    "due",
    "--",
    "done",
    "worker",
    "--workspace",
  ]);
  assert.deepEqual(cliArgs("commit", { message: "-m", paths: ["--all"] }, root, cwd), [
    "commit",
    "-m",
    "--all",
  ]);
  assert.throws(() => cliArgs("notify", { title: "x" }, root, root));
  assert.throws(() => cliArgs("done", { id: "x" }, undefined, "/tmp"));
});

test("headless calls, declined cards, UI errors and audit failures block execution", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(process, "cwd", () => root);
  const oldRoot = process.env.PERSONAL_AGENT_SESSION_ROOT;
  process.env.PERSONAL_AGENT_SESSION_ROOT = root;
  let call!: (event: unknown, ctx: unknown) => Promise<{ block: true } | undefined>;
  try {
    gate({
      registerTool() {},
      on(event: string, handler: typeof call) {
        if (event === "tool_call") call = handler;
      },
    } as unknown as ExtensionAPI);
  } finally {
    if (oldRoot === undefined) delete process.env.PERSONAL_AGENT_SESSION_ROOT;
    else process.env.PERSONAL_AGENT_SESSION_ROOT = oldRoot;
  }
  const input = { private: "sample-private-argument".repeat(150) };
  const event = { toolName: "unknown", input };
  const ctx = {
    hasUI: true,
    ui: {
      confirm: async (_title: string, summary: string) => {
        assert.ok(summary.includes(input.private));
        return true;
      },
    },
  };
  assert.equal((await call(event, ctx))?.block, true);
  await mkdir(join(root, ".state"));
  assert.equal(await call(event, ctx), undefined);
  const oversized = { toolName: "unknown", input: { private: "x".repeat(8000) } };
  assert.equal((await call(oversized, ctx))?.block, true);
  for (const context of [
    { hasUI: false },
    { hasUI: true, ui: { confirm: () => false } },
    {
      hasUI: true,
      ui: {
        confirm: () => {
          throw new Error("UI unavailable");
        },
      },
    },
  ])
    assert.equal((await call(event, context))?.block, true);
  const log = await readFile(join(root, ".state/gate.log"), "utf8");
  assert.ok(!log.includes("sample-private"));
  assert.equal(log.trim().split("\n").length, 5);
  assert.match(log, /"argsHash":"[a-f0-9]{64}"/);
});
