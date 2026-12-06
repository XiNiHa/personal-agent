import assert from "node:assert/strict";
import test from "node:test";
import {
  awaitsOwner,
  messages,
  observe,
  stuckThreads,
  threadCondition,
  wakeThread,
} from "./watchdog.ts";
import type { Condition } from "./watchdog.ts";

test("observations debounce, retry until delivery, and reset after clearing", () => {
  const fast: Condition = { key: "a", scope: "reader", threshold: 1, title: "Waiting" };
  const slow = { ...fast, key: "b", threshold: 3 };
  const tick = (previous = {}) => observe([fast, slow, fast], previous);
  const first = tick();
  assert.deepEqual(first.pending, [fast]);
  const second = tick(first.next);
  assert.deepEqual(second.pending, [fast]);
  second.next.a.sent = true;
  const third = tick(second.next);
  assert.deepEqual(third.pending, [slow]);
  third.next.b.sent = true;
  assert.deepEqual(tick(third.next).pending, []);
  const cleared = observe([], third.next);
  assert.deepEqual(tick(cleared.next).pending, [fast]);
});

test("thread status, settlement, run identity and language determine alerts", () => {
  const thread = {
    threadId: "one",
    latestRunId: "run",
    title: "Inbox",
    link: "https://example.org/thread",
    status: "waiting",
    settled: false,
  };
  const output = JSON.stringify([
    thread,
    { ...thread, settled: true },
    { ...thread, status: "running" },
    { ...thread, latestRunId: "two", status: "failed" },
  ]);
  const stuck = stuckThreads(output);
  assert.deepEqual(
    stuck.map(({ status, latestRunId }) => [status, latestRunId]),
    [
      ["waiting", "run"],
      ["failed", "two"],
    ],
  );
  const [waiting, failed] = stuck.map((item) => threadCondition(item, "reader", "ko"));
  assert.equal(waiting.title, "확인이 필요해요: Inbox");
  assert.equal(waiting.scope, "reader");
  assert.equal(waiting.link, thread.link);
  assert.equal(failed.title, "실행이 실패했어요: Inbox");
  assert.notEqual(waiting.key, failed.key);
  assert.equal(threadCondition(stuck[0], "shared", "unknown").title, "Waiting for you: Inbox");
  assert.deepEqual(messages(undefined), messages("en"));
});

const shown = (pendingRequestCount: unknown) => JSON.stringify({ thread: { pendingRequestCount } });

test("a waiting thread needs the owner only while it has a pending request", () => {
  assert.equal(awaitsOwner(shown(1)), true);
  assert.equal(awaitsOwner(shown(0)), false);
  assert.throws(() => awaitsOwner(shown(undefined)), /pendingRequestCount/);
});

test("only active statuses hold the named wake thread", () => {
  for (const [busy, statuses] of [
    [true, ["preparing", "queued", "starting", "running", "waiting"]],
    [false, ["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back", "future"]],
  ] as const) {
    for (const status of statuses) {
      const output = JSON.stringify([
        { threadId: "other", status: "running" },
        { threadId: "target", status },
      ]);
      assert.equal(wakeThread(output, "target")?.busy, busy, status);
      assert.equal(wakeThread(output, "absent"), undefined);
    }
  }
});
