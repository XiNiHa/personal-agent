import { createReadTool, createEditTool, createWriteTool } from "@earendil-works/pi-coding-agent";
import { text } from "node:stream/consumers";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";

const cwd = process.cwd();
const input: unknown = JSON.parse(await text(process.stdin));
const path = v.string();
async function execute() {
  switch (process.argv[2]) {
    case "read":
      return createReadTool(cwd).execute(
        "",
        parse(
          v.object({
            path,
            offset: v.optional(v.number()),
            limit: v.optional(v.number()),
          }),
          input,
          "read",
        ),
      );
    case "edit":
      return createEditTool(cwd).execute(
        "",
        parse(
          v.object({
            path,
            edits: v.array(v.object({ oldText: v.string(), newText: v.string() })),
          }),
          input,
          "edit",
        ),
      );
    case "write":
      return createWriteTool(cwd).execute(
        "",
        parse(v.object({ path, content: v.string() }), input, "write"),
      );
    default:
      throw new Error("Unknown inner operation");
  }
}
try {
  process.stdout.write(JSON.stringify(await execute()));
} catch (error) {
  console.error(error instanceof Error ? error.message : "File operation failed");
  process.exitCode = 1;
}
