import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { JudgeImageUnsupported, judgeSession } from "./judge.ts";
import { deviceDecider, DeviceInUse, deviceBinding, phoneSession, PhoneError } from "./phone.ts";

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
  assert.equal((await deviceBinding(result, "handset", false, root)).entry, entry);
  const physical = { ...result, device: { ...result.device, physical: true } };
  assert.equal((await deviceBinding(physical, "handset", true, root)).physical, true);
  await assert.rejects(deviceBinding(physical, "handset", false, root), /Invalid device binding/);
  await assert.rejects(deviceBinding(result, "handset", true, root), /Invalid device binding/);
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
    await assert.rejects(deviceBinding(raw, "handset", false, root));
  }
  await writeFile(
    launcher,
    'const entry = "/other/node_modules/agent-device/bin/agent-device.mjs";',
  );
  await assert.rejects(deviceBinding(result, "handset", false, root));
});

test("an action on a device that is not open names the id to open it with", async (t) => {
  const { root } = await fixture(t);
  const apps = ["com.example.chat"];
  const session = phoneSession(
    new Map([
      ["spare", { id: "spare-avd", ask: false, apps }],
      ["work", { id: "serial", address: "192.0.2.10", ask: true, apps }],
    ]),
    root,
    "worker",
    judgeSession(async () => ""),
  );
  for (const [device, id] of [
    ["spare", "spare-avd"],
    ["work", "work"],
  ]) {
    const { rule } = await session.decide({ device, action: "read" }, {} as ExtensionContext);
    assert.deepEqual(rule, [
      "block",
      `This device is not open. Call the host's \`device_open\` with deviceId "${id}" and repeat this action. If the host does not know that id, its \`device_list\` shows the one to use. A tool that is in your tool list needs no search.`,
    ]);
  }
});

