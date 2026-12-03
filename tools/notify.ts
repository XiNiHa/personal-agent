import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { notify } from "./lib/notify.ts";

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      workspace: { type: "string" },
      title: { type: "string" },
      body: { type: "string" },
      link: { type: "string" },
    },
    allowPositionals: true,
  });
  if (positionals.length !== 1 || !values.title)
    throw new Error("Usage: notify.ts SCOPE --title TEXT [--body TEXT | --body -] [--link URL]");
  const body = values.body === "-" ? await text(process.stdin) : values.body;
  await notify(values.workspace, positionals[0], { title: values.title, body, link: values.link });
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
