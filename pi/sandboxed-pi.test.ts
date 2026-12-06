import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { sandboxTools } from "./sandbox-tools.ts";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";

test(
  "Pi routes SQL and user bash through the inner sandbox",
  {
    skip: !existsSync("/usr/bin/bwrap"),
    timeout: 20000,
  },
  async (t) => {
    const base = await mkdtemp(join(tmpdir(), "pi-gate-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, "workspace");
    const agent = join(base, "agent");
    const persona = join(root, "personas/.test");
    for (const dir of [
      agent,
      join(root, ".git"),
      join(root, ".state"),
      join(root, "shared/secrets"),
      join(persona, "secrets"),
      join(persona, "memory"),
      join(persona, "data"),
      join(persona, "apps"),
      join(base, ".t3/userdata/device/hosts"),
      join(persona, "skills"),
      join(persona, "skill-drafts"),
    ])
      await mkdir(dir, { recursive: true });
    for (const [dir, source] of [
      [join(root, ".agents/skills"), "shared"],
      [join(persona, ".agents/skills"), "installed"],
      [join(persona, "skills"), "written"],
    ]) {
      for (const name of source === "shared" ? ["common"] : ["common", "personal"]) {
        await mkdir(join(dir, name), { recursive: true });
        await writeFile(
          join(dir, name, "SKILL.md"),
          `---\nname: ${name}\ndescription: ${source}\n---\nbody\n`,
        );
      }
    }
    await writeFile(join(base, ".t3/userdata/device/hosts/marker"), "token");
    await writeFile(join(persona, "AGENTS.md"), "fixture");
    await writeFile(join(persona, "skills-lock.json"), "{}");
    await writeFile(join(agent, "marker"), "fixture");
    await writeFile(join(root, "agent.yaml"), "timezone: UTC\n");
    const probe = join(base, "sql-probe.mjs");
    await writeFile(
      probe,
      `
      import { sandboxTools } from ${JSON.stringify(join(import.meta.dirname, "sandbox-tools.ts"))};
      import { mkdir, writeFile } from "node:fs/promises";
      export default function (pi) {
        pi.on("session_start", async () => {
          await mkdir("/tmp/web");
          await writeFile("/tmp/web/page", "saved");
          let sql, write;
          sandboxTools({ on() {}, registerTool(tool) { if (tool.name === "sql") sql = tool; if (tool.name === "write") write = tool; } },
            ${JSON.stringify(import.meta.dirname)});
          const run = (statement) => sql.execute("probe", { statement });
          await run("CREATE TABLE records AS SELECT 42 AS n");
          let writeError;
          try { await write.execute("probe", { path: "data/records.tsv", content: "changed" }); } catch (cause) { writeError = cause.message; }
          const result = await run("SELECT * FROM records WHERE starts_with(current_setting('allowed_directories')[1], '/tmp/work/')");
          let error;
          try { await run("SELECT * FROM missing_table"); } catch (cause) { error = cause.message; }
          await writeFile("memory/sql-result", JSON.stringify({ parameters: sql.parameters, result, error, writeError }));
        });
      }
    `,
    );
    const child = spawn(
      join(import.meta.dirname, "sandboxed-pi"),
      ["--no-extensions", "--no-tools", "--no-session", "--mode", "rpc", "-e", probe],
      {
        cwd: persona,
        env: {
          HOME: base,
          PATH: process.env.PATH,
          PI_CODING_AGENT_DIR: agent,
          PERSONAL_AGENT_WORKSPACE: root,
          T3_MCP_BEARER_TOKEN: "fixture",
        },
      },
    );
    t.after(() => child.kill());
    const lines = createInterface({ input: child.stdout });
    // Keep stdin open until Pi has answered the RPC request.
    child.stdin.write(JSON.stringify({ type: "get_commands", id: "skills" }) + "\n");
    let commandsChecked = false;
    child.stdin.write(
      JSON.stringify({
        type: "bash",
        id: "probe",
        command: `
    set -eu
    if printenv T3_MCP_BEARER_TOKEN >/dev/null; then exit 1; fi
    test ! -e "$HOME/agent/marker"
    test ! -e "$HOME/.t3/userdata/device/hosts/marker"
    test ! -e /run/personal-agent-vault.sock
    for path in ../../.state ../../.git ../../shared/secrets secrets AGENTS.md skills-lock.json skills skill-drafts apps .; do
      test -r "$path"
      test ! -w "$path"
    done
    if echo changed > data/records.tsv 2>/dev/null; then exit 1; fi
    test -w memory
    test ! -w /tmp
    test "$(cat /tmp/web/page)" = saved
    if echo changed > /tmp/web/page; then exit 1; fi
    echo changed > "$TMPDIR/replacement"
    if mv -f "$TMPDIR/replacement" /tmp/web/page; then exit 1; fi
    test "$(cat /tmp/web/page)" = saved
    test -w "$TMPDIR"
    echo confined
  `,
      }) + "\n",
    );
    for await (const line of lines) {
      const reply = parse(
        v.looseObject({ id: v.optional(v.string()) }),
        JSON.parse(line),
        "Pi response",
      );
      if (reply.type === "response" && reply.id === "skills") {
        const { data } = parse(
          v.object({
            data: v.object({
              commands: v.array(
                v.object({ name: v.string(), description: v.optional(v.string()) }),
              ),
            }),
          }),
          reply,
          "commands",
        );
        assert.equal(data.commands.find((c) => c.name === "skill:common")?.description, "shared");
        assert.equal(
          data.commands.find((c) => c.name === "skill:personal")?.description,
          "installed",
        );
        commandsChecked = true;
      }
      if (reply.type !== "response" || reply.id !== "probe") continue;
      assert.ok(commandsChecked);
      child.stdin.end();
      const { data } = parse(
        v.object({
          success: v.literal(true),
          data: v.object({ exitCode: v.literal(0), output: v.string() }),
        }),
        reply,
        "bash response",
      );
      assert.match(data.output.trim(), /confined$/);
      const sql = parse(
        v.object({
          parameters: v.unknown(),
          result: v.object({ content: v.unknown() }),
          error: v.string(),
          writeError: v.string(),
        }),
        JSON.parse(await readFile(join(persona, "memory/sql-result"), "utf8")),
        "SQL probe",
      );
      assert.deepEqual(sql.parameters, {
        type: "object",
        properties: { statement: { type: "string", description: "One or more SQL statements" } },
        required: ["statement"],
        additionalProperties: false,
      });
      assert.deepEqual(sql.result.content, [{ type: "text", text: "n\n42\n" }]);
      assert.match(sql.writeError, /read-only|EROFS/i);
      assert.match(sql.error, /Table with name missing_table does not exist/i);
      return;
    }
    assert.fail("Pi exited before answering the RPC request");
  },
);

test("launcher supplies only the applicable skill roots in discovery order", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "pi-skills-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, "workspace");
  const persona = join(root, "personas", "worker");
  const shared = join(root, ".agents/skills");
  const installed = join(persona, ".agents/skills");
  const written = join(persona, "skills");
  for (const dir of [shared, installed, written]) await mkdir(dir, { recursive: true });
  await writeFile(join(root, "agent.yaml"), "");
  await writeFile(join(base, "bwrap"), '#!/bin/bash\nprintf "%s\\0" "$@"\n', { mode: 0o755 });
  for (const [cwd, expected] of [
    [root, [shared]],
    [persona, [shared, installed, written]],
    [base, []],
  ] as const) {
    const args = execFileSync(join(import.meta.dirname, "sandboxed-pi"), [], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: base,
        PATH: base + ":" + process.env.PATH,
        PERSONAL_AGENT_WORKSPACE: root,
        PI_CODING_AGENT_DIR: join(base, "agent"),
      },
    }).split("\0");
    for (const path of [
      ".t3/tools/agent-device",
      ".t3/userdata/device/hosts",
      ".t3/userdata/device/targets",
    ]) {
      assert.equal(
        args.some((arg, i) => arg === "--ro-bind-try" && args[i + 1] === join(base, path)),
        cwd !== base,
      );
    }
    assert.ok(args.includes("--no-approve"));
    assert.ok(args.includes("--no-skills"));
    assert.deepEqual(
      args.flatMap((arg, i) => (arg === "--skill" ? [args[i + 1]] : [])),
      expected,
    );
  }
});

test("SQL passes its classification and writable sandbox mode to the launcher", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sql-args-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "sandboxed-pi"), '#!/bin/bash\ncat >/dev/null\nprintf "%s\\n" "$@"\n', {
    mode: 0o755,
  });
  let sql!: ToolDefinition;
  sandboxTools(
    {
      registerTool(tool: ToolDefinition) {
        if (tool.name === "sql") sql = tool;
      },
      on() {},
    } as unknown as ExtensionAPI,
    dir,
  );
  for (const [statement, allow] of [
    ["SELECT 1", "read"],
    ["INSERT INTO t VALUES (1)", "insert"],
    ["DELETE FROM t", "all"],
  ]) {
    const output = await sql.execute(
      "test",
      { statement },
      undefined,
      undefined,
      {} as Parameters<typeof sql.execute>[4],
    );
    assert.deepEqual(output.content, [
      {
        type: "text",
        text: [
          "--inner-data",
          process.execPath,
          join(dir, "../tools/sql.ts"),
          "--allow",
          allow,
          "",
        ].join("\n"),
      },
    ]);
  }
});
