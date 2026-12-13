import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";
import { PackageName, type personaDevices } from "../tools/lib/workspace.ts";
import { reachPhone } from "./phone-reach.ts";
import { adbReady, adbShell } from "./adb.ts";
import { markPoint, maxPngBytes } from "./png-mark.ts";
import { decide } from "./gate/allowlist.ts";
import { record, type Decider } from "./gate/decider.ts";
import { appRules } from "./judge-input.ts";
import type { judgeSession, Rule } from "./judge.ts";

const keepAwakeCommand = "dumpsys power | grep mWakefulness=Awake >/dev/null && input keyevent 0";
const word = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9][\w.-]*$/));
function serialAddress(id: string) {
  const match = /^([a-zA-Z0-9][a-zA-Z0-9.-]{0,252}):([1-9]\d{0,4})$/.exec(id);
  if (match && Number(match[2]) <= 65535) return match[1];
}
const deviceSerial = v.union([
  word,
  v.pipe(
    v.string(),
    v.check((id) => serialAddress(id) !== undefined),
  ),
]);
const openResult = v.object({
  device: v.object({
    hostId: v.literal("local"),
    platform: v.literal("android"),
    id: deviceSerial,
    name: v.string(),
    booted: v.literal(true),
    physical: v.optional(v.boolean()),
  }),
  agentDevice: v.object({
    command: v.string(),
    session: word,
    targetArgs: v.strictTuple([
      v.literal("--platform"),
      v.literal("android"),
      v.literal("--serial"),
      deviceSerial,
      v.literal("--config"),
      v.string(),
      v.literal("--session"),
      word,
    ]),
  }),
});
const hostArgs = { deviceId: v.string(), hostId: v.optional(v.literal("local")) };
const listArgs = v.strictObject({ hostId: hostArgs.hostId });
const listResult = v.object({
  devices: v.array(
    v.object({
      hostId: v.string(),
      id: v.string(),
      platform: v.string(),
      name: v.string(),
      booted: v.boolean(),
      version: v.optional(v.string()),
      physical: v.optional(v.boolean()),
    }),
  ),
  open: v.array(v.object({ hostId: v.string(), deviceId: v.string() })),
});
const openArgs = v.strictObject(hostArgs);
const closeArgs = v.strictObject({ ...hostArgs, shutdown: v.optional(v.boolean()) });

export async function deviceBinding(raw: unknown, id: string, ask: boolean, home = homedir()) {
  const {
    device,
    agentDevice: { session, targetArgs, command },
  } = parse(openResult, raw, "device result");
  const base = join(home, ".t3/userdata/device");
  const dir = join(base, "targets", session);
  if (
    (device.physical === true) !== ask ||
    (device.id.includes(":") || id.includes(":")
      ? !ask || id !== device.id
      : id !== device.name && id !== device.id) ||
    device.id !== targetArgs[3] ||
    session !== targetArgs[7] ||
    command !== join(dir, "agent-device") ||
    dirname(targetArgs[5]) !== join(base, "hosts") ||
    !/\/[\w-]+\.json$/.test(targetArgs[5])
  )
    throw new PhoneError("Invalid device binding");
  const launcher = join(dir, "agent-device-launcher.mjs");
  if ((await realpath(launcher)) !== launcher || (await realpath(targetArgs[5])) !== targetArgs[5])
    throw new PhoneError("Unexpected device path");
  const source = parse(v.string(), await readFile(launcher, "utf8"), "launcher");
  const match = /^const entry = ("[^"\n]+");$/m.exec(source);
  const entry = parse(v.string(), match && JSON.parse(match[1]), "device entry");
  const prefix = join(home, ".t3/tools/agent-device") + "/";
  if (
    !entry.startsWith(prefix) ||
    !/^[\w.-]+\/node_modules\/agent-device\/bin\/agent-device\.mjs$/.test(
      entry.slice(prefix.length),
    ) ||
    (await realpath(entry)) !== entry
  )
    throw new PhoneError("Unexpected device entry");
  return { entry, targetArgs, serial: device.id, physical: ask };
}
const privateTemp = "/run/phone";
type Target = Awaited<ReturnType<typeof deviceBinding>>;
export class PhoneError extends Error {}
export class DeviceInUse extends PhoneError {
  holder?: string;
  constructor(message: string, holder?: string, options?: ErrorOptions) {
    super(message, options);
    this.holder = holder;
  }
}
const helper = "com.callstack.agentdevice.snapshothelper";
const heldPhone =
  "Another session holds this phone and could not be released. Ask the owner to check which conversation is using it.";
