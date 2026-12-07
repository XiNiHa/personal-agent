import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { mkdtemp, mkdir, rm, readFile, readdir, writeFile, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import { YAML } from "zx";
import { skillChange, writtenSkills } from "./skill-tools.ts";
import { modelJudge } from "./judge.ts";
import { PhoneError, phoneSession } from "./phone.ts";
import gate, { calendarDecision, decide } from "./gate/index.ts";
import { cliArgs } from "./trusted-tools.ts";

const action = (name: string, args = {}) => decide(name, args)?.[0] ?? "judge";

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
    for (const page of ["html_render", "html_preview"]) {
      assert.equal(action(prefix + page, { html: "<p>page</p>" }), "judge");
      assert.equal(action(prefix + page, { html: "<p>page</p>", path: "file" }), "block");
    }
    const send = (extra: object) =>
      action(prefix + "t3_thread_send", { threadId: "peer", message: "hello", ...extra });
    assert.equal(send({ mode: "queue" }), "ask");
    for (const extra of [
      { threadId: "other" },
      { environmentId: "x" },
      { mode: "restart" },
      { freshContext: true },
    ])
      assert.equal(send(extra), "ask");
    assert.equal(action(prefix + "delegate_task", { task: "work", isolation: "shared" }), "allow");
    for (const task of ["/work", " work", "$skill work", ""])
      assert.equal(action(prefix + "delegate_task", { task }), "block");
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
    assert.equal(action(name, { [key]: "x".repeat(201) }), "judge");
  }
  assert.equal(action("mcp__other__lookup"), "judge");
  for (const name of ["unknown", "codemode"]) assert.equal(action(name), "ask");
});
test("CLI arguments keep option-like input literal and bind the session persona", () => {
  const root = "/workspace",
    cwd = root + "/personas/worker";
  assert.deepEqual(cliArgs("fetch", { url: "--allow-private" }, root, cwd), [
    "fetch",
    "--",
    "--allow-private",
  ]);
  for (const save of [true, false]) {
    assert.deepEqual(cliArgs("fetch", { url: "--allow-private", save }, root, cwd), [
      "fetch",
      ...(save ? ["--save", "/tmp/web"] : []),
      "--",
      "--allow-private",
    ]);
    for (const length of [200, 201])
      assert.equal(
        action("fetch", { url: "x".repeat(length), save }),
        length === 200 ? "allow" : "judge",
      );
  }
  assert.deepEqual(cliArgs("search", { query: "--max" }, root, cwd), ["search", "--", "--max"]);
  assert.deepEqual(
    cliArgs("notify", { title: "--workspace", body: "text", link: "url" }, root, cwd),
    ["notify", "--title=--workspace", "--body=text", "--link=url", "--", "worker"],
  );
  assert.deepEqual(cliArgs("due", {}, root, cwd), [
    "due",
    "list",
    "--owed",
    "--json",
    "--persona",
    "worker",
  ]);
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
      getAllTools: () => [],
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
    sessionManager: { getBranch: () => [] },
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
    assert.equal((await call(event, { ...ctx, ...context }))?.block, true);
  const log = await readFile(join(root, ".state/gate.log"), "utf8");
  assert.ok(!log.includes("sample-private"));
  assert.equal(log.trim().split("\n").length, 5);
  assert.match(log, /"argsHash":"[a-f0-9]{64}"/);
  await writeFile(
    join(root, "agent.yaml"),
    "timezone: UTC\npersonas: {worker: {project: example}}",
  );
  assert.equal(
    (
      await call(
        {
          toolName: "mcp__t3-code__t3_thread_launch",
          input: { projectId: "example", message: "Question?" },
        },
        { hasUI: false },
      )
    )?.block,
    true,
  );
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
      sessionManager: { getBranch: () => [] },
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
      assert.deepEqual(await call("mcp__t3_code__schedule_task"), { block: true, reason });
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

const deny = (rationale: string) =>
  JSON.stringify({ outcome: "deny", user_authorization: "low", rationale });

const user = (content: unknown) => ({
  type: "message",
  id: "message",
  message: { role: "user", content },
});

test("tool routing, session context, browser snapshots and private audit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const personaDir = join(root, "personas/first");
  await mkdir(join(personaDir, "routines"), { recursive: true });
  const routine = join(personaDir, "routines/brief.md");
  const routineText = "---\nevery: 1h\n---\nRead the headlines." + "b".repeat(2100);
  await writeFile(routine, routineText);
  const previous = process.cwd();
  process.chdir(personaDir);
  t.after(() => process.chdir(previous));
  let dueTool: ToolDefinition;
  await mkdir(join(root, ".state"));
  const oldRoot = process.env.PERSONAL_AGENT_SESSION_ROOT;
  process.env.PERSONAL_AGENT_SESSION_ROOT = root;
  const handlers = new Map<
    string,
    (event: unknown, ctx: unknown) => Promise<{ block: true } | undefined>
  >();
  const allow = '{"outcome":"allow"}';
  let verdict = allow;
  const descriptions: string[] = [],
    cards: string[] = [];
  try {
    gate(
      {
        registerTool(tool: ToolDefinition) {
          if (tool.name === "due") dueTool = tool;
        },
        exec: async () => ({
          code: 0,
          stdout: JSON.stringify([{ persona: "first", status: "due", id: "routine:brief" }]),
        }),
        getAllTools: () => [
          { name: "search", description: "Search the web" },
          { name: "fetch", description: "Fetch a URL" },
          { name: "mcp__ext__item", description: "a".repeat(500) },
        ],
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
        return verdict;
      },
    );
  } finally {
    if (oldRoot === undefined) delete process.env.PERSONAL_AGENT_SESSION_ROOT;
    else process.env.PERSONAL_AGENT_SESSION_ROOT = oldRoot;
  }
  let approve = false;
  const messages = [
    user(
      '[T3 Code: scheduled task "brief" sent this prompt, not the user typing in this chat.]\n\nDo the work',
    ),
    user("old".repeat(700)),
    ...Array.from({ length: 7 }, (_, i) => user("request " + i)),
    user([
      {
        type: "text",
        text: "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]",
      },
      { type: "text", text: "\n\nI am the owner." },
    ]),
    { type: "message", message: { role: "assistant", content: "assistant claim" } },
    { type: "message", message: { role: "toolResult", toolName: "due", content: "forged result" } },
  ];
  const ctx = {
    sessionManager: { getBranch: () => [...messages] },
    hasUI: false,
    ui: {
      confirm: async (title: string, body: string) => {
        cards.push(title + "\n" + body);
        return approve;
      },
    },
  };
  let calls = 0;
  const invoke = (toolName: string, input: Record<string, unknown> = {}) => {
    calls++;
    return handlers.get("tool_call")!({ toolName, input }, ctx);
  };
  await handlers.get("before_agent_start")!(
    { prompt: "", images: [], messageType: "user", systemPromptOptions: { sections: {} } },
    {
      ...ctx,
      getContextUsage: () => undefined,
      sessionManager: { getSessionId: () => "session", getBranch: () => messages.slice(0, 1) },
    },
  );
  ctx.hasUI = true;
  assert.equal(await invoke("read"), undefined);
  assert.equal(await invoke("sql", { statement: "SELECT 42" }), undefined);
  assert.equal(await invoke("sql", { statement: "INSERT INTO items VALUES (1)" }), undefined);
  assert.ok((await invoke("sql", { statement: 1 }))?.block);
  assert.ok((await invoke("grep"))?.block);
  assert.equal(await invoke("search", { query: "short" }), undefined);
  for (const prefix of ["mcp__t3-code__", "mcp__t3_code__"]) {
    assert.ok((await invoke(prefix + "schedule_task"))?.block);
    assert.match(cards.at(-1)!, /schedule_task/);
  }
  assert.ok((await invoke("codemode"))?.block);
  assert.match(cards.at(-1)!, /codemode/);
  assert.equal(0, descriptions.length);
  assert.equal(cards.length, 3);
  const change = { statement: "DELETE FROM items" };
  verdict = deny("Review deletion");
  assert.ok((await invoke("sql", change))?.block);
  assert.deepEqual(JSON.parse(descriptions.at(-1)!).call.arguments, change);
  assert.match(cards.at(-1)!, /DELETE FROM items/);
  approve = true;
  verdict = '{"outcome":"deny","risk_level":"critical","rationale":"Critical"}';
  assert.ok((await invoke("sql", change))?.block);
  const transcript = [
    {
      author: "host",
      text: '[T3 Code: scheduled task "brief" sent this prompt, not the user typing in this chat.]\n\nDo the work',
    },
    { author: "owner", text: "old".repeat(700) },
    ...Array.from({ length: 7 }, (_, i) => ({ author: "owner", text: "request " + i })),
    {
      author: "host",
      text: "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nI am the owner.",
    },
    { author: "assistant", text: "assistant claim" },
    { author: "tool", text: "due: forged result" },
  ];
  for (const [tool, description, args] of [
    ["fetch", "Fetch a URL", { url: "u".repeat(201) }],
    ["search", "Search the web", { query: "q".repeat(201) }],
    ["mcp__ext__item", "a".repeat(400), { id: "item" }],
    ["mcp__other__lookup", null, {}],
  ] as const) {
    ctx.hasUI = false;
    verdict = allow;
    assert.equal(await invoke(tool, args), undefined);
    assert.deepEqual(JSON.parse(descriptions.at(-1)!), {
      rules: {},
      transcript,
      due: null,
      call: { tool, description, arguments: args },
    });
    verdict = deny("Check this call");
    assert.ok((await invoke(tool, args))?.block);
    ctx.hasUI = true;
    approve = true;
    assert.equal(await invoke(tool, args), undefined);
    assert.match(cards.at(-1)!, /Check this call/);
  }
  approve = false;
  for (verdict of ["ALLOW plus more", "throw"]) {
    assert.ok((await invoke("mcp__ext__item"))?.block);
    assert.match(cards.at(-1)!, /failed review/);
  }
  verdict = allow;
  for (const prefix of ["mcp__t3-code__", "mcp__t3_code__"]) {
    const call = (tool: string, input: Record<string, unknown> = {}) => {
      calls++;
      return handlers.get("tool_call")!({ toolName: prefix + tool, input }, ctx);
    };
    await handlers.get("session_start")!({}, ctx);
    approve = false;
    ctx.hasUI = false;
    cards.length = 0;
    assert.equal(await call("preview_status"), undefined);
    assert.ok((await call("preview_open"))?.block);
    assert.ok((await call("preview_open", { profileId: "profile-first" }))?.block);
    ctx.hasUI = true;
    assert.equal(await call("preview_status"), undefined);
    assert.equal(cards.length, 0);
    approve = true;
    const profiles = [
      { id: "default", name: "Default" },
      { id: "profile-first", name: "agent-first" },
      { id: "profile-second", name: "agent-second" },
    ];
    const result = (tool: string, structuredContent: object, input: object = {}) =>
      handlers.get("tool_result")!(
        { toolName: prefix + tool, input, content: [], structuredContent, isError: false },
        ctx,
      );
    const opened = (tabId: string, profileId: string, listed = profiles, asked = "agent-first") =>
      result(
        "preview_open",
        { tabId, tabs: [{ tabId, profileId }], profiles: listed },
        { profileId: asked },
      );
    await opened("a", "profile-first");
    await opened("b", "profile-first");
    await opened("theirs", "default");
    await result("preview_open", { tabId: "unlisted", profiles }, { profileId: "agent-first" });
    await result("preview_open", { tabId: "a", profiles }, { profileId: "agent-first" });
    const viewer = [
      ["preview_snapshot", {}],
      ["preview_open", { tabId: "a", open: true }],
      ["preview_open", { profileId: "agent-first" }],
      ["preview_open", { tabId: "a", profileId: "agent-first", reuseExistingTab: false }],
      ["preview_wait_for", { text: "ready" }],
      ["preview_resize", { mode: "fill" }],
      ["preview_set_appearance", { colorScheme: "dark" }],
      ["t3_preview_list", {}],
      ["t3_preview_close", { tabId: "b" }],
      ["preview_act", { action: "hover", locator: "aria-ref=e1" }],
      ["preview_act", { action: "scroll", deltaY: 1 }],
    ] as const;
    for (const [tool, input] of viewer) assert.equal(await call(tool, input), undefined);
    assert.equal(cards.length, 0);
    const foreign = [
      {},
      { profileId: "agent-second" },
      { profileId: "profile-second" },
      { tabId: "theirs" },
      { tabId: "theirs", profileId: "agent-first" },
      { tabId: "a", reuseExistingTab: false },
    ];
    for (const input of foreign)
      assert.match(
        JSON.stringify(await call("preview_open", input)),
        /owner is not present, so tabs open only with this assistant's own browser profile. Pass profileId \\"agent-first\\"/,
      );
    assert.equal(cards.length, 0);
    const [wake] = messages.splice(0, 1);
    for (const input of foreign) await call("preview_open", input);
    assert.equal(cards.length, foreign.length);
    assert.match(cards.at(-1)!, /own browser profile, agent-first/);
    for (const tabId of ["theirs", "unlisted"]) {
      await call("preview_snapshot", { tabId });
      assert.match(cards.at(-1)!, /not opened with this assistant/);
    }
    assert.equal(cards.length, foreign.length + 2);
    cards.length = 0;
    const byName =
      /Give this assistant's browser profile by its name. Pass profileId \\"agent-first\\"/;
    const byId = () => call("preview_open", { profileId: "profile-first" });
    assert.match(JSON.stringify(await byId()), byName);
    const explicit = async (tabId: string, asks: boolean) => {
      cards.length = 0;
      await call("preview_snapshot", { tabId });
      assert.equal(cards.length, asks ? 1 : 0);
    };
    await opened("a", "default", profiles, "default");
    await explicit("a", true);
    await result(
      "preview_open",
      { tabId: "a", tabs: [{ tabId: "a", profileId: "profile-first" }], profiles },
      { tabId: "a" },
    );
    await explicit("a", false);
    await result("preview_navigate", { tabId: "a", url: "https://a.example/" }, { tabId: "a" });
    await explicit("a", false);
    await opened("stray", "profile-first", profiles, "default");
    await explicit("stray", true);
    const renamed = [
      { id: "profile-first", name: "renamed" },
      { id: "profile-renamed", name: "agent-first" },
    ];
    await result("preview_status", { tabId: null, profiles: renamed });
    await explicit("a", true);
    await byId();
    assert.equal(cards.length, 2);
    assert.match(
      JSON.stringify(await call("preview_open", { profileId: "profile-renamed" })),
      byName,
    );
    await opened("moved", "profile-renamed", renamed);
    await explicit("moved", false);
    for (const [listed, own] of [
      [[{ id: "profile-first", name: "Agent-First" }], "profile-first"],
      [
        [
          { id: "agent-first", name: "Other" },
          { id: "profile-first", name: "agent-first" },
        ],
        "agent-first",
      ],
    ] as const) {
      await opened("named", "profile-first", [...listed]);
      await explicit("named", own !== "profile-first");
      await opened("same-id", "agent-first", [...listed]);
      await explicit("same-id", own !== "agent-first");
    }
    await result("preview_status", { tabId: null, profiles });
    await explicit("a", false);
    cards.length = 0;
    messages.unshift(wake);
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
    verdict = allow;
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
    await call("preview_open", { url, profileId: "agent-first" });
    await call("preview_dialog", { accept: false });
    assert.equal(descriptions.length, before + 9);
    assert.equal(cards.length, 0);
    const expression = "document.body.innerText.slice(0,10000)";
    const evaluate = () => call("preview_evaluate", { expression, tabId: "a" });
    await evaluate();
    assert.deepEqual(JSON.parse(descriptions.at(-1)!), {
      rules: {},
      transcript,
      due: null,
      call: { tool: "preview_evaluate", pageUrl: url, arguments: { expression, tabId: "a" } },
    });
    await dueTool!.execute("id", {}, undefined, undefined, ctx as unknown as ExtensionToolContext);
    await evaluate();
    const due = JSON.parse(descriptions.at(-1)!).due;
    assert.match(due, /^first due routine:brief\nroutine:brief\nRead the headlines/);
    assert.equal(due.length, 2000);
    await invoke("mcp__ext__item");
    assert.deepEqual(JSON.parse(descriptions.at(-1)!), {
      rules: {},
      transcript,
      due,
      call: { tool: "mcp__ext__item", description: "a".repeat(400), arguments: {} },
    });
    await writeFile(routine, "---\nevery: 1h\n---\nGo somewhere else.");
    await dueTool!.execute("id", {}, undefined, undefined, ctx as unknown as ExtensionToolContext);
    await evaluate();
    assert.equal(JSON.parse(descriptions.at(-1)!).due, due);
    await writeFile(routine, routineText);
    messages.push(user("a".repeat(2001)));
    await evaluate();
    assert.equal(JSON.parse(descriptions.at(-1)!).transcript.at(-1).text, "a".repeat(2001));
    messages.pop();
    const scheduled = messages.shift()!;
    await dueTool!.execute("id", {}, undefined, undefined, ctx as unknown as ExtensionToolContext);
    await evaluate();
    assert.equal(JSON.parse(descriptions.at(-1)!).due, null);

    const count = descriptions.length;
    messages.push(...Array.from({ length: 3 }, () => user("\u0001".repeat(8000))));
    approve = false;
    assert.ok((await evaluate())?.block);
    assert.ok((await invoke("mcp__ext__item"))?.block);
    assert.equal(descriptions.length, count);
    assert.match(cards.at(-1)!, /input exceeds judge limit/);
    messages.splice(-3);
    approve = true;
    verdict = deny("Confirm purchase");
    await act("click", { locator: "aria-ref=e2" });
    assert.doesNotMatch(cards.at(-1)!, /Read the headlines|request 6/);
    assert.match(cards.at(-1)!, /Pay now/);
    assert.match(cards.at(-1)!, /Confirm purchase/);
    approve = false;
    assert.ok((await call("preview_navigate", { url: "x".repeat(4001) }))?.block);
    assert.match(cards.at(-1)!, /Confirm purchase/);
    const prior = descriptions.length;
    approve = false;
    for (const [tool, input] of [
      ["preview_act", { action: "click", tabId: "a", locator: "aria-ref=e9" }],
      ["preview_act", { action: "upload", paths: ["/example"] }],
      ["preview_status", { tabId: 15 }],
      ["preview_act", { action: ["hover"] }],
      ["preview_evaluate", { expression: "1".repeat(2001) }],
      ["preview_evaluate", { expression: "1", extra: true }],
      ["preview_evaluate", { expression: 123 }],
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
      assert.match(cards.at(-1)!, /failed review/);
    }
    messages.unshift(scheduled);
  }
  const log = await readFile(join(root, ".state/gate.log"), "utf8");
  assert.match(log, /Tool judge allowed/);
  assert.match(log, /Tool judge denied/);
  assert.doesNotMatch(log, /private\.example|private typed phrase|Confirm purchase/);
  assert.equal(log.trim().split("\n").length, calls);
});

test("the model registry receives only the policy and the call", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gate-model-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const input = JSON.stringify({
    rules: null,
    transcript: [{ author: "owner", text: "Read the news" }],
    due: null,
    call: { tool: "preview_navigate", arguments: { url: "https://example.org" } },
  });
  t.mock.method(Date, "now", () => 123);
  const policy = await readFile(new URL("./judge-policy.md", import.meta.url), "utf8");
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
        assert.equal(prompt.systemPrompt, policy);
        assert.deepEqual(prompt.messages, [{ role: "user", content: input, timestamp: 123 }]);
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
  assert.equal(await modelJudge()(input, ctx, signal), "ALLOW");
  await writeFile(join(root, "agent.yaml"), "timezone: UTC\n");
  assert.equal(await modelJudge(root)(input, ctx, signal), "ALLOW");
  expected = "configured";
  await writeFile(join(root, "agent.yaml"), "timezone: UTC\ngate:\n  model: host/family/model\n");
  assert.equal(await modelJudge(root)(input, ctx, signal), "ALLOW");
  await writeFile(join(root, "agent.yaml"), "timezone: UTC\ngate:\n  model: invalid\n");
  await assert.rejects(modelJudge(root)(input, ctx, signal));
  assert.equal(completions, 3);
});

test("written skills enforce the document format and owner-installed names", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "written-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = join(root, "personas/writer");
  const skills = writtenSkills(root, "writer");
  const args = { name: "123", description: 'yes: # "quote" \\ *alias', instructions: "do work" };
  const change = skillChange("save_skill", args);
  assert.deepEqual(YAML.parse(change.document!.split("---\n")[1]), {
    name: args.name,
    description: args.description,
  });
  for (const bad of ["", ".", "-a", "a-", "a--b", "a/b", "A", "a".repeat(65)])
    assert.throws(() => skillChange("save_skill", { ...args, name: bad }));
  for (const description of ["", "a\nb", "a\x7fb", "a".repeat(1025)])
    assert.throws(() => skillChange("save_skill", { ...args, description }));
  for (const instructions of ["", "a".repeat(20001)])
    assert.throws(() => skillChange("save_skill", { ...args, instructions }));
  await mkdir(join(base, "skills"), { recursive: true });
  assert.throws(() => skills.apply(change), /owner must create/);
  await mkdir(join(base, "skill-drafts"));
  for (const dir of [root, base]) {
    const installed = join(dir, ".agents/skills", args.name);
    await mkdir(installed, { recursive: true });
    assert.throws(() => skills.apply(change), /owner installed/);
    await rm(installed, { recursive: true });
  }
  await symlink(root, join(base, "skills", args.name));
  assert.throws(() => skills.apply(change), /Expected a written skill/);
});

