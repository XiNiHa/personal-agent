import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";

test(
  "Pi RPC routes user bash into the inner sandbox with only the shared scratch area writable in /tmp",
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
    const child = spawn(
      join(import.meta.dirname, "sandboxed-pi"),
      ["--no-extensions", "--no-tools", "--no-session", "--mode", "rpc"],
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
    test -w memory
    test ! -w /tmp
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
      assert.equal(data.output.trim(), "confined");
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
