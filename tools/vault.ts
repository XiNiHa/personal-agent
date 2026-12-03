import { openSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { ReadStream } from "node:tty";
import { vault } from "./lib/vault.ts";

async function terminalCode(prompt: string) {
  const input = new ReadStream(openSync("/dev/tty", "r"));
  const lines = createInterface({ input, terminal: true });
  try {
    process.stderr.write(prompt + " ");
    return await lines.question("");
  } finally {
    lines.close();
    input.destroy();
    process.stderr.write("\n");
  }
}

export async function runVault(
  argv: string[],
  input: AsyncIterable<Buffer> & { isTTY?: boolean },
  ask = terminalCode,
  socketPath?: string,
) {
  const [op, name] = argv;
  if ((op === "list" || op === "check") && argv.length === 1) return vault({ op }, ask, socketPath);
  if (argv.length !== 2 || !["get", "set", "delete"].includes(op))
    throw new Error("Usage: vault.ts list | check | get NAME | set NAME | delete NAME");
  if (op !== "set") return vault({ op, name }, ask, socketPath);
  let value;
  // Typed at the terminal, the value stays out of the shell's history.
  if (input.isTTY) value = await ask(`Value for "${name}" (one line; pipe a file for more):`);
  else {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of input) {
      size += chunk.length;
      if (size > 16384) throw new Error("Value exceeds 16384 bytes");
      chunks.push(chunk);
    }
    value = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  }
  return vault({ op, name, value }, ask, socketPath);
}

if (import.meta.main) {
  try {
    const result = await runVault(process.argv.slice(2), process.stdin);
    process.stdout.write(process.argv[2] === "get" || !result ? result : result + "\n");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Vault failed");
    process.exitCode = 1;
  }
}
