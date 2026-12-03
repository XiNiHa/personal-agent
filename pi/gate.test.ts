import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import { modelJudge } from "./browser-gate.ts";
import gate, { decide } from "./gate.ts";
import { cliArgs } from "./trusted-tools.ts";

const action = (name: string, args = {}) => decide(name, args, ["peer"])[0];

test("gate allowlist and defaults", () => {
  for (const name of [
    "read",
    "bash",
    "write",
    "edit",
    "due",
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
  assert.deepEqual(cliArgs("due", {}, root, cwd), ["due", "list", "--owed", "--persona", "worker"]);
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

test("a changed or unreadable harness blocks every tool through the settlement grace period", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gate-version-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".state"));
  t.mock.method(process, "cwd", () => root);
  t.mock.property(process, "env", { ...process.env, PERSONAL_AGENT_SESSION_ROOT: root });
  const updated = "The harness was updated. Restart this session before using its tools.";
  const unreadable = "The harness version cannot be read. Ask the owner to check the installation.";
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  let blocked = 0;
  for (const scenario of ["updated", "approval", "unreadable later", "unreadable initially"]) {
    const reason = scenario === "unreadable initially" ? unreadable : updated;
    let current = scenario === "unreadable initially" ? "" : "first";
    let shutdowns = 0;
    let confirmations = 0;
    const ctx = {
      isIdle: () => true,
      hasPendingMessages: () => false,
      shutdown() {
        shutdowns++;
      },
      hasUI: true,
      ui: {
        confirm() {
          confirmations++;
          current = "second";
          return true;
        },
      },
    };
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    gate(
      {
        registerTool() {},
        getActiveTools: () => [],
        setActiveTools() {},
        on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
          handlers.set(event, handler);
        },
      } as unknown as ExtensionAPI,
      undefined,
      () => {
        if (!current) throw new Error("Cannot read HEAD");
        return current;
      },
    );
    const settle = () => handlers.get("agent_settled")!({}, ctx);
    const call = (toolName: string) => handlers.get("tool_call")!({ toolName, input: {} }, ctx);
    handlers.get("session_start")!({}, ctx);
    t.mock.timers.tick(10_000);
    assert.equal(shutdowns, 0);
    if (current) {
      assert.equal(await call("read"), undefined);
      await settle();
      assert.equal(shutdowns, 0);
    }
    current = scenario === "updated" ? "second" : scenario === "unreadable later" ? "" : "first";
    if (scenario === "approval") {
      assert.deepEqual(await call("unknown"), { block: true, reason });
      blocked++;
    }
    for (const tool of ["read", "mcp__t3-code__preview_status", "bash"]) {
      assert.deepEqual(await call(tool), { block: true, reason });
      blocked++;
      current = "first";
    }
    assert.equal(confirmations, scenario === "approval" ? 1 : 0);
    assert.equal(shutdowns, 0);
    t.mock.timers.tick(9000);
    await settle();
    assert.equal(shutdowns, 0);
    t.mock.timers.tick(1000);
    assert.equal(shutdowns, 0);
    t.mock.timers.tick(10_000);
    assert.equal(shutdowns, 1);
    t.mock.timers.tick(10_000);
    assert.equal(shutdowns, 1);
    handlers.get("session_shutdown")!({}, ctx);
  }
  const log = await readFile(join(root, ".state/gate.log"), "utf8");
  const logged = (reason: string) =>
    log.split(`"decision":"blocked","rule":"${reason}"`).length - 1;
  assert.equal(logged(updated) + logged(unreadable), blocked);
  assert.equal(logged(unreadable), 3);
});

test("idle polling keeps one timer per session and waits for running and queued work", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  let current = "first";
  const version = t.mock.fn(() => current);
  gate(
    {
      registerTool() {},
      getActiveTools: () => [],
      setActiveTools() {},
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(event, handler);
      },
    } as unknown as ExtensionAPI,
    undefined,
    version,
  );
  let idle = false;
  let pending = false;
  const shutdown = t.mock.fn();
  const ctx = { isIdle: () => idle, hasPendingMessages: () => pending, shutdown };
  const emit = (name: string) => handlers.get(name)!({}, ctx);
  emit("session_start");
  emit("session_start");
  t.mock.timers.tick(10_000);
  assert.equal(version.mock.callCount(), 2);
  emit("session_shutdown");
  current = "second";
  t.mock.timers.tick(10_000);
  assert.equal(version.mock.callCount(), 2);
  emit("session_start");
  t.mock.timers.tick(10_000);
  assert.equal(shutdown.mock.callCount(), 0);
  idle = true;
  pending = true;
  t.mock.timers.tick(10_000);
  assert.equal(shutdown.mock.callCount(), 0);
  pending = false;
  t.mock.timers.tick(10_000);
  assert.equal(shutdown.mock.callCount(), 1);
});

