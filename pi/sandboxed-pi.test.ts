import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
    ])
      await mkdir(dir, { recursive: true });
    await writeFile(join(persona, "AGENTS.md"), "fixture");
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
    child.stdin.write(
      JSON.stringify({
        type: "bash",
        id: "probe",
        command: `
    set -eu
    if printenv T3_MCP_BEARER_TOKEN >/dev/null; then exit 1; fi
    test ! -e "$HOME/agent/marker"
    test ! -e /run/personal-agent-vault.sock
    for path in ../../.state ../../.git ../../shared/secrets secrets AGENTS.md .; do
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
      if (reply.type !== "response" || reply.id !== "probe") continue;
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