test("address grants bind the approved serial and protect both forms of the owner's phone", async (t) => {
  const { root, result } = await fixture(t);
  const address = "192.0.2.10";
  const grant = { id: "handset", address, ask: true, apps: ["com.example.chat"] };
  const reached: (string | undefined)[][] = [];
  let serial: string | undefined = address + ":65535";
  const session = phoneSession(
    new Map([["work", grant]]),
    root,
    "worker",
    judgeSession(async () => ""),
    undefined,
    (raw, id, ask) => deviceBinding(raw, id, ask, root),
    undefined,
    undefined,
    async (configured, known) => {
      reached.push([configured, known]);
      return serial;
    },
    async () => true,
  );
  const connected = (id: string) => ({
    ...result,
    device: { ...result.device, physical: true, id },
    agentDevice: { ...result.agentDevice, targetArgs: result.agentDevice.targetArgs.with(3, id) },
  });
  const id = address + ":65535";
  const other = "192.0.2.11:65535";
  const devices = [connected(id).device, connected(other).device];
  const open = devices.map(({ hostId, id: deviceId }) => ({ hostId, deviceId }));
  const list = await session.observe(
    {
      content: [{ type: "text", text: JSON.stringify({ devices, open }) }],
    } as ToolResultEvent,
    "device_list",
  );
  const listed = list?.content[0];
  assert.ok(listed?.type === "text");
  assert.deepEqual(JSON.parse(listed.text), { devices: [devices[0]], open: [open[0]] });
  for (const [hostDevices, expected] of [
    [
      [],
      [
        {
          hostId: "local",
          id: "work",
          platform: "android",
          name: "work",
          booted: false,
          physical: true,
        },
      ],
    ],
    [[connected(grant.id).device], [connected(grant.id).device]],
  ]) {
    const filtered = await session.observe(
      {
        content: [{ type: "text", text: JSON.stringify({ devices: hostDevices, open: [] }) }],
      } as ToolResultEvent,
      "device_list",
    );
    const content = filtered?.content[0];
    assert.ok(content?.type === "text");
    assert.deepEqual(JSON.parse(content.text).devices, expected);
  }
  let scheduled = true;
  const decider = deviceDecider({ phone: session, approver: { scheduled: () => scheduled } });
  const claim = (deviceId: string) =>
    decider.decide({
      name: "mcp__t3-code__device_open",
      hostTool: "device_open",
      input: { hostId: "local", deviceId },
      id: "call",
      ctx: {} as ExtensionContext,
    });
  const unattended = await claim("work");
  assert.equal(unattended.rule?.[0], "block");
  assert.equal(unattended.prepare, undefined);
  scheduled = false;
  const direct = await claim(id);
  assert.equal(direct.rule?.[0], "ask");
  assert.equal(direct.prepare, undefined);
  const named = await claim("work");
  assert.equal(named.rule?.[0], "ask");
  assert.equal(reached.length, 0);
  const prepared = await named.prepare?.();
  assert.ok(prepared && "input" in prepared);
  assert.deepEqual(prepared.input, { hostId: "local", deviceId: id });
  assert.deepEqual(reached, [[address, grant.id]]);
  serial = grant.id;
  assert.deepEqual(await (await claim("work")).prepare?.(), {
    input: { hostId: "local", deviceId: grant.id },
  });
  serial = undefined;
  assert.deepEqual(await (await claim("work")).prepare?.(), {
    block:
      "The owner's phone could not be reached. Wireless debugging may be off. Tell the owner, and try again when they say it is on.",
  });
  for (const deviceId of [id, address + ":1", grant.id]) {
    assert.equal(session.hostDecision("device_open", { deviceId })?.[0], "ask");
    assert.equal(session.hostDecision("device_open", { deviceId }, true)?.[0], "block");
    assert.equal(session.hostDecision("device_close", { deviceId, shutdown: true })?.[0], "block");
  }
  const observe = async (returned: string) => {
    named.allowed?.("call", prepared.input);
    await session.observe(
      { toolCallId: "call", structuredContent: connected(returned) } as unknown as ToolResultEvent,
      "device_open",
    );
    return (await session.decide({ device: "work", action: "close" }, {} as ExtensionContext))
      .rule[0];
  };
  assert.equal(await observe(id), "allow");
  assert.equal(await observe(address + ":1"), "block");
  for (const invalid of [
    other,
    ...["0", "01", "65536", "1a", ""].map((invalidPort) => address + ":" + invalidPort),
  ]) {
    assert.equal(session.hostDecision("device_open", { deviceId: invalid }), undefined);
    assert.equal(await observe(invalid), "block");
    await assert.rejects(deviceBinding(connected(invalid), grant.id, true, root));
  }
});

test("a phone opened under its other serial binds only the grants the owner's card showed", async (t) => {
  const { root, result } = await fixture(t);
  const grants = new Map([
    ["work", { id: "serial", address: "192.0.2.10", ask: true, apps: ["com.example.chat"] }],
    ["play", { id: "serial", address: "192.0.2.11", ask: true, apps: ["com.example.game"] }],
  ]);
  const session = phoneSession(
    grants,
    root,
    "worker",
    judgeSession(async () => ""),
    undefined,
    (raw, id, ask) => deviceBinding(raw, id, ask, root),
    undefined,
    undefined,
    async () => "serial",
    async () => true,
  );
  const claim = await deviceDecider({
    phone: session,
    approver: { scheduled: () => false },
  }).decide({
    name: "mcp__t3-code__device_open",
    id: "call",
    hostTool: "device_open",
    input: { deviceId: "work" },
    ctx: {} as ExtensionContext,
  });
  assert.equal(claim.rule?.[0], "ask");
  assert.match(claim.rule?.[2] ?? "", /com\.example\.chat\.$/);
  const prepared = await claim.prepare?.();
  assert.deepEqual(prepared, { input: { deviceId: "serial" } });
  claim.allowed?.("call", { deviceId: "serial" });
  await session.observe(
    {
      toolCallId: "call",
      structuredContent: {
        ...result,
        device: { ...result.device, physical: true, id: "serial" },
        agentDevice: {
          ...result.agentDevice,
          targetArgs: result.agentDevice.targetArgs.with(3, "serial"),
        },
      },
    } as unknown as ToolResultEvent,
    "device_open",
  );
  const rule = async (device: string) =>
    (await session.decide({ device, action: "close" }, {} as ExtensionContext)).rule[0];
  assert.equal(await rule("work"), "allow");
  assert.equal(await rule("play"), "block");
});

