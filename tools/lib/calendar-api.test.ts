import assert from "node:assert/strict";
import test from "node:test";
import * as v from "valibot";
import { calendarBackend, Config } from "./workspace.ts";
import { parse } from "./parse.ts";
import { eventWindow, readCalendar } from "./calendar-api.ts";

test("calendar backend defaults to mcp and accepts only the two backends", () => {
  for (const calendar of [undefined, {}, { backend: "mcp" }, { backend: "api" }])
    assert.equal(
      calendarBackend(parse(Config, { timezone: "UTC", calendar }, "config")),
      calendar?.backend ?? "mcp",
    );
  for (const calendar of [null, [], "api", { backend: "other" }, { extra: true }])
    assert.equal(v.is(Config, { timezone: "UTC", calendar }), false);
});

test("event windows resolve offsets and local times before comparing instants", () => {
  const now = Temporal.Instant.from("2026-04-30T12:00Z");
  const range = (args: Parameters<typeof eventWindow>[0]) =>
    eventWindow(args, "America/New_York", now);
  assert.deepEqual(range({}), { timeMin: "2026-04-30T12:00:00Z", timeMax: "2026-05-07T12:00:00Z" });
  for (const [args, hour] of [
    [{ startTime: "2026-04-30T10:00Z" }, 10],
    [{ startTime: "2026-04-30T10:00+02:00" }, 8],
    [{ startTime: "2026-04-30T10:00" }, 14],
    [{ startTime: "2026-04-30T10:00", timeZone: "Asia/Tokyo" }, 1],
  ] as const)
    assert.equal(range(args).timeMin, `2026-04-30T${String(hour).padStart(2, "0")}:00:00Z`);
  for (const endTime of ["2026-04-30T12:00Z", "2026-04-29T12:00Z"])
    assert.throws(() => range({ endTime }), /endTime must be after/);
  for (const startTime of ["2026-04-30", "invalid", "2026-02-30T10:00"])
    assert.throws(() => range({ startTime }), /Invalid startTime/);
  assert.throws(() => range({ endTime: "invalid" }), /Invalid endTime/);
  assert.throws(() => range({ timeZone: "Nowhere/Else" }), /Invalid timeZone/);
});

const auth = {
  token: "fixture-access",
  containsSecret: (text: string) => text.includes("fixture-sensitive"),
};
const calendarId = "team#work@example.invalid";
const entry = {
  id: "one",
  summary: "Lunch",
  start: { date: "2026-05-01" },
  organizer: { displayName: "Host" },
  attendees: [{ optional: false }],
};
test("builds paginated requests and limits calendar and event fields", async () => {
  let url = new URL("https://example.invalid");
  const call = (input: Parameters<typeof readCalendar>[0], reply: unknown) =>
    readCalendar(input, "UTC", auth, undefined, async (target, init) => {
      url = new URL(String(target));
      assert.equal(url.origin, "https://www.googleapis.com");
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + auth.token);
      return Response.json(reply);
    });
  const cal = { id: calendarId, primary: false };
  assert.deepEqual(
    await call(
      { name: "calendar_list_calendars", args: { pageToken: "next" } },
      { items: [{ ...cal, colorId: "1" }], nextPageToken: "more" },
    ),
    { calendars: [cal], nextPageToken: "more" },
  );
  assert.equal(url.pathname, "/calendar/v3/users/me/calendarList");
  assert.deepEqual(Object.fromEntries(url.searchParams), { maxResults: "250", pageToken: "next" });
  const raw = {
    ...entry,
    privateData: "extra",
    organizer: { ...entry.organizer, id: "extra" },
    attendees: [{ optional: false, comment: "extra" }],
  };
  const events = await call(
    {
      name: "calendar_list_events",
      args: {
        calendarId,
        startTime: "2026-04-30T12:00Z",
        orderBy: "lastModified",
        fullText: "x & y",
        pageSize: 3,
        pageToken: "next",
        eventType: ["birthday", "default"],
      },
    },
    {
      items: [raw],
      summary: "Team",
      timeZone: "UTC",
      accessRole: "reader",
      nextPageToken: "more",
      extra: "extra",
    },
  );
  assert.deepEqual(events, {
    events: [entry],
    summary: "Team",
    timeZone: "UTC",
    accessRole: "reader",
    nextPageToken: "more",
  });
  assert.equal(url.pathname, "/calendar/v3/calendars/team%23work%40example.invalid/events");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    singleEvents: "true",
    timeMin: "2026-04-30T12:00:00Z",
    timeMax: "2026-05-07T12:00:00Z",
    orderBy: "updated",
    maxResults: "3",
    pageToken: "next",
    q: "x & y",
    eventTypes: "default",
  });
  assert.deepEqual(url.searchParams.getAll("eventTypes"), ["birthday", "default"]);
  await call({ name: "calendar_list_events", args: {} }, { items: [] });
  assert.equal(url.searchParams.get("orderBy"), "startTime");
  assert.equal(url.searchParams.get("maxResults"), "100");
  assert.deepEqual(url.searchParams.getAll("eventTypes"), [
    "default",
    "outOfOffice",
    "focusTime",
    "fromGmail",
  ]);
  assert.deepEqual(
    await call({ name: "calendar_get_event", args: { eventId: "one/two" } }, raw),
    entry,
  );
  assert.equal(url.pathname, "/calendar/v3/calendars/primary/events/one%2Ftwo");
});

const getEvent = (send: typeof fetch, signal?: AbortSignal) =>
  readCalendar({ name: "calendar_get_event", args: { eventId: "one" } }, "UTC", auth, signal, send);
test("sanitizes network, HTTP and decoding errors and screens visible data", async () => {
  await assert.rejects(
    getEvent(async () => {
      throw new Error(auth.token);
    }),
    { message: "Calendar API request failed" },
  );
  await assert.rejects(
    getEvent(async (_url, init) => {
      init?.signal?.throwIfAborted();
      return Response.json(entry);
    }, AbortSignal.abort()),
    { message: "Calendar API request failed" },
  );
  for (const [response, message] of [
    [new Response("oops", { status: 404 }), "Calendar API request failed (HTTP 404)"],
    [
      Response.json({ error: { message: "a".repeat(400) } }, { status: 403 }),
      "Calendar API request failed (HTTP 403): " + "a".repeat(300),
    ],
    [new Response("{"), "Invalid Calendar API response"],
    [Response.json({ id: 42 }), "Invalid Calendar API response"],
    [Response.json({ ...entry, description: auth.token }), "Calendar API returned sensitive data"],
    [
      Response.json({ error: { message: "fixture-sensitive" } }, { status: 400 }),
      "Calendar API returned sensitive data",
    ],
  ] as const)
    await assert.rejects(
      getEvent(async () => response),
      { message },
    );
});