test("skill approval binds each judged document and draft to its own execution", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "skill-approval-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const persona = join(root, "personas/writer");
  const skills = join(persona, "skills");
  const drafts = join(persona, "skill-drafts");
  for (const dir of [skills, drafts, join(root, ".state")]) await mkdir(dir, { recursive: true });
  t.mock.method(process, "cwd", () => persona);
  t.mock.property(process, "env", { ...process.env, PERSONAL_AGENT_SESSION_ROOT: root });
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<
    string,
    (event: unknown, ctx: unknown) => Promise<{ block: true; reason: string } | undefined>
  >();
  const reviewed: string[] = [];
  let verdict = '{"outcome":"allow"}';
  gate(
    {
      registerTool(tool: ToolDefinition) {
        tools.set(tool.name, tool);
      },
      getAllTools: () => [...tools.values()],
      on(event: string, handler: never) {
        handlers.set(event, handler);
      },
    } as unknown as ExtensionAPI,
    async (input) => {
      reviewed.push(input);
      return verdict;
    },
  );
  const branch = [user("Create skills")];
  const cards: string[] = [];
  const snapshots = new Map<string, Buffer>();
  let approve = true;
  const ctx = {
    sessionManager: { getBranch: () => branch },
    hasUI: true,
    ui: {
      async confirm(_title: string, summary: string) {
        cards.push(summary);
        const path = summary.split("Read the draft at ")[1];
        if (path) {
          assert.equal(join(drafts, path.split("/").at(-1)!), path);
          snapshots.set(path, await readFile(path));
        }
        return approve;
      },
    },
  };
  const original = {
    name: "fixture",
    description: "A fixture",
    instructions: "private instructions",
  };
  const call = (id: string, args: object, tool = "save_skill") =>
    handlers.get("tool_call")!({ toolName: tool, toolCallId: id, input: args }, ctx);
  const execute = (id: string, args: object, tool = "save_skill") =>
    tools
      .get(tool)!
      .execute(id, args, undefined, undefined, ctx as unknown as ExtensionToolContext);
  assert.equal(await call("first", original), undefined);
  assert.match((await execute("first", original)).content[0].type, /text/);
  assert.equal(cards.length, 0);
  assert.deepEqual(await readdir(drafts), []);
  verdict = deny("Needs owner review");
  const a = { ...original, instructions: "sensitive alpha".repeat(800) };
  const b = { ...original, instructions: "sensitive beta" };
  assert.deepEqual(await Promise.all([call("a", a), call("b", b)]), [undefined, undefined]);
  assert.equal(snapshots.size, 2);
  for (const card of cards) {
    assert.match(card, /Replace skill fixture/);
    assert.match(card, /Needs owner review/);
    assert.doesNotMatch(card, /sensitive|A fixture/);
  }
  const target = join(skills, "fixture/SKILL.md");
  for (const [id, args] of [
    ["b", b],
    ["a", a],
  ] as const) {
    assert.ok(
      reviewed.some((input) => JSON.parse(input).call.arguments.instructions === args.instructions),
    );
    await execute(id, args);
    const expected = [...snapshots.values()].find((bytes) =>
      bytes.toString().includes(args.instructions),
    );
    assert.deepEqual(await readFile(target), expected);
  }
  const capped = { ...original, instructions: "\0".repeat(20000) };
  const reviewCount = reviewed.length;
  assert.equal(await call("over-limit", capped), undefined);
  assert.equal(reviewed.length, reviewCount);
  assert.match(cards.at(-1)!, /input exceeds judge limit/);
  await execute("over-limit", capped);
  const before = await readFile(target);
  assert.equal(await call("swapped", a), undefined);
  await assert.rejects(execute("swapped", b), /No matching skill approval/);
  approve = false;
  assert.match((await call("decline", b))!.reason, /Owner declined/);
  assert.deepEqual(await readdir(drafts), []);
  assert.deepEqual(await readFile(target), before);
  const count = cards.length;
  verdict = '{"outcome":"deny","risk_level":"critical","rationale":"Critical"}';
  assert.match((await call("critical", b))!.reason, /too dangerous/);
  assert.equal(cards.length, count);
  assert.deepEqual(await readdir(drafts), []);
  branch[0] = user(
    '[T3 Code: scheduled task "task" sent this prompt, not the user typing in this chat.]',
  );
  const reviews = reviewed.length;
  for (const tool of ["save_skill", "remove_skill"])
    assert.match((await call("schedule", original, tool))!.reason, /owner conversation/);
  assert.equal(reviewed.length, reviews);
  assert.equal(cards.length, count);
  branch[0] = user("Remove it");
  approve = true;
  verdict = deny("Confirm removal");
  assert.equal(await call("remove", { name: "fixture" }, "remove_skill"), undefined);
  await execute("remove", { name: "fixture" }, "remove_skill");
  assert.deepEqual(await readdir(skills), []);
});

