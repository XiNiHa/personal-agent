import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import * as v from "valibot";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse } from "./lib/parse.ts";
import { workspacePath } from "./lib/workspace.ts";

export async function commit(root: string, cwd: string, message: string, names: string[]) {
  if (!message.trim() || !names.length) throw new Error("Supply a message and paths.");
  const persona = basename(cwd);
  if (cwd !== root && join(root, "personas", persona) !== cwd)
    throw new Error("Invalid session directory");
  const paths = names.map((name) => relative(root, resolve(cwd, name)));
  const existing = [];
  for (const path of paths) {
    if (
      !(
        path.startsWith("shared/") ||
        path.startsWith(cwd === root ? "personas/" : "personas/" + persona + "/")
      ) ||
      path.split("/").includes(".git")
    )
      throw new Error("Choose paths inside the persona directory or shared/.");
    const parent = dirname(join(root, path));
    if ((await realpath(parent)) !== parent) throw new Error("Unexpected directory symlink");
    if (await lstat(join(root, path)).catch(() => undefined)) existing.push(path);
  }
  const git = (...args: string[]) =>
    promisify(execFile)("git", args, {
      cwd: root,
      env: {
        ...process.env,
        GIT_DIR: join(root, ".git"),
        GIT_WORK_TREE: root,
        GIT_LITERAL_PATHSPECS: "1",
      },
    });
  // New files must be known to git before a commit can be limited to the named paths.
  if (existing.length) await git("add", "--intent-to-add", "--", ...existing);
  return (await git("commit", "--only", "-m", message, "--", ...paths)).stdout;
}
if (import.meta.main) {
  const [message, ...paths] = parse(
    v.tupleWithRest([v.string()], v.string()),
    process.argv.slice(2),
    "commit arguments",
  );
  process.stdout.write(await commit(await workspacePath(), process.cwd(), message, paths));
}
