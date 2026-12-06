import { parseArgs } from "node:util";
import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { count, decode, download, wrap } from "./lib/web.ts";
import { markdown } from "./lib/web-html.ts";

const textExtensions = new Map([
  ["text/html", "md"],
  ["application/xhtml+xml", "md"],
  ["text/plain", "txt"],
  ["text/markdown", "md"],
  ["text/x-markdown", "md"],
  ["application/json", "json"],
]);

async function savePage(
  dir: string,
  quota: number,
  href: string,
  extension: string | undefined,
  content: string | Buffer,
) {
  const url = new URL(href);
  const host = url.hostname.replace(/[^a-z0-9.-]/gi, "_").slice(0, 100);
  const hash = createHash("sha256").update(href).digest("hex").slice(0, 16);
  const ext = extension ?? /\.([a-z0-9]{1,10})$/i.exec(url.pathname)?.[1] ?? "bin";
  const stem = host + "-" + hash + ".";
  const file = resolve(dir, stem + ext);
  if (await mkdir(dir, { mode: 0o755, recursive: true })) await chmod(dir, 0o755);
  const temp = resolve(dir, "." + randomUUID());
  try {
    await writeFile(temp, content, { flag: "wx", mode: 0o644 });
    await chmod(temp, 0o644);
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  await tidy(dir, quota, stem, stem + ext).catch(() => {});
  return file;
}

const savedName = /^[\w.-]*-[0-9a-f]{16}\.[a-z0-9]{1,10}$/i;
// A file this recent can belong to a save that is still running beside this one.
const fresh = 60_000;

// The directory is memory that the whole session shares, so the oldest pages make room.
async function tidy(dir: string, quota: number, stem: string, kept: string) {
  const pages = [];
  for (const name of await readdir(dir)) {
    if (!savedName.test(name)) continue;
    const info = await stat(join(dir, name)).catch(() => undefined);
    if (info?.isFile()) pages.push({ name, size: info.size, at: info.mtimeMs });
  }
  const own = pages.find((page) => page.name === kept);
  if (!own) return;
  const rest = [];
  for (const page of pages) {
    const replaced = page !== own && page.name.startsWith(stem) && page.at < own.at;
    if (replaced) await rm(join(dir, page.name), { force: true });
    else rest.push(page);
  }
  let total = rest.reduce((sum, page) => sum + page.size, 0);
  const now = Date.now();
  for (const page of rest.toSorted((a, b) => a.at - b.at)) {
    if (total <= quota) break;
    if (page === own || now - page.at < fresh) continue;
    await rm(join(dir, page.name), { force: true });
    total -= page.size;
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "max-chars": { type: "string", default: "20000" },
      save: { type: "string" },
      quota: { type: "string", default: String(200 * 1024 * 1024) },
      raw: { type: "boolean" },
      "allow-private": { type: "boolean" },
    },
  });
  if (positionals.length !== 1 || (values.raw && values.save !== undefined))
    throw new Error(
      "Usage: fetch.ts URL [--save DIR [--quota BYTES] | --raw] [--max-chars N] [--allow-private]",
    );
  const max = count(values["max-chars"], "max-chars");
  const quota = count(values.quota, "quota");
  const { url, status, type, contentType, body } = await download(
    positionals[0],
    values["allow-private"],
  );
  const extension = type.endsWith("+json") ? "json" : textExtensions.get(type);
  let content: string | Buffer;
  if (values.raw) content = isUtf8(body) ? body.toString() : body;
  else if (type === "text/html" || type === "application/xhtml+xml")
    content = markdown(body, url, contentType);
  else if (extension) content = decode(body, contentType);
  else content = values.save === undefined ? type + ", " + body.length + " bytes" : body;
  const saved =
    values.save === undefined
      ? undefined
      : await savePage(values.save, quota, url, extension, content);
  process.stdout.write(
    wrap("web-content", { url, status: String(status), type }, content, max, saved),
  );
  if (status < 200 || status >= 300) process.exitCode = 1;
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
