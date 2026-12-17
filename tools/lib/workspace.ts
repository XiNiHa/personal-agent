import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { readFile, readdir, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import * as v from "valibot";
import { YAML } from "zx";
import { parse } from "./parse.ts";
import { reminders } from "./scheduler.ts";
import type { Routine, Schedule, State } from "./scheduler.ts";

export async function optionalFile(path: string, flag?: number) {
  try {
    return await readFile(path, { encoding: "utf8", flag });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}
export async function workspacePath(option?: string) {
  const explicit = option ?? process.env.PERSONAL_AGENT_WORKSPACE;
  if (explicit) return resolve(explicit);
  const root = await nearestWorkspace(process.cwd());
  if (!root) throw new Error("Cannot find workspace with agent.yaml");
  return root;
}
export async function nearestWorkspace(dir: string) {
  while (true) {
    try {
      await readFile(join(dir, "agent.yaml"));
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (dir === dirname(dir)) return undefined;
    dir = dirname(dir);
  }
}
const units = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const Duration = v.pipe(
  v.string(),
  v.regex(/^\d+[mhd]$/),
  v.transform((text) => Number(text.slice(0, -1)) * units[text.at(-1) as keyof typeof units]),
  v.safeInteger(),
);
const Time = v.pipe(v.string(), v.regex(/^([01]\d|2[0-3]):[0-5]\d$/));
const Day = v.pipe(v.string(), v.regex(/^\d{4}-\d\d-\d\d$/));
export const PersonaName = v.pipe(
  v.string(),
  v.regex(/^[a-z0-9][a-z0-9-]*$/, "Invalid persona name"),
  v.check((name) => name !== "shared", "Invalid persona name"),
);
const DeviceName = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/));
export const PackageName = v.pipe(
  v.string(),
  v.regex(/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/),
);
const AppEntry = v.pipe(
  v.string(),
  v.check((entry) => {
    const [pkg, activity, ...rest] = entry.split("/");
    return (
      v.is(PackageName, pkg) &&
      !rest.length &&
      (activity === undefined || /^\.?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(activity))
    );
  }),
);
export const KisAccount = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9-]*$/));
const PersonaConfig = v.nullable(
  v.looseObject({
    project: v.optional(
      v.pipe(
        v.string(),
        v.minLength(1),
        v.check((id) => !/[^a-zA-Z0-9:_.-]/.test(id)),
      ),
    ),
    devices: v.optional(v.record(DeviceName, v.strictObject({ apps: v.array(AppEntry) }))),
    kis: v.optional(v.strictObject({ accounts: v.array(KisAccount) })),
    fastmail: v.optional(v.boolean()),
    calendar: v.optional(v.object({ read_without_asking: v.optional(v.array(v.string())) })),
  }),
);
const modelSpec = v.pipe(v.string(), v.regex(/^[^/\s]+\/[^\s/]+(?:\/[^\s/]+)*$/));
const positiveInteger = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const ImageConfig = v.strictObject({
  models: v.pipe(v.array(modelSpec), v.minLength(1)),
  per_run: v.optional(positiveInteger, 4),
});
export type ImageConfig = v.InferOutput<typeof ImageConfig>;
const wholeLimit = v.optional(v.pipe(v.number(), v.integer(), v.minValue(1)));
const Budget = v.strictObject({
  minutes: wholeLimit,
  calls: wholeLimit,
  cost: v.optional(v.pipe(v.number(), v.finite(), v.gtValue(0))),
  delegations: wholeLimit,
});
export type Budget = v.InferOutput<typeof Budget>;

