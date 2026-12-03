import assert from "node:assert/strict";
import test from "node:test";
import { complete, list, recordAttempts, reminders } from "./scheduler.ts";
import type { Schedule, State } from "./scheduler.ts";

function fixture(): Schedule {
  return {
    timezone: "Asia/Seoul",
    adjustments: [],
    personas: [
      {
        name: "home",
        reminders: [],
        routines: [
          {
            id: "brief",
            schedule: "11:00",
            validFor: 6 * 3600000,
            days: ["mon", "tue", "wed", "thu", "fri"],
          },
        ],
      },
    ],
  };
}
const local = (stamp: string) => Date.parse(stamp + ":00+09:00");

test("late starts include both validity endpoints and respect weekdays", () => {
  const plan = fixture();
  for (const [stamp, count] of [
    ["2026-12-04T10:59", 0],
    ["2026-12-04T11:00", 1],
    ["2026-12-04T15:00", 1],
    ["2026-12-04T17:00", 1],
    ["2026-12-04T17:01", 0],
    ["2026-12-05T12:00", 0],
  ] as const)
    assert.equal(list(plan, local(stamp), {}).length, count, stamp);
});
test("adjustments use local inclusive dates, target filters and file order", () => {
  const plan = fixture();
  plan.personas[0].routines.push({ id: "later", schedule: "14:00" });
  plan.personas.push({ ...plan.personas[0], name: "office" });
  const range = { from: "2026-12-02", until: "2026-12-03", persona: "home", routine: "brief" };
  plan.adjustments = [
    { ...range, skip: true },
    { ...range, time: "08:00" },
  ];
  for (const day of ["01", "02", "03", "04"]) {
    const items = list(plan, local(`2026-12-${day}T09:00`), {});
    assert.deepEqual(
      items.map((i) => [i.persona, i.id]),
      ["02", "03"].includes(day) ? [["home", "routine:brief"]] : [],
    );
  }
  plan.adjustments.reverse();
  for (const day of ["01", "02", "03", "04"]) {
    const items = list(plan, local(`2026-12-${day}T15:00`), {});
    assert.equal(items.length, ["02", "03"].includes(day) ? 3 : 4);
    assert.equal(
      items.some((i) => i.persona === "home" && i.id === "routine:brief"),
      ["01", "04"].includes(day),
    );
  }
});
test("intervals are initially due, restart at completion and honor skips", () => {
  const plan = fixture();
  plan.personas[0].routines = [{ id: "sync", every: 3600000 }];
  const now = local("2026-12-04T12:00");
  assert.equal(list(plan, now, {}).length, 1);
  const state = complete(plan, {}, "home", "routine:sync", now);
  assert.equal(list(plan, now + 3599999, state).length, 0);
  assert.equal(list(plan, now + 3600000, state).length, 1);
  plan.adjustments = [{ from: "2026-12-04", until: "2026-12-04", skip: true }];
  assert.equal(list(plan, now + 3600000, state).length, 0);
});
test("reminder identity survives reordering and overdue reminders persist until done", () => {
  const plan = fixture();
  const line = "- [ ] 2026-12-01 09:00 Call dentist";
  const tasks = reminders(
    [line, "- [x] 2026-12-01 09:00 Completed", "- [ ] 2026-12-02 Later", "- [ ] Unscheduled"].join(
      "\n",
    ),
  );
  assert.deepEqual(tasks, reminders("\n" + line));
  assert.equal(tasks.length, 1);
  assert.notEqual(tasks[0].id, reminders(line + " again")[0].id);
  plan.personas[0] = { name: "home", reminders: tasks, routines: [] };
  assert.equal(list(plan, local("2026-12-01T08:59"), {}).length, 0);
  const now = local("2026-12-04T12:00");
  const [item] = list(plan, now, {});
  assert.equal(item.text, "Call dentist");
  assert.deepEqual(list(plan, now, complete(plan, {}, "home", item.id, now)), []);
});
test("retry suppression, terminal failure and completion are occurrence-specific", () => {
  const plan = fixture();
  let now = local("2026-12-03T12:00");
  let state: State = {};
  for (let i = 0; i < 3; i++) {
    const items = list(plan, now, state);
    assert.equal(items[0].status, "due");
    state = recordAttempts(state, items, now);
    assert.deepEqual(list(plan, now + 1799999, state), []);
    now += 1800000;
  }
  assert.equal(list(plan, now, state)[0].status, "failed");
  const tomorrow = local("2026-12-04T12:00");
  assert.equal(list(plan, tomorrow, state)[0].status, "due");
  state = complete(plan, state, "home", "routine:brief", now);
  assert.deepEqual(list(plan, now, state), []);
  assert.equal(list(plan, tomorrow, state)[0].status, "due");
});
test("validity that crosses midnight keeps the earlier day's occurrence due", () => {
  const plan = fixture();
  plan.personas[0].routines = [{ id: "night", schedule: "22:00", validFor: 6 * 3600000 }];
  const late = local("2026-12-04T01:00");
  assert.deepEqual(
    list(plan, late, {}).map((item) => item.occurrence),
    ["2026-12-03"],
  );
  assert.deepEqual(list(plan, late, complete(plan, {}, "home", "routine:night", late)), []);
  assert.deepEqual(list(plan, local("2026-12-04T04:01"), {}), []);
  assert.deepEqual(
    list(plan, local("2026-12-04T22:00"), {}).map((item) => item.occurrence),
    ["2026-12-04"],
  );
  plan.adjustments = [{ from: "2026-12-03", until: "2026-12-03", skip: true }];
  assert.deepEqual(list(plan, late, {}), []);
});
test("a failed interval is retried in the next interval, and never while in flight", () => {
  const plan = fixture();
  plan.personas[0].routines = [{ id: "sync", every: 6 * 3600000 }];
  let now = local("2026-12-04T12:00");
  let state: State = {};
  for (let i = 0; i < 3; i++) {
    state = recordAttempts(state, list(plan, now, state), now);
    now += 1800000;
  }
  assert.equal(list(plan, now, state)[0].status, "failed");
  const next = local("2026-12-04T18:00");
  assert.equal(list(plan, next, state)[0].status, "due");
  state = recordAttempts(state, list(plan, next, state), next);
  assert.deepEqual(list(plan, next + 1799999, state), []);
});
test("DST gaps shift forward and folds select the first instant; validity uses elapsed time", () => {
  const plan = fixture();
  plan.timezone = "America/New_York";
  for (const [schedule, instant] of [
    ["02:30", "2026-03-08T07:30Z"],
    ["01:30", "2026-11-01T05:30Z"],
  ]) {
    plan.personas[0].routines = [{ id: "brief", schedule, validFor: 3600000 }];
    const at = Date.parse(instant);
    assert.equal(list(plan, at - 1, {}).length, 0);
    assert.equal(list(plan, at, {}).length, 1);
    assert.equal(list(plan, at + 3600000, {}).length, 1);
    assert.equal(list(plan, at + 3600001, {}).length, 0);
  }
});

test("a woken persona sees the work handed to it, until it is done or exhausted", () => {
  const plan = fixture();
  const at = local("2026-12-07T11:00");
  let state: State = recordAttempts({}, list(plan, at, {}), at);
  assert.deepEqual(list(plan, at + 1000, state), []);
  assert.deepEqual(
    list(plan, at + 1000, state, true).map((item) => [item.id, item.status]),
    [["routine:brief", "due"]],
  );
  const done = complete(plan, state, "home", "routine:brief", at);
  assert.deepEqual(list(plan, at + 1000, done, true), []);
  for (const minutes of [30, 60]) {
    const now = at + minutes * 60_000;
    state = recordAttempts(state, list(plan, now, state), now);
  }
  const later = at + 90 * 60_000;
  assert.deepEqual(
    list(plan, later, state).map((item) => item.status),
    ["failed"],
  );
  assert.deepEqual(list(plan, later, state, true), []);
});
