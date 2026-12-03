import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";
import { parse } from "./lib/parse.ts";
import { list, recordAttempts } from "./lib/scheduler.ts";
import {
  load,
  optionalFile,
  readState,
  workspacePath,
  withStateLock,
  writeState,
} from "./lib/workspace.ts";

async function main() {
  const { values } = parseArgs({
    options: {
      workspace: { type: "string" },
      "dry-run": { type: "boolean" },
      now: { type: "string" },
    },
  });
  const root = await workspacePath(values.workspace);
  const schedule = await load(root);
  const dry = values["dry-run"];
  async function run() {
    const override = values.now ? Temporal.Instant.from(values.now).epochMilliseconds : undefined;
    const now = override ?? Date.now();
    let state = await readState(root);
    const due = list(schedule, now, state).filter((item) => item.status === "due");
    if (!due.length) return;
    const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
    const hooks = dry
      ? {}
      : parse(
          v.record(v.string(), v.string()),
          JSON.parse((await optionalFile(join(configDir, "personal-agent", "hooks.json"))) || "{}"),
          "hooks.json",
        );
    for (const { name: persona } of schedule.personas) {
      const items = due.filter((item) => item.persona === persona);
      if (!items.length) continue;
      const body = JSON.stringify({ persona, items });
      if (dry) {
        console.log(body);
        continue;
      }
      if (!Object.hasOwn(hooks, persona) || !hooks[persona]) {
        console.error(`Missing wake URL for ${persona}`);
        continue;
      }
      try {
        const response = await fetch(hooks[persona], {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(30000),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
      } catch (error) {
        console.error(
          `Wake failed for ${persona}: ${error instanceof Error ? error.message : error}`,
        );
        process.exitCode = 1;
        continue;
      }
      state = recordAttempts(state, items, override ?? Date.now());
      await writeState(root, state);
    }
  }
  if (dry) await run();
  else await withStateLock(root, run);
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
