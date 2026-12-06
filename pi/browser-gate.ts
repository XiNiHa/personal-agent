import type { ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import * as v from "valibot";
import { parse } from "../tools/lib/parse.ts";
import { record, type Decider } from "./gate/decider.ts";
import type { judgeSession, Rule } from "./judge.ts";

export function browserTool(name: string) {
  return /^mcp__t3[-_]code__((?:preview_|t3_preview_).+)$/.exec(name)?.[1];
}

const page = v.object({
  tabId: v.optional(v.string()),
  url: v.optional(v.nullable(v.string())),
  accessibilityTree: v.optional(v.string()),
});
type Page = v.InferOutput<typeof page>;
const listing = v.object({
  profiles: v.array(v.object({ id: v.string(), name: v.string() })),
  tabs: v.optional(v.array(v.object({ tabId: v.string(), profileId: v.optional(v.string()) }))),
});
type Args = Record<string, unknown>;
const str = v.string();
const optionalString = v.optional(str);
const num = v.optional(v.number());
const tab = { tabId: optionalString };
const timed = { ...tab, timeoutMs: num };
const locate = { locator: optionalString, selector: optionalString, x: num, y: num };
const open = {
  ...tab,
  open: v.optional(v.boolean()),
  show: v.optional(v.boolean()),
  profileId: optionalString,
  reuseExistingTab: v.optional(v.boolean()),
};
function schemas(rows: Record<string, v.ObjectEntries>) {
  return new Map(Object.entries(rows).map(([name, entries]) => [name, v.strictObject(entries)]));
}
const viewing = schemas({
  preview_status: tab,
  preview_snapshot: {
    ...tab,
    save: v.optional(v.boolean()),
    includeImage: v.optional(v.boolean()),
  },
  preview_wait_for: {
    ...timed,
    locator: optionalString,
    selector: optionalString,
    text: optionalString,
    urlIncludes: optionalString,
  },
  preview_open: open,
  preview_resize: {
    ...timed,
    mode: v.picklist(["fill", "freeform", "preset"]),
    width: num,
    height: num,
    preset: optionalString,
    orientation: optionalString,
  },
  preview_set_appearance: { ...tab, colorScheme: v.picklist(["light", "dark", "system"]) },
  t3_preview_list: { cursor: num, limit: num },
  t3_preview_close: { tabId: str },
});
const actionFields = { ...timed, action: str };
const aimed = { ...actionFields, locator: optionalString, selector: optionalString };
const actions = schemas({
  hover: { ...actionFields, ...locate },
  scroll: { ...actionFields, ...locate, deltaX: num, deltaY: num },
  click: {
    ...aimed,
    button: optionalString,
    clickCount: num,
    modifiers: v.optional(v.array(str)),
  },
  type: { ...aimed, text: str, clear: v.optional(v.boolean()) },
  select: { ...aimed, values: v.array(str) },
  drag: { ...actionFields, source: str, target: str },
  press: { ...actionFields, key: str, modifiers: v.optional(v.array(str)) },
});
const destination = v.union([
  v.strictObject({ kind: v.optional(v.literal("url")), url: str }),
  v.strictObject({
    kind: v.literal("environment-port"),
    port: v.number(),
    path: optionalString,
    protocol: v.optional(v.picklist(["http", "https"])),
  }),
]);
const navigationArgs = v.strictObject({
  ...timed,
  ...open,
  readiness: optionalString,
  url: optionalString,
  port: num,
  target: v.optional(destination),
});
const scriptLimit = 2000;
const scriptArgs = v.strictObject({
  ...tab,
  expression: v.pipe(str, v.nonEmpty()),
  awaitPromise: v.optional(v.boolean()),
});
const dialogArgs = v.strictObject({ ...tab, accept: v.boolean(), promptText: optionalString });

function element(tree: string | undefined, locator: unknown) {
  if (typeof locator !== "string" || !/^aria-ref=[\w-]+$/.test(locator)) return;
  const marker = "[ref=" + locator.slice(9) + "]";
  // Only attributes between the accessible name and its value carry host-issued refs.
  const row = /^\s*- [\w-]+(?: "(?:[^"\\]|\\.)*")?((?: \[[^\]\n]+\])+)(?::.*)?$/;
  const lines = tree?.split("\n").filter((line) => row.exec(line)?.[1].includes(" " + marker));
  if (lines?.length === 1) return lines[0].replace(marker, "").trim();
}

