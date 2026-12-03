import { parseArgs } from "node:util";
import { isUtf8 } from "node:buffer";
import { count, decode, download, wrap } from "./lib/web.ts";
import { markdown } from "./lib/web-html.ts";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "max-chars": { type: "string", default: "20000" },
      raw: { type: "boolean" },
      "allow-private": { type: "boolean" },
    },
  });
  if (positionals.length !== 1)
    throw new Error("Usage: fetch.ts URL [--max-chars N] [--raw] [--allow-private]");
  const max = count(values["max-chars"], "max-chars");
  const { url, status, type, contentType, body } = await download(
    positionals[0],
    values["allow-private"],
  );
  let content: string | Buffer;
  if (values.raw) content = isUtf8(body) ? body.toString() : body;
  else if (["text/html", "application/xhtml+xml"].includes(type))
    content = markdown(body, url, contentType);
  else if (
    ["text/plain", "text/markdown", "text/x-markdown", "application/json"].includes(type) ||
    type.endsWith("+json")
  )
    content = decode(body, contentType);
  else content = type + ", " + body.length + " bytes";
  process.stdout.write(wrap("web-content", { url, status: String(status), type }, content, max));
  if (status < 200 || status >= 300) process.exitCode = 1;
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