class SessionMissing extends PhoneError {}
async function cli(target: Target, args: string[]): Promise<unknown> {
  try {
    const [cmd, ...rest] = args;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [target.entry, cmd, ...target.targetArgs, "--json", ...rest],
      {
        cwd: privateTemp,
        env: { HOME: privateTemp, TMPDIR: privateTemp, PATH: "/usr/bin:/bin" },
        timeout: 45_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    return parse(
      v.object({ success: v.literal(true), data: v.optional(v.unknown()) }),
      JSON.parse(stdout),
      "device response",
    ).data;
  } catch (error) {
    if (v.is(v.object({ stdout: v.string() }), error)) {
      const failure = v.object({
        error: v.object({ code: v.string(), details: v.optional(v.unknown()) }),
      });
      let decoded: unknown;
      try {
        decoded = JSON.parse(error.stdout);
      } catch {
        /* The CLI can also fail before emitting JSON. */
      }
      if (v.is(failure, decoded)) {
        const {
          error: { code, details },
        } = parse(failure, decoded, "device failure");
        if (code === "DEVICE_IN_USE")
          throw new DeviceInUse(
            "Another session holds this phone, most likely one that ended without releasing it. Turn it off with the host's `device_close`, giving its running id and `shutdown: true`, and open it again. A conversation that was still using it will have to open it again too.",
            v.is(v.object({ session: word }), details) ? details.session : undefined,
            { cause: error },
          );
        if (code === "SESSION_NOT_FOUND")
          throw new SessionMissing("No open device session. Use `open` again.", { cause: error });
      }
    }
    throw new PhoneError("Device command failed. Read the screen or reopen the device.", {
      cause: error,
    });
  }
}
const appSchema = v.object({
  platform: v.literal("android"),
  package: PackageName,
  activity: v.string(),
});
type App = Pick<v.InferOutput<typeof appSchema>, "package" | "activity">;
const ref = v.pipe(v.string(), v.regex(/^@e\d+(?:~s\d+)?$/));
const integer = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const device = v.string();
const gesture = v.picklist(["press", "longpress"]);
const request = v.union([
  v.strictObject({ device, action: v.picklist(["read", "screenshot", "back", "home", "close"]) }),
  v.strictObject({ device, action: v.literal("open"), app: PackageName }),
  v.strictObject({
    device,
    action: v.literal("url"),
    app: PackageName,
    url: v.pipe(v.string(), v.url(), v.regex(/^[a-z][a-z0-9+.-]*:/i)),
  }),
  v.strictObject({ device, action: gesture, ref }),
  v.strictObject({
    device,
    action: v.literal("press"),
    refs: v.pipe(v.array(ref), v.minLength(2), v.maxLength(16)),
  }),
  v.strictObject({ device, action: gesture, x: integer, y: integer }),
  v.strictObject({ device, action: v.literal("type"), text: v.string() }),
  v.strictObject({ device, action: v.literal("fill"), ref, text: v.string() }),
  v.strictObject({
    device,
    action: v.literal("scroll"),
    direction: v.picklist(["up", "down", "left", "right"]),
  }),
  v.strictObject({ device, action: v.literal("wait"), ms: v.pipe(integer, v.maxValue(30_000)) }),
]);
type Request = v.InferOutput<typeof request>;
function actionArgs(a: Request, physical: boolean) {
  switch (a.action) {
    case "open":
      return ["open", a.app, ...(physical ? ["--no-test-ime"] : [])];
    case "url":
      return ["open", a.app, ...(physical ? ["--no-test-ime"] : []), "--", a.url];
    case "press":
    case "longpress":
      if ("refs" in a) return ["press", "--settle", a.refs.join(",")];
      return [a.action, "--settle", ...("ref" in a ? [a.ref] : [String(a.x), String(a.y)])];
    case "fill":
      return ["fill", "--settle", "--", a.ref, a.text];
    case "type":
      return ["type", "--", a.text];
    case "wait":
      return ["wait", String(a.ms)];
    case "scroll":
      return ["scroll", a.direction, "--settle"];
    case "back":
      return ["back", "--settle"];
    default:
      return [a.action];
  }
}
const optionalText = v.optional(v.string());
const snapshot = v.object({
  refsGeneration: v.optional(integer),
  nodes: v.array(
    v.object({
      index: v.optional(integer),
      parentIndex: v.optional(integer),
      bundleId: optionalText,
      contentDescription: optionalText,
      checked: v.optional(v.boolean()),
      selected: v.optional(v.boolean()),
      enabled: v.optional(v.boolean()),
      editable: v.optional(v.boolean()),
      focused: v.optional(v.boolean()),
      hittable: v.optional(v.boolean()),
      visibleToUser: v.optional(v.boolean()),
      ref: optionalText,
      kind: optionalText,
      label: optionalText,
      text: optionalText,
      value: optionalText,
      password: v.optional(v.boolean()),
    }),
  ),
});
function nodeRef(
  raw: string | undefined,
  generation: number | undefined,
  includeGeneration = true,
) {
  const key = raw?.replace(/^@?/, "@");
  if (!key || !v.is(ref, key)) return;
  if (!includeGeneration) return key.split("~")[0];
  return !key.includes("~") && generation !== undefined ? key + "~s" + generation : key;
}
function frame(raw: unknown, pkg: string, includeGeneration = true) {
  if (!v.is(snapshot, raw)) throw new PhoneError("Invalid phone screen.");
  const { nodes, refsGeneration } = parse(snapshot, raw, "phone screen");
  const refs = new Map<string, string>();
  const indexed = new Map(nodes.map((n) => [n.index, n]));
  function* ancestors(n: (typeof nodes)[number]) {
    const seen = new Set([n]);
    while (n.parentIndex !== undefined) {
      const parent = indexed.get(n.parentIndex);
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      yield parent;
      n = parent;
    }
  }
  const visible = nodes.filter((n) => n.bundleId === pkg && n.visibleToUser !== false);
  const hasHittableChild = new Set(
    visible.filter((n) => n.hittable).flatMap((n) => [...ancestors(n)]),
  );
  const shown = new Map<
    (typeof nodes)[number],
    { key?: string; body: string; wordless: boolean; descendants: string }
  >();
  for (const n of visible) {
    const words = n.password
      ? ["Password field"]
      : [
          ...new Set(
            [n.label, n.text, n.value, n.contentDescription].filter((value) => value?.trim()),
          ),
        ];
    if (
      !words.length &&
      !n.editable &&
      n.checked === undefined &&
      !(n.hittable && !hasHittableChild.has(n))
    )
      continue;
    const key = nodeRef(n.ref, refsGeneration, includeGeneration);
    const body = [
      "[" + (n.kind ?? "element") + "]",
      ...words.map((w) => JSON.stringify(w)),
      n.checked !== undefined && (n.checked ? "[checked]" : "[unchecked]"),
      n.selected && "[selected]",
      n.enabled === false && "[disabled]",
      n.editable && "[editable]",
    ]
      .filter(Boolean)
      .join(" ");
    shown.set(n, { key, body, wordless: !words.length, descendants: "" });
  }
  const lines = ["App: " + pkg];
  if (!shown.size)
    lines.push(
      "Nothing of this app is visible. The phone may be locked or something may be covering the app; ask the owner.",
    );
  for (const [node, row] of shown) {
    let depth = 0;
    for (const ancestor of ancestors(node)) {
      const parent = shown.get(ancestor);
      if (!parent) continue;
      depth++;
      if (parent.wordless && parent.descendants.length < 300)
        parent.descendants = (
          parent.descendants +
          (parent.descendants ? "; " : "") +
          row.body
        ).slice(0, 300);
    }
    lines.push("  ".repeat(depth) + [row.key, row.body].filter(Boolean).join(" "));
  }
  for (const { key, body, descendants } of shown.values()) {
    if (!key) continue;
    if (refs.has(key)) throw new PhoneError("Duplicate phone ref");
    refs.set(key, key + " " + body + (descendants ? " > " + descendants : ""));
  }
  return { refs, text: lines.join("\n") };
}
type Grants = ReturnType<typeof personaDevices>;
type Bound = {
  target: Target;
  last: number;
  pending?: Promise<void>;
  released?: boolean;
  detached?: boolean;
  startAttempted?: boolean;
  openedApp?: string;
  screen?: { app: App; refs: Map<string, string> };
};
type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };
const adbNotRunning =
  "The local ADB server is not running. Call the host's `device_list` first to start it, then call `device_open` again. A tool that is in your tool list needs no search.";
