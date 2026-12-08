import * as v from "valibot";
import { hostTool } from "./allowlist.ts";

const searched = v.object({
  isError: v.optional(v.literal(false)),
  input: v.object({ query: v.string() }),
  details: v.object({ loaded: v.array(v.string()) }),
});

// A query can name a host tool with or without the host's prefix.
const short = (name: string) => (hostTool(name) || name).toLowerCase();

// Pi's tool search looks only among the tools that are not loaded yet, so a search for a loaded
// one answers as if the tool did not exist.
export function loadedHint(result: unknown, active: string[], aliases: Set<string>) {
  if (!v.is(searched, result)) return;
  const words = result.input.query
    .split(/[^\w-]+/)
    .map(short)
    .filter((word) => word.length >= 5);
  const found = new Set(result.details.loaded.map(short));
  const named = active.filter((name) => {
    const tool = short(name);
    return (
      name !== "tool_search" &&
      !aliases.has(name) &&
      !found.has(tool) &&
      words.some((word) => tool.includes(word))
    );
  });
  if (named.length)
    return `\nAlready loaded, so the search left them out: ${named.slice(0, 8).join(", ")}. If one of them is the tool you were looking for, call it directly.`;
}
