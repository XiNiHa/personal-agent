import type { ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import { appendFile } from "node:fs/promises";
import type { judgeSession } from "../judge.ts";

type Usage = UsageRecord["usage"];
type Origin = ReturnType<ReturnType<typeof judgeSession>["originReader"]>;

export function runRecord(session: string, persona: string | undefined, origin: Origin) {
  const started = Date.now();
  const thread = process.env.T3CODE_THREAD_ID;
  const counters = {
    turns: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    context: undefined as number | undefined,
    calls: { allowed: 0, approved: 0, blocked: 0 },
    tools: Object.create(null) as Record<string, number>,
    judge: { reviews: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  };
  return {
    counters,
    get seconds() {
      return Math.round((Date.now() - started) / 1000);
    },
    context(ctx: ExtensionContext) {
      const tokens = ctx.getContextUsage()?.tokens;
      if (tokens != null) counters.context = Math.max(counters.context ?? 0, tokens);
    },
    response(usage: Usage) {
      counters.turns++;
      this.spend(usage);
    },
    spend(usage: Usage) {
      counters.input += usage.input;
      counters.output += usage.output;
      counters.cacheRead += usage.cacheRead;
      counters.cacheWrite += usage.cacheWrite;
      counters.cost += usage.cost.total;
    },
    call(tool: string, decision: keyof typeof counters.calls) {
      counters.calls[decision]++;
      if (decision !== "blocked") counters.tools[tool] = (counters.tools[tool] ?? 0) + 1;
    },
    review() {
      counters.judge.reviews++;
      return (usage: Usage) => {
        counters.judge.input += usage.input;
        counters.judge.output += usage.output;
        counters.judge.cacheRead += usage.cacheRead;
        counters.judge.cacheWrite += usage.cacheWrite;
        counters.judge.cost += usage.cost.total;
      };
    },
    async finish(path: string, ctx: ExtensionContext) {
      this.context(ctx);
      let source;
      try {
        source = origin(ctx);
      } catch {
        source = undefined;
      }
      const entry = {
        at: new Date().toISOString(),
        thread,
        session,
        persona,
        origin: source,
        seconds: this.seconds,
        ...counters,
      };
      await appendFile(path, JSON.stringify(entry) + "\n", { mode: 0o600 }).catch(() => {});
    },
  };
}
