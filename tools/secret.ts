import { parseArgs } from "node:util";
import { initIdentity, listSecrets, readSecret, setSecret } from "./lib/secrets.ts";

async function main() {
  const {
    values: { workspace },
    positionals,
  } = parseArgs({ options: { workspace: { type: "string" } }, allowPositionals: true });
  const [command, scope, name] = positionals;
  if (command === "init" && positionals.length === 1) console.log(await initIdentity());
  else if (command === "list" && positionals.length === 2) {
    for (const item of await listSecrets(workspace, scope)) console.log(item);
  } else if (command === "set" && positionals.length === 3) await setSecret(workspace, scope, name);
  else if (command === "get" && positionals.length === 3)
    process.stdout.write(await readSecret(workspace, scope, name));
  else throw new Error("Usage: secret.ts init | list SCOPE | set SCOPE NAME | get SCOPE NAME");
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
