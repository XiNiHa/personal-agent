import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createBashTool,
  createLocalBashOperations,
  createReadTool,
  createWriteTool,
  createEditTool,
  type ExtensionAPI,
  type BashOperations,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { quote } from "zx";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";

import { classifySql } from "./sql-rule.ts";

const result = v.object({
  content: v.array(
    v.variant("type", [
      v.object({ type: v.literal("text"), text: v.string() }),
      v.object({ type: v.literal("image"), data: v.string(), mimeType: v.string() }),
    ]),
  ),
  details: v.optional(v.unknown()),
  structuredContent: v.optional(v.union([v.string(), v.record(v.string(), v.string())])),
});
export function sandboxTools(pi: ExtensionAPI, dir: string) {
  const cwd = process.cwd();
  const launcher = join(dir, "sandboxed-pi");
  async function runInner(
    mode: "--inner" | "--inner-data",
    args: string[],
    input: string,
    signal: AbortSignal | undefined,
    failure: string,
  ) {
    const child = promisify(execFile)(launcher, [mode, process.execPath, ...args], {
      cwd,
      signal,
      maxBuffer: 32 * 1024 * 1024,
    });
    child.child.stdin!.on("error", () => {});
    child.child.stdin!.end(input);
    const { stdout } = await child.catch((error) => {
      throw new Error(String(error.stderr ?? "").trim() || failure);
    });
    return stdout;
  }
  const local = createLocalBashOperations({ shellPath: "/bin/bash" });
  const operations: BashOperations = {
    exec(command, directory, options) {
      return local.exec(
        `exec ${quote(launcher)} --inner /bin/bash -c ${quote(command)}`,
        directory,
        options,
      );
    },
  };
  pi.registerTool(createBashTool(cwd, { operations }));
  pi.on("user_bash", () => ({ operations }));
  const definitions: ToolDefinition[] = [
    createReadTool(cwd),
    createWriteTool(cwd),
    createEditTool(cwd),
  ];
  for (const tool of definitions) {
    pi.registerTool({
      ...tool,
      executionMode: "sequential",
      async execute(_id, args, signal) {
        const stdout = await runInner(
          "--inner",
          [join(dir, "inner.ts"), tool.name],
          JSON.stringify(args),
          signal,
          "File operation failed",
        );
        const output = parse(result, JSON.parse(stdout), "inner tool result");
        return { ...output, details: output.details };
      },
    });
  }
  pi.registerTool({
    name: "sql",
    label: "SQL",
    description:
      "Run SQL (DuckDB) on the tables in your `data/` directory, which only this tool can write. Each table is kept as tab-separated `data/<table>.tsv` beside `data/schema.sql`. The statements run as one transaction: when one fails, nothing is saved. Reading and adding rows run at once; a statement that changes or removes rows or restructures a table is reviewed first, so keep those separate from plain inserts. A result comes back as tab-separated lines, cut at 200 rows. Only tables and views are kept, so number rows yourself rather than with a sequence.",
    parameters: {
      type: "object",
      required: ["statement"],
      additionalProperties: false,
      properties: { statement: { type: "string", description: "One or more SQL statements" } },
    } as ToolDefinition["parameters"],
    executionMode: "sequential",
    async execute(_id, args, signal) {
      const { statement } = parse(v.strictObject({ statement: v.string() }), args, "SQL arguments");
      const kind = classifySql(statement);
      const stdout = await runInner(
        "--inner-data",
        [join(dir, "../tools/sql.ts"), "--allow", kind === "change" ? "all" : kind],
        statement,
        signal,
        "SQL failed",
      );
      return {
        content: [{ type: "text", text: parse(v.string(), stdout, "SQL output") || "Done." }],
        details: {},
      };
    },
  });
}
