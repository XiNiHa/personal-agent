import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import kis, { kisDecider, kisDecision } from "../pi/kis.ts";
import type { Call } from "../pi/gate/decider.ts";
import { Config } from "./lib/workspace.ts";
import * as v from "valibot";

async function workspace(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "kis-registration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configure = (accounts: string[]) =>
    writeFile(
      join(root, "agent.yaml"),
      JSON.stringify({ timezone: "UTC", personas: { worker: { kis: { accounts } } } }),
    );
  return { root, configure };
}
test("brokerage grants use strict configuration and safe account names", () => {
  for (const settings of [
    { accounts: ["../other"] },
    { accounts: ["A"] },
    { accounts: [""] },
    { accounts: ["main"], other: true },
    {},
  ])
    assert.equal(v.is(Config, { timezone: "UTC", personas: { worker: { kis: settings } } }), false);
});
test("the gate claims and audits KIS calls and reads current account grants", async (t) => {
  const { root, configure } = await workspace(t);
  const name = "kis_assets";
  const rule = (args: unknown) => kisDecision(name, args, root, "worker");
  await configure(["main"]);
  assert.equal((await kisDecision(name, {}, root))[0], "block");
  assert.equal((await rule({ extra: true }))[0], "block");
  assert.equal((await rule({ account: "other" }))[0], "block");
  assert.equal((await rule({}))[0], "allow");
  const decider = kisDecider(root, "worker");
  assert.equal(decider.claims({ name, hostTool: "" }), true);
  assert.equal((await decider.decide({ name, input: {} } as Call)).audited, true);
  await configure(["other", "third"]);
  assert.equal((await rule({ account: "main" }))[0], "block");
  assert.equal((await rule({}))[0], "block");
  assert.equal((await rule({ account: "other" }))[0], "allow");
});
test("only configured personas register the four read-only tools", async (t) => {
  const { root, configure } = await workspace(t);
  let start!: (event: unknown, ctx: { cwd: string }) => Promise<void>;
  let tools: ToolDefinition[] = [];
  let searchable = false;
  let active: string[] = [];
  kis({
    on: (_event: string, handler: typeof start) => {
      start = handler;
    },
    getAllTools: () => (searchable ? [{ name: "tool_search" }] : []),
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => {
      active = names;
    },
    registerTool: (tool: ToolDefinition) => tools.push(tool),
  } as unknown as ExtensionAPI);
  const cwd = join(root, "personas", "worker");
  await configure([]);
  await start({}, { cwd });
  assert.equal(tools.length, 0);
  await configure(["main"]);
  await start({}, { cwd: root });
  await start({}, { cwd: join(root, "personas", "other") });
  assert.equal(tools.length, 0);
  for (searchable of [false, true]) {
    tools = [];
    await start({}, { cwd });
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["kis_holdings", "kis_assets", "kis_trades", "kis_profit"],
    );
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.equal(tool.namespace?.name, "kis");
      assert.equal(tool.exposure, searchable ? "deferred" : "direct");
    }
  }
  assert.deepEqual(active, ["tool_search"]);
});
