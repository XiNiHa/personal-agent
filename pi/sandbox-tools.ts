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
        const child = promisify(execFile)(
          launcher,
          ["--inner", process.execPath, join(dir, "inner.ts"), tool.name],
          { cwd, signal, maxBuffer: 32 * 1024 * 1024 },
        );
        child.child.stdin!.on("error", () => {});
        child.child.stdin!.end(JSON.stringify(args));
        const { stdout } = await child.catch((error) => {
          throw new Error(String(error.stderr).trim() || "File operation failed");
        });
        const output = parse(result, JSON.parse(stdout), "inner tool result");
        return { ...output, details: output.details };
      },
    });
  }
}
