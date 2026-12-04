import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { JudgeImageUnsupported, judgeSession } from "./judge.ts";
import { DeviceInUse, deviceBinding, phoneSession } from "./phone.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "phone-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = join(root, ".t3/userdata/device");
  const command = join(base, "targets/session/agent-device");
  const entry = join(
    root,
    ".t3/tools/agent-device/1/node_modules/agent-device/bin/agent-device.mjs",
  );
  const config = join(base, "hosts/default.json");
  const launcher = join(dirname(command), "agent-device-launcher.mjs");
  for (const path of [launcher, config, entry]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
  }
  await writeFile(launcher, "const entry = " + JSON.stringify(entry) + ";\n");
  const targetArgs = [
    "--platform",
    "android",
    "--serial",
    "serial",
    "--config",
    config,
    "--session",
    "session",
  ];
  const result = {
    device: { platform: "android", hostId: "local", booted: true, id: "serial", name: "handset" },
    agentDevice: { command, targetArgs, session: "session" },
  };
  return { root, entry, result, launcher };
}

test("only the expected Android session, paths and exact target flags bind", async (t) => {
  const { root, entry, result, launcher } = await fixture(t);
  assert.equal((await deviceBinding(result, "handset", root)).entry, entry);
  for (const mutate of [
    (r: typeof result) => {
      r.device.platform = "ios";
    },
    (r: typeof result) => {
      r.device.hostId = "other";
    },
    (r: typeof result) => {
      r.device.name = "other";
    },
    (r: typeof result) => {
      r.agentDevice.command = join(root, "agent-device");
    },
    (r: typeof result) => {
      r.agentDevice.targetArgs[5] = join(root, "hosts.json");
    },
    (r: typeof result) => {
      r.agentDevice.targetArgs[3] = "other";
    },
    (r: typeof result) => {
      r.agentDevice.targetArgs[7] = "other";
    },
    (r: typeof result) => {
      r.agentDevice.targetArgs.push("--help");
    },
  ]) {
    const raw = structuredClone(result);
    mutate(raw);
    await assert.rejects(deviceBinding(raw, "handset", root));
  }
  await writeFile(
    launcher,
    'const entry = "/other/node_modules/agent-device/bin/agent-device.mjs";',
  );
  await assert.rejects(deviceBinding(result, "handset", root));
});

