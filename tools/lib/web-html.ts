import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import * as v from "valibot";
import { parse } from "./parse.ts";
import { decode } from "./web.ts";

function documentFor(body: Buffer, contentType?: string) {
  const html = decode(body, contentType);
  let { document } = parseHTML(html);
  // Unlike a browser, linkedom adds no html or body element around markup that omits them.
  if (document.documentElement?.tagName !== "HTML")
    ({ document } = parseHTML("<html><body>" + html + "</body></html>"));
  return document as unknown as Document;
}

export function markdown(body: Buffer, url: string, contentType?: string) {
  const document = documentFor(body, contentType);
  for (const noise of document.querySelectorAll(
    "img, iframe, svg, script, style, nav, aside, footer, form, noscript, template, [hidden], [role=navigation], body > header",
  ))
    noise.remove();
  for (const anchor of document.querySelectorAll("a[href]")) {
    const absolute = URL.parse(anchor.getAttribute("href") ?? "", url);
    if (absolute) anchor.setAttribute("href", absolute.href);
  }
  const converter = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
  });
  converter.addRule("table", {
    filter: "table",
    replacement: (_content, node) => {
      const rows = Array.from((node as HTMLTableElement).rows, (row) =>
        Array.from(row.cells, (cell) =>
          converter.turndown(cell.innerHTML).trim().replace(/\s+/g, " ").replaceAll("|", "\\|"),
        ),
      );
      if (!rows.length) return "";
      rows.splice(
        1,
        0,
        rows[0].map(() => "---"),
      );
      return "\n\n" + rows.map((row) => "| " + row.join(" | ") + " |").join("\n") + "\n\n";
    },
  });
  // Several articles mean a listing page, where the first one is only a teaser.
  const articles = document.querySelectorAll("article");
  const main = articles.length === 1 ? articles[0] : document.querySelector("main, [role=main]");
  if (main) return converter.turndown(main.innerHTML);
  const fallback = document.body?.innerHTML ?? "";
  const article = new Readability(document).parse();
  const content = converter.turndown(article?.content || fallback);
  return article?.title && !content.startsWith("# " + article.title)
    ? "# " + article.title + "\n\n" + content
    : content;
}

const compact = (text?: string | null) => text?.replace(/\s+/g, " ").trim() ?? "";

const result = v.object({
  title: v.pipe(v.string(), v.nonEmpty()),
  url: v.pipe(v.string(), v.url()),
  snippet: v.string(),
});
export function searchResults(body: Buffer, status: number, base: string) {
  const document = documentFor(body);
  if (
    [202, 401, 403, 429].includes(status) ||
    document.querySelector(
      '#challenge-form, .anomaly-modal, form[action*="anomaly.js"], #cf-challenge-running',
    ) ||
    /access denied|just a moment|captcha/i.test(document.title)
  )
    throw new Error("Search engine refused the request (block or challenge)");
  if (status < 200 || status >= 300) throw new Error("Search engine returned HTTP " + status);
  const results = [];
  for (const link of document.querySelectorAll("a.result-link[href]")) {
    const row = link.closest("tr");
    if (row?.matches(".result-sponsored")) continue;
    const title = compact(link.textContent);
    let target = URL.parse(link.getAttribute("href") ?? "", base);
    // Organic links go through the engine's /l/ redirect; its other links are ads.
    if (target && /(^|\.)duckduckgo\.com$/.test(target.hostname))
      target = target.pathname === "/l/" ? URL.parse(target.searchParams.get("uddg") ?? "") : null;
    if (!title || !target || !["http:", "https:"].includes(target.protocol)) continue;
    results.push(
      parse(
        result,
        {
          title,
          url: target.href,
          snippet: compact(row?.nextElementSibling?.querySelector(".result-snippet")?.textContent),
        },
        "search result",
      ),
    );
  }
  if (!results.length) throw new Error("Nothing found (no parseable search results)");
  return results;
}
