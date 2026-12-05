import { execFileSync } from "node:child_process";
import { join } from "node:path";
import * as v from "valibot";
import { parse } from "../../tools/lib/parse.ts";

const restart = "The harness was updated. Restart this session before using its tools.";
const unreadable = "The harness version cannot be read. Ask the owner to check the installation.";
const commit = v.pipe(v.string(), v.regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));

export function harnessVersion() {
  const output = execFileSync(
    "/usr/bin/git",
    ["--git-dir=.git", "rev-parse", "--verify", "HEAD^{commit}"],
    {
      cwd: join(import.meta.dirname, "../.."),
      env: {},
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    },
  );
  return parse(commit, output.trim(), "harness commit");
}

// A change, once found, stays found.
export function versionCheck(readVersion: () => string) {
  const version = () => {
    try {
      return readVersion();
    } catch {
      return undefined;
    }
  };
  const initial = version();
  let changed = initial === undefined;
  return {
    unreadableAtStart: initial === undefined,
    notice: initial === undefined ? unreadable : restart,
    changed: () => changed,
    check: () => (changed ||= version() !== initial),
  };
}
