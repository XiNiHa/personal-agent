import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { withStateLock } from "./lib/workspace.ts";

test("the state lock does not follow a link left where sessions write", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "tick-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, ".state"));
  await symlink(join(workspace, "outside"), join(workspace, ".state/due.lock"));
  await assert.rejects(
    withStateLock(workspace, async () => {}),
    { code: "ELOOP" },
  );
  await assert.rejects(access(join(workspace, "outside")), { code: "ENOENT" });
});

test("concurrent ticks record only accepted wakes and leave failures retryable", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "tick-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const config = join(workspace, "personal-agent");
  await mkdir(config);
  await writeFile(
    join(workspace, "agent.yaml"),
    "timezone: UTC\npersonas: {first: {}, second: {}, third: {}}",
  );
  for (const persona of ["first", "second", "third"]) {
    const routines = join(workspace, "personas", persona, "routines");
    await mkdir(routines, { recursive: true });
    await writeFile(join(routines, "check.md"), "---\nevery: 1h\n---\n");
  }
  await writeFile(
    join(config, "hooks.json"),
    JSON.stringify({
      first: "https://example.invalid/accept",
      second: "https://example.invalid/reject",
    }),
  );
  const mock = join(workspace, "transport.mjs");
  await writeFile(
    mock,
    `
    import { appendFile } from "node:fs/promises";
    globalThis.fetch = async (url, options) => {
      if (options.method !== "POST" || options.headers["content-type"] !== "application/json") throw Error("Invalid request");
      await appendFile("requests", options.body + "\\n");
      return new Response(null,{status:url.endsWith("/accept") ? 204 : 503});
    };
  `,
  );
  const options = {
    cwd: workspace,
    env: { ...process.env, XDG_CONFIG_HOME: workspace, PERSONAL_AGENT_WORKSPACE: workspace },
  };
  const cli = (tool: string, args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ["--import", mock, join(import.meta.dirname, tool), ...args, "--now", "2026-12-03T12:00Z"],
      options,
    );
  const calls = await Promise.allSettled([cli("tick.ts", []), cli("tick.ts", [])]);
  for (const result of calls) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason.code, 1);
  }
  const requests = (await readFile(join(workspace, "requests"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(requests.map((request) => request.persona).toSorted(), [
    "first",
    "second",
    "second",
  ]);
  assert.equal(requests[0].items[0].id, "routine:check");
  const state = JSON.parse(await readFile(join(workspace, ".state/due.json"), "utf8"));
  const at = Date.parse("2026-12-03T12:00Z");
  assert.deepEqual(Object.values(state), [
    { attempt: { occurrence: `0:${at / 3600000}`, count: 1, at } },
  ]);
});
