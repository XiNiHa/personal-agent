import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";
import { $, YAML } from "zx";
import { parse } from "./lib/parse.ts";
import { initIdentity } from "./lib/secrets.ts";
import { Config, PersonaName } from "./lib/workspace.ts";

const checkout = resolve(import.meta.dirname, "..");
const nonEmpty = v.pipe(v.string(), v.nonEmpty());

async function info(path: string) {
  return lstat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

async function gitConfig(cwd: string, scope: string, key: string) {
  const result = await $({ cwd, nothrow: true })`git config ${scope} --get ${key}`;
  if (result.exitCode === 1) return undefined;
  if (!result.ok) throw result;
  return parse(nonEmpty, result.stdout.trim(), key);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      persona: { type: "string", multiple: true },
      timezone: { type: "string" },
      language: { type: "string" },
      recipient: { type: "string", multiple: true },
      harness: { type: "string" },
      "no-install": { type: "boolean" },
    },
  });
  const [directory] = parse(v.strictTuple([nonEmpty]), positionals, "workspace directory");
  const names = parse(v.pipe(v.array(PersonaName), v.nonEmpty()), values.persona, "--persona");
  const zone = Intl.DateTimeFormat("en", { timeZone: values.timezone }).resolvedOptions().timeZone;
  const root = resolve(directory);
  await mkdir(root, { recursive: true });
  await using lock = await open(root, "r");
  await $({ stdio: ["ignore", "pipe", "pipe", lock.fd] })`flock -x 3`;
  const run = $({ cwd: root });
  if (!(await info(join(root, ".git")))) await run`git init --initial-branch=main`;
  for (const key of ["user.name", "user.email"]) {
    if (await gitConfig(root, "--local", key)) continue;
    const value = await gitConfig(root, "--global", key);
    if (!value) throw new Error(`Missing Git identity. Set git config --global ${key} first.`);
    await run`git config --local ${key} ${value}`;
  }

  const entry = parse(v.string(), (await run`git ls-files --stage -- harness`).stdout, "git index");
  if (!entry) {
    const source =
      values.harness ?? (await gitConfig(checkout, "--local", "remote.origin.url")) ?? checkout;
    const local = !/^[^/]+:/.test(source);
    const url = local ? resolve(values.harness ? process.cwd() : checkout, source) : source;
    await run`git ${local || source.startsWith("file://") ? ["-c", "protocol.file.allow=always"] : []} submodule add -- ${url} harness`;
  } else {
    if (!/^160000 [a-f0-9]+ 0\tharness\n$/.test(entry))
      throw new Error("Expected a harness submodule");
    if (!(await info(join(root, "harness/.git")))) {
      const source = parse(
        nonEmpty,
        (await run`git config -f .gitmodules --get submodule.harness.url`).stdout.trim(),
        "harness URL",
      );
      await run`git ${!source.includes(":") || source.startsWith("file://") ? ["-c", "protocol.file.allow=always"] : []} submodule update --init -- harness`;
    }
  }
  if (!values["no-install"])
    await $({ cwd: join(root, "harness") })`pnpm install --frozen-lockfile`;

  const recipient = await initIdentity();
  const configPath = join(root, "agent.yaml");
  const configStat = await info(configPath);
  if (configStat && !configStat.isFile()) throw new Error("Expected a regular agent.yaml file");
  const doc = configStat
    ? YAML.parseDocument(await readFile(configPath, "utf8"))
    : new YAML.Document({ timezone: zone, ...(values.language && { language: values.language }) });
  if (doc.errors.length) throw doc.errors[0];
  const config = parse(Config, doc.toJS(), "agent.yaml");
  const personas = new Set(Object.keys(config.personas ?? {}));
  let changed = false;
  for (const name of names) {
    if (personas.has(name)) continue;
    if (!doc.get("personas")) doc.set("personas", doc.createNode({}));
    doc.setIn(["personas", name], {});
    personas.add(name);
    changed = true;
  }
  const recipients = new Set(config.secrets?.recipients);
  for (const item of [recipient, ...(values.recipient ?? [])]) {
    if (recipients.has(item)) continue;
    if (!doc.hasIn(["secrets", "recipients"]))
      doc.setIn(["secrets", "recipients"], doc.createNode([]));
    doc.addIn(["secrets", "recipients"], item);
    recipients.add(item);
    changed = true;
  }

  let created = 0;
  async function file(name: string, contents = "") {
    try {
      await writeFile(join(root, name), contents, { flag: "wx" });
      created++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await info(join(root, name)))?.isFile())
        throw new Error(`Expected regular file: ${name}`, { cause: error });
    }
  }
  async function dir(name: string, keep = false) {
    const path = join(root, name);
    const stat = await info(path);
    if (!stat) await mkdir(path);
    else if (!stat.isDirectory()) throw new Error(`Expected directory: ${path}`);
    if (keep && !(await readdir(path)).length) await file(join(name, ".gitkeep"));
  }
  await file(
    ".gitignore",
    ".state/\npersonas/*/skill-drafts/*\n!personas/*/skill-drafts/.gitkeep\n",
  );
  await dir(".state");
  await file("AGENTS.md");
  await dir("shared");
  await file("shared/profile.md");
  await file("shared/schedule-adjustments.yaml", "[]\n");
  for (const name of ["notes", "secrets"]) await dir(join("shared", name), true);
  await dir("personas");
  for (const name of personas) {
    const base = join("personas", name);
    await dir(base);
    for (const item of ["AGENTS.md", "tasks.md"]) await file(join(base, item));
    for (const item of ["data", "memory", "routines", "secrets", "tools", "skills", "skill-drafts"])
      await dir(join(base, item), true);
  }
  if (!configStat) await file("agent.yaml", doc.toString());
  else if (changed) {
    const temp = configPath + "." + randomUUID();
    try {
      await writeFile(temp, doc.toString(), { flag: "wx", mode: configStat.mode });
      await rename(temp, configPath);
    } finally {
      await unlink(temp).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }
  console.log(`Created ${created} workspace files in ${root}. Review and commit the changes.`);
  console.log(
    `Set the host application's Pi instance to run ${join(root, "harness/pi/sandboxed-pi")}.`,
  );
  console.log(
    `Create a host project for ${root} and one for each persona directory:\n${[...personas].map((name) => join(root, "personas", name)).join("\n")}`,
  );
  console.log(
    `Notifications, the scheduler and the optional pieces are set up next: see Setup in ${join(root, "harness/README.md")}.`,
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