export function browserSession(judge: ReturnType<typeof judgeSession>, profile?: string) {
  const pages = new Map<string, Page>();
  const profileOf = new Map<string, string>();
  let ownProfile: string | undefined;
  const owns = (tabId: string) => ownProfile !== undefined && profileOf.get(tabId) === ownProfile;
  return {
    observe(event: ToolResultEvent, tool: string) {
      const id = typeof event.input.tabId === "string" ? event.input.tabId : "";
      if (tool === "t3_preview_close") profileOf.delete(id);
      if (
        ![
          "preview_snapshot",
          "preview_status",
          "preview_open",
          "preview_navigate",
          "t3_preview_close",
        ].includes(tool)
      )
        return;

      if (tool !== "preview_status") {
        pages.delete(id);
        pages.delete("");
      }
      if (event.isError || tool === "t3_preview_close") return;
      try {
        const wrapper = parse(
          v.optional(v.object({ structuredContent: v.optional(v.unknown()) })),
          event.structuredContent,
          "browser envelope",
        );
        const blocks = event.content.filter((part) => part.type === "text");
        const raw =
          wrapper?.structuredContent ??
          event.structuredContent ??
          JSON.parse(blocks[tool === "preview_snapshot" && blocks.length > 1 ? 1 : 0].text);
        const listed = v.is(listing, raw) ? raw : undefined;
        // The host looks a profile up by id first and then by name, whatever the case.
        if (listed && profile)
          ownProfile = (
            listed.profiles.find((p) => p.id === profile) ??
            listed.profiles.find((p) => p.name.toLowerCase() === profile.toLowerCase())
          )?.id;
        const result = parse(page, raw, "browser page");
        // An open that reuses a tab leaves it in the profile it had, whatever profile was asked for.
        const actual = listed?.tabs?.find((row) => row.tabId === result.tabId)?.profileId;
        const asked = profile !== undefined && event.input.profileId === profile;
        if (
          tool === "preview_open" &&
          result.tabId &&
          actual !== undefined &&
          (asked || profileOf.has(result.tabId))
        )
          profileOf.set(result.tabId, actual);
        const key = result.tabId ?? id;
        if (id && key !== id) return;
        const cached = pages.get(key);
        const next =
          tool === "preview_status" && cached?.url === result.url && cached
            ? cached
            : {
                url: result.url,
                accessibilityTree:
                  tool === "preview_snapshot" ? result.accessibilityTree : undefined,
              };
        pages.set(key, next);
        if (!id) pages.set("", next);
      } catch {
        pages.delete(id);
      }
    },
    async decide(tool: string, args: Args, ctx: ExtensionContext): Promise<Rule> {
      const named = typeof args.tabId === "string" ? args.tabId : undefined;
      const ownTab = named !== undefined && owns(named);
      const reopens = ownTab && args.reuseExistingTab !== false;
      // A tab opened without a profile gets the owner's own logins.
      const opens = profile && args.profileId === profile && (named === undefined || ownTab);
      if (tool === "preview_open" && !reopens && !opens) {
        // The profile behind an id seen earlier may have been renamed since.
        if (profile && ownProfile !== undefined && args.profileId === ownProfile)
          return [
            "block",
            `Give this assistant's browser profile by its name. Pass profileId "${profile}".`,
          ];
        if (profile && judge.unattended(ctx))
          return [
            "block",
            `The owner is not present, so tabs open only with this assistant's own browser profile. Pass profileId "${profile}".`,
          ];
        return [
          "ask",
          profile
            ? `Open tabs with this assistant's own browser profile, ${profile}.`
            : "Opening a browser tab outside a persona session needs approval",
          JSON.stringify({ tool, arguments: args }, null, 2),
        ];
      }
      const action = tool === "preview_act" && typeof args.action === "string" ? args.action : "";
      const schema = actions.get(action);
      const validAction =
        schema &&
        v.is(schema, args) &&
        (!["click", "type", "select"].includes(action) || "locator" in args !== "selector" in args);
      if (tool === "preview_act" && !validAction)
        return [
          "block",
          "Use hover, scroll, click, type, select, drag or press, and give the element by its ref from a snapshot or by a selector.",
        ];
      const validScript = tool === "preview_evaluate" && v.is(scriptArgs, args);
      if (validScript && args.expression.length > scriptLimit)
        return ["block", `Keep the expression within ${scriptLimit} characters.`];
      if (named !== undefined && !owns(named) && tool !== "preview_open")
        return [
          "ask",
          "This tab was not opened with this assistant's browser profile",
          JSON.stringify({ tool, arguments: args }, null, 2),
        ];
      const navigation =
        tool === "preview_navigate" ||
        (tool === "preview_open" && ("url" in args || "target" in args || "port" in args));
      const view = viewing.get(tool);
      if (!navigation && view && v.is(view, args)) return ["allow", "Browser viewing"];
      if (validAction && (action === "hover" || action === "scroll"))
        return ["allow", "Browser movement"];
      const current = pages.get(typeof args.tabId === "string" ? args.tabId : "");
      const fields = { ...args };
      let missing = false;
      if (tool === "preview_act") {
        for (const field of ["locator", "source", "target"]) {
          const value = args[field];
          if (typeof value !== "string" || !value.startsWith("aria-ref=")) continue;
          const line = element(current?.accessibilityTree, value);
          fields[field] = line ? { snapshotLine: line } : { unresolved: value };
          if (!line) missing = true;
        }
      }
      const call = { tool, pageUrl: current?.url, arguments: fields };
      if (missing)
        return ["block", "Take a snapshot of the tab first, then target the element by its ref."];
      const validNavigation =
        navigation &&
        v.is(navigationArgs, args) &&
        ["url", "port", "target"].filter((key) => key in args).length === 1;
      const validDialog = tool === "preview_dialog" && v.is(dialogArgs, args);
      if (!validAction && !validNavigation && !validDialog && !validScript)
        return ["ask", "Browser tool needs approval", JSON.stringify(call, null, 2)];
      return judge.decide(call, ctx);
    },
  };
}

export function browserDecider(browser: ReturnType<typeof browserSession>): Decider {
  return {
    family: "browser",
    claims: ({ name }) => browserTool(name) !== undefined,
    async decide({ name, input, ctx }) {
      const args = record(input);
      return { rule: await browser.decide(browserTool(name)!, args, ctx), audited: true };
    },
    observe: (result, { name }) => browser.observe(result, browserTool(name)!),
  };
}
