import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { $ } from "zx";
import { parse } from "./lib/parse.ts";
import { Config, otherProjects, load, personaDevices, workspaceConfig } from "./lib/workspace.ts";

async function fixture(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), "workspace-init-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "workspace");
  const run = $({
    cwd: temp,
    quiet: true,
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(temp, "config"),
      GIT_CONFIG_GLOBAL: join(temp, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  const init = (...args: string[]) =>
    run`${process.execPath} ${join(import.meta.dirname, "init.ts")} ${root} --no-install --harness ./source ${args}`;
  return { temp, root, run, init };
}

test("initializes a workspace and preserves its contents on later runs", async (t) => {
  const { temp, root, run, init } = await fixture(t);
  await run`git config --global user.name Owner`;
  await run`git config --global user.email owner@example.invalid`;
  await run`git init -q -b main source`;
  await run`git -C source commit --allow-empty -m fixture`;
  await init("--persona", "first", "--timezone", "UTC", "--language", "en");
  const read = (name: string) => readFile(join(root, name), "utf8");
  for (const file of [
    "AGENTS.md",
    "shared/profile.md",
    "shared/notes/.gitkeep",
    "shared/secrets/.gitkeep",
    "personas/first/AGENTS.md",
    "personas/first/tasks.md",
    ...["data", "memory", "routines", "secrets", "tools", "skills", "skill-drafts"].map(
      (dir) => `personas/first/${dir}/.gitkeep`,
    ),
  ])
    assert.equal(await read(file), "");
  assert.equal(await read("shared/schedule-adjustments.yaml"), "[]\n");
  assert.equal(
    (await run`git -C ${root} check-ignore .state/due.json`).stdout.trim(),
    ".state/due.json",
  );
  assert.equal(
    (await run`git -C ${root} check-ignore personas/first/skill-drafts/proposal.md`).stdout.trim(),
    "personas/first/skill-drafts/proposal.md",
  );
  assert.equal(
    (await run`git -C ${root} check-ignore personas/first/skill-drafts/.gitkeep`.nothrow())
      .exitCode,
    1,
  );
  assert.equal((await run`git -C ${root} symbolic-ref --short HEAD`).stdout.trim(), "main");
  assert.match((await run`git -C ${root} ls-files -s harness`).stdout, /^160000 /);
  assert.equal(
    (await run`git -C ${root} config --local user.email`).stdout.trim(),
    "owner@example.invalid",
  );
  assert.equal((await run`git -C ${root} config --local user.name`).stdout.trim(), "Owner");
  const key = join(temp, "config/personal-agent/agent.key");
  const recipient = (await run`age-keygen -y ${key}`).stdout.trim();
  assert.deepEqual(await workspaceConfig(root), {
    timezone: "UTC",
    language: "en",
    personas: { first: {} },
    secrets: { recipients: [recipient] },
  });
  await writeFile(
    join(root, "agent.yaml"),
    "# owner comment\ncustom: true\n" + (await read("agent.yaml")),
  );
  await writeFile(join(root, "personas/first/tasks.md"), "keep me\n");
  const args = ["--persona", "2-new", "--recipient", "extra", "--timezone", "Asia/Seoul"];
  await init(...args);
  const yaml = await read("agent.yaml");
  assert.match(yaml, /# owner comment\ncustom: true/);
  assert.equal(await read("personas/first/tasks.md"), "keep me\n");
  assert.deepEqual((await workspaceConfig(root)).secrets?.recipients, [recipient, "extra"]);
  assert.deepEqual(await load(root), {
    timezone: "UTC",
    adjustments: [],
    personas: ["first", "2-new"].map((name) => ({ name, routines: [], reminders: [] })),
  });
  assert.equal(await read("personas/2-new/tasks.md"), "");
  await init(...args);
  assert.equal(await read("agent.yaml"), yaml);
  await Promise.all([init("--persona", "prototype"), init("--persona", "constructor")]);
  assert.deepEqual(Object.keys((await workspaceConfig(root)).personas ?? {}).toSorted(), [
    "2-new",
    "constructor",
    "first",
    "prototype",
  ]);
  assert.equal((await run`git -C ${root} rev-parse --verify HEAD`.nothrow()).ok, false);
});

test("requires a Git identity when the workspace has none", async (t) => {
  const { init } = await fixture(t);
  await assert.rejects(init("--persona", "one"), /git config --global user.name/);
});

test("rejects invalid persona names before creating the workspace", async (t) => {
  const { init, root } = await fixture(t);
  for (const name of ["shared", "../escape", "WithCaps", "under_score", "-dash"]) {
    await assert.rejects(init(`--persona=${name}`), /Invalid persona name/);
  }
  await assert.rejects(readFile(root), { code: "ENOENT" });
});

test("reads optional per-persona calendar settings", async (t) => {
  const { temp } = await fixture(t);
  const path = join(temp, "agent.yaml");
  const personas = {
    first: null,
    second: { custom: true, calendar: { read_without_asking: ["fixture-calendar"] } },
  };
  await writeFile(path, JSON.stringify({ timezone: "UTC", personas }));
  assert.deepEqual((await workspaceConfig(temp)).personas, personas);
  await writeFile(
    path,
    "timezone: UTC\npersonas: {first: {calendar: {read_without_asking: true}}}",
  );
  await assert.rejects(workspaceConfig(temp), /Invalid persona configuration/);
});

test("device grants validate identifiers, resolve defaults and require a defined device", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "device-grants-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = async (name: string, app: string, id?: string) => {
    await writeFile(
      join(root, "agent.yaml"),
      JSON.stringify({
        timezone: "UTC",
        devices: { handset: null, second: { id: id ?? "tablet", ask: true } },
        personas: { worker: { devices: { [name]: { apps: [app] } } } },
      }),
    );
    return workspaceConfig(root);
  };
  const pkg = "com.example.chat";
  assert.deepEqual(personaDevices(await config("handset", pkg), "worker").get("handset"), {
    id: "handset",
    ask: false,
    apps: [pkg],
  });
  assert.deepEqual(personaDevices(await config("second", pkg + "/.Chat"), "worker").get("second"), {
    id: "tablet",
    apps: [pkg + "/.Chat"],
    ask: true,
  });
  for (const [name, app, id] of [
    ["unknown", pkg],
    ["../x", pkg],
    ["handset", "../x"],
    ["handset", pkg + "/../x"],
    ["handset", pkg, "--help"],
  ])
    await assert.rejects(config(name, app, id));
});

test("device addresses require owner approval and exclude ports", () => {
  const personas = { worker: { devices: { handset: { apps: [] } } } };
  const config = (address: string, ask?: boolean, id?: string) =>
    parse(
      Config,
      {
        timezone: "UTC",
        devices: { handset: { address, ask, id } },
        personas,
      },
      "fixture",
    );
  for (const address of ["192.0.2.10", "100.64.0.7"])
    for (const id of [undefined, "handset", "serial"])
      assert.deepEqual(personaDevices(config(address, true, id), "worker").get("handset"), {
        id,
        ask: true,
        address,
        apps: [],
      });
  for (const ask of [undefined, false]) assert.throws(() => config("192.0.2.10", ask));
  for (const address of ["", "phone.example", "192.0.2.10:1234", "192.0.2.256", "2001:db8::1"])
    assert.throws(() => config(address, true));
});

test("persona projects accept host ids and exclude the session's own project", async () => {
  const config = {
    timezone: "UTC",
    personas: {
      first: { project: "own" },
      same: { project: "own" },
      second: { project: "host:Second_1.2-3" },
      empty: null,
    },
  };
  assert.deepEqual(
    [...otherProjects(parse(Config, config, "fixture"), "first")],
    [["second", "host:Second_1.2-3"]],
  );
  for (const project of ["", "a/b", "a\n", "with space", 7])
    assert.throws(() => parse(Config, { ...config, personas: { first: { project } } }, "fixture"));
});

test("gate budgets accept optional positive limits and reject invalid limits", () => {
  const workspace = { timezone: "UTC" };
  const config = (budget: object) => parse(Config, { ...workspace, gate: { budget } }, "fixture");
  for (const budget of [{}, { cost: 0.25 }, { minutes: 60, calls: 400, cost: 5, delegations: 8 }])
    assert.deepEqual(config(budget).gate?.budget, budget);
  for (const budget of [
    { minutes: 0 },
    { cost: -1 },
    { calls: 0.5 },
    { delegations: 1.5 },
    { other: 1 },
  ])
    assert.throws(() => config(budget));
});
