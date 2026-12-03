import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import * as v from "valibot";
import { parse } from "./parse.ts";
import { pushWorkspace, setupPush } from "./push.ts";

test("only installed destinations receive new commits, fast-forward only", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "push-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, "state");
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
  });
  const root = join(dir, "workspace");
  const remote = join(dir, "remote.git");
  const second = join(dir, "second.git");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const git = async (cwd: string, ...args: string[]) =>
    parse(
      v.string(),
      (
        await promisify(execFile)("git", args, {
          cwd,
          env: {
            ...env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.org",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.org",
          },
        })
      ).stdout,
      "git output",
    ).trimEnd();
  await git(dir, "init", "-b", "main", root);
  for (const dest of [remote, second]) await git(dir, "init", "--bare", "-b", "main", dest);
  await git(root, "commit", "--allow-empty", "-m", "one");
  await git(root, "remote", "add", "origin", remote);
  await setupPush(root);
  await pushWorkspace(root);
  assert.equal(await git(remote, "rev-parse", "main"), await git(root, "rev-parse", "main"));
  await rename(remote, remote + ".offline");
  await pushWorkspace(root);
  await rename(remote + ".offline", remote);

  await git(root, "remote", "set-url", "origin", second);
  await setupPush(root);
  await pushWorkspace(root);
  const other = join(dir, "other");
  await git(dir, "clone", second, other);
  await git(other, "commit", "--allow-empty", "-m", "upstream");
  await git(other, "push", "origin", "main");
  await git(root, "commit", "--allow-empty", "-m", "local");
  await writeFile(join(root, "agent.yaml"), "timezone: UTC\n");
  const cli = join(dir, "t3");
  await writeFile(cli, "#!/bin/sh\necho '[]'\n", { mode: 0o700 });
  const tick = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      [join(import.meta.dirname, "../tick.ts"), "--workspace", root, ...args],
      { env: { ...process.env, PERSONAL_AGENT_T3: cli } },
    );
  await tick("--dry-run");
  await assert.rejects(tick(), {
    code: 1,
    stderr: "Push rejected: the remote has commits the workspace does not have\n",
  });
  const watch = async () =>
    parse(
      v.record(v.string(), v.unknown()),
      JSON.parse(await readFile(join(root, ".state/watch.json"), "utf8")),
      "watch state",
    );
  const problem = JSON.stringify(["problem", "push"]);
  assert.ok(Object.hasOwn(await watch(), problem));
  assert.equal(await git(second, "rev-parse", "main"), await git(other, "rev-parse", "main"));

  await git(root, "remote", "set-url", "origin", remote);
  await setupPush(root);
  const tip = await git(root, "rev-parse", "main");
  const hooks = join(root, ".git/canaries");
  await mkdir(hooks);
  const marker = join(dir, "marker");
  for (const file of ["pre-push", "reference-transaction", "ssh", "fsmonitor", "gpg"]) {
    await writeFile(join(hooks, file), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o700 });
  }
  for (const [key, value] of Object.entries({
    "core.hooksPath": hooks,
    "core.sshCommand": join(hooks, "ssh"),
    "core.fsmonitor": join(hooks, "fsmonitor"),
    "push.gpgSign": "true",
    "gpg.program": join(hooks, "gpg"),
    "remote.origin.pushurl": second,
  }))
    await git(root, "config", key, value);
  await tick();
  assert.equal(Object.hasOwn(await watch(), problem), false);
  assert.equal(await git(remote, "rev-parse", "main"), tip);
  assert.equal(await git(second, "rev-parse", "main"), await git(other, "rev-parse", "main"));
  await assert.rejects(access(marker), { code: "ENOENT" });
  await git(root, "config", "--remove-section", "remote.origin");
  assert.match(await setupPush(root), /off/);
  await rename(root, root + ".offline");
  await pushWorkspace(root);
});
