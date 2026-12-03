import { parseArgs } from "node:util";
import { count, download, wrap } from "./lib/web.ts";
import { searchResults } from "./lib/web-html.ts";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { max: { type: "string", default: "8" } },
  });
  const query = positionals.join(" ").trim();
  if (!query) throw new Error("Usage: search.ts QUERY... [--max N]");
  const max = count(values.max, "max");
  const endpoint = new URL("https://lite.duckduckgo.com/lite/");
  endpoint.searchParams.set("q", query);
  const { url: finalURL, status, body } = await download(endpoint.href);
  const results = searchResults(body, status, finalURL).slice(0, max);
  process.stdout.write(
    wrap(
      "web-search",
      { query },
      results
        .map(({ title, url, snippet }, i) =>
          [String(i + 1) + ". " + title, url, snippet].filter(Boolean).join("\n"),
        )
        .join("\n\n"),
    ),
  );
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
