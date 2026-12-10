import type { ExtensionContext, UsageRecord } from "@earendil-works/pi-coding-agent";
import { appendFile } from "node:fs/promises";
import type { judgeSession } from "../judge.ts";
import type { Budget, ImageConfig } from "../../tools/lib/workspace.ts";
import { scoped } from "./allowlist.ts";
import { record, type Call } from "./decider.ts";

const money = (value: number) => "$" + value.toFixed(2);
const against = (used: number, limit?: number) =>
  limit === undefined ? count(used) : used + " of " + limit;

type Usage = UsageRecord["usage"];
type Origin = ReturnType<ReturnType<typeof judgeSession>["originReader"]>;

function count(value: number) {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return Math.round(value / 100) / 10 + "K";
  return Math.round(value / 100_000) / 10 + "M";
}

export function runRecord(
  session: string,
  persona: string | undefined,
  origin: Origin,
  limits: Budget | "unreadable" | undefined,
  unattended: (ctx: ExtensionContext, origin: Origin) => boolean,
  project: string | undefined,
  image: ImageConfig | undefined,
) {
  const started = Date.now();
  const thread = process.env.T3CODE_THREAD_ID;
  const counters = {
    delegations: 0,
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
  const minutes = () => Math.floor((Date.now() - started) / 60_000);
  const callsRun = () => counters.calls.allowed + counters.calls.approved;
  const totalCost = () => counters.cost + counters.judge.cost;
  const configured =
    limits === "unreadable" || (limits && Object.keys(limits).length) ? limits : undefined;
  // A child can start before its request record is written, so only a yes is kept.
  let applies = false;
  const budgetFor = (ctx: ExtensionContext) =>
    configured && (applies ||= unattended(ctx, origin)) ? configured : undefined;
  let budgetBlocks = 0;
  return {
    counters,
    image,
    imageLimit() {
      if (image && counters.tools.image >= image.per_run)
        return `This run has used its limit of ${image.per_run} image calls.`;
    },
    imageCost(cost: number) {
      counters.cost += cost;
    },
    delegation(call: Call) {
      switch (call.hostTool) {
        case "delegate_task":
          return true;
        case "t3_thread_launch": {
          const target = record(call.input).projectId;
          return typeof target === "string" && target !== project;
        }
        default:
          return false;
      }
    },
    budgetReason(name: string, delegation: boolean, ctx: ExtensionContext) {
      const budget = budgetFor(ctx);
      if (!budget || scoped.includes(name) || name === "sql") return;
      if (budget === "unreadable")
        return "The workspace's agent.yaml could not be read when this run started, so the run has no budget. Calls that reach outside the workspace do not run. Finish with what you have and say that the owner has to check agent.yaml.";
      let limit;
      const elapsed = minutes();
      if (budget.minutes && elapsed >= budget.minutes)
        limit = against(elapsed, budget.minutes) + " minutes";
      else if (budget.calls && callsRun() >= budget.calls)
        limit = against(callsRun(), budget.calls) + " calls";
      else if (budget.cost && totalCost() >= budget.cost)
        limit = money(totalCost()) + " of " + money(budget.cost);
      else if (delegation && budget.delegations && counters.delegations >= budget.delegations)
        return (
          "This run has started as many delegated tasks as its budget allows: " +
          against(counters.delegations, budget.delegations) +
          "."
        );
      if (limit)
        return (
          "This run has used its budget: " +
          limit +
          ". Calls that reach outside the workspace no longer run. Finish with what you have and say what was left undone."
        );
    },
    budgetBlocked() {
      return ++budgetBlocks === 10;
    },
    get seconds() {
      return Math.round((Date.now() - started) / 1000);
    },
    status(ctx: ExtensionContext) {
      const known = budgetFor(ctx);
      const budget = known === "unreadable" ? undefined : known;
      const { turns, input, cacheRead, cacheWrite, output, calls } = counters;
      const parts = [
        `\n[harness] run: ${against(minutes(), budget?.minutes)} min, ${count(turns)} turns`,
      ];
      const context = ctx.getContextUsage()?.tokens;
      if (context != null) parts.push(`context: ${count(context)} tokens`);
      parts.push(
        `tokens: ${count(input + cacheRead + cacheWrite)} in (${count(cacheRead)} cached), ${count(output)} out`,
      );
      if (budget?.cost) parts.push(`cost: ${money(totalCost())} of ${money(budget.cost)}`);
      else if (totalCost() > 0) parts.push(`cost: ${money(totalCost())}`);
      parts.push(
        `calls: ${against(callsRun(), budget?.calls)} run, ${count(calls.blocked)} not run`,
      );
      if (budget?.delegations)
        parts.push("delegated: " + against(counters.delegations, budget.delegations));
      return parts.join(" | ");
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
    call(tool: string, decision: keyof typeof counters.calls, delegation = false) {
      counters.calls[decision]++;
      if (decision !== "blocked") {
        counters.tools[tool] = (counters.tools[tool] ?? 0) + 1;
        if (delegation) counters.delegations++;
      }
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
      let source, budget;
      try {
        budget = budgetFor(ctx);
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
        budget,
        ...counters,
      };
      await appendFile(path, JSON.stringify(entry) + "\n", { mode: 0o600 }).catch(() => {});
    },
  };
}
