import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "secret-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  const config = join(dir, "config");
  const key = join(config, "personal-agent", "agent.key");
  const run = (tool: string, args: string[], input = "", preload?: string) =>
    new Promise<{ status: number | string; stdout: string; stderr: string }>((resolve) => {
      const child = execFile(
        process.execPath,
        [
          ...(preload ? ["--import", preload] : []),
          join(import.meta.dirname, tool),
          "--workspace",
          workspace,
          ...args,
        ],
        { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: config } },
        (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stdout, stderr }),
      );
      child.stdin!.on("error", () => {});
      child.stdin!.end(input);
    });
  const secret = (args: string[], input?: string) => run("secret.ts", args, input);
  const init = await secret(["init"]);
  assert.equal(init.status, 0, init.stderr);
  const recipient = init.stdout.trim();
  const configure = (recipients?: string[]) =>
    writeFile(
      join(workspace, "agent.yaml"),
      JSON.stringify({ timezone: "UTC", personas: { reader: {} }, secrets: { recipients } }),
    );
  await configure([recipient]);
  return { dir, workspace, key, recipient, configure, secret, run };
}

test("identity, binary age storage and scope isolation", async (t) => {
  const { key, workspace, recipient, secret } = await fixture(t);
  const before = await stat(key);
  assert.equal(before.mode & 0o777, 0o600);
  assert.equal((await stat(join(key, ".."))).mode & 0o777, 0o700);
  assert.equal((await secret(["init"])).stdout.trim(), recipient);
  assert.equal((await stat(key)).ino, before.ino);
  const value = "私の秘密\nsecond line 🐈";
  const set = await secret(["set", "reader", "example"], value);
  assert.equal(set.status, 0, set.stderr);
  assert.equal(set.stdout + set.stderr, "");
  const encrypted = await readFile(join(workspace, "personas/reader/secrets/example.age"));
  assert.ok(encrypted.subarray(0, 21).equals(Buffer.from("age-encryption.org/v1")));
  assert.ok(!encrypted.includes(value));
  assert.equal((await secret(["get", "reader", "example"])).stdout, value);
  assert.equal((await secret(["list", "reader"])).stdout, "example\n");
  assert.equal((await secret(["list", "shared"])).stdout, "");
});

test("rejects invalid configuration, paths, and identity permissions", async (t) => {
  const { key, configure, secret, recipient } = await fixture(t);
  const fail = async (args: string[], match: RegExp) => {
    const result = await secret(args, "sensitive input");
    assert.equal(result.status, 1);
    assert.match(result.stderr, match);
    assert.ok(!result.stderr.includes("sensitive input"));
  };
  await configure();
  await fail(["set", "shared", "test"], /No valid recipients/);
  await configure(["another-recipient"]);
  await fail(["set", "shared", "test"], /Agent recipient missing/);
  await fail(["list", "constructor"], /Unknown scope/);
  await fail(["list", "../shared"], /Invalid scope/);
  await fail(["get", "shared", "../test"], /Invalid secret name/);
  await configure([recipient]);
  await chmod(key, 0o640);
  for (const args of [["init"], ["set", "shared", "test"], ["get", "shared", "test"]])
    await fail(args, /mode 0600/);
});

test("notify validates the destination, preserves title and link and redacts failures", async (t) => {
  const { dir, secret, run } = await fixture(t);
  const mock = join(dir, "transport.mjs");
  await writeFile(
    mock,
    `
    globalThis.fetch = async (url, options) => {
      if (url.endsWith("/throw")) throw Error(url);
      if (options.method !== "POST" || options.headers["content-type"] !== "application/json" ||
          options.redirect !== "error" || !(options.signal instanceof AbortSignal)) throw Error("Invalid request");
      console.log(options.body);
      return new Response(null, {status: url.endsWith("/reject") ? 503 : 204});
    };
  `,
  );
  const set = async (url: string) =>
    assert.equal((await secret(["set", "shared", "discord-webhook"], url)).status, 0);
  const link = "https://example.org";
  const notify = (body = "", ...extra: string[]) =>
    run("notify.ts", ["shared", "--title", "News", "--link", link, ...extra], body, mock);
  for (const host of ["discord.com", "discordapp.com"]) {
    await set(`https://${host}/api/webhooks/123/token`);
    const result = await notify("line\ntwo", "--body", "-");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      content: `**News**\nline\ntwo\n${link}`,
      allowed_mentions: { parse: [] },
    });
  }
  assert.equal(
    JSON.parse((await notify("", "--body", "inline")).stdout).content,
    `**News**\ninline\n${link}`,
  );
  assert.equal(
    JSON.parse((await notify("unread standard input")).stdout).content,
    `**News**\n${link}`,
  );
  const content = JSON.parse((await notify("a".repeat(3000), "--body", "-")).stdout).content;
  assert.equal(content.length, 2000);
  assert.ok(content.startsWith("**News**\n") && content.endsWith("\n" + link));
  for (const url of [
    "http://discord.com/api/webhooks/123/token",
    "https://discord.com@evil.test/api/webhooks/123/token",
    "https://discord.com/api/webhooks/123/../../token",
  ]) {
    await set(url);
    const result = await notify();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid webhook/);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(url));
  }
  for (const token of ["throw", "reject"]) {
    const url = `https://discord.com/api/webhooks/123/${token}`;
    await set(url);
    const result = await notify();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Notification failed/);
    assert.ok(!result.stderr.includes(url));
  }
});
