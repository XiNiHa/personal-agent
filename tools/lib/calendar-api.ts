import * as v from "valibot";
import type { Credentials } from "./mcp-stateless.ts";
import { parse } from "./parse.ts";

export const eventTypes = [
  "default",
  "outOfOffice",
  "focusTime",
  "fromGmail",
  "workingLocation",
  "birthday",
] as const;
const text = v.optional(v.string());
const flag = v.optional(v.boolean());
const id = v.pipe(
  v.string(),
  v.nonEmpty(),
  v.check((s) => s !== "." && s !== ".." && s.isWellFormed()),
);
const calendarId = v.nullish(id);
function argumentsObject<T extends v.ObjectEntries>(entries: T) {
  return v.pipe(
    v.unknown(),
    v.check((value) => !Array.isArray(value)),
    v.strictObject(entries),
  );
}
const listEvents = argumentsObject({
  calendarId,
  startTime: text,
  endTime: text,
  timeZone: text,
  fullText: text,
  orderBy: v.optional(v.picklist(["startTime", "lastModified"])),
  eventType: v.optional(v.array(v.picklist(eventTypes))),
  pageSize: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(250))),
  pageToken: text,
});
export const calendarCall = v.variant("name", [
  v.object({
    name: v.literal("calendar_list_calendars"),
    args: argumentsObject({ pageToken: text }),
  }),
  v.object({ name: v.literal("calendar_list_events"), args: listEvents }),
  v.object({
    name: v.literal("calendar_get_event"),
    args: argumentsObject({ calendarId, eventId: id }),
  }),
]);

const when = v.optional(v.object({ date: text, dateTime: text, timeZone: text }));
const person = { email: text, displayName: text, self: flag };
const event = v.object({
  id: v.string(),
  status: text,
  summary: text,
  description: text,
  location: text,
  start: when,
  end: when,
  organizer: v.optional(v.object(person)),
  attendees: v.optional(
    v.array(v.object({ ...person, responseStatus: text, organizer: flag, optional: flag })),
  ),
  recurringEventId: text,
  eventType: text,
  htmlLink: text,
  hangoutLink: text,
  visibility: text,
  transparency: text,
});
const metadata = { summary: text, timeZone: text, accessRole: text };
const events = v.pipe(
  v.object({ ...metadata, nextPageToken: text, items: v.array(event) }),
  v.transform(({ items, ...rest }) => ({ ...rest, events: items })),
);
const calendars = v.pipe(
  v.object({
    nextPageToken: text,
    items: v.array(
      v.object({
        id: v.string(),
        ...metadata,
        description: text,
        primary: flag,
      }),
    ),
  }),
  v.transform(({ items, ...rest }) => ({ ...rest, calendars: items })),
);
const failure = v.object({ error: v.object({ message: v.string() }) });

export function eventWindow(
  args: v.InferOutput<typeof listEvents>,
  workspaceZone: string,
  now = Temporal.Now.instant(),
) {
  if (args.timeZone !== undefined)
    try {
      Temporal.Now.zonedDateTimeISO(args.timeZone);
    } catch {
      throw new Error("Invalid timeZone. Use an IANA name such as Europe/Paris.");
    }
  function instant(key: "startTime" | "endTime", fallback: Temporal.Instant) {
    const input = args[key];
    if (input === undefined) return fallback;
    try {
      const time = input.split(/[Tt ]/)[1];
      if (!time || input.includes("[")) throw new RangeError();
      if (/[zZ+-]/.test(time)) return Temporal.Instant.from(input);
      return Temporal.PlainDateTime.from(input)
        .toZonedDateTime(args.timeZone ?? workspaceZone)
        .toInstant();
    } catch {
      throw new Error(`Invalid ${key}. Use an ISO 8601 date-time such as 2026-04-30T10:00:00.`);
    }
  }
  const start = instant("startTime", now);
  const end = instant("endTime", start.add({ hours: 168 }));
  if (Temporal.Instant.compare(start, end) >= 0)
    throw new Error("endTime must be after startTime.");
  return { timeMin: start.toString(), timeMax: end.toString() };
}

export async function readCalendar(
  call: v.InferOutput<typeof calendarCall>,
  workspaceZone: string,
  auth: Credentials,
  signal?: AbortSignal,
  send = fetch,
) {
  const query = new URLSearchParams();
  let path: string;
  if (call.name === "calendar_list_calendars") {
    path = "/users/me/calendarList";
    query.set("maxResults", "250");
  } else {
    path = "/calendars/" + encodeURIComponent(call.args.calendarId ?? "primary") + "/events";
    if (call.name === "calendar_get_event") path += "/" + encodeURIComponent(call.args.eventId);
    else {
      const args = call.args;
      for (const [key, value] of Object.entries(eventWindow(args, workspaceZone)))
        query.set(key, value);
      query.set("singleEvents", "true");
      query.set("orderBy", args.orderBy === "lastModified" ? "updated" : "startTime");
      query.set("maxResults", String(args.pageSize ?? 100));
      if (args.fullText !== undefined) query.set("q", args.fullText);
      for (const type of args.eventType ?? eventTypes.slice(0, 4)) query.append("eventTypes", type);
    }
  }
  if ("pageToken" in call.args && call.args.pageToken !== undefined)
    query.set("pageToken", call.args.pageToken);
  const url = new URL("https://www.googleapis.com/calendar/v3" + path);
  url.search = query.toString();
  const timeout = AbortSignal.timeout(30_000);
  let response, body;
  try {
    response = await send(url, {
      redirect: "error",
      headers: { Authorization: "Bearer " + auth.token },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    body = await response.text();
  } catch {
    throw new Error("Calendar API request failed");
  }
  function check(value: unknown) {
    const visible = JSON.stringify(value);
    if (auth.containsSecret(visible) || visible.includes(JSON.stringify(auth.token).slice(1, -1)))
      throw new Error("Calendar API returned sensitive data");
  }
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    if (response.ok) throw new Error("Invalid Calendar API response");
  }
  if (!response.ok) {
    const reason = v.is(failure, value) ? parse(failure, value, "Google error").error.message : "";
    check(reason);
    const message =
      `Calendar API request failed (HTTP ${response.status})` +
      (reason ? ": " + reason.slice(0, 300) : "");
    check(message);
    throw new Error(message);
  }
  let result;
  try {
    if (call.name === "calendar_list_calendars") result = parse(calendars, value, "calendar list");
    else if (call.name === "calendar_get_event") result = parse(event, value, "event");
    else result = parse(events, value, "events");
  } catch {
    throw new Error("Invalid Calendar API response");
  }
  check(result);
  return result;
}
