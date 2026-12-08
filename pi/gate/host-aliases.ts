import type { ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";

type Messages = ContextWithSystemEvent["messages"];

const alias = "mcp__t3_code__";

// The host registers each of its tools under its real name and again under an alias that the
// model is not meant to see.
export function hostAliases(registered: string[]) {
  const names = new Set(registered);
  return new Set(
    registered.filter(
      (name) => name.startsWith(alias) && names.has("mcp__t3-code__" + name.slice(alias.length)),
    ),
  );
}

// Pi hides an alias only while it is active, and the host deactivates it once the real tool is
// loaded. From then on the model is told not to call the alias, a name one character away from
// the tool it needs, so it stops calling the tool.
export function withoutHostAliases(messages: Messages, aliases: Set<string>): Messages {
  const real = <T extends { name: string }>(tools: T[] = []) =>
    tools.filter((tool) => !aliases.has(tool.name));
  return messages.map((message) => {
    if (message.role !== "system") return message;
    const { toolsAdded, toolsRemoved, ...rest } = message;
    const added = real(toolsAdded);
    const removed = real(toolsRemoved);
    if (
      added.length === (toolsAdded?.length ?? 0) &&
      removed.length === (toolsRemoved?.length ?? 0)
    )
      return message;
    return {
      ...rest,
      ...(added.length > 0 && { toolsAdded: added }),
      ...(removed.length > 0 && { toolsRemoved: removed }),
    };
  });
}