test("phone decisions, filtered frames, one-call permissions and shutdown", async (t) => {
  const { root, result } = await fixture(t);
  const pkg = "com.example.chat",
    other = "com.example.other";
  let front = { platform: "android", package: pkg, activity: pkg + ".Chat" };
  const grants = new Map([["work", { id: "handset", apps: [pkg, other + "/.Chat"] }]]);
  for (const dir of ["apps", "personas/worker/apps"]) {
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, pkg + ".md"), dir);
  }
  const judged: string[] = [];
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAIklEQVR4nO3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAA8G4wQAABiwCo9wAAAABJRU5ErkJggg==",
    "base64",
  );
  let pixels = Buffer.from("pixels"),
    label = "Send",
    acceptsImages = true;
  const judge = judgeSession(
    async (input, _ctx, _signal, image) => {
      if (image) {
        assert.equal(image.mimeType, "image/png");
        assert.notEqual(image.data, png.toString("base64"));
        if (!acceptsImages) throw new JudgeImageUnsupported("Judge cannot review images");
      } else assert.equal(JSON.parse(input).call.arguments.screen, undefined);
      judged.push(input);
      return '{"outcome":"allow"}';
    },
    root,
    "worker",
  );
  const calls: string[][] = [];
  let inUse = false;
  let switchOnSnapshot = false;
  const ctx = { sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;
  const session = phoneSession(
    grants,
    root,
    "worker",
    judge,
    async (_target, args) => {
      calls.push(args);
      if (inUse && args[0] === "close") throw new DeviceInUse("Held by another session");
      if (args[0] === "appstate") return front;
      if (args[0] === "screenshot") await writeFile(args[1], pixels);
      if (args[0] === "snapshot") {
        const source = front.package;
        if (switchOnSnapshot) front = { ...front, package: other };
        return {
          refsGeneration: 3,
          nodes: [
            { index: 0, bundleId: source, ref: "e4", kind: "group", hittable: true },
            { index: 1, parentIndex: 0, bundleId: source, ref: "e5", kind: "row", hittable: true },
            { index: 2, parentIndex: 1, bundleId: source, ref: "e6", kind: "group" },
            {
              parentIndex: 2,
              bundleId: source,
              ref: "e1",
              kind: "button",
              label,
              text: "Send",
              value: "Message",
              contentDescription: "Submit",
              checked: false,
              selected: true,
              enabled: false,
            },
            {
              parentIndex: 1,
              bundleId: source,
              ref: "e7",
              kind: "icon",
              hittable: true,
              visibleToUser: false,
            },
            { bundleId: source, ref: "e8", kind: "switch", checked: true },
            { bundleId: source, ref: "e9", kind: "icon", hittable: true },
            { bundleId: source, ref: "e10", kind: "input", editable: true },
            {
              bundleId: source,
              ref: "e2~s3",
              kind: "input",
              password: true,
              contentDescription: "hidden",
              editable: true,
              label: "hidden",
              text: "hidden",
              value: "hidden",
            },
            { bundleId: "com.example.keyboard", ref: "e3", label: "overlay" },
          ],
        };
      }
    },
    (raw, id) => deviceBinding(raw, id, root),
    root,
  );
  const decide = (action: string, fields = {}) =>
    session.decide({ device: "work", action, ...fields }, ctx);
  const execute = async (action: string, fields = {}) => {
    const d = await decide(action, fields);
    assert.notEqual(d.rule[0], "block");
    d.approve!("call");
    return session.execute("call", { device: "work", action, ...fields });
  };
  const open = { deviceId: "handset", hostId: "local" };
  const observe = async () => {
    session.opened("host", open);
    await session.observe(
      {
        toolCallId: "host",
        input: open,
        structuredContent: { structuredContent: result },
      } as unknown as ToolResultEvent,
      "device_open",
    );
  };
  assert.equal((await decide("read")).rule[0], "block");
  assert.equal(session.hostDecision("device_open", open)?.[0], "allow");
  for (const args of [
    { deviceId: "foreign" },
    { ...open, hostId: "remote" },
    { ...open, extra: true },
  ])
    assert.equal(session.hostDecision("device_open", args), undefined);
  assert.equal(session.hostDecision("device_close", { deviceId: "serial" }), undefined);
  await observe();
  for (const args of [{ deviceId: "serial" }, { deviceId: "serial", shutdown: false }])
    assert.equal(session.hostDecision("device_close", args), undefined);
  assert.equal(
    session.hostDecision("device_close", { deviceId: "serial", shutdown: true })?.[0],
    "allow",
  );
  for (const tool of ["device_list", "device_screenshot"])
    assert.equal(session.hostDecision(tool, open), undefined);
  for (const [action, args] of [
    ["install", {}],
    ["open", { app: other + "/.Chat" }],
    ["open", { app: other }],
    ["url", { app: other + "/.Chat", url: "example://chat" }],
    ["url", { url: "example://chat" }],
    ["read", { extra: true }],
    ["press", { ref: "@e1~s3" }],
  ] as const)
    assert.equal((await decide(action, args)).rule[0], "block");
  const flags = { app: pkg };
  const rendered = await execute("open", flags);
  assert.deepEqual(rendered.content.slice(0, 2), [
    { type: "text", text: "apps" },
    { type: "text", text: "personas/worker/apps" },
  ]);
  const button = '[button] "Send" "Message" "Submit" [unchecked] [selected] [disabled]';
  assert.deepEqual(rendered.content[2], {
    type: "text",
    text: [
      "App: " + pkg,
      "@e5~s3 [row]",
      "  @e1~s3 " + button,
      "@e8~s3 [switch] [checked]",
      "@e9~s3 [icon]",
      "@e10~s3 [input] [editable]",
      '@e2~s3 [input] "Password field" [editable]',
    ].join("\n"),
  });
  await decide("press", { ref: "@e5~s3" });
  assert.equal(JSON.parse(judged.at(-1)!).call.arguments.ref, "@e5~s3 [row] > " + button);
  assert.doesNotMatch(JSON.stringify(rendered), /hidden|overlay/);
  assert.equal((await execute("open", flags)).content.length, 1);
  for (const [action, args] of [
    ["press", { ref: "@e1~s3" }],
    ["longpress", { ref: "@e1~s3" }],
    ["fill", { ref: "@e1~s3", text: "--session" }],
    ["type", { text: "--help" }],
  ] as const) {
    const count = judged.length;
    await execute(action, args);
    assert.equal(judged.length, count + 1);
    const input = JSON.parse(judged.at(-1)!);
    assert.deepEqual(input.rules, { app: "apps", persona_app: "personas/worker/apps" });
    assert.deepEqual(input.call, {
      tool: "phone",
      device: "work",
      app: { package: pkg, activity: pkg + ".Chat" },
      arguments: { action, ...args, ...("ref" in args ? { ref: "@e1~s3 " + button } : {}) },
    });
  }
  assert.ok(calls.some((args) => args.join(" ") === "type -- --help"));
  assert.equal((await decide("press", { ref: "@e3~s3" })).rule[0], "block");
  assert.equal((await decide("press", { x: 1, y: 1 })).rule[0], "ask");
  const point = { x: 32, y: 32 };
  pixels = png;
  const press = await execute("press", point);
  assert.ok(press.content.every((part) => part.type === "text"));
  assert.deepEqual(JSON.parse(judged.at(-1)!).call.arguments, {
    action: "press",
    ...point,
    screen: { width: 64, height: 64 },
  });
  acceptsImages = false;
  assert.deepEqual((await decide("longpress", point)).rule.slice(0, 2), [
    "ask",
    "Judge cannot review images",
  ]);
  acceptsImages = true;
  for (const change of ["text", "activity"]) {
    const held = await decide("longpress", point);
    assert.equal(held.rule[0], "allow");
    held.approve!("held");
    const offset = calls.length;
    if (change === "text") label = "Changed";
    else front = { ...front, activity: ".Changed" };
    await assert.rejects(
      session.execute("held", { device: "work", action: "longpress", ...point }),
      /new screenshot/,
    );
    assert.ok(!calls.slice(offset).some((args) => args[0] === "longpress"));
    label = "Send";
    front = { ...front, activity: pkg + ".Chat" };
  }
  const count = judged.length;
  for (const [action, fields] of [
    ["read", {}],
    ["scroll", { direction: "up" }],
    ["back", {}],
    ["home", {}],
    ["wait", { ms: 1 }],
  ] as const)
    await execute(action, fields);
  const image = await execute("screenshot");
  assert.equal(image.content.at(-1)?.type, "image");
  assert.ok(!(await readdir(root)).some((name) => name.startsWith("shot-")));
  assert.equal(judged.length, count);
  switchOnSnapshot = true;
  assert.deepEqual((await execute("read")).content, [
    { type: "text", text: "Foreground app: " + other },
  ]);
  switchOnSnapshot = false;
  const start = calls.length;
  assert.equal((await decide("press", point)).rule[0], "ask");
  assert.deepEqual(calls.slice(start), [["appstate"]]);
  for (const [action, fields] of [
    ["read", {}],
    ["screenshot", {}],
    ["scroll", { direction: "up" }],
    ["type", { text: "hello" }],
    ["wait", { ms: 1 }],
  ] as const)
    assert.equal((await decide(action, fields)).rule[0], "ask");
  for (const action of ["home", "back", "close"])
    assert.equal((await decide(action)).rule[0], "allow");
  assert.equal((await decide("open", flags)).rule[0], "allow");
  const link = { app: pkg, url: "https://example.com/" };
  const offset = calls.length;
  await execute("url", link);
  assert.deepEqual(calls[offset], ["open", pkg, "--", link.url]);
  const input = JSON.parse(judged.at(-1)!);
  assert.deepEqual(input.call, {
    tool: "phone",
    device: "work",
    app: { package: pkg },
    arguments: { action: "url", ...link },
  });
  assert.deepEqual(input.rules, { app: "apps", persona_app: "personas/worker/apps" });
  const held = await decide("read");
  held.approve!("once");
  front = { ...front, package: other, activity: other + ".Private" };
  await assert.rejects(session.execute("once", { device: "work", action: "read" }), /changed/);
  await assert.rejects(session.execute("once", { device: "work", action: "read" }), /approval/);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  assert.equal((await decide("read")).rule[0], "ask");
  t.mock.timers.tick(14_999);
  await session.cleanup(true);
  assert.equal(
    session.hostDecision("device_close", { deviceId: "serial", shutdown: true })?.[0],
    "allow",
  );
  t.mock.timers.tick(1);
  await session.cleanup(true);
  assert.deepEqual(calls.at(-1), ["close", "--shutdown"]);
  assert.equal((await decide("read")).rule[0], "block");
  await observe();
  inUse = true;
  await session.cleanup();
  const attempts = calls.length;
  await session.cleanup();
  assert.equal(calls.length, attempts);
  assert.equal((await decide("read")).rule[0], "block");
});

