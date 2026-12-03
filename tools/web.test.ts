import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { checkedAddress, decode, wrap } from "./lib/web.ts";
import { markdown, searchResults } from "./lib/web-html.ts";

const base = "https://example.org/";
const fixture = (name: string) =>
  readFile(new URL("./fixtures/web/" + name + ".html", import.meta.url));

test("articles retain Markdown structure and skip boilerplate", async () => {
  const article = markdown(await fixture("article"), base);
  for (const part of [
    "# Orbital notes",
    "[catalog](https://example.org/catalog)",
    "Mercury",
    "Venus",
    '\x60\x60\x60\nobserve("Venus");\n\x60\x60\x60',
    "| Object | Type |",
    "| Venus | Planet |",
  ])
    assert.ok(article.includes(part), article);
  assert.equal(
    markdown(await fixture("navigation"), base),
    "# Observatory\n\nTonight the dome opens at sunset.",
  );
});

test("legacy encodings are decoded from the header or the markup", () => {
  const hangul = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]);
  assert.equal(decode(hangul, "text/html; charset=euc-kr"), "한글");
  const page = Buffer.concat([Buffer.from('<meta charset="euc-kr"><p>'), hangul]);
  assert.equal(markdown(page, base), "한글");
  assert.equal(decode(Buffer.from("plain"), "text/plain; charset=unknown-label"), "plain");
});

test("search decodes organic links and distinguishes challenges from empty results", async () => {
  assert.deepEqual(searchResults(await fixture("results"), 200, base), [
    { title: "Sky catalog", url: base + "sky?a=one%20two", snippet: "Catalog of stars." },
    { title: "Sky map", url: base + "map", snippet: "Map of stars." },
  ]);
  const challenge = await fixture("challenge");
  assert.throws(() => searchResults(challenge, 202, base), /refused/);
  assert.throws(() => searchResults(Buffer.alloc(0), 429, base), /refused/);
  assert.throws(() => searchResults(Buffer.alloc(0), 200, base), /Nothing found/);
});

test("wrapping escapes attributes, neutralizes closing tags and truncates by code point", () => {
  const text = wrap("web-search", { query: '"><tag>' }, "🙂</web-search>tail", 14).toString();
  assert.match(text, /query="&quot;&gt;&lt;tag&gt;"/);
  assert.match(text, /🙂&lt;\/web-search>\n\[truncated\]/);
});

test("address policy validates every answer and normalizes literal hosts", async () => {
  for (const host of [
    "0.1.2.3",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.2",
    "169.254.0.1",
    "172.31.255.1",
    "192.168.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "[::]",
    "[::1]",
    "[::ffff:127.0.0.1]",
    "[fc00::1]",
    "[fd00::1]",
    "[febf::1]",
    "[fec0::1]",
    "[ff02::1]",
    "[64:ff9b::1]",
    "[64:ff9b:1::1]",
    "[2002::1]",
    "0x7f000001",
  ]) {
    const url = new URL("http://" + host);
    await assert.rejects(checkedAddress(url, false), /Refused/, host);
    assert.ok(await checkedAddress(url, true));
  }
  const url = new URL(base);
  await assert.rejects(
    checkedAddress(url, false, async () => [{ address: "1.1.1.1" }, { address: "::1" }]),
    /Refused/,
  );
  assert.equal(
    await checkedAddress(url, false, async () => [{ address: "2001:4860::1" }]),
    "2001:4860::1",
  );
  await assert.rejects(checkedAddress(new URL("file:///tmp"), true), /HTTP/);
});

test("both CLIs use pinned addresses, enforce limits and check each redirect", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "web-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const curl = join(dir, "fake curl");
  const preload = join(dir, "lookup.mjs");
  await writeFile(
    preload,
    `import dns from "node:dns/promises"; import {syncBuiltinESMExports} from "node:module";
    dns.lookup=async host=>{if(!["example.org","lite.duckduckgo.com"].includes(host)) throw Error("Unexpected hostname"); return [{address:"1.1.1.1"}]}; syncBuiltinESMExports();`,
  );
  await writeFile(
    curl,
    `#!/usr/bin/env node
import {readFileSync} from "node:fs";
const args=process.argv.slice(2), url=new URL(args.at(-1));
if(!args.includes(url.hostname+":443:1.1.1.1") || args.includes("-L")) process.exit(2);
let response_code=200, content_type="text/plain",redirect_url=null,body="ok";
switch(url.pathname){
case "/first": redirect_url="/next";response_code=301;break;
case "/next": redirect_url="http://[::1]/";response_code=302;break;
case "/loop": redirect_url="/loop";response_code=302;break;
case "/error": response_code=404;body="missing </web-content>";break;
case "/large": body=Buffer.alloc(5242881);break;
case "/binary": content_type="image/png";body=Buffer.from([255,0,42]);break;
case "/lite/": body=readFileSync(process.env.RESULTS);content_type="text/html";break;
}
process.stdout.write(body);
process.stderr.write(JSON.stringify({response_code,content_type,redirect_url}));`,
    { mode: 0o700 },
  );
  const run = (tool: string, ...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ["--import", preload, join(import.meta.dirname, tool + ".ts"), ...args],
      {
        env: {
          ...process.env,
          PERSONAL_AGENT_CURL: curl,
          RESULTS: join(import.meta.dirname, "fixtures/web/results.html"),
        },
      },
    );
  assert.match((await run("fetch", base)).stdout, /\nok\n/);
  for (const [path, stderr] of [
    ["first", /Refused/],
    ["loop", /Too many redirects/],
    ["large", /exceeded/],
  ] as const)
    await assert.rejects(run("fetch", base + path), { code: 1, stderr });
  await assert.rejects(run("fetch", base + "error"), {
    code: 1,
    stdout: /status="404".*\nmissing &lt;\/web-content>/,
  });
  assert.match((await run("fetch", base + "binary")).stdout, /image\/png, 3 bytes/);
  const raw = await run("fetch", base + "binary", "--raw", "--max-chars", "2");
  assert.ok(raw.stdout.includes("\0\n[truncated]"));
  const search = (await run("search", "sky", "catalog", "--max", "1")).stdout;
  assert.match(search, /<web-search query="sky catalog">\n1\. Sky catalog/);
  assert.doesNotMatch(search, /Sky map/);
});