test("a phone with no configured serial is looked for at its address only", async (t) => {
  const { root } = await fixture(t);
  const known: unknown[] = [];
  const session = phoneSession(
    new Map([
      ["work", { id: undefined, address: "192.0.2.10", ask: true, apps: ["com.example.chat"] }],
    ]),
    root,
    "worker",
    judgeSession(async () => ""),
    undefined,
    undefined,
    undefined,
    undefined,
    async (...asked) => {
      known.push(asked);
      return "192.0.2.10:40000";
    },
    async () => true,
  );
  assert.deepEqual(await session.prepareOpen({ deviceId: "work" })?.(), {
    input: { deviceId: "192.0.2.10:40000" },
  });
  assert.deepEqual(known, [["192.0.2.10", undefined]]);
});

test("an open is settled on the grants it stood for when it was decided", async (t) => {
  const { root, result } = await fixture(t);
  const address = "192.0.2.10";
  const apps = ["com.example.chat"];
  const session = phoneSession(
    new Map([
      ["work", { id: "handset", address, ask: true, apps }],
      ["spare", { id: "work", address, ask: true, apps }],
    ]),
    root,
    "worker",
    judgeSession(async () => ""),
    undefined,
    (raw, id, ask) => deviceBinding(raw, id, ask, root),
  );
  const device = (name: string) => ({ ...result.device, physical: true, id: "serial", name });
  const list = (name: string) =>
    session.observe(
      {
        content: [{ type: "text", text: JSON.stringify({ devices: [device(name)], open: [] }) }],
      } as ToolResultEvent,
      "device_list",
    );
  await list("handset");
  const claim = await deviceDecider({
    phone: session,
    approver: { scheduled: () => false },
  }).decide({
    name: "mcp__t3-code__device_open",
    id: "call",
    hostTool: "device_open",
    input: { deviceId: "serial" },
    ctx: {} as ExtensionContext,
  });
  assert.equal(claim.rule?.[0], "ask");
  assert.equal(claim.changed?.(), undefined);
  await list("work");
  assert.match(claim.changed?.() ?? "", /devices changed/);
  claim.allowed?.("call", { deviceId: "serial" });
  await session.observe(
    {
      toolCallId: "call",
      structuredContent: {
        ...result,
        device: device("work"),
        agentDevice: {
          ...result.agentDevice,
          targetArgs: result.agentDevice.targetArgs.with(3, "serial"),
        },
      },
    } as unknown as ToolResultEvent,
    "device_open",
  );
  const rule = async (name: string) =>
    (await session.decide({ device: name, action: "close" }, {} as ExtensionContext)).rule[0];
  assert.equal(await rule("spare"), "block");
});

