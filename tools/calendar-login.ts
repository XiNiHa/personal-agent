import { parseArgs } from "node:util";
import { login } from "./lib/calendar-auth.ts";
import { workspacePath } from "./lib/workspace.ts";

async function main() {
  const { values, positionals } = parseArgs({
    options: { workspace: { type: "string" } },
    allowPositionals: true,
  });
  if (positionals.length !== 1)
    throw new Error("Usage: calendar-login.ts PERSONA [--workspace PATH]");
  await login(await workspacePath(values.workspace), positionals[0]);
}
main().catch(() => {
  console.error("Calendar login failed. Check the persona and its OAuth configuration.");
  process.exitCode = 1;
});