test("browser session approval, routing, snapshot context and private audit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(process, "cwd", () => join(root, "personas/life"));
  await mkdir(join(root, ".state"));
  const oldRoot = process.env.PERSONAL_AGENT_SESSION_ROOT;
  process.env.PERSONAL_AGENT_SESSION_ROOT = root;
  const handlers = new Map<
    string,
    (event: unknown, ctx: unknown) => Promise<{ block: true } | undefined>
  >();
  let verdict = "ALLOW";
  const descriptions: string[] = [],
    cards: string[] = [];
  try {
    gate(
      {
        registerTool() {},
        getActiveTools: () => [],
        setActiveTools() {},
        on(
          event: string,
          handler: (event: unknown, ctx: unknown) => Promise<{ block: true } | undefined>,
        ) {
          handlers.set(event, handler);
        },
      } as unknown as ExtensionAPI,
      async (description) => {
        descriptions.push(description);
        if (verdict === "throw") throw Error();
        if (verdict === "timeout") return new Promise(() => {});
        return verdict;
      },
    );
  } finally {
    if (oldRoot === undefined) delete process.env.PERSONAL_AGENT_SESSION_ROOT;
    else process.env.PERSONAL_AGENT_SESSION_ROOT = oldRoot;
  }
  let approve = false;
  const ctx = {
    hasUI: false,
    ui: {
      confirm: async (title: string, body: string) => {
        cards.push(title + "\n" + body);
        return approve;
      },
    },
  };
  let calls = 0;
  for (const prefix of ["mcp__t3-code__", "mcp__t3_code__"]) {
    const call = (tool: string, input: Record<string, unknown> = {}) => {
      calls++;
      return handlers.get("tool_call")!({ toolName: prefix + tool, input }, ctx);
    };
    await handlers.get("session_start")!({}, ctx);
    approve = false;
    ctx.hasUI = false;
    cards.length = 0;
    assert.ok((await call("preview_status"))?.block);
    assert.equal(cards.length, 0);
    ctx.hasUI = true;
    assert.ok((await call("preview_status"))?.block);
    approve = true;
    await Promise.all([call("preview_status"), call("preview_status")]);
    assert.equal(cards.length, 2);
    assert.match(cards[1], /this session/);
    const opened = (tabId: string, profileId: string) =>
      handlers.get("tool_result")!(
        {
          toolName: prefix + "preview_open",
          input: { profileId },
          content: [],
          structuredContent: { tabId },
          isError: false,
        },
        ctx,
      );
    await opened("a", "agent-life");
    await opened("b", "agent-life");
    await opened("theirs", "default");
    const viewer = [
      ["preview_snapshot", {}],
      ["preview_open", { tabId: "a", open: true }],
      ["preview_open", { profileId: "agent-life" }],
      ["preview_wait_for", { text: "ready" }],
      ["preview_resize", { mode: "fill" }],
      ["preview_set_appearance", { colorScheme: "dark" }],
      ["t3_preview_list", {}],
      ["t3_preview_close", { tabId: "b" }],
      ["preview_act", { action: "hover", locator: "aria-ref=e1" }],
      ["preview_act", { action: "scroll", deltaY: 1 }],
    ] as const;
    for (const [tool, input] of viewer) assert.equal(await call(tool, input), undefined);
    assert.equal(cards.length, 2);
    for (const input of [
      {},
      { profileId: "agent-work" },
      { tabId: "theirs" },
      { tabId: "a", reuseExistingTab: false },
    ])
      await call("preview_open", input);
    assert.equal(cards.length, 6);
    assert.match(cards[5], /own browser profile, agent-life/);
    await call("preview_snapshot", { tabId: "theirs" });
    assert.match(cards[6], /not opened with this assistant/);
    cards.length = 2;
    const url = "https://private.example/";
    const typed = "private typed phrase";
    const observe = (tabId: string, tree: string) =>
      handlers.get("tool_result")!(
        {
          toolName: prefix + "preview_snapshot",
          input: { tabId },
          content: [],
          structuredContent: { structuredContent: { url, accessibilityTree: tree } },
          isError: false,
        },
        ctx,
      );
    await observe("a", '- textbox "Search" [ref=e1]\n- button "Pay now" [ref=e2]');
    await observe("b", '- button "Send" [ref=e1]');
    const act = (kind: string, extra: Record<string, unknown>) =>
      call("preview_act", { action: kind, tabId: "a", ...extra });
    verdict = "ALLOW";
    const before = descriptions.length;
    await act("type", { locator: "aria-ref=e1", text: typed });
    for (const value of [url, "Search", typed]) assert.ok(descriptions.at(-1)?.includes(value));
    assert.ok(!descriptions.at(-1)?.includes("aria-ref"));
    await act("select", { locator: "aria-ref=e1", values: ["one"] });
    await act("drag", { source: "aria-ref=e1", target: "aria-ref=e2" });
    await act("press", { key: "Escape" });
    await call("preview_navigate", { url });
    await call("preview_navigate", { target: { kind: "url", url } });
    await call("preview_navigate", { port: 8080 });
    await call("preview_open", { url, profileId: "agent-life" });
    await call("preview_dialog", { accept: false });
    assert.equal(descriptions.length, before + 9);
    assert.equal(cards.length, 2);
    verdict = "ASK: Confirm purchase";
    await act("click", { locator: "aria-ref=e2" });
    assert.ok(cards.at(-1)?.includes(descriptions.at(-1)!));
    assert.match(cards.at(-1)!, /Pay now/);
    assert.match(cards.at(-1)!, /Confirm purchase/);
    const prior = descriptions.length;
    approve = false;
    for (const [tool, input] of [
      ["preview_act", { action: "click", tabId: "a", locator: "aria-ref=e9" }],
      ["preview_act", { action: "upload", paths: ["/example"] }],
      ["preview_status", { tabId: 15 }],
      ["preview_act", { action: ["hover"] }],
      ["preview_evaluate", { expression: "1" }],
      ["preview_recording_start", {}],
      ["preview_recording_stop", {}],
      ["preview_future", {}],
      ["device_list", {}],
      ["some_host_tool", {}],
    ] as const)
      assert.ok((await call(tool, input))?.block);
    assert.equal(descriptions.length, prior);
    for (verdict of ["ALLOW\n", "garbage", "throw"]) {
      assert.ok((await call("preview_navigate", { url }))?.block);
      assert.match(cards.at(-1)!, /invalid verdict/);
    }
    verdict = "timeout";
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = call("preview_navigate", { url });
    t.mock.timers.tick(20_000);
    assert.ok((await pending)?.block);
    t.mock.timers.reset();
  }
  const log = await readFile(join(root, ".state/gate.log"), "utf8");
  assert.match(log, /Browser judge ALLOW/);
  assert.match(log, /Browser judge ASK/);
  assert.doesNotMatch(log, /private\.example|private typed phrase|Confirm purchase/);
  assert.equal(log.trim().split("\n").length, calls);
});