const adbStillNotRunning =
  "The local ADB server is still not running. Ask the owner to check Android device tools on the host.";
const mDNSGraceMs = 3000;
const text = (value: string): Content => ({ type: "text", text: value });
const changed = () => new PhoneError("Phone screen changed. Take a new screenshot and try again.");
const screenChanged = () => new PhoneError("Phone screen changed. Read the screen first.");
function same(a: App, b: App) {
  return a.package === b.package && a.activity === b.activity;
}
function listed(app: App, apps: string[]) {
  const activity = app.activity.replace(/^\./, app.package + ".");
  return apps.some((entry) => {
    const [pkg, screen] = entry.split("/");
    return pkg === app.package && (!screen || screen.replace(/^\./, pkg + ".") === activity);
  });
}
export function phoneSession(
  grants: Grants,
  root: string,
  persona: string,
  judge: ReturnType<typeof judgeSession>,
  command = cli,
  bind = deviceBinding,
  temp = privateTemp,
  shell: (serial: string, command: string) => Promise<unknown> = adbShell,
  reach: (address: string, known?: string, grace?: number) => Promise<string | undefined> = (
    address,
    known,
    grace,
  ) => reachPhone(address, known, { grace }),
  ready: () => Promise<boolean> = adbReady,
) {
  async function run(target: Target, args: string[], takeOver = false) {
    try {
      return await command(target, args);
    } catch (error) {
      if (!target.physical || !(error instanceof DeviceInUse)) throw error;
      const targetArgs = [...target.targetArgs] as Target["targetArgs"];
      if (takeOver && error.holder && error.holder !== targetArgs[7]) {
        targetArgs[7] = error.holder;
        try {
          await command({ ...target, targetArgs }, ["close", helper]);
        } catch (cause) {
          if (!(cause instanceof SessionMissing))
            throw new DeviceInUse(heldPhone, error.holder, { cause });
        }
        return run(target, args);
      }
      throw new DeviceInUse(heldPhone, error.holder, { cause: error });
    }
  }
  const devices = new Map<string, Bound>();
  const poking = new Set<string>();
  const shown = new Set<string>();
  const state = async (d: Bound): Promise<App> => {
    const front = await run(d.target, ["appstate"]);
    if (!v.is(appSchema, front))
      throw new PhoneError(
        "The device does not say which app is in front. It may be locked, or the connection to it may be lost. If it stays that way, open it again with the host's `device_open`.",
      );
    return { package: front.package, activity: front.activity };
  };
  async function release(d: Bound, apps: string[]) {
    d.released = true;
    try {
      if (listed(await state(d), apps)) await run(d.target, ["home"]);
      await run(d.target, ["close", helper]);
    } catch (error) {
      if (!(error instanceof SessionMissing)) throw error;
    }
    d.openedApp = undefined;
  }
  async function restoreKeyboard(d: Bound, openedApp: string) {
    try {
      await run(d.target, ["close", helper]);
    } catch (error) {
      if (!(error instanceof SessionMissing))
        throw new PhoneError(
          "The phone's keyboard may still be set to the test keyboard. Tell the owner to check the default keyboard in the phone's settings.",
          { cause: error },
        );
    }
    await run(d.target, ["open", openedApp, "--no-test-ime"]);
  }
  function requireOpenedApp(d: Bound) {
    if (!d.openedApp) throw new PhoneError("Open one of the phone's apps first.");
    return d.openedApp;
  }
  async function enterText(d: Bound, app: App, a: Extract<Request, { text: string }>) {
    const openedApp = requireOpenedApp(d);
    if (a.action === "fill") await run(d.target, ["press", "--settle", a.ref]);
    await run(d.target, ["close", helper]);
    try {
      await run(d.target, ["open", openedApp, "--test-ime"]);
      if (!same(app, await state(d))) throw screenChanged();
      if (a.action === "fill") {
        const { nodes, refsGeneration } = parse(
          snapshot,
          await run(d.target, ["snapshot"]),
          "phone screen",
        );
        const focused = nodes.filter((n) => n.bundleId === app.package && n.editable && n.focused);
        const key = nodeRef(focused[0]?.ref, refsGeneration);
        if (focused.length !== 1 || !key || !same(app, await state(d))) throw screenChanged();
        await run(d.target, actionArgs({ ...a, ref: key }, true));
      } else await run(d.target, actionArgs(a, true));
    } finally {
      await restoreKeyboard(d, openedApp);
    }
  }
  async function screenshot(d: Bound, limit?: number) {
    const dir = await mkdtemp(join(temp, "shot-"));
    try {
      const file = join(dir, "screen.png");
      await run(d.target, ["screenshot", file]);
      if (limit && (await stat(file)).size > limit) throw new PhoneError("Screenshot too large.");
      return await readFile(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const snapshotText = async (d: Bound, app: App) =>
    frame(await run(d.target, ["snapshot"]), app.package, false).text;
  const permits = new Map<string, { args: string; execute: () => Promise<Content[]> }>();
  const opens = new Map<string, { id: string; approved: string[] }>();
  let awaitingAdbWake = false;
  let adbWokenByList = false;
  let adbWokenAt = 0;
  function matchingGrants(id: string, byName = true) {
    const configured = byName ? grants.get(id)?.address : undefined;
    if (configured) return [...grants].filter(([, grant]) => grant.address === configured);
    const address = serialAddress(id);
    return [...grants].filter(
      ([, grant]) => grant.id === id || (address !== undefined && grant.address === address),
    );
  }
  function listedId(id: string, name: string) {
    if (matchingGrants(id, false).length) return id;
    if (!id.includes(":") && !name.includes(":") && matchingGrants(name, false).length) return name;
  }
  const serials = new Map<string, string>();
  function grantedOpen(args: unknown) {
    if (!v.is(openArgs, args)) return;
    return matchingGrants(args.deviceId).length ? args.deviceId : serials.get(args.deviceId);
  }
  function cardGrants(args: unknown) {
    const id = grantedOpen(args);
    return id === undefined ? undefined : matchingGrants(id).map(([name]) => name);
  }
  function observeList(event: ToolResultEvent) {
    serials.clear();
    const waking = awaitingAdbWake;
    if (waking) {
      awaitingAdbWake = false;
      adbWokenByList = true;
    }
    try {
      if (event.isError) throw new PhoneError("Device list failed.");
      const raw = JSON.parse(event.content.find((part) => part.type === "text")?.text ?? "null");
      const list = parse(listResult, raw, "device list");
      const listedNames = new Set<string>();
      const visible = list.devices.filter((entry) => {
        if (entry.hostId !== "local" || entry.platform !== "android") return false;
        const id = listedId(entry.id, entry.name);
        if (!id) return false;
        for (const [name] of matchingGrants(id, false)) listedNames.add(name);
        if (entry.booted) serials.set(entry.id, id);
        return true;
      });
      const open = list.open.filter(
        (entry) => entry.hostId === "local" && visible.some((item) => item.id === entry.deviceId),
      );
      for (const [name, grant] of grants) {
        if (grant.address && !listedNames.has(name))
          visible.push({
            hostId: "local",
            id: name,
            platform: "android",
            name,
            booted: false,
            physical: true,
          });
      }
      if (waking || [...grants].some(([name, grant]) => grant.address && !listedNames.has(name))) {
        adbWokenAt = Date.now();
      }
      return { content: [text(JSON.stringify({ devices: visible, open }))], details: {} };
    } catch {
      return {
        content: [text("Cannot read the granted device list.")],
        details: {},
        isError: true,
      };
    }
  }
  function hostDecision(
    tool: string,
    args: unknown,
    scheduled: boolean | (() => boolean) = false,
  ): Rule | undefined {
    if (tool === "device_list" && grants.size && v.is(listArgs, args))
      return ["allow", "List granted Android devices"];
    if (tool === "device_open") {
      const id = grantedOpen(args);
      if (id) {
        const owned = matchingGrants(id).filter(([, g]) => g.ask);
        if (!owned.length) return ["allow", "Granted Android device"];
        if (typeof scheduled === "function" ? scheduled() : scheduled)
          return [
            "block",
            "This is the owner's own phone. It cannot be opened in a scheduled run.",
          ];
        const apps = [...new Set(owned.flatMap(([, g]) => g.apps))];
        return [
          "ask",
          "Owner's own phone",
          `Open the owner's own phone "${owned[0][0]}". The assistant will be able to use: ${apps.join(", ")}.`,
        ];
      }
    }
    if (tool === "device_close" && v.is(closeArgs, args) && args.shutdown === true) {
      if (
        matchingGrants(serials.get(args.deviceId) ?? args.deviceId).some(([, g]) => g.ask) ||
        [...devices.values()].some((d) => d.target.physical && d.target.serial === args.deviceId)
      )
        return [
          "block",
          "The owner's own phone is not turned off. The tool lets go of it when your turn ends.",
        ];
      if ([...devices.values()].some((d) => !d.detached && d.target.serial === args.deviceId))
        return ["allow", "Bound Android device"];
    }
  }
  async function shutdown(name: string, d: Bound): Promise<void> {
    if (devices.get(name) !== d) return;
    d.released = true;
    if (d.pending) {
      await d.pending;
      return shutdown(name, d);
    }
    const finished = Promise.withResolvers<void>();
    d.pending = finished.promise;
    try {
      if (d.target.physical) {
        const apps = [...devices]
          .filter(([, bound]) => bound === d)
          .flatMap(([alias]) => grants.get(alias)!.apps);
        await release(d, apps);
      } else {
        try {
          await run(d.target, ["close", "--shutdown"]);
        } catch (error) {
          if (!(error instanceof SessionMissing)) throw error;
          await run(d.target, ["shutdown"]);
        }
      }
    } catch (error) {
      if (!d.target.physical && !(error instanceof DeviceInUse)) throw error;
    } finally {
      d.pending = undefined;
      finished.resolve();
    }
    for (const [alias, bound] of devices) if (bound === d) devices.delete(alias);
  }
  return {
    hostDecision,
    async checkReady(args: unknown) {
      if (!v.is(openArgs, args)) return;
      if (!grants.get(args.deviceId)?.address) return;
      if (await ready()) {
        awaitingAdbWake = false;
        adbWokenByList = false;
        return;
      }
      if (adbWokenByList) {
        adbWokenByList = false;
        return adbStillNotRunning;
      }
      awaitingAdbWake = true;
      return adbNotRunning;
    },
    prepareOpen(args: unknown) {
      if (!v.is(openArgs, args)) return;
      const grant = grants.get(args.deviceId);
      if (!grant?.address) return;
      const { address, id } = grant;
      return async () => {
        if (!(await ready())) {
          awaitingAdbWake = true;
          adbWokenByList = false;
          return { block: adbNotRunning };
        }
        const grace = Math.max(0, adbWokenAt + mDNSGraceMs - Date.now());
        const serial = await (grace ? reach(address, id, grace) : reach(address, id));
        if (serial === undefined) {
          if (!(await ready())) {
            awaitingAdbWake = true;
            adbWokenByList = false;
            return { block: adbNotRunning };
          }
          return {
            block:
              "The owner's phone could not be reached. Wireless debugging may be off. Tell the owner, and try again when they say it is on.",
          };
        }
        return { input: { ...args, deviceId: serial } };
      };
    },
    async keepAwake() {
      await Promise.all(
        [...new Set(devices.values())].map(async (d) => {
          const { physical, serial } = d.target;
          if (!physical || d.detached || d.released || poking.has(serial)) return;
          poking.add(serial);
          try {
            await shell(serial, keepAwakeCommand);
          } catch {
            // A disconnected phone can be tried again on the next tick.
          } finally {
            poking.delete(serial);
          }
        }),
      );
    },
    cardGrants,
    // The id the call ran with can belong to more grants than the owner's card showed, and
    // those stay closed.
    opened(call: string, args: unknown, approved = cardGrants(args) ?? []) {
      const id = grantedOpen(args);
      if (id) opens.set(call, { id, approved });
    },
    async observe(event: ToolResultEvent, tool: string) {
      const { id, approved } = opens.get(event.toolCallId) ?? {};
      opens.delete(event.toolCallId);
      if (tool === "device_list") return observeList(event);
      if (event.isError) return;
      if (tool === "device_close" && v.is(closeArgs, event.input)) {
        for (const [name, d] of devices)
          if (d.target.serial === event.input.deviceId) {
            if (event.input.shutdown) devices.delete(name);
            else d.detached = true;
          }
      }
      if (tool !== "device_open" || !id) return;
      const matched = matchingGrants(id, false).filter(([name]) => approved?.includes(name));
      for (const [name] of matched) devices.delete(name);
      try {
        const wrapper = parse(
          v.optional(v.object({ structuredContent: v.optional(v.unknown()) })),
          event.structuredContent,
          "device envelope",
        );
        const raw =
          wrapper?.structuredContent ??
          event.structuredContent ??
          JSON.parse(event.content.find((p) => p.type === "text")?.text ?? "null");
        const ask = matched.some(([, g]) => g.ask);
        const target = await bind(raw, id, ask);
        const bound = { target, last: Date.now() };
        for (const [name, g] of matched) if (g.ask === ask) devices.set(name, bound);
      } catch {
        // An invalid host result grants no device access.
      }
    },
    clear() {
      permits.clear();
      opens.clear();
      awaitingAdbWake = false;
      adbWokenByList = false;
    },
    async cleanup(idle = false) {
      const distinct = new Map([...devices].map(([name, d]) => [d, name]));
      const results = await Promise.allSettled(
        [...distinct].map(async ([d, name]) => {
          if (!idle || (!d.pending && Date.now() - d.last >= 15_000)) await shutdown(name, d);
        }),
      );
      for (const result of results) if (result.status === "rejected") throw result.reason;
    },
    async decide(
      raw: unknown,
      ctx: ExtensionContext,
    ): Promise<{ rule: Rule; approve?: (id: string) => void }> {
      if (!v.is(request, raw)) return { rule: ["block", "Invalid phone action or arguments."] };
      const a = parse(request, raw, "phone action");
      const d = devices.get(a.device),
        grant = grants.get(a.device);
      if (!d || d.detached || !grant)
        return {
          rule: [
            "block",
            `This device is not open. Call the host's \`device_open\` with deviceId "${grant?.address ? a.device : (grant?.id ?? a.device)}" and repeat this action. If the host does not know that id, its \`device_list\` shows the one to use. A tool that is in your tool list needs no search.`,
          ],
        };
      if ("app" in a && !grant.apps.includes(a.app))
        return { rule: ["block", "Choose a listed app."] };
      d.last = Date.now();
      if (d.target.physical && "text" in a) requireOpenedApp(d);
      const free = ["open", "url", "close", "home", "back"].includes(a.action);
      const app = free ? undefined : await state(d);
      const screen = d.screen;
      const { device: name, ...fields } = a;
      const keys = "refs" in a ? a.refs : "ref" in a ? [a.ref] : undefined;
      let judgedFields: object = fields;
      if (keys) {
        const lines: string[] = [];
        for (const key of keys) {
          const line = app && screen && same(app, screen.app) && screen.refs.get(key);
          if (!line) return { rule: ["block", "Read the screen first and use a ref it showed."] };
          lines.push(line);
        }
        judgedFields = "refs" in a ? { ...fields, refs: lines } : { ...fields, ref: lines[0] };
      }
      const call = {
        tool: "phone",
        device: name,
        app: a.action === "url" ? { package: a.app } : app,
        arguments: judgedFields,
      };
      const unlisted = app && !listed(app, grant.apps);
      let rule: Rule;
      let capturedText: string | undefined;
      if (unlisted) rule = ["ask", "Unlisted phone screen", JSON.stringify(call, null, 2)];
      else if (app && "x" in a) {
        capturedText = await snapshotText(d, app);
        if (!same(app, await state(d))) throw changed();
        let marked;
        try {
          marked = markPoint(await screenshot(d, maxPngBytes), a.x, a.y);
        } catch {
          // The owner can decide when the screenshot is unavailable or unsupported.
        }
        if (!same(app, await state(d))) throw changed();
        if (marked) {
          const { width, height, png } = marked;
          rule = await judge.decide(
            { ...call, arguments: { ...fields, screen: { width, height } } },
            ctx,
            app.package,
            { type: "image", mimeType: "image/png", data: png.toString("base64") },
          );
        } else rule = ["ask", "Cannot mark phone screenshot", JSON.stringify(call, null, 2)];
      } else if (a.action === "url") rule = await judge.decide(call, ctx, a.app);
      else if (app && ["press", "longpress", "fill", "type"].includes(a.action))
        rule = await judge.decide(call, ctx, app.package);
      else rule = ["allow", "Granted phone action"];
      async function execute(): Promise<Content[]> {
        if (devices.get(name) !== d || !d || d.detached || !grant || d.pending)
          throw new PhoneError("Device changed or is busy. Retry.");
        const finished = Promise.withResolvers<void>();
        d.pending = finished.promise;
        d.last = Date.now();
        try {
          if (
            capturedText !== undefined &&
            app &&
            (!same(app, await state(d)) ||
              capturedText !== (await snapshotText(d, app)) ||
              !same(app, await state(d)))
          )
            throw changed();
          if (
            (capturedText === undefined && app && !same(app, await state(d))) ||
            (keys && screen !== d.screen)
          )
            throw screenChanged();
          d.screen = undefined;
          if (d.target.physical && a.action === "close") await release(d, grant.apps);
          else if (d.target.physical && app && "text" in a) await enterText(d, app, a);
          else if (d.target.physical && (a.action === "open" || a.action === "url")) {
            const takeOver = !d.startAttempted;
            d.startAttempted = true;
            await run(d.target, actionArgs(a, true), takeOver);
            d.released = false;
            d.openedApp = a.app;
          } else if (a.action !== "read" && a.action !== "screenshot")
            await run(d.target, actionArgs(a, d.target.physical));
          if (a.action === "close") return [text("Closed.")];
          const before = await state(d);
          const visible = (front: App) =>
            listed(front, grant.apps) ||
            (unlisted && app && same(app, front) && ["read", "screenshot"].includes(a.action));
          const hidden = (front: App) => [text("Foreground app: " + front.package)];
          if (!visible(before)) return hidden(before);
          let image: Content | undefined;
          if (a.action === "screenshot") {
            const bytes = await screenshot(d);
            const after = await state(d);
            if (!same(before, after)) return hidden(after);
            image = { type: "image", mimeType: "image/png", data: bytes.toString("base64") };
          }
          const snapshotData = await run(d.target, ["snapshot"]);
          const after = await state(d);
          if (!same(before, after) || !visible(after)) return hidden(after);
          const result = frame(snapshotData, before.package);
          const content: Content[] = [];
          if (a.action === "open" && before.package === a.app && !shown.has(before.package)) {
            for (const instruction of Object.values(appRules(root, persona, before.package)))
              if (instruction) content.push(text(instruction));
            shown.add(before.package);
          }
          d.screen = { app: before, refs: result.refs };
          content.push(text(result.text));
          if (image) content.push(image);
          return content;
        } finally {
          d.pending = undefined;
          finished.resolve();
          d.last = Date.now();
        }
      }
      return { rule, approve: (id) => permits.set(id, { args: JSON.stringify(a), execute }) };
    },
    async execute(id: string, args: unknown) {
      const permit = permits.get(id);
      permits.delete(id);
      if (!permit || permit.args !== JSON.stringify(parse(request, args, "phone action")))
        throw new PhoneError("Missing approval for this phone call.");
      return { content: await permit.execute(), details: {} };
    },
  };
}

export function registerPhone(
  pi: ExtensionAPI,
  grants: Grants,
  execute: ReturnType<typeof phoneSession>["execute"],
) {
  pi.registerTool({
    name: "phone",
    label: "Phone",
    description: [
      "Use an app on a phone the owner set up for you. Open the phone first with the host's `device_open`, giving its device id from the list below. Then start with `open` and one of that phone's apps. Every action answers with the screen as it is afterwards, one element per line; `press`, `longpress` and `fill` take the ref at the start of a line of the latest screen. To press several keys of one pad in a row, such as the digits of an amount, give `press` their refs in order as `refs` instead of `ref`. They are judged once and pressed without reading the screen in between, so a key that leaves the screen can only be the last. `url` hands a link to one of the apps. `read` shows the screen again and `screenshot` adds a picture of it. You see and touch only the listed apps and screens: from anywhere else, use `back` or `home`, or ask the owner. Press at `x` and `y` only for something the screen text does not list; take a `screenshot` first to find it. When your turn ends the tool lets go of the phone, and an emulator also turns off, so open the phone again in a later turn. If the host answers that there is no such device, call the host's `device_list`: an emulator that is already on is listed under another id, and you open that one.",
      ...([...grants.values()].some((g) => g.ask)
        ? [
            "\nA phone marked as the owner's own is the one they carry. It answers only while wireless debugging is on, so when the host does not find it or it does not answer, ask the owner to turn on wireless debugging. Every `device_open` of it asks the owner, and a scheduled run cannot open it. It has to be unlocked. On it `close` leaves the app running and goes to the home screen.",
          ]
        : []),
      ...[...grants].map(
        ([name, grant]) =>
          `- ${name} (device id ${grant.address ? name : grant.id}${grant.ask ? ", the owner's own phone" : ""}): ${grant.apps.join(", ")}`,
      ),
    ].join("\n"),
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["device", "action"],
      properties: {
        device: {
          description: "The phone name from the list",
          type: "string",
          enum: [...grants.keys()],
        },
        action: {
          description: "The action to perform",
          type: "string",
          enum: [
            "open",
            "url",
            "read",
            "screenshot",
            "press",
            "longpress",
            "fill",
            "type",
            "scroll",
            "back",
            "home",
            "wait",
            "close",
          ],
        },
        app: { description: "A listed app's package, for open and url", type: "string" },
        url: { description: "The link to open", type: "string" },
        refs: {
          type: "array",
          items: { type: "string" },
          description: "Two to sixteen refs from the latest screen, pressed in order",
        },
        ref: { description: "An element ref from the latest screen", type: "string" },
        text: { description: "Text to enter", type: "string" },
        direction: {
          description: "The direction to scroll",
          type: "string",
          enum: ["up", "down", "left", "right"],
        },
        ms: { description: "Milliseconds to wait, up to 30000", type: "integer" },
        x: { description: "Horizontal screen coordinate", type: "integer" },
        y: { description: "Vertical screen coordinate", type: "integer" },
      },
    } as ToolDefinition["parameters"],
    execute,
  });
}

type Holder = {
  phone?: ReturnType<typeof phoneSession>;
  approver: Pick<ReturnType<typeof judgeSession>, "scheduled">;
};

export function phoneDecider(session: Holder): Decider {
  return {
    family: "phone",
    claims: ({ name }) => name === "phone",
    async decide({ input, ctx }) {
      const args = record(input);
      const phone = await session.phone?.decide(args, ctx);
      return {
        rule: phone?.rule ?? ["block", "No device grant."],
        audited: true,
        allowed: phone?.approve,
      };
    },
  };
}

const deviceTools = ["device_list", "device_open", "device_close"];

export function deviceDecider(session: Holder): Decider {
  return {
    family: "device",
    claims: ({ hostTool }) => deviceTools.includes(hostTool),
    async decide({ name, hostTool, input, ctx }) {
      const args = record(input);
      const scheduled = () => session.approver.scheduled(ctx);
      // The session gets its phone while it starts, so the phone is looked up each time.
      const rule = () =>
        session.phone?.hostDecision(hostTool, args, scheduled) ?? decide(name, args);
      const grants = () => session.phone?.cardGrants(args);
      const decided = () => JSON.stringify([rule(), grants()]);
      const ruled = rule();
      const approved = grants();
      const settled = JSON.stringify([ruled, approved]);
      if (hostTool === "device_open" && ruled?.[0] === "ask") {
        const block = await session.phone?.checkReady?.(args);
        if (block) return { rule: ["block", block] };
      }
      return {
        rule: ruled,
        // The device list and the bindings can change while a call is reviewed.
        changed: () =>
          decided() === settled
            ? undefined
            : "The devices changed while this call was being reviewed. Send the call again.",
        prepare:
          hostTool === "device_open" && ruled?.[0] === "ask"
            ? session.phone?.prepareOpen(args)
            : undefined,
        allowed:
          hostTool === "device_open"
            ? (id, executed) => session.phone?.opened(id, executed, approved)
            : undefined,
      };
    },
    observe: (result, { hostTool }) => session.phone?.observe(result, hostTool),
  };
}
