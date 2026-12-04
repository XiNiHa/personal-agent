// Remove this bridge when Pi supports elicitation. Its native MCP names keep the swap invisible to agents.
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { relative, sep } from "node:path";
import * as v from "valibot";
import { credentials } from "../tools/lib/calendar-auth.ts";
import { request } from "../tools/lib/mcp-stateless.ts";
import { parse } from "../tools/lib/parse.ts";
import { nearestWorkspace, workspaceConfig } from "../tools/lib/workspace.ts";

const batchWindowMs = 300;
const listTimeoutMs = 8000;
const maxDialogLength = 8000;
const toolList = v.object({
  tools: v.array(
    v.object({
      name: v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]+$/)),
      description: v.string(),
      inputSchema: v.looseObject({ type: v.literal("object") }),
      annotations: v.optional(
        v.looseObject({
          readOnlyHint: v.optional(v.boolean()),
          destructiveHint: v.optional(v.boolean()),
          idempotentHint: v.optional(v.boolean()),
          openWorldHint: v.optional(v.boolean()),
        }),
      ),
    }),
  ),
});
const calendarArgs = v.object({ calendarId: v.nullish(v.string()) });
const field = v.strictObject({
  type: v.literal("string"),
  enum: v.array(v.string()),
  title: v.optional(v.string()),
  description: v.optional(v.string()),
  enumNames: v.optional(v.array(v.string())),
});
const form = v.strictObject({
  method: v.literal("elicitation/create"),
  params: v.strictObject({
    mode: v.literal("form"),
    message: v.pipe(v.string(), v.nonEmpty()),
    requestedSchema: v.strictObject({
      type: v.literal("object"),
      required: v.tupleWithRest([v.string()], v.never()),
      properties: v.pipe(
        v.unknown(),
        v.check(
          (value) =>
            !!value &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            Object.keys(value).length === 1,
        ),
        v.record(v.string(), field),
      ),
    }),
  }),
});
const completed = v.object({
  resultType: v.literal("complete"),
  content: v.array(
    v.variant("type", [
      v.object({ type: v.literal("text"), text: v.string() }),
      v.object({ type: v.literal("image"), data: v.string(), mimeType: v.string() }),
    ]),
  ),
  isError: v.optional(v.boolean()),
  structuredContent: v.optional(v.record(v.string(), v.unknown())),
});

function approvalForm(requests: Record<string, unknown>) {
  const entries = Object.entries(requests);
  if (entries.length !== 1) return;
  const [key, raw] = entries[0];
  if (!v.is(form, raw)) return;
  const { message, requestedSchema } = parse(form, raw, "Calendar confirmation").params;
  const [property] = requestedSchema.required;
  if (!Object.hasOwn(requestedSchema.properties, property)) return;
  const choices = requestedSchema.properties[property].enum;
  if (choices.includes("ALLOW_ONCE") && choices.includes("DENY_ONCE"))
    return { key, property, message };
}

function confirmationQueue() {
  type Entry = { message: string; resolve: (value: boolean) => void };
  let pending: Entry[] = [];
  let dialogs = Promise.resolve();
  return (message: string, ctx: ExtensionContext) =>
    new Promise<boolean>((resolve) => {
      pending.push({ message, resolve });
      if (pending.length !== 1) return;
      setTimeout(() => {
        const batch = pending;
        pending = [];
        dialogs = dialogs
          .then(async () => {
            // Split large batches so every approved request fits in the visible prompt.
            while (batch.length) {
              const group = [batch.shift()!];
              let body = group[0].message;
              while (batch.length && body.length + batch[0].message.length + 7 <= maxDialogLength) {
                const next = batch.shift()!;
                group.push(next);
                body += "\n\n───\n\n" + next.message;
              }
              let allow = false;
              try {
                allow = await ctx.ui.confirm(
                  group.length === 1
                    ? "Allow this Calendar request once?"
                    : `Allow these ${group.length} Calendar requests once?`,
                  body,
                );
              } finally {
                for (const item of group) item.resolve(allow === true);
              }
            }
          })
          .catch(() => {
            for (const item of batch) item.resolve(false);
          });
      }, batchWindowMs);
    });
}