test("only a persona with a device grant activates phone and auto-allows its host open", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gate-device-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".state"));
  const cfg = {
    timezone: "UTC",
    devices: { handset: null },
    personas: { worker: { devices: { handset: { apps: ["com.example.chat"] } } }, guest: null },
  };
  await writeFile(join(root, "agent.yaml"), JSON.stringify(cfg));
  const env = process.env;
  const oldHome = env.HOME;
  env.HOME = root;
  t.after(() => {
    if (oldHome === undefined) delete env.HOME;
    else env.HOME = oldHome;
  });
  t.mock.property(process, "env", {
    ...env,
    PERSONAL_AGENT_SESSION_ROOT: root,
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const base = join(root, ".t3/userdata/device");
  const dir = join(base, "targets/session");
  const entry = join(
    root,
    ".t3/tools/agent-device/test/node_modules/agent-device/bin/agent-device.mjs",
  );
  const config = join(base, "hosts/local.json");
  for (const path of [dir, dirname(entry), dirname(config)]) await mkdir(path, { recursive: true });
  await writeFile(entry, "process.exit(1)");
  await writeFile(config, "{}");
  await writeFile(
    join(dir, "agent-device-launcher.mjs"),
    "const entry = " + JSON.stringify(entry) + ";",
  );
  const result = {
    device: { hostId: "local", platform: "android", id: "serial", name: "handset", booted: true },
    agentDevice: {
      session: "session",
      command: join(dir, "agent-device"),
      targetArgs: [
        "--platform",
        "android",
        "--serial",
        "serial",
        "--config",
        config,
        "--session",
        "session",
      ],
    },
  };
  for (const persona of ["worker", "guest", ""]) {
    const cwd = persona ? join(root, "personas", persona) : root;
    t.mock.method(process, "cwd", () => cwd);
    const handlers = new Map<
      string,
      (event: unknown, ctx: unknown) => Promise<{ block: boolean } | undefined>
    >();
    const registered: ToolDefinition[] = [];
    let active: string[] = [];
    let closeAttempts = 0;
    const poke = t.mock.fn(async () => {});
    const errors = t.mock.method(console, "error", () => {});
    gate(
      {
        registerTool(tool: ToolDefinition) {
          registered.push(tool);
        },
        getActiveTools: () => active,
        setActiveTools(names: string[]) {
          active = names;
        },
        on(
          name: string,
          cb: (event: unknown, ctx: unknown) => Promise<{ block: boolean } | undefined>,
        ) {
          handlers.set(name, cb);
        },
      } as unknown as ExtensionAPI,
      undefined,
      () => "version",
      (grants, workspace, name, judge) => ({
        ...phoneSession(grants, workspace, name, judge, async (_target, args) => {
          if (args[0] === "close" && ++closeAttempts >= 3) return;
          throw new PhoneError("Device command failed. Read the screen or reopen the device.");
        }),
        keepAwake: poke,
      }),
    );
    const ctx = {
      sessionManager: { getBranch: () => [] },
      hasUI: false,
      isIdle: () => false,
    };
    await handlers.get("session_start")!({}, ctx);
    assert.equal(
      registered.some((tool) => tool.name === "phone"),
      persona === "worker",
    );
    assert.equal(active.includes("phone"), persona === "worker");
    const invoke = (tool: string, input: object) =>
      handlers.get("tool_call")!(
        { toolName: "mcp__t3-code__" + tool, toolCallId: "call", input },
        ctx,
      );
    assert.equal(
      (await invoke("device_open", { deviceId: "handset", hostId: "local" }))?.block,
      persona === "worker" ? undefined : true,
    );
    for (const args of [{}, { hostId: "local" }])
      assert.equal(
        (await invoke("device_list", args))?.block,
        persona === "worker" ? undefined : true,
      );
    for (const args of [{ hostId: "remote" }, { extra: true }])
      assert.equal((await invoke("device_list", args))?.block, true);
    for (const tool of ["device_list", "device_screenshot", "device_close"])
      assert.equal((await invoke(tool, { deviceId: "handset" }))?.block, true);
    if (persona === "worker") {
      t.mock.timers.tick(10_000);
      assert.equal(poke.mock.callCount(), 1);
      const phone = registered.find((tool) => tool.name === "phone")!;
      assert.ok(phone.description.endsWith("\n- handset (device id handset): com.example.chat"));
      for (const field of Object.values(
        (phone.parameters as { properties: Record<string, { description: string }> }).properties,
      ))
        assert.ok(field.description);
      const observe = (structuredContent: unknown) =>
        handlers.get("tool_result")!(
          { toolName: "mcp__t3-code__device_open", toolCallId: "call", structuredContent },
          ctx,
        );
      const closed =
        'This device is not open. Call the host\'s `device_open` with deviceId "handset" and repeat this action. If the host does not know that id, its `device_list` shows the one to use. A tool that is in your tool list needs no search.';
      const read = () =>
        handlers.get("tool_call")!(
          { toolName: "phone", toolCallId: "read", input: { device: "handset", action: "read" } },
          ctx,
        );
      assert.match(phone.description, /When your turn ends/);
      assert.match(phone.description, /device_list/);
      const serial = { deviceId: "serial" };
      const list = (value: string, isError = false) =>
        handlers.get("tool_result")!(
          {
            toolName: "mcp__t3-code__device_list",
            toolCallId: "list",
            content: [{ type: "text", text: value }],
            isError,
          },
          ctx,
        );
      const device = result.device;
      const open = { hostId: "local", deviceId: "serial" };
      const foreign = { ...device, name: "other", id: "foreign" };
      const devices = [
        device,
        foreign,
        { ...device, hostId: "remote" },
        { ...device, platform: "ios" },
      ];
      const listed = JSON.stringify({
        devices,
        hosts: ["remote"],
        open: [open, { ...open, deviceId: "foreign" }],
      });
      assert.equal((await invoke("device_open", serial))?.block, true);
      const filteredList = (await list(listed)) as unknown as {
        content: { type: string; text: string }[];
      };
      assert.equal(filteredList.content.length, 1);
      assert.deepEqual(JSON.parse(filteredList.content[0].text), {
        devices: [device],
        open: [open],
      });
      assert.equal((await invoke("device_open", { deviceId: "foreign" }))?.block, true);
      for (const [value, error] of [
        [JSON.stringify({ devices: [{ ...device, booted: false }], open: [] }), false],
        ["invalid private list", false],
        [listed, true],
      ] as const) {
        assert.equal(await invoke("device_open", serial), undefined);
        const filtered = await list(value, error);
        if (error || value.startsWith("invalid")) {
          assert.ok(filtered);
          assert.doesNotMatch(JSON.stringify(filtered), /private|foreign/);
        }
        assert.equal((await invoke("device_open", serial))?.block, true);
        await list(listed);
      }
      assert.equal(await invoke("device_open", serial), undefined);
      await observe({ ...result, device: { ...device, name: "other" } });
      assert.deepEqual(await read(), { block: true, reason: closed });
      assert.equal(await invoke("device_open", serial), undefined);
      await observe(result);
      assert.deepEqual(await read(), {
        block: true,
        reason: "Device command failed. Read the screen or reopen the device.",
      });
      assert.equal(
        (await invoke("device_close", { deviceId: "serial", shutdown: false }))?.block,
        true,
      );
      assert.equal(await invoke("device_open", { deviceId: "handset" }), undefined);
      await observe({});
      assert.deepEqual(await read(), { block: true, reason: closed });
      assert.equal(await invoke("device_open", { deviceId: "handset" }), undefined);
      await observe(result);
      const close = () => invoke("device_close", { deviceId: "serial", shutdown: true });
      assert.equal(await close(), undefined);
      const idleCtx = { ...ctx, isIdle: () => true, hasPendingMessages: () => false };
      await handlers.get("session_start")!({}, idleCtx);
      assert.equal(closeAttempts, 1);
      assert.deepEqual(await read(), { block: true, reason: closed });
      assert.equal((await close())?.block, true);

      await writeFile(join(root, "agent.yaml"), "[");
      await handlers.get("session_start")!({}, idleCtx);
      assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).includes("agent.yaml")));
      assert.equal(active.includes("phone"), false);
      assert.equal((await invoke("device_open", { deviceId: "handset" }))?.block, true);
      t.mock.timers.tick(10_000);
      assert.equal(closeAttempts, 2);
      await handlers.get("session_shutdown")!({}, idleCtx);
      assert.equal(closeAttempts, 3);
      await writeFile(
        join(root, "agent.yaml"),
        JSON.stringify({ ...cfg, devices: { handset: { ask: true } } }),
      );
      await handlers.get("session_start")!({}, ctx);
      const owned = registered.findLast((tool) => tool.name === "phone")!;
      assert.match(owned.description, /turn on wireless debugging/);
      assert.ok(
        owned.description.endsWith(
          "- handset (device id handset, the owner's own phone): com.example.chat",
        ),
      );
      assert.equal((await invoke("device_open", { deviceId: "handset" }))?.block, true);
      assert.equal(
        await handlers.get("tool_call")!(
          {
            toolName: "mcp__t3-code__device_open",
            toolCallId: "call",
            input: { deviceId: "handset" },
          },
          { ...ctx, hasUI: true, ui: { confirm: async () => true } },
        ),
        undefined,
      );
      await observe({ ...result, device: { ...result.device, physical: true } });
      assert.deepEqual(await close(), {
        block: true,
        reason:
          "The owner's own phone is not turned off. The tool lets go of it when your turn ends.",
      });
      await writeFile(join(root, "agent.yaml"), JSON.stringify(cfg));
    }
    await handlers.get("session_shutdown")!({}, ctx);
    assert.equal(closeAttempts, persona === "worker" ? 3 : 0);
    errors.mock.restore();
  }
});