test("the browser model registry receives only the policy and the call", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gate-model-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  t.mock.method(Date, "now", () => 123);
  let expected = "session",
    completions = 0;
  const ctx = {
    model: "session",
    modelRegistry: {
      find(provider: string, id: string) {
        assert.equal(provider, "host");
        assert.equal(id, "family/model");
        return "configured";
      },
      complete(
        model: string,
        prompt: { systemPrompt: string; messages: unknown[] },
        opts: unknown,
      ) {
        assert.equal(model, expected);
        assert.deepEqual(Object.keys(prompt).toSorted(), ["messages", "systemPrompt"]);
        assert.match(prompt.systemPrompt, /untrusted data/);
        assert.deepEqual(prompt.messages, [{ role: "user", content: "call data", timestamp: 123 }]);
        assert.deepEqual(opts, { signal });
        completions++;
        return {
          stopReason: "stop",
          content: [
            { type: "thinking", thinking: "internal" },
            { type: "text", text: "ALLOW" },
          ],
        };
      },
    },
  } as unknown as ExtensionContext;
  assert.equal(await modelJudge()("call data", ctx, signal), "ALLOW");
  await writeFile(join(root, "agent.yaml"), "timezone: UTC\n");
  assert.equal(await modelJudge(root)("call data", ctx, signal), "ALLOW");
  expected = "configured";
  await writeFile(join(root, "agent.yaml"), "timezone: UTC\ngate:\n  model: host/family/model\n");
  assert.equal(await modelJudge(root)("call data", ctx, signal), "ALLOW");
  await writeFile(join(root, "agent.yaml"), "timezone: UTC\ngate:\n  model: invalid\n");
  await assert.rejects(modelJudge(root)("call data", ctx, signal));
  assert.equal(completions, 3);
});
