import { createHash } from "node:crypto";

export type Routine = { id: string } & (
  | { schedule: string; days?: string[]; validFor?: number }
  | { every: number }
);
export interface Reminder {
  id: string;
  date: string;
  time: string;
  text: string;
}
export interface Persona {
  name: string;
  routines: Routine[];
  reminders: Reminder[];
}
export interface Adjustment {
  from: string;
  until: string;
  persona?: string;
  routine?: string;
  time?: string;
  skip?: true;
}
export interface Schedule {
  timezone: string;
  personas: Persona[];
  adjustments: Adjustment[];
}
export interface Item {
  persona: string;
  id: string;
  occurrence: string;
  status: "due" | "failed";
  text?: string;
}
interface History {
  completed?: { occurrence: string; at: number };
  attempt?: { occurrence: string; at: number; count: number };
}
export type State = Record<string, History>;

const weekdays = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const retryDelay = 30 * 60_000;
const maxAttempts = 3;
const day = 86_400_000;
function key(persona: string, id: string) {
  return JSON.stringify([persona, id]);
}
function localInstant(date: string, time: string, timezone: string) {
  return Temporal.PlainDate.from(date).toPlainDateTime(time).toZonedDateTime(timezone)
    .epochMilliseconds;
}

// The scheduler asks what to wake a persona for: work already handed over is left alone for a
// while. A woken persona asks what it still owes: that work included, exhausted work excluded.
export function list(schedule: Schedule, now: number, state: State, owed = false): Item[] {
  const today = Temporal.Instant.fromEpochMilliseconds(now)
    .toZonedDateTimeISO(schedule.timezone)
    .toPlainDate();
  const items: Item[] = [];
  function add(persona: string, id: string, occurrence: string, text?: string) {
    const history = state[key(persona, id)];
    if (history?.completed?.occurrence === occurrence) return;
    const attempt = history?.attempt;
    const inFlight = attempt !== undefined && now - attempt.at < retryDelay;
    if (inFlight && !owed) return;
    const failed = !inFlight && attempt?.occurrence === occurrence && attempt.count >= maxAttempts;
    if (failed && owed) return;
    items.push({
      persona,
      id,
      occurrence,
      status: failed ? "failed" : "due",
      ...(text === undefined ? {} : { text }),
    });
  }
  for (const persona of schedule.personas) {
    const adjustmentOn = (date: string, routine: string) =>
      schedule.adjustments.findLast(
        (a) =>
          a.from <= date &&
          date <= a.until &&
          (a.persona === undefined || a.persona === persona.name) &&
          (a.routine === undefined || a.routine === routine),
      );
    for (const routine of persona.routines) {
      const id = "routine:" + routine.id;
      if ("every" in routine) {
        if (adjustmentOn(today.toString(), routine.id)?.skip) continue;
        // Each elapsed interval is its own occurrence, so a failed one is retried in the next.
        const last = state[key(persona.name, id)]?.completed?.at ?? 0;
        const elapsed = Math.floor((now - last) / routine.every);
        if (elapsed >= 1) add(persona.name, id, `${last}:${elapsed}`);
        continue;
      }
      // A late run may belong to an earlier day while that occurrence is still valid.
      const lookback = routine.validFor === undefined ? 0 : Math.ceil(routine.validFor / day);
      for (let back = 0; back <= lookback; back++) {
        const candidate = today.subtract({ days: back });
        const date = candidate.toString();
        const adjustment = adjustmentOn(date, routine.id);
        if (adjustment?.skip) continue;
        if (routine.days && !routine.days.includes(weekdays[candidate.dayOfWeek - 1])) continue;
        const at = localInstant(date, adjustment?.time ?? routine.schedule, schedule.timezone);
        if (at > now) continue;
        if (now - at <= (routine.validFor ?? Infinity)) add(persona.name, id, date);
        break;
      }
    }
    for (const reminder of persona.reminders) {
      if (localInstant(reminder.date, reminder.time, schedule.timezone) <= now) {
        add(persona.name, "reminder:" + reminder.id, reminder.date, reminder.text);
      }
    }
  }
  return items;
}

export function recordAttempts(state: State, items: Item[], now: number): State {
  const next = { ...state };
  for (const { persona, id, occurrence } of items) {
    const k = key(persona, id);
    const previous = state[k]?.attempt;
    const count = previous?.occurrence === occurrence ? previous.count + 1 : 1;
    next[k] = { ...state[k], attempt: { occurrence, count, at: now } };
  }
  return next;
}

export function complete(
  schedule: Schedule,
  state: State,
  persona: string,
  id: string,
  now: number,
): State {
  const k = key(persona, id);
  // Include expired or in-flight work when acknowledging a previous wake.
  const occurrence =
    list(schedule, now, { ...state, [k]: { completed: state[k]?.completed } }).find(
      (item) => item.persona === persona && item.id === id,
    )?.occurrence ?? state[k]?.attempt?.occurrence;
  if (!occurrence) {
    if (state[k]?.completed) return state;
    throw new Error(`No current occurrence for ${persona} ${id}`);
  }
  return { ...state, [k]: { completed: { occurrence, at: now } } };
}

export function reminders(markdown: string): Reminder[] {
  const result = new Map<string, Reminder>();
  for (const line of markdown.split(/\r?\n/)) {
    const match =
      /^\s*(?:[-*+]|\d+[.)])\s+\[ \]\s+(\d{4}-\d\d-\d\d)\s+(\d\d:\d\d)(?:\s+(.*))?$/.exec(line);
    if (!match) continue;
    const [, date, clock, label] = match;
    const text = label?.trim() ?? "";
    const id = createHash("sha256")
      .update(JSON.stringify([date, clock, text]))
      .digest("hex")
      .slice(0, 24);
    result.set(id, { id, date, time: clock, text });
  }
  return [...result.values()];
}
