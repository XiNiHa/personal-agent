import { execFile } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import * as v from "valibot";
import { parse } from "./parse.ts";
import { withStateLock } from "./workspace.ts";

function mirrorPath() {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local/state");
  if (!isAbsolute(state)) throw new Error("State directory must be absolute");
  return join(state, "personal-agent/push.git");
}

function git(cwd: string, args: string[], allowedProtocol = "") {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  );
  return promisify(execFile)("timeout", ["-s", "KILL", "30", "git", ...args], {
    cwd,
    env: {
      ...env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: allowedProtocol,
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "/bin/false",
      GIT_SSH_COMMAND: "ssh -oBatchMode=yes",
    },
  });
}

const line = v.pipe(
  v.string(),
  v.nonEmpty(),
  v.check((s) => !/\p{C}/u.test(s)),
);

async function setting(cwd: string, file: string, key: string) {
  try {
    const { stdout } = await git(cwd, ["config", "--no-includes", "--file", file, "--get", key]);
    return parse(line, stdout.replace(/\n$/, ""), key);
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return undefined;
    throw error;
  }
}

function protocol(url: string) {
  if (isAbsolute(url)) return "file";
  if (url.startsWith("https://")) return "https";
  if (
    url.startsWith("ssh://") ||
    (/^(?:[\w.-]+@)?[\w.-]+:(?!:).+$/u.test(url) && !url.includes("://"))
  )
    return "ssh";
  throw new Error("Unsupported push address");
}

function outsideWorkspace(path: string, root: string) {
  if (path === root || path.startsWith(root + "/"))
    throw new Error("Repositories used for pushing must be outside the workspace");
}

export async function setupPush(root: string) {
  const mirror = mirrorPath();
  outsideWorkspace(mirror, root);
  const file = join(root, ".git/config");
  const origin = await setting("/", file, "remote.origin.url");
  if (!origin && !(await stat(mirror, { throwIfNoEntry: false })))
    return "Workspace pushing is off";
  await mkdir(mirror, { recursive: true, mode: 0o700 });
  await git("/", ["init", "--bare", "--template=", mirror]);
  await git(mirror, ["config", "pushmirror.enabled", "false"]);
  if (!origin) return "Workspace pushing is off";
  const url = (await setting("/", file, "remote.origin.pushurl")) ?? origin;
  const display = url.includes("://") ? new URL(url) : undefined;
  if (protocol(url) === "file") outsideWorkspace(url, root);
  const ref = parse(
    v.pipe(v.string(), v.regex(/^ref: refs\/heads\/[^\s]+\n$/u)),
    await readFile(join(root, ".git/HEAD"), "utf8"),
    "workspace branch",
  )
    .slice(5)
    .trimEnd();
  await git(mirror, ["check-ref-format", ref]);
  await git(mirror, ["config", "remote.origin.url", url]);
  await git(mirror, ["config", "pushmirror.branch", ref]);
  await git(mirror, ["config", "pushmirror.workspace", root]);
  await git(mirror, ["update-ref", "-d", "refs/push-mirror/sent"]);
  await git(mirror, ["config", "pushmirror.enabled", "true"]);
  return `Workspace push enabled for ${ref} to ${display ? display.protocol + "//" + display.host + display.pathname : url}`;
}

export async function pushWorkspace(root: string) {
  const mirror = mirrorPath();
  if (!(await stat(mirror, { throwIfNoEntry: false }))) return;
  outsideWorkspace(mirror, root);
  // Only upload-pack serves the writable workspace. All client configuration, refs and
  // outbound transport belong to the host's bare repository.
  if ((await setting(mirror, "config", "pushmirror.enabled")) !== "true") return;
  if ((await setting(mirror, "config", "pushmirror.workspace")) !== root)
    throw new Error("Workspace mismatch");
  const ref = parse(line, await setting(mirror, "config", "pushmirror.branch"), "branch");
  const url = parse(line, await setting(mirror, "config", "remote.origin.url"), "origin");
  const source = "refs/push-mirror/source";
  const sent = "refs/push-mirror/sent";
  await git(
    mirror,
    ["fetch", "--no-tags", "--no-recurse-submodules", "--", root, `+${ref}:${source}`],
    "file",
  );
  const { stdout } = await git(mirror, ["for-each-ref", "--format=%(objectname)", sent, source]);
  const ids = parse(
    v.pipe(
      v.array(v.pipe(v.string(), v.regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u))),
      v.minLength(1),
      v.maxLength(2),
    ),
    stdout.trimEnd().split("\n"),
    "mirror refs",
  );
  if (ids.length === 2 && ids[0] === ids[1]) return;
  if (protocol(url) === "file") outsideWorkspace(url, root);
  try {
    await git(
      mirror,
      ["push", "--porcelain", "--recurse-submodules=no", "origin", `${source}:${ref}`],
      protocol(url),
    );
  } catch (error) {
    // The owner settles a rejected update in the workspace; any other failure is the host's.
    if (/^!\t.*\[rejected\]/mu.test(String((error as { stdout?: unknown }).stdout)))
      return "rejected";
    throw error;
  }
  await git(mirror, ["update-ref", sent, source]);
}

if (import.meta.main) {
  const root = resolve(parse(line, process.argv[2], "workspace"));
  await withStateLock(root, async () => console.log(await setupPush(root))).catch((error) => {
    // A failed command's message carries its arguments, and those may hold the push address.
    console.error(error.cmd ? "Could not configure workspace push" : error.message);
    process.exitCode = 1;
  });
}
