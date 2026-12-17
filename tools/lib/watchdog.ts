import * as v from "valibot";
import type { Notification } from "./notify.ts";
import { parse } from "./parse.ts";

export interface Condition extends Notification {
  key: string;
  scope: string;
  threshold: number;
}

export const WatchStateFile = v.record(
  v.string(),
  v.object({ count: v.number(), sent: v.boolean() }),
);
export type WatchState = v.InferOutput<typeof WatchStateFile>;

export function observe(conditions: Condition[], previous: WatchState) {
  const next: WatchState = Object.create(null);
  const pending: Condition[] = [];
  for (const condition of conditions) {
    const { key, threshold } = condition;
    if (Object.hasOwn(next, key)) continue;
    const count = (previous[key]?.count ?? 0) + 1;
    const sent = previous[key]?.sent ?? false;
    next[key] = { count, sent };
    if (count >= threshold && !sent) pending.push(condition);
  }
  return { next, pending };
}

const titles = {
  en: {
    waiting: "Waiting for you: ",
    failed: "Run failed: ",
    delayed: "Held up: ",
    item: "Could not finish: ",
    problem: "Scheduler problem",
  },
  ko: {
    waiting: "확인이 필요해요: ",
    failed: "실행이 실패했어요: ",
    delayed: "밀리고 있어요: ",
    item: "끝내지 못했어요: ",
    problem: "일정 실행에 문제가 있어요",
  },
};
export function messages(language: unknown) {
  return language === "ko" ? titles.ko : titles.en;
}

const Listed = v.array(
  v.looseObject({
    threadId: v.string(),
    status: v.string(),
    link: v.optional(v.string()),
    settled: v.optional(v.boolean()),
  }),
);
const Stuck = v.object({
  threadId: v.string(),
  title: v.string(),
  link: v.string(),
  status: v.picklist(["waiting", "failed"]),
  latestRunId: v.nullable(v.string()),
});
const Shown = v.object({ thread: v.object({ pendingRequestCount: v.number() }) });
export type StuckThread = v.InferOutput<typeof Stuck>;

const busyStatuses = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export function wakeThread(output: string, id: string) {
  const thread = parse(Listed, JSON.parse(output), "thread list").find(
    (row) => row.threadId === id,
  );
  return thread && { busy: busyStatuses.has(thread.status), link: thread.link };
}

const OwnerRun = v.fallback(
  v.nullable(
    v.pipe(
      v.string(),
      v.parseJson(),
      v.object({ origin: v.literal("owner"), thread: v.string(), at: v.string() }),
    ),
  ),
  null,
);
const conversationPause = 30 * 60_000;

export function inConversation(runs: string, thread: string, now: number) {
  return runs.split("\n").some((line) => {
    const run = parse(OwnerRun, line, "run log");
    if (run?.thread !== thread) return false;
    const since = now - Date.parse(run.at);
    return since >= 0 && since < conversationPause;
  });
}

export function stuckThreads(output: string): StuckThread[] {
  return parse(Listed, JSON.parse(output), "thread list")
    .filter(({ status, settled }) => !settled && (status === "waiting" || status === "failed"))
    .map((thread) => parse(Stuck, thread, "thread"));
}

// T3 also lists a thread as waiting while background work it started is still running.
export function awaitsOwner(output: string) {
  return parse(Shown, JSON.parse(output), "thread details").thread.pendingRequestCount > 0;
}

export function threadCondition(thread: StuckThread, scope: string, language: unknown): Condition {
  return {
    key: JSON.stringify(["thread", thread.threadId, thread.latestRunId, thread.status]),
    threshold: 1,
    scope,
    title: messages(language)[thread.status] + thread.title,
    link: thread.link,
  };
}
