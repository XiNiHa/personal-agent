import { parseArgs } from "node:util";
import { complete, list } from "./lib/scheduler.ts";
import { load, readState, workspacePath, withStateLock, writeState } from "./lib/workspace.ts";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      workspace: { type: "string" },
      persona: { type: "string" },
      now: { type: "string" },
      json: { type: "boolean" },
      owed: { type: "boolean" },
    },
  });
  const root = await workspacePath(values.workspace);
  const [command, persona, id] = positionals;
  const now = () => (values.now ? Temporal.Instant.from(values.now).epochMilliseconds : Date.now());
  if (command === "list" && positionals.length === 1) {
    const items = list(await load(root, values.persona), now(), await readState(root), values.owed);
    if (values.json) console.log(JSON.stringify(items));
    else
      for (const item of items)
        console.log([item.persona, item.status, item.id, item.text].filter(Boolean).join(" "));
  } else if (command === "done" && positionals.length === 3) {
    const schedule = await load(root, persona);
    await withStateLock(root, async () => {
      await writeState(root, complete(schedule, await readState(root), persona, id, now()));
    });
  } else
    throw new Error("Usage: due.ts list [--persona NAME] [--owed] [--json] | done PERSONA ITEM");
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