test("opening an address-backed phone requires a running ADB server and wakes it via device_list", async (t) => {
  const { root } = await fixture(t);
  const address = "192.0.2.10";
  const grant = { id: "serial", address, ask: true, apps: ["com.example.chat"] };
  let serverUp = false;
  let scheduled = true;
  const reached: { address: string; known?: string; grace?: number }[] = [];
  const session = phoneSession(
    new Map([["work", grant]]),
    root,
    "worker",
    judgeSession(async () => ""),
    undefined,
    (raw, id, ask) => deviceBinding(raw, id, ask, root),
    undefined,
    undefined,
    async (configured, known, grace) => {
      reached.push({ address: configured, known, grace });
      return known;
    },
    async () => serverUp,
  );
  const decider = deviceDecider({ phone: session, approver: { scheduled: () => scheduled } });
  const open = () =>
    decider.decide({
      name: "mcp__t3-code__device_open",
      hostTool: "device_open",
      input: { deviceId: "work" },
      id: "call",
      ctx: {} as ExtensionContext,
    });
  const listResult = (isError = false) =>
    session.observe(
      {
        content: [{ type: "text", text: JSON.stringify({ devices: [], open: [] }) }],
        isError,
      } as ToolResultEvent,
      "device_list",
    );

  // Scheduled runs stay blocked on the schedule rule even when ADB is down.
  const unattended = await open();
  assert.equal(unattended.rule?.[0], "block");
  assert.match(unattended.rule?.[1] ?? "", /scheduled run/);

  scheduled = false;
  // First open while ADB is down blocks before asking the owner and points to device_list.
  const first = await open();
  assert.equal(first.rule?.[0], "block");
  assert.match(first.rule?.[1] ?? "", /ADB server is not running.*device_list/);
  assert.equal(reached.length, 0);

  // If device_list ran (even with an error) yet ADB is still down, stop asking to call device_list in a loop.
  await listResult(true);
  const stillDown = await open();
  assert.equal(stillDown.rule?.[0], "block");
  assert.match(stillDown.rule?.[1] ?? "", /still not running/);

  // A fresh attempt asks for device_list again, and once ADB is up it asks and passes grace.
  const retry = await open();
  assert.equal(retry.rule?.[0], "block");
  assert.match(retry.rule?.[1] ?? "", /device_list/);
  await listResult();
  serverUp = true;
  const ready = await open();
  assert.equal(ready.rule?.[0], "ask");
  const prepared = await ready.prepare?.();
  assert.deepEqual(prepared, { input: { deviceId: "serial" } });
  assert.equal(reached.length, 1);
  assert.equal(reached[0].address, address);
  assert.equal(reached[0].known, "serial");
  assert.ok((reached[0].grace ?? 0) > 0);

  // If ADB goes down after approval before prepare runs, report ADB down instead of wireless debugging.
  const approved = await open();
  assert.equal(approved.rule?.[0], "ask");
  serverUp = false;
  const died = await approved.prepare?.();
  assert.ok(died && "block" in died);
  assert.match(died.block, /ADB server is not running/);
});

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAIklEQVR4nO3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAA8G4wQAABiwCo9wAAAABJRU5ErkJggg==",
  "base64",
);

