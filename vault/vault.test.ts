import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import test, { type TestContext } from "node:test";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "vault-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function run(args: string[], input = "", now = 59) {
    const child = spawn(process.execPath, [join(import.meta.dirname, "vault.ts"), ...args], {
      env: { STATE_DIRECTORY: dir, VAULT_TEST: "1", VAULT_TEST_TIME: String(now) },
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const [out, err, status] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      new Promise((resolve) => child.on("close", resolve)),
    ]);
    return { out, err, status };
  }
  const enrollment = await run(["enroll"]);
  assert.equal(enrollment.status, 0);
  assert.match(enrollment.out, /secret=[A-Z2-7]{32}\n$/);
  const db = new DatabaseSync(join(dir, "auth.db"));
  db.prepare("UPDATE enrollment SET seed=?").run(Buffer.from("12345678901234567890"));
  db.close();
  async function send(data: unknown, now?: number) {
    const result = await run(
      ["serve"],
      typeof data === "string" ? data : JSON.stringify(data) + "\n",
      now,
    );
    assert.equal(result.status, 0);
    return JSON.parse(result.out);
  }
  return { dir, run, send };
}
test("RFC 6238 SHA-1 vectors truncated to six digits, persistent replay and private files", async (t) => {
  const { dir, send, run } = await fixture(t);
  assert.equal((await run(["enroll"])).status, 1);
  for (const [now, code] of [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ] as const) {
    const req = { op: "set", name: "example", value: "private", code };
    assert.deepEqual(await send(req, now), { ok: true });
    assert.deepEqual(await send(req, now), { error: "Invalid or used code" });
  }
  assert.deepEqual(await send({ op: "list" }), { names: ["example"] });
  for (const [path, mode] of [
    [dir, 0o700],
    [join(dir, "auth.db"), 0o600],
    [join(dir, "secrets/example"), 0o600],
  ] as const)
    assert.equal((await stat(path)).mode & 0o777, mode);
  assert.equal((await run(["enroll", "--replace"])).status, 0);
});
test("both neighbouring steps, out-of-window rejection and concurrent consumption", async (t) => {
  const { send } = await fixture(t);
  const req = { op: "set", name: "test", value: "sample", code: "287082" };
  assert.deepEqual(await send(req, 90), { error: "Invalid or used code" });
  const replies = await Promise.all([send(req, 60), send(req, 60)]);
  assert.deepEqual(
    replies.filter((reply) => reply.ok),
    [{ ok: true }],
  );
  assert.deepEqual(
    replies.filter((reply) => reply.error),
    [{ error: "Invalid or used code" }],
  );
  assert.deepEqual(await send({ op: "get", name: "test", code: "050471" }, 1111111109), {
    value: "sample",
  });
  assert.deepEqual(await send({ op: "delete", name: "test", code: "005924" }, 1234567890), {
    ok: true,
  });
  assert.deepEqual(await send({ op: "list" }), { names: [] });
  assert.deepEqual(await send({ op: "check", code: "279037" }, 2000000000), { ok: true });
  assert.deepEqual(await send({ op: "check", code: "279037" }, 2000000000), {
    error: "Invalid or used code",
  });
  assert.deepEqual(await send({ op: "check", name: "test", code: "353130" }, 20000000000), {
    error: "Invalid request",
  });
});
test("failed guesses persist across connections and expire after one day", async (t) => {
  const { send } = await fixture(t);
  const get = { op: "get", name: "absent", code: "000000" };
  for (let i = 0; i < 10; i++) assert.deepEqual(await send(get), { error: "Invalid or used code" });
  assert.match((await send({ ...get, code: "287082" })).error, /Too many wrong codes/);
  assert.match((await send(get, 59 + 86399)).error, /Too many wrong codes/);
  assert.deepEqual(await send(get, 59 + 86400), { error: "Invalid or used code" });
  assert.deepEqual(await send({ ...get, code: "081804" }, 1111111109), {
    error: "Secret does not exist",
  });
});
test("invalid requests disclose no supplied values", async (t) => {
  const { send } = await fixture(t);
  for (const [data, error] of [
    ["{bad}\n", "Invalid request"],
    ["{}", "Expected a newline"],
    ["null\n", "Invalid request"],
    ["[]\n", "Invalid request"],
    ["{}\n{}\n", "Expected one request"],
    ["x".repeat(131073) + "\n", "Request too large"],
    [{ op: "list", extra: true }, "Invalid request"],
    [{ op: "get", name: "../seed", code: "287082" }, "Invalid name"],
    [{ op: "get", name: "name", code: 287082 }, "Expected a six-digit code"],
    [
      { op: "set", name: "test", code: "287082", value: "s".repeat(16385) },
      "Invalid value (maximum 16384 bytes)",
    ],
  ] as const)
    assert.deepEqual(await send(data), { error });
});