export const Config = v.pipe(
  v.object({
    devices: v.optional(
      v.record(
        DeviceName,
        v.nullable(
          v.pipe(
            v.strictObject({
              id: v.optional(DeviceName),
              address: v.optional(v.pipe(v.string(), v.ipv4())),
              ask: v.optional(v.boolean()),
            }),
            v.check(
              (device) => !device.address || device.ask === true,
              "A device address requires ask: true",
            ),
          ),
        ),
      ),
    ),
    calendar: v.optional(
      v.pipe(
        v.unknown(),
        v.check((value) => !Array.isArray(value)),
        v.strictObject({ backend: v.optional(v.picklist(["mcp", "api"])) }),
      ),
    ),
    timezone: v.string(),
    personas: v.optional(
      v.nullable(
        v.pipe(
          v.custom<Record<string, unknown>>(
            (value) =>
              typeof value === "object" &&
              value !== null &&
              !Array.isArray(value) &&
              Object.keys(value).every((name) => v.is(PersonaName, name)),
            "Invalid persona map or persona name",
          ),
          v.guard(
            (value): value is Record<string, v.InferOutput<typeof PersonaConfig>> =>
              Object.values(value).every((entry) => v.is(PersonaConfig, entry)),
            "Invalid persona configuration",
          ),
        ),
      ),
    ),
    gate: v.optional(
      v.object({
        budget: v.optional(Budget),
        model: v.optional(modelSpec),
      }),
    ),
    image: v.optional(ImageConfig),
    language: v.optional(v.string()),
    secrets: v.optional(v.object({ recipients: v.optional(v.array(v.string())) })),
  }),
  v.check(
    (config) =>
      Object.values(config.personas ?? {}).every((persona) =>
        Object.keys(persona?.devices ?? {}).every((key) =>
          Object.hasOwn(config.devices ?? {}, key),
        ),
      ),
    "Persona references an undefined device",
  ),
);
type WorkspaceConfig = v.InferOutput<typeof Config>;
export function calendarBackend(config: WorkspaceConfig) {
  return config.calendar?.backend ?? "mcp";
}
export function otherProjects(config: WorkspaceConfig, persona: string) {
  const projects = new Map<string, string>();
  for (const [name, entry] of Object.entries(config.personas ?? {}))
    if (name !== persona && entry?.project && entry.project !== config.personas?.[persona]?.project)
      projects.set(name, entry.project);
  return projects;
}
export function personaDevices(config: WorkspaceConfig, persona: string) {
  return new Map(
    Object.entries(config.personas?.[persona]?.devices ?? {}).map(([name, grant]) => {
      const device = config.devices?.[name];
      return [
        name,
        {
          ...device,
          // A device reached by its address has a serial only if the owner gave one.
          id: device?.address ? device.id : (device?.id ?? name),
          apps: grant.apps,
          ask: device?.ask === true,
        },
      ];
    }),
  );
}
const Frontmatter = v.pipe(
  v.object({
    schedule: v.optional(Time),
    every: v.optional(Duration),
    days: v.optional(v.array(v.picklist(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]))),
    valid_for: v.optional(Duration),
  }),
  v.check(
    (data) => (data.schedule === undefined) !== (data.every === undefined),
    "Expected exactly one of schedule and every",
  ),
  v.check(
    (data) => data.every === undefined || (data.days === undefined && data.valid_for === undefined),
    "days and valid_for apply only to schedule routines",
  ),
);
const Adjustments = v.array(
  v.pipe(
    v.object({
      from: Day,
      until: Day,
      persona: v.optional(v.string()),
      routine: v.optional(v.string()),
      time: v.optional(Time),
      skip: v.optional(v.literal(true)),
    }),
    v.check(
      (entry) => (entry.time === undefined) !== (entry.skip === undefined),
      "Expected exactly one of time and skip",
    ),
  ),
);
const Progress = v.object({ occurrence: v.string(), at: v.number() });
const StateFile = v.record(
  v.string(),
  v.object({
    completed: v.optional(Progress),
    attempt: v.optional(v.object({ ...Progress.entries, count: v.number() })),
  }),
);

function routine(id: string, markdown: string): Routine {
  const match = /^---\r?\n([\s\S]*?)^---\s*$/m.exec(markdown);
  if (!match || match.index !== 0) throw new Error(`Missing frontmatter for ${id}`);
  const data = parse(Frontmatter, YAML.parse(match[1]) ?? {}, `routine ${id}`);
  if (data.every !== undefined) return { id, every: data.every };
  return { id, schedule: data.schedule!, days: data.days, validFor: data.valid_for };
}
export async function workspaceConfig(root: string) {
  const text = await readFile(join(root, "agent.yaml"), "utf8");
  let data;
  try {
    data = YAML.parse(text);
  } catch (error) {
    throw new Error(`Invalid agent.yaml: ${(error as Error).message.split("\n")[0]}`, {
      cause: error,
    });
  }
  return parse(Config, data, "agent.yaml");
}
export async function load(
  root: string,
  only?: string,
  config?: WorkspaceConfig,
): Promise<Schedule> {
  config ??= await workspaceConfig(root);
  const names = Object.keys(config.personas ?? {});
  if (only !== undefined && !names.includes(only)) throw new Error(`Unknown persona: ${only}`);
  const adjustments = parse(
    Adjustments,
    YAML.parse(await optionalFile(join(root, "shared/schedule-adjustments.yaml"))) ?? [],
    "schedule adjustments",
  );
  const personas = await Promise.all(
    names
      .filter((n) => only === undefined || n === only)
      .map(async (name) => {
        const base = join(root, "personas", name);
        const folder = join(base, "routines");
        const files = await readdir(folder).catch((error) => {
          if (error.code === "ENOENT") return [];
          throw error;
        });
        const routines = await Promise.all(
          files
            .filter((f) => f.endsWith(".md"))
            .toSorted()
            .map(async (f) => routine(f.slice(0, -3), await readFile(join(folder, f), "utf8"))),
        );
        return { name, routines, reminders: reminders(await optionalFile(join(base, "tasks.md"))) };
      }),
  );
  return { timezone: config.timezone, personas, adjustments };
}
export async function readState(root: string): Promise<State> {
  const text = (await optionalFile(join(root, ".state/due.json"))).trim();
  return parse(StateFile, JSON.parse(text || "{}"), "scheduler state");
}
export async function withStateLock(root: string, work: () => Promise<void>) {
  const dir = join(root, ".state");
  await mkdir(dir, { recursive: true });
  // Sandboxed sessions write in this directory: a link left there must not be followed, and a
  // pipe must not hold the open.
  const lock = await open(
    join(dir, "due.lock"),
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  );
  try {
    const result = spawnSync("flock", ["-x", "3"], {
      stdio: ["ignore", "ignore", "inherit", lock.fd],
    });
    if (result.error || result.status !== 0)
      throw result.error ?? new Error("Could not lock scheduler state");
    await work();
  } finally {
    await lock.close();
  }
}
export async function writeState(root: string, state: State) {
  await writeStateFile(join(root, ".state/due.json"), state);
}
export async function writeStateFile(path: string, state: object) {
  const temp = path + "." + randomUUID();
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(state) + "\n");
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } finally {
    await unlink(temp).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
