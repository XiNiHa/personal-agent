import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { buffer, text } from "node:stream/consumers";
import { workspaceConfig, workspacePath } from "./workspace.ts";

const secretName = /^[a-z0-9][a-z0-9-]*$/;

async function age(
  command: string,
  args: string[],
  failure: string,
  input?: Buffer,
  identity?: number,
) {
  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe", ...(identity === undefined ? [] : [identity])],
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stdin!.on("error", () => {});
  child.stdin!.end(input);
  const [output, diagnostics, code] = await Promise.all([
    buffer(child.stdout!),
    text(child.stderr!),
    closed,
  ]);
  // age reports only its own diagnostics on stderr, never the input it was given.
  const [reason] = diagnostics.trim().split("\n");
  if (code !== 0) throw new Error(reason ? `${failure}: ${reason}` : failure);
  return output;
}

function configDir() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "personal-agent");
}

async function openIdentity(context: string) {
  const key = await open(
    join(configDir(), "agent.key"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error) => {
    throw Object.assign(new Error(`Cannot open agent identity for ${context}`), {
      code: error.code,
    });
  });
  try {
    const stat = await key.stat();
    if (!stat.isFile() || (stat.mode & 0o077) !== 0)
      throw new Error(`Agent identity for ${context} must be a private regular file (mode 0600)`);
    return key;
  } catch (error) {
    await key.close();
    throw error;
  }
}

async function recipient(context = "init") {
  const key = await openIdentity(context);
  try {
    return (
      await age(
        "age-keygen",
        ["-y", "/dev/fd/3"],
        `Cannot derive agent recipient for ${context}`,
        undefined,
        key.fd,
      )
    )
      .toString()
      .trim();
  } finally {
    await key.close();
  }
}

export async function initIdentity() {
  const dir = configDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  try {
    return await recipient();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temp = join(dir, randomUUID());
  const key = await open(temp, "wx", 0o600);
  try {
    try {
      await key.writeFile(await age("age-keygen", ["-pq=false"], "Cannot generate agent identity"));
    } finally {
      await key.close();
    }
    await link(temp, join(dir, "agent.key")).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  } finally {
    await unlink(temp);
  }
  return recipient();
}

async function location(
  workspace: string | undefined,
  scope: string,
  name?: string,
  sharedRead = false,
) {
  if (!scope || scope === "." || scope === ".." || /[/\\\p{Cc}]/u.test(scope))
    throw new Error("Invalid scope");
  if (name !== undefined && !secretName.test(name)) throw new Error("Invalid secret name");
  const root = await workspacePath(workspace);
  if (scope === "shared" && sharedRead) return { dir: join(root, "shared/secrets") };
  const config = await workspaceConfig(root);
  if (scope !== "shared" && !Object.hasOwn(config.personas ?? {}, scope))
    throw new Error(`Unknown scope: ${scope}`);
  const dir = join(root, scope === "shared" ? "shared" : join("personas", scope), "secrets");
  return { dir, recipients: config.secrets?.recipients };
}

export async function setSecret(workspace: string | undefined, scope: string, name: string) {
  return setSecretValue(workspace, scope, name, await buffer(process.stdin));
}

export async function setSecretValue(
  workspace: string | undefined,
  scope: string,
  name: string,
  value: Buffer,
) {
  const { dir, recipients } = await location(workspace, scope, name);
  const id = `${scope}/${name}`;
  if (!recipients?.length) throw new Error(`No valid recipients configured for ${id}`);
  if (!recipients.includes(await recipient(id)))
    throw new Error(`Agent recipient missing for ${id}`);
  const ciphertext = await age(
    "age",
    recipients.flatMap((r) => ["-r", r]),
    `Encryption failed for ${id}`,
    value,
  );
  await mkdir(dir, { recursive: true });
  const temp = join(dir, randomUUID());
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(ciphertext);
    } finally {
      await file.close();
    }
    await rename(temp, join(dir, name + ".age"));
  } finally {
    await unlink(temp).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function readSecret(workspace: string | undefined, scope: string, name: string) {
  const { dir } = await location(workspace, scope, name, true);
  const key = await openIdentity(`${scope}/${name}`);
  try {
    const ciphertext = await readFile(join(dir, name + ".age")).catch((error) => {
      if (error.code === "ENOENT") throw new Error(`No secret named ${scope}/${name}`);
      throw error;
    });
    return await age(
      "age",
      ["-d", "-i", "/dev/fd/3"],
      `Decryption failed for ${scope}/${name}`,
      ciphertext,
      key.fd,
    );
  } finally {
    await key.close();
  }
}

export async function listSecrets(workspace: string | undefined, scope: string) {
  const { dir } = await location(workspace, scope);
  const entries = await readdir(dir, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".age"))
    .map((e) => e.name.slice(0, -4))
    .filter((n) => secretName.test(n))
    .toSorted();
}