export default function calendar(pi: ExtensionAPI, deps = { credentials, request }) {
  pi.on("session_start", async (_event, sessionCtx) => {
    const root = await nearestWorkspace(sessionCtx.cwd);
    if (!root) return;
    const [dir, persona] = relative(root, sessionCtx.cwd).split(sep);
    if (dir !== "personas" || !persona || persona === "shared") return;
    const server = "calendar_" + persona.replace(/[^A-Za-z0-9_]/g, "_");
    const namespace = { name: "mcp__" + server, aliases: [server] };
    const confirm = confirmationQueue();
    let tools;
    try {
      // A slow server must not hold up the start of a session.
      const listed = await deps.request(
        "tools/list",
        {},
        undefined,
        undefined,
        AbortSignal.timeout(listTimeoutMs),
      );
      tools = parse(toolList, listed, "Calendar tools").tools;
    } catch {
      const message = "Could not load Google Calendar tools.";
      if (sessionCtx.hasUI) sessionCtx.ui.notify(message, "warning");
      else console.error(message);
      return;
    }
    // Deferred tools are reachable only through Pi's tool search, which is off unless something
    // turns it on; without it the tools are declared directly.
    const searchable = pi.getAllTools().some((tool) => tool.name === "tool_search");
    for (const tool of tools)
      pi.registerTool({
        name: namespace.name + "__" + tool.name,
        label: tool.name,
        description: tool.description,
        parameters: tool.inputSchema as ToolDefinition["parameters"],
        annotations: tool.annotations,
        namespace,
        exposure: searchable ? "deferred" : "direct",
        async execute(_id, args, signal, _update, ctx) {
          const auth = await deps.credentials(root, persona).catch(() => {
            throw new Error("Calendar authorization failed. Check the persona's Calendar login.");
          });
          let issue: string | undefined;
          const result = await deps.request(
            "tools/call",
            { name: tool.name, arguments: args },
            auth,
            async (requests) => {
              const approval = approvalForm(requests);
              if (!approval) {
                issue = "Unsupported Calendar confirmation request.";
                return Object.fromEntries(
                  Object.keys(requests).map((key) => [key, { action: "decline" }]),
                );
              }
              const { key, property, message } = approval;
              if (
                (tool.name === "list_events" || tool.name === "get_event") &&
                v.is(calendarArgs, args)
              ) {
                const config = await workspaceConfig(root).catch(() => undefined);
                if (
                  config?.personas?.[persona]?.calendar?.read_without_asking?.includes(
                    args.calendarId ?? "primary",
                  )
                )
                  return { [key]: { action: "accept", content: { [property]: "ALLOW_ONCE" } } };
              }
              if (!ctx.hasUI) issue = "This Calendar request needs the owner present.";
              else if (
                message.length > maxDialogLength ||
                !message.trim() ||
                /[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/u.test(message)
              )
                issue = "Calendar confirmation cannot be displayed safely.";
              const allow = !issue && (await confirm(message, ctx));
              return {
                [key]: {
                  action: "accept",
                  content: { [property]: allow ? "ALLOW_ONCE" : "DENY_ONCE" },
                },
              };
            },
            signal,
          );
          if (issue) throw new Error(issue);
          if (!v.is(completed, result)) throw new Error("Invalid Calendar tool result");
          const output = parse(completed, result, "Calendar tool result");
          return {
            content: output.content,
            details: {},
            isError: output.isError,
            structuredContent: output.structuredContent as Awaited<
              ReturnType<ToolDefinition["execute"]>
            >["structuredContent"],
          };
        },
      });
    const active = pi.getActiveTools();
    if (searchable && !active.includes("tool_search"))
      pi.setActiveTools([...active, "tool_search"]);
  });
}
