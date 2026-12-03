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
  const cliPath = join(workspace, "t3");
  await writeFile(cliPath, "#!/bin/sh\necho '[]'\n", { mode: 0o700 });
  const options = {
    cwd: workspace,
    env: {
      ...process.env,
      PERSONAL_AGENT_T3: cliPath,
      XDG_STATE_HOME: workspace,
      XDG_CONFIG_HOME: workspace,
      PERSONAL_AGENT_WORKSPACE: workspace,
    },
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
  assert.deepEqual(Object.keys(requests[0]), ["persona"]);
  const state = JSON.parse(await readFile(join(workspace, ".state/due.json"), "utf8"));
  const at = Date.parse("2026-12-03T12:00Z");
  assert.deepEqual(Object.values(state), [
    { attempt: { occurrence: `0:${at / 3600000}`, count: 1, at } },
  ]);
});

test("dry run, retry, deduplication and workspace failure through the tick CLI", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "watch-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const config = join(workspace, "personal-agent");
  const secrets = join(workspace, "shared/secrets");
  await mkdir(config);
  await mkdir(secrets, { recursive: true });
  const exec = promisify(execFile);
  const key = join(config, "agent.key");
  await exec("age-keygen", ["-pq=false", "-o", key]);
  const { stdout: recipient } = await exec("age-keygen", ["-y", key]);
  const source = join(workspace, "webhook");
  await writeFile(source, "https://discord.com/api/webhooks/123/mock");
  await exec("age", ["-r", recipient.trim(), "-o", join(secrets, "discord-webhook.age"), source]);
  const agent = join(workspace, "agent.yaml");
  await writeFile(agent, "timezone: UTC\nlanguage: ko\n");
  const cli = join(workspace, "fake t3");
  const thread = {
    threadId: "thread",
    latestRunId: "run",
    title: "Review",
    link: "https://example.org/thread",
    status: "waiting",
    settled: false,
  };
  await writeFile(
    cli,
    `#!/bin/sh
if [ "$*" = "thread show ${thread.threadId} --messages 1 --json" ]; then
  echo '{"thread":{"pendingRequestCount":1}}'
  exit 0
fi
[ "$#" = 5 ] && [ "$1 $2 $3" = "thread list --project" ] && [ "$4" = "$PWD" ] && [ "$5" = "--json" ] || exit 2
echo '${JSON.stringify([thread])}'
`,
    { mode: 0o700 },
  );
  const mock = join(workspace, "transport.mjs");
  await writeFile(
    mock,
    `
    import { appendFile, readFile } from "node:fs/promises";
    globalThis.fetch = async (_, options) => {
      await appendFile("requests", JSON.parse(options.body).content + "\\n");
      const requests = await readFile("requests", "utf8");
      return new Response(null, {status: requests.split("**확인이 필요해요").length === 2 ? 503 : 204});
    };
  `,
  );
  const tick = (...args: string[]) =>
    exec(
      process.execPath,
      ["--import", mock, join(import.meta.dirname, "tick.ts"), "--workspace", workspace, ...args],
      {
        cwd: workspace,
        env: {
          ...process.env,
          PERSONAL_AGENT_T3: cli,
          XDG_STATE_HOME: workspace,
          XDG_CONFIG_HOME: workspace,
        },
      },
    );
  assert.equal(JSON.parse((await tick("--dry-run")).stdout).link, thread.link);
  await assert.rejects(readFile(join(workspace, ".state")), { code: "ENOENT" });
  const requests = () => readFile(join(workspace, "requests"), "utf8");
  await assert.rejects(requests(), { code: "ENOENT" });
  assert.match((await tick()).stderr, /Notification failed/);
  await tick();
  await tick();
  assert.equal(await requests(), `**확인이 필요해요: Review**\n${thread.link}\n`.repeat(2));
  await writeFile(agent, "[invalid");
  for (let i = 0; i < 4; i++) {
    await assert.rejects(tick(), { code: 1 });
    assert.equal((await requests()).split("**Scheduler problem**").length - 1, i >= 2 ? 1 : 0);
  }
});