test("phone decisions, filtered frames, one-call permissions and shutdown", async (t) => {
  const { root, result } = await fixture(t);
  const pkg = "com.example.chat",
    other = "com.example.other";
  let front = { platform: "android", package: pkg, activity: pkg + ".Chat" };
  const grants = new Map([["work", { id: "handset", ask: false, apps: [pkg, other + "/.Chat"] }]]);
  for (const dir of ["apps", "personas/worker/apps"]) {
    await mkdir(join(root, dir), { recursive: true });
    await writeFile(join(root, dir, pkg + ".md"), dir);
  }
  const judged: string[] = [];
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
    (raw, id, ask) => deviceBinding(raw, id, ask, root),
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
  const refs = ["@e9~s3", "@e1~s3", "@e9~s3"];
  for (const invalid of [[], refs.slice(0, 1), Array(17).fill(refs[0])])
    assert.equal((await decide("press", { refs: invalid })).rule[0], "block");
  assert.equal((await decide("longpress", { refs })).rule[0], "block");
  assert.deepEqual((await decide("press", { refs: [refs[0], "@e999"] })).rule, [
    "block",
    "Read the screen first and use a ref it showed.",
  ]);
  assert.equal((await decide("press", { refs: Array(16).fill(refs[0]) })).rule[0], "allow");
  const beforeBatch = judged.length;
  await execute("press", { refs });
  assert.equal(judged.length, beforeBatch + 1);
  assert.deepEqual(JSON.parse(judged.at(-1)!).call.arguments, {
    action: "press",
    refs: ["@e9~s3 [icon]", "@e1~s3 " + button, "@e9~s3 [icon]"],
  });
  assert.deepEqual(
    calls.find((args) => args[0] === "press"),
    ["press", "--settle", refs.join(",")],
  );
  const batch = await decide("press", { refs });
  batch.approve!("batch");
  await execute("read");
  await assert.rejects(
    session.execute("batch", { device: "work", action: "press", refs }),
    /screen changed/,
  );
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
  const shown = front;
  front = { platform: "android" } as typeof front;
  await assert.rejects(
    decide("read"),
    (error) => error instanceof PhoneError && /which app is in front/.test(error.message),
  );
  front = shown;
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
    const grants = new Map(["first", "second"].map((id) => [id, { id, apps: [], ask: false }]));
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
        physical: false,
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

test("owner's phone approvals, session handoff, keyboard restoration and release", async (t) => {
  const { root, result } = await fixture(t);
  const pkg = "com.example.editor";
  const launcher = "com.example.launcher";
  const helper = "com.callstack.agentdevice.snapshothelper";
  const close = ["close", helper];
  const realKeyboard = ["open", launcher, "--no-test-ime"];
  const testKeyboard = ["open", launcher, "--test-ime"];
  let front = { platform: "android", package: pkg, activity: ".Editor" };
  let testIme = false,
    empty = false,
    warn = false,
    ambiguous = false,
    switchScreen = false;
  let holder: string | undefined;
  let refuse = false;
  let openError: Error | undefined;
  let unreachable = false;
  let judged = 0;
  const calls: string[][] = [];
  const session = phoneSession(
    new Map([["work", { id: "handset", ask: true, apps: [pkg, launcher] }]]),
    root,
    "worker",
    judgeSession(
      async () => {
        judged++;
        return '{"outcome":"allow"}';
      },
      root,
      "worker",
    ),
    async (target, args) => {
      calls.push([target.targetArgs[7], ...args]);
      if (unreachable) throw new Error("Disconnected");
      if (args[0] === "appstate") return front;
      if (holder) {
        if (target.targetArgs[7] !== holder) throw new DeviceInUse("busy", holder);
        assert.deepEqual(args, close);
        if (refuse) throw new Error("busy");
        holder = undefined;
        return;
      }
      if (args[0] === "screenshot") await writeFile(args[1], png);
      if (args[0] === "close") {
        if (testIme && warn) throw new Error("close failed");
        testIme = false;
      }
      if (args[0] === "open") {
        if (openError) throw openError;
        testIme = args.includes("--test-ime");
        if (testIme && switchScreen) front = { ...front, activity: ".Other" };
      }
      if (args[0] === "snapshot") {
        const node = { bundleId: pkg, editable: true, focused: true, ref: testIme ? "e8" : "e3" };
        return {
          refsGeneration: testIme ? 4 : 1,
          nodes: empty ? [] : ambiguous && testIme ? [node, { ...node, ref: "e9" }] : [node],
        };
      }
    },
    (raw, id, ask) => deviceBinding(raw, id, ask, root),
    root,
  );
  const ctx = { sessionManager: { getBranch: () => [] } } as unknown as ExtensionContext;
  const args = { deviceId: "handset" };
  const observe = async () => {
    session.opened("host", args);
    await session.observe(
      {
        toolCallId: "host",
        structuredContent: { ...result, device: { ...result.device, physical: true } },
      } as unknown as ToolResultEvent,
      "device_open",
    );
  };
  const decide = (action: string, fields = {}) =>
    session.decide({ device: "work", action, ...fields }, ctx);
  const execute = async (action: string, fields = {}) => {
    const decision = await decide(action, fields);
    assert.notEqual(decision.rule[0], "block");
    decision.approve!("call");
    return session.execute("call", { device: "work", action, ...fields });
  };
  const actions = () =>
    calls
      .splice(0)
      .map(([, ...command]) => command)
      .filter(([cmd]) => !["appstate", "snapshot"].includes(cmd));
  assert.deepEqual(session.hostDecision("device_open", args, false), [
    "ask",
    "Owner's own phone",
    `Open the owner's own phone "work". The assistant will be able to use: ${pkg}, ${launcher}.`,
  ]);
  assert.deepEqual(session.hostDecision("device_open", args, true), [
    "block",
    "This is the owner's own phone. It cannot be opened in a scheduled run.",
  ]);
  assert.equal(session.hostDecision("device_close", { ...args, shutdown: true })?.[0], "block");
  await observe();
  for (const deviceId of ["handset", "serial"])
    assert.equal(session.hostDecision("device_close", { deviceId, shutdown: true })?.[0], "block");
  for (const action of ["type", "fill"]) {
    const fields = action === "fill" ? { ref: "@e3~s1" } : {};
    await assert.rejects(
      execute(action, { ...fields, text: "" }),
      /Open one of the phone's apps first/,
    );
  }
  assert.deepEqual(calls, []);
  await execute("open", { app: pkg });
  await execute("url", { app: launcher, url: "example://editor" });
  assert.deepEqual(actions(), [
    ["open", pkg, "--no-test-ime"],
    [...realKeyboard, "--", "example://editor"],
  ]);
  for (const action of ["screenshot", "press", "longpress"]) {
    const fields = action === "screenshot" ? {} : { x: 1, y: 2 };
    const count = judged;
    const decision = await decide(action, fields);
    assert.equal(decision.rule[0], "allow");
    assert.equal(judged, count + Number(action !== "screenshot"));
    if (action !== "screenshot") {
      decision.approve!("held");
      empty = true;
      await assert.rejects(
        session.execute("held", { device: "work", action, ...fields }),
        /screen changed/,
      );
      empty = false;
    }
    assert.deepEqual(
      actions().map(([cmd]) => cmd),
      action === "screenshot" ? [] : ["screenshot"],
    );
    front = { ...front, package: "com.example.other" };
    assert.deepEqual((await decide(action, fields)).rule.slice(0, 2), [
      "ask",
      "Unlisted phone screen",
    ]);
    front = { ...front, package: pkg };
  }
  const ref = "@e3~s1";
  for (const action of ["fill", "type"]) {
    const fields = action === "fill" ? { ref } : {};
    for (const text of [" ~", "", "文"]) {
      await execute(action, { ...fields, text });
      assert.deepEqual(actions(), [
        ...(action === "fill" ? [["press", "--settle", ref]] : []),
        close,
        testKeyboard,
        action === "fill" ? ["fill", "--settle", "--", "@e8~s4", text] : ["type", "--", text],
        close,
        realKeyboard,
      ]);
    }
  }
  ambiguous = true;
  await assert.rejects(execute("fill", { ref, text: "文" }), /Phone screen changed/);
  assert.deepEqual(actions(), [
    ["press", "--settle", ref],
    close,
    testKeyboard,
    close,
    realKeyboard,
  ]);
  switchScreen = true;
  await assert.rejects(execute("type", { text: "文" }), /Phone screen changed/);
  assert.deepEqual(actions(), [close, testKeyboard, close, realKeyboard]);
  switchScreen = false;
  warn = true;
  await assert.rejects(execute("type", { text: "文" }), /keyboard may still be set/);
  assert.deepEqual(actions(), [close, testKeyboard, ["type", "--", "文"], close]);
  warn = false;
  holder = "other-session";
  await assert.rejects(execute("open", { app: launcher }), /Another session holds this phone/);
  assert.deepEqual(actions(), [realKeyboard]);
  await observe();
  await assert.rejects(execute("type", { text: "" }), /Open one of the phone's apps first/);
  const url = "example://editor";
  const urlCommand = [...realKeyboard, "--", url];
  await execute("url", { app: launcher, url });
  assert.deepEqual(calls.slice(0, 3), [
    ["session", ...urlCommand],
    ["other-session", ...close],
    ["session", ...urlCommand],
  ]);
  actions();
  holder = "other-session";
  await observe();
  refuse = true;
  await assert.rejects(
    execute("open", { app: launcher }),
    /Another session holds this phone and could not be released/,
  );
  assert.deepEqual(actions(), [realKeyboard, close]);
  refuse = false;
  for (openError of [new Error("Launch failed"), new DeviceInUse("busy again", "new-holder")]) {
    await observe();
    holder = "other-session";
    await assert.rejects(
      execute("open", { app: launcher }),
      openError instanceof DeviceInUse
        ? /Another session holds this phone/
        : (error) => error === openError,
    );
    assert.deepEqual(actions(), [realKeyboard, close, realKeyboard]);
  }
  openError = undefined;
  await execute("open", { app: launcher });
  assert.deepEqual(actions(), [realKeyboard]);
  empty = true;
  assert.deepEqual((await execute("read")).content, [
    {
      type: "text",
      text:
        "App: " +
        pkg +
        "\nNothing of this app is visible. The phone may be locked or something may be covering the app; ask the owner.",
    },
  ]);
  assert.deepEqual((await execute("close")).content, [{ type: "text", text: "Closed." }]);
  assert.deepEqual(actions(), [["home"], close]);
  await assert.rejects(execute("type", { text: "" }), /Open one of the phone's apps first/);
  front = { ...front, package: "com.example.other" };
  await session.cleanup();
  assert.deepEqual(actions(), [close]);
  assert.equal((await decide("read")).rule[0], "block");
  await observe();
  unreachable = true;
  await session.cleanup();
  unreachable = false;
  assert.deepEqual(calls.splice(0), [["session", "appstate"]]);
  await session.cleanup();
  assert.deepEqual(calls, []);
  assert.equal((await decide("read")).rule[0], "block");
});

test("keep-awake follows physical bindings, skips releases and coalesces ticks", async () => {
  const grants = new Map(
    ["phone", "alias", "emulator"].map((name) => [
      name,
      { id: name === "alias" ? "phone" : name, apps: [], ask: name !== "emulator" },
    ]),
  );
  const pokes: string[][] = [];
  const poke = Promise.withResolvers<void>();
  const releasing = Promise.withResolvers<void>();
  const session = phoneSession(
    grants,
    "",
    "worker",
    judgeSession(async () => ""),
    async () => releasing.promise,
    async (_raw, id, physical) => ({
      physical,
      serial: id,
      entry: "",
      targetArgs: ["--platform", "android", "--serial", id, "--config", "config", "--session", id],
    }),
    undefined,
    async (serial, command) => {
      pokes.push([serial, command]);
      await poke.promise;
    },
  );
  async function bind(id: string) {
    session.opened(id, { deviceId: id });
    await session.observe(
      { toolCallId: id, structuredContent: {} } as ToolResultEvent,
      "device_open",
    );
  }
  await bind("emulator");
  await session.keepAwake();
  assert.deepEqual(pokes, []);
  await bind("phone");
  const first = session.keepAwake();
  await session.keepAwake();
  assert.deepEqual(pokes, [
    ["phone", "dumpsys power | grep mWakefulness=Awake >/dev/null && input keyevent 0"],
  ]);
  poke.reject(new Error("Disconnected"));
  await first;
  await session.keepAwake();
  assert.equal(pokes.length, 2);
  await session.observe(
    { input: { deviceId: "phone" } } as unknown as ToolResultEvent,
    "device_close",
  );
  await session.keepAwake();
  assert.equal(pokes.length, 2);
  await bind("phone");
  const closing = session.cleanup();
  await session.keepAwake();
  releasing.resolve();
  await closing;
  await session.keepAwake();
  assert.equal(pokes.length, 2);
});
