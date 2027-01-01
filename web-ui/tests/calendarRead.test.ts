import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createCalendarReadView,
  filterByDate,
  filterByWindow,
  normalizeCalendarEvent,
  normalizeCalendarEvents,
  parseEventTimestamp,
  type CalendarEvent,
  type CalendarEventInput,
} from "../lib/calendarRead";

const base = Date.UTC(2026, 0, 15, 17, 0, 0); // 2026-01-15T17:00:00Z

describe("calendarRead — parseEventTimestamp", () => {
  it("accepts finite numbers as epoch ms", () => {
    assert.equal(parseEventTimestamp(base), base);
    assert.equal(parseEventTimestamp(0), 0);
    assert.equal(parseEventTimestamp(1705299600), 1705299600);
  });

  it("accepts ISO-8601 strings", () => {
    assert.equal(parseEventTimestamp("2026-01-15T17:00:00Z"), base);
  });

  it("rejects non-finite numbers, empty/garbage strings, and null/undefined", () => {
    assert.equal(parseEventTimestamp(Number.NaN), null);
    assert.equal(parseEventTimestamp(Number.POSITIVE_INFINITY), null);
    assert.equal(parseEventTimestamp(""), null);
    assert.equal(parseEventTimestamp("   "), null);
    assert.equal(parseEventTimestamp("not a date"), null);
    assert.equal(parseEventTimestamp(null), null);
    assert.equal(parseEventTimestamp(undefined), null);
    assert.equal(parseEventTimestamp(true), null);
  });
});

describe("calendarRead — normalizeCalendarEvent", () => {
  it("normalizes a complete record and trims strings", () => {
    const event = normalizeCalendarEvent({
      id: "  evt-1  ",
      title: "  Standup  ",
      start: base,
      end: base + 30 * 60_000,
      allDay: false,
      timeZone: " America/New_York ",
      location: " Room 4 ",
      description: " daily sync ",
    });
    assert.deepEqual(event, {
      id: "evt-1",
      title: "Standup",
      startsAt: base,
      endsAt: base + 30 * 60_000,
      allDay: false,
      timeZone: "America/New_York",
      location: "Room 4",
      description: "daily sync",
    });
  });

  it("drops records with missing or blank id or title", () => {
    assert.equal(normalizeCalendarEvent({ title: "x", start: base }), null);
    assert.equal(normalizeCalendarEvent({ id: "  ", title: "x", start: base }), null);
    assert.equal(normalizeCalendarEvent({ id: "a", title: "   ", start: base }), null);
    assert.equal(normalizeCalendarEvent({ id: "a", title: 42, start: base }), null);
  });

  it("drops records with missing or unparsable start", () => {
    assert.equal(normalizeCalendarEvent({ id: "a", title: "t" }), null);
    assert.equal(normalizeCalendarEvent({ id: "a", title: "t", start: "garbage" }), null);
    assert.equal(normalizeCalendarEvent({ id: "a", title: "t", start: null }), null);
  });

  it("falls back to start when end is absent or malformed", () => {
    const noEnd = normalizeCalendarEvent({ id: "a", title: "t", start: base });
    assert.equal(noEnd?.endsAt, base);
    const badEnd = normalizeCalendarEvent({ id: "a", title: "t", start: base, end: "oops" });
    assert.equal(badEnd?.endsAt, base);
  });

  it("keeps allDay only when literally true", () => {
    const ev = normalizeCalendarEvent({ id: "a", title: "t", start: base, allDay: "true" });
    assert.equal(ev?.allDay, false);
    const ev2 = normalizeCalendarEvent({ id: "a", title: "t", start: base, allDay: true });
    assert.equal(ev2?.allDay, true);
  });

  it("ignores unknown fields", () => {
    const ev = normalizeCalendarEvent({
      id: "a",
      title: "t",
      start: base,
      attendees: ["x@y.z"],
      recurrence: "daily",
    });
    assert.deepEqual(Object.keys(ev ?? {}), ["id", "title", "startsAt", "endsAt", "allDay"]);
  });
});

describe("calendarRead — normalizeCalendarEvents", () => {
  it("sorts by start time and skips unusable records", () => {
    const inputs: Array<CalendarEventInput | string | null> = [
      { id: "b", title: "Later", start: base + 60_000 },
      "not-an-object",
      null,
      { id: "c", title: "", start: base },
      { id: "a", title: "Earlier", start: base - 60_000 },
      { id: "d", title: "Middle", start: base },
    ];
    const events = normalizeCalendarEvents(inputs as readonly CalendarEventInput[]);
    assert.deepEqual(
      events.map((e) => e.id),
      ["a", "d", "b"]
    );
  });
});

describe("calendarRead — filterByWindow", () => {
  const events = normalizeCalendarEvents([
    { id: "early", title: "E", start: base - 3600_000 },
    { id: "mid", title: "M", start: base },
    { id: "late", title: "L", start: base + 3600_000 },
  ]);

  it("applies the half-open window [after, before)", () => {
    const windowed = filterByWindow(events, { after: base, before: base + 3600_000 });
    assert.deepEqual(
      windowed.map((e) => e.id),
      ["mid"]
    );
  });

  it("omitted bounds are unbounded", () => {
    assert.equal(filterByWindow(events).length, 3);
    assert.equal(filterByWindow(events, { after: base }).length, 2);
    assert.equal(filterByWindow(events, { before: base }).length, 1);
  });

  it("inverted window yields nothing", () => {
    assert.deepEqual(filterByWindow(events, { after: base + 1000, before: base }), []);
  });
});

describe("calendarRead — filterByDate", () => {
  it("keeps only events starting on the given local date", () => {
    const events = normalizeCalendarEvents([
      { id: "day1", title: "A", start: Date.UTC(2026, 0, 15, 8, 0, 0) },
      { id: "day2", title: "B", start: Date.UTC(2026, 0, 16, 8, 0, 0) },
    ]);
    const sameDay = filterByDate(events, new Date(Date.UTC(2026, 0, 15, 23, 0, 0)));
    assert.deepEqual(
      sameDay.map((e) => e.id),
      ["day1"]
    );
  });
});

describe("calendarRead — createCalendarReadView", () => {
  it("exposes a frozen window spanning first start to last end", () => {
    const view = createCalendarReadView([
      { id: "a", title: "First", start: base, end: base + 30 * 60_000 },
      { id: "b", title: "Second", start: base + 3600_000, end: base + 5400_000 },
    ]);
    assert.equal(view.window.start, base);
    assert.equal(view.window.end, base + 5400_000);
    assert.deepEqual(
      view.events.map((e) => e.id),
      ["a", "b"]
    );
    assert.throws(() => {
      (view.events as CalendarEvent[]).sort((a, b) => b.startsAt - a.startsAt);
    });
  });

  it("empty source yields an empty frozen view", () => {
    const view = createCalendarReadView([]);
    assert.deepEqual(view.events, []);
    assert.deepEqual(view.window, { start: 0, end: 0 });
  });
});