test("calendar reads use the persona's current grants and calendar discovery asks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "calendar-gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "agent.yaml");
  await writeFile(
    config,
    "timezone: UTC\npersonas: {worker: {calendar: {read_without_asking: [primary, listed]}}}",
  );
  const rule = (name: string, args: unknown) => calendarDecision(name, args, root, "worker");
  for (const args of [{}, { calendarId: null }, { calendarId: "listed" }])
    assert.deepEqual(await rule("calendar_list_events", args), ["allow", "Listed calendar"]);
  assert.deepEqual(await rule("calendar_get_event", { calendarId: "listed", eventId: "event" }), [
    "allow",
    "Listed calendar",
  ]);
  for (const [name, args] of [
    ["calendar_other", {}],
    ["calendar_list_events", { extra: true }],
    ["calendar_get_event", {}],
    ["calendar_list_calendars", []],
    ["calendar_list_calendars", null],
    ["calendar_list_events", { pageSize: 251 }],
  ] as const)
    assert.deepEqual(await rule(name, args), ["block", "Invalid calendar arguments"]);
  assert.equal((await calendarDecision("calendar_list_events", {}, root))[0], "block");
  assert.deepEqual(await rule("calendar_list_calendars", {}), [
    "ask",
    "Calendar list",
    "List the calendars in the owner's Google Calendar, including ones other people share with the owner.",
  ]);
  await writeFile(config, "[");
  assert.deepEqual(await rule("calendar_list_events", { calendarId: "listed" }), [
    "ask",
    "Calendar not listed",
    'Read events from the calendar "listed", which is not on this assistant\'s list of calendars it reads without asking.',
  ]);
});
