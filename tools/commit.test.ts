import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "zx";
import { commit } from "./commit.ts";

test("commit handles literal new files, modifications and deletions while preserving unrelated staged changes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "commit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = $({ cwd: root });
  const cwd = join(root, "personas", "one");
  await mkdir(cwd, { recursive: true });
  await git`git init -q`;
  await git`git config user.email test@example.invalid`;
  await git`git config user.name Test`;
  await writeFile(join(root, "staged"), "staged");
  await git`git add staged`;
  const name = "-[a]*";
  await writeFile(join(cwd, name), "one");
  await commit(root, cwd, "literal $(text)", [name]);
  assert.equal((await git`git ls-tree -r --name-only HEAD`).stdout.trim(), "personas/one/" + name);
  assert.equal((await git`git diff --cached --name-only`).stdout.trim(), "staged");
  await writeFile(join(cwd, name), "two");
  await commit(root, root, "update", ["personas/one/" + name]);
  await rm(join(cwd, name));
  await commit(root, cwd, "delete", [name]);
  assert.equal((await git`git ls-tree -r HEAD`).stdout, "");
  assert.equal((await git`git diff --cached --name-only`).stdout.trim(), "staged");
  await mkdir(join(cwd, "notes"));
  await writeFile(join(cwd, "notes", "a"), "a");
  await writeFile(join(cwd, "notes", "b"), "b");
  await commit(root, cwd, "directory", ["notes"]);
  assert.equal(
    (await git`git ls-tree -r --name-only HEAD`).stdout.trim(),
    "personas/one/notes/a\npersonas/one/notes/b",
  );
  await assert.rejects(commit(root, cwd, "outside", ["../two/file"]));
});
