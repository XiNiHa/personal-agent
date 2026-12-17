import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import * as v from "valibot";
import { notify } from "./lib/notify.ts";
import { parse } from "./lib/parse.ts";
import { pushWorkspace } from "./lib/push.ts";
import { list, recordAttempts } from "./lib/scheduler.ts";
import {
  WatchStateFile,
  awaitsOwner,
  inConversation,
  messages,
  observe,
  stuckThreads,
  threadCondition,
  wakeThread,
} from "./lib/watchdog.ts";
import type { Condition } from "./lib/watchdog.ts";
import {
  load,
  optionalFile,
  readState,
  workspaceConfig,
  workspacePath,
  withStateLock,
  writeState,
  writeStateFile,
} from "./lib/workspace.ts";

const Hooks = v.record(
  v.string(),
  v.union([v.string(), v.strictObject({ url: v.string(), thread: v.string() })]),
);

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function t3(...args: string[]) {
  try {
    const { stdout } = await promisify(execFile)(process.env.PERSONAL_AGENT_T3 || "t3", args, {
      timeout: 15000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const [reason] = String((error as { stderr?: unknown }).stderr ?? "")
      .trim()
      .split("\n");
    throw new Error(reason || message(error).split("\n")[0], { cause: error });
  }
}

async function collect(root: string, dry: boolean | undefined, override?: number) {
  let language = "en";
  const conditions: Condition[] = [];
  // One notification per kind of problem, however many personas it affects.
  const problems = new Map<string, string[]>();
  function problem(kind: string, detail: string) {
    problems.set(kind, [...(problems.get(kind) ?? []), detail]);
  }
  function finish() {
    for (const [kind, details] of problems)
      conditions.push({
        key: JSON.stringify(["problem", kind]),
        scope: "shared",
        threshold: 3,
        title: messages(language).problem,
        body: details.join("\n"),
      });
    return conditions;
  }
  let state, schedule, scheduled;
  try {
    state = await readState(root);
    const config = await workspaceConfig(root);
    language = config.language ?? "en";
    schedule = await load(root, undefined, config);
    scheduled = list(schedule, override ?? Date.now(), state);
  } catch (error) {
    console.error(message(error));
    process.exitCode = 1;
    problem("workspace", message(error));
    return finish();
  }
  if (!dry) {
    let detail;
    try {
      if ((await pushWorkspace(root)) === "rejected")
        detail = "Push rejected: the remote has commits the workspace does not have";
    } catch {
      detail = "Could not push the workspace's commits";
    }
    if (detail) {
      console.error(detail);
      process.exitCode = 1;
      problem("push", detail);
    }
  }
  for (const item of scheduled.filter(({ status }) => status === "failed")) {
    conditions.push({
      key: JSON.stringify(["item", item.persona, item.id, item.occurrence]),
      scope: item.persona,
      threshold: 1,
      title: messages(language).item + (item.text || item.id),
    });
  }
  const configDir = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const due = scheduled.filter((item) => item.status === "due");
  let hooks: v.InferOutput<typeof Hooks> | undefined = {};
  if (due.length) {
    try {
      hooks = parse(
        Hooks,
        JSON.parse((await optionalFile(join(configDir, "personal-agent", "hooks.json"))) || "{}"),
        "hooks.json",
      );
    } catch (error) {
      const text = message(error);
      const detail = text.startsWith("Invalid ") ? text : `Invalid hooks.json: ${text}`;
      console.error(detail);
      process.exitCode = 1;
      problem("hooks", detail);
      hooks = undefined;
    }
  }
  const threads = new Map<string, ReturnType<typeof wakeThread>>();
  for (const scope of [...schedule.personas.map((p) => p.name), "shared"]) {
    const directory = scope === "shared" ? root : join(root, "personas", scope);
    try {
      const listed = await t3("thread", "list", "--project", directory, "--json");
      const hook = hooks && Object.hasOwn(hooks, scope) ? hooks[scope] : undefined;
      if (typeof hook === "object") threads.set(scope, wakeThread(listed, hook.thread));
      for (const thread of stuckThreads(listed)) {
        if (thread.status === "waiting") {
          const shown = await t3("thread", "show", thread.threadId, "--messages", "1", "--json");
          if (!awaitsOwner(shown)) continue;
        }
        conditions.push(threadCondition(thread, scope, language));
      }
    } catch (error) {
      problem("cli", `Cannot check threads for ${scope}: ${message(error)}`);
    }
  }
  for (const { name: persona } of schedule.personas) {
    const items = due.filter((item) => item.persona === persona);
    if (!items.length) continue;
    if (dry) console.log(JSON.stringify({ persona, items }));
    if (!hooks) continue;
    const hook = Object.hasOwn(hooks, persona) ? hooks[persona] : undefined;
    const url = typeof hook === "string" ? hook : hook?.url;
    if (!url) {
      const error = `Missing wake URL for ${persona}`;
      if (!dry) console.error(error);
      problem("missing-hook", error);
      continue;
    }
    if (threads.has(persona)) {
      const thread = threads.get(persona);
      if (!thread) problem("hooks", `The wake thread for ${persona} is not in its project`);
      if (thread?.busy) {
        for (const item of items)
          conditions.push({
            key: JSON.stringify(["delayed", persona, item.id, item.occurrence]),
            scope: persona,
            threshold: 6,
            title: messages(language).delayed + (item.text || item.id),
            link: thread.link,
          });
        continue;
      }
    }
    // A wake starts a fresh session, which ends a conversation the owner is having in the thread.
    // A reminder has a time the owner chose, so it goes out anyway.
    if (typeof hook === "object" && !items.some(({ id }) => id.startsWith("reminder:"))) {
      try {
        // Read after the listing, so that a run which ends in between is seen by one of the two.
        const runs = await optionalFile(
          join(root, ".state/runs.log"),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        if (inConversation(runs, hook.thread, override ?? Date.now())) continue;
      } catch (error) {
        problem("runs", `Cannot read the run log: ${message(error)}`);
      }
    }
    if (dry) continue;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The wake carries no work: the address is its only secret, so the persona asks trusted
        // code for what it owes instead of believing the request.
        body: JSON.stringify({ persona }),
        redirect: "manual",
        signal: AbortSignal.timeout(30000),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      const detail = `Wake failed for ${persona}: ${message(error)}`;
      console.error(detail);
      process.exitCode = 1;
      problem("wake", detail);
      continue;
    }
    state = recordAttempts(state, items, override ?? Date.now());
    await writeState(root, state);
  }
  return finish();
}

async function main() {
  const { values } = parseArgs({
    options: {
      workspace: { type: "string" },
      "dry-run": { type: "boolean" },
      now: { type: "string" },
    },
  });
  const root = await workspacePath(values.workspace);
  const dry = values["dry-run"];
  const override = values.now ? Temporal.Instant.from(values.now).epochMilliseconds : undefined;

  async function run() {
    const conditions = await collect(root, dry, override);
    const path = join(root, ".state/watch.json");
    const previous = parse(
      WatchStateFile,
      JSON.parse((await optionalFile(path)) || "{}"),
      "watchdog state",
    );
    const { next, pending } = observe(conditions, previous);
    if (!dry) await writeStateFile(path, next);
    for (const { key, scope, title, body, link } of pending) {
      if (dry) {
        console.log(JSON.stringify({ scope, title, body, link }));
        continue;
      }
      try {
        await notify(root, scope, { title, body, link });
      } catch (error) {
        console.error(message(error));
        continue;
      }
      next[key].sent = true;
      await writeStateFile(path, next);
    }
  }
  if (dry) await run();
  else await withStateLock(root, run);
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
