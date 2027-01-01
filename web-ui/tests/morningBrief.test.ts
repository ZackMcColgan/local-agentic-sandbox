import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildMorningBrief,
  formatMorningBrief,
  normalizeCalendarEvent,
  normalizeCalendarEvents,
  resolveBriefWindow,
} from "../lib/morningBrief";
import type { EmailMessageInput } from "../lib/emailRead";

const base = Date.UTC(2026, 0, 15, 9, 30, 0);

describe("morningBrief - normalizeCalendarEvent", () => {
  it("normalizes a well-formed event", () => {
    const event = normalizeCalendarEvent({
      title: "  Team   sync ",
      startsAt: base,
      endsAt: base + 3_600_000,
      location: "Room 4",
      description: "Weekly check-in",
    });
    assert.deepEqual(event, {
      title: "Team sync",
      startsAt: base,
      endsAt: base + 3_600_000,
      location: "Room 4",
      description: "Weekly check-in",
    });
  });
  it("drops records with no title or no parsable start", () => {
    assert.equal(normalizeCalendarEvent({ title: "  ", startsAt: base }), null);
    assert.equal(normalizeCalendarEvent({ title: "x", startsAt: "not a date" }), null);
    assert.equal(normalizeCalendarEvent(null), null);
  });
  it("omits endsAt when missing or before the start", () => {
    assert.equal(normalizeCalendarEvent({ title: "x", startsAt: base })?.endsAt, undefined);
    assert.equal(
      normalizeCalendarEvent({ title: "x", startsAt: base, endsAt: base - 1 })?.endsAt,
      undefined
    );
  });
  it("caps long titles", () => {
    const event = normalizeCalendarEvent({ title: "t".repeat(500), startsAt: base });
    assert.equal(event?.title.length, 201);
    assert.ok(event?.title.endsWith("\u2026"));
  });
});

describe("morningBrief - normalizeCalendarEvents", () => {
  it("sorts ascending and caps the count", () => {
    const events = normalizeCalendarEvents(
      [
        { title: "late", startsAt: base + 2 },
        null,
        { title: "early", startsAt: base },
        { title: "mid", startsAt: base + 1 },
      ],
      2
    );
    assert.deepEqual(
      events.map((e) => e.title),
      ["early", "mid"]
    );
  });
});

describe("morningBrief - resolveBriefWindow", () => {
  it("defaults to the 24h window ending at now", () => {
    assert.deepEqual(resolveBriefWindow({ now: base }), { after: base - 86_400_000, before: base });
  });
  it("honours explicit bounds", () => {
    assert.deepEqual(resolveBriefWindow({ now: base, after: 10, before: 20 }), {
      after: 10,
      before: 20,
    });
  });
});

const inbox: EmailMessageInput[] = [
  {
    id: "m1",
    subject: "Deploy report",
    receivedAt: base - 3_600_000,
    unread: true,
    from: "ops@example.com",
  },
  { id: "m2", subject: "Read later", receivedAt: base - 7_200_000, unread: false },
  { id: "m3", subject: "Old news", receivedAt: base - 2 * 86_400_000, unread: true },
  { id: "bad", subject: 42 },
];

describe("morningBrief - buildMorningBrief", () => {
  const brief = buildMorningBrief(
    [{ title: "Standup", startsAt: base }],
    inbox,
    [
      { id: "f1", key: "release-window", value: "  Tuesdays\nbefore noon ", updatedAt: "" },
      { id: "f2", key: "k", value: "v", updatedAt: "" },
    ],
    { now: base }
  );
  it("marks content and freezes the result", () => {
    assert.equal(brief.date, "2026-01-15");
    assert.equal(brief.hasContent, true);
    assert.throws(() => {
      (brief as { date: string }).date = "changed";
    });
  });
  it("collapses fact whitespace", () => {
    assert.equal(brief.memory.facts.length, 2);
    assert.equal(brief.memory.facts[0].value, "Tuesdays before noon");
  });
  it("reports email counts over the window", () => {
    assert.equal(brief.email.unreadCount, 1);
    assert.equal(brief.email.totalCount, 2);
    assert.equal(brief.email.unread[0].id, "m1");
  });
  it("honours maxFacts", () => {
    const capped = buildMorningBrief(
      [],
      [],
      [
        { id: "a", key: "a", value: "1", updatedAt: "" },
        { id: "b", key: "b", value: "2", updatedAt: "" },
      ],
      { now: base, maxFacts: 1 }
    );
    assert.equal(capped.memory.facts.length, 1);
  });
  it("produces an empty brief when nothing is actionable", () => {
    const empty = buildMorningBrief([], [], [], { now: base });
    assert.equal(empty.hasContent, false);
    assert.equal(empty.email.totalCount, 0);
    assert.equal(empty.memory.facts.length, 0);
  });
});

describe("morningBrief - formatMorningBrief", () => {
  it("renders a readable digest", () => {
    const brief = buildMorningBrief(
      [{ title: "Standup", startsAt: base, location: "Zoom" }],
      inbox.slice(0, 1),
      [{ id: "f", key: "k", value: "v", updatedAt: "" }],
      { now: base }
    );
    const text = formatMorningBrief(brief);
    assert.match(text, /Morning brief /);
    assert.match(text, /09:30 @ Zoom Standup/);
    assert.match(text, /Email: 1 unread of 1 in window/);
    assert.match(text, /- k: v/);
  });
  it("notes an empty calendar", () => {
    assert.match(formatMorningBrief(buildMorningBrief([], [], [], { now: base })), /\(no events\)/);
  });
});