test("idle and session shutdown wait for every device after a failure", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  for (const idle of [true, false]) {
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const calls: string[] = [];
    const grants = new Map(["first", "second"].map((id) => [id, { id, apps: [] }]));
    const session = phoneSession(
      grants,
      "",
      "worker",
      judgeSession(async () => ""),
      async (target, args) => {
        assert.deepEqual(args, ["close", "--shutdown"]);
        calls.push(target.serial);
        if (target.serial === "first") throw new Error("Shutdown failed");
        started.resolve();
        await release.promise;
      },
      async (_raw, id) => ({
        serial: id,
        entry: "",
        targetArgs: [
          "--platform",
          "android",
          "--serial",
          id,
          "--config",
          "config",
          "--session",
          id,
        ],
      }),
    );
    for (const id of grants.keys()) {
      session.opened(id, { deviceId: id });
      await session.observe(
        { toolCallId: id, structuredContent: {} } as ToolResultEvent,
        "device_open",
      );
    }
    t.mock.timers.tick(15_000);
    let finished = false;
    const cleanup = assert.rejects(session.cleanup(idle), /Shutdown failed/).then(() => {
      finished = true;
    });
    await started.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    release.resolve();
    await cleanup;
    assert.deepEqual(calls, ["first", "second"]);
    assert.equal(
      session.hostDecision("device_close", { deviceId: "second", shutdown: true }),
      undefined,
    );
  }
});
