import * as v from "valibot";
import { hostTool } from "./allowlist.ts";

const searched = v.object({
  isError: v.optional(v.literal(false)),
  input: v.object({ query: v.string() }),
  details: v.object({ loaded: v.array(v.string()) }),
});

// The host can declare one of its tools under two names.
const short = (name: string) => (hostTool(name) || name).toLowerCase();

// Pi's tool search looks only among the tools that are not loaded yet, so a search for a loaded
// one answers as if the tool did not exist.
export function loadedHint(result: unknown, active: string[]) {
  if (!v.is(searched, result)) return;
  const words = result.input.query
    .split(/[^\w-]+/)
    .map(short)
    .filter((word) => word.length >= 5);
  const found = new Set(result.details.loaded.map(short));
  // Of two names for one tool, the later one is the name in use.
  const named = new Map<string, string>();
  for (const name of active) {
    const tool = short(name);
    if (name !== "tool_search" && !found.has(tool) && words.some((word) => tool.includes(word)))
      named.set(tool, name);
  }
  if (named.size)
    return `\nAlready loaded, so the search left them out: ${[...named.values()].slice(0, 8).join(", ")}. If one of them is the tool you were looking for, call it directly.`;
}
