/**
 * Morning brief builder (pure, read-only).
 *
 * Composes a single morning digest from three sources: calendar events,
 * unread/urgent email summaries, and standing memory facts. Every input is
 * untrusted and normalized defensively; nothing here mutates or persists —
 * the returned surfaces are frozen.
 */

import {
  filterMessages,
  normalizeEmailMessages,
  summarizeMessages,
  type EmailMessage,
  type EmailMessageInput,
} from "./emailRead";
import type { MemoryFact } from "./memory/facts";

/** Raw calendar records accepted by the brief; anything untrusted is tolerated. */
export interface CalendarEventInput {
  title?: string;
  /** Start instant as epoch milliseconds or a parseable date string. */
  startsAt?: number | string;
  /** Optional end instant (same shape as `startsAt`); must not precede start. */
  endsAt?: number | string;
  location?: string;
  description?: string;
}

export interface CalendarEvent {
  title: string;
  startsAt: number;
  endsAt?: number;
  location?: string;
  description?: string;
}

export interface BriefEmailSection {
  /** Unread messages in the window, newest first. */
  unread: readonly EmailMessage[];
  unreadCount: number;
  totalCount: number;
}

export interface BriefMemorySection {
  /** Standing facts, capped; values are whitespace-collapsed. */
  facts: readonly { key: string; value: string }[];
}

export interface MorningBrief {
  /** UTC calendar-day label the brief covers, e.g. "2026-01-15". */
  date: string;
  calendar: readonly CalendarEvent[];
  email: BriefEmailSection;
  memory: BriefMemorySection;
  /** True when any section has actionable content. */
  hasContent: boolean;
}

export interface MorningBriefOptions {
  /** "Now" for the brief; defaults to Date.now(). */
  now?: number;
  /** Day window (epoch ms) for email; defaults to the 24h ending at `now`. */
  after?: number;
  before?: number;
  /** Max events kept (default 8). */
  maxEvents?: number;
  /** Max facts kept (default 5). */
  maxFacts?: number;
  /** When true, restrict the email section to unread messages only. */
  unreadOnly?: boolean;
}

const DEFAULT_MAX_EVENTS = 8;
const DEFAULT_MAX_FACTS = 5;
const TITLE_LIMIT = 200;
const LOCATION_LIMIT = 160;
const DESCRIPTION_LIMIT = 300;
const FACT_KEY_LIMIT = 80;
const FACT_VALUE_LIMIT = 240;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Coerces an untrusted timestamp into epoch ms; unparsable values are null. */
function toEpochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/** Collapses nothing; only length-caps, appending an ellipsis when truncated. */
function cap(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit).trimEnd()}…` : value;
}

/**
 * Normalizes one raw event. Returns null when the record has no title or no
 * parsable start; `endsAt` is dropped (not fabricated) when missing or when it
 * precedes the start.
 */
export function normalizeCalendarEvent(
  input: CalendarEventInput | null | undefined
): CalendarEvent | null {
  if (input === null || typeof input !== "object") return null;
  const title = typeof input.title === "string" ? input.title.replace(/\s+/g, " ").trim() : "";
  if (!title) return null;
  const startsAt = toEpochMs(input.startsAt);
  if (startsAt === null) return null;

  const event: CalendarEvent = { title: cap(title, TITLE_LIMIT), startsAt };
  const endsAt = toEpochMs(input.endsAt);
  if (endsAt !== null && endsAt >= startsAt) {
    event.endsAt = endsAt;
  }
  if (typeof input.location === "string" && input.location.trim()) {
    event.location = cap(input.location.trim(), LOCATION_LIMIT);
  }
  if (typeof input.description === "string" && input.description.trim()) {
    event.description = cap(input.description.trim(), DESCRIPTION_LIMIT);
  }
  return event;
}

/** Normalizes a list into start-time-ascending order, dropping unusable records. */
export function normalizeCalendarEvents(
  inputs: readonly (CalendarEventInput | null | undefined)[],
  maxEvents: number = DEFAULT_MAX_EVENTS
): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  for (const input of inputs) {
    const event = normalizeCalendarEvent(input);
    if (event) events.push(event);
  }
  events.sort((a, b) => a.startsAt - b.startsAt);
  return events.slice(0, Math.max(0, maxEvents));
}

/** Half-open day window [after, before) used to select the email section. */
export function resolveBriefWindow(options: MorningBriefOptions = {}): {
  after: number;
  before: number;
} {
  const now = options.now ?? Date.now();
  const before = options.before ?? now;
  const after = options.after ?? Math.max(0, now - DAY_MS);
  return { after, before };
}

/**
 * Builds the morning brief. Pure and deterministic for a fixed `now`; all
 * sections are frozen read-only surfaces over fresh arrays.
 */
export function buildMorningBrief(
  events: readonly (CalendarEventInput | null | undefined)[],
  emails: readonly EmailMessageInput[],
  facts: readonly MemoryFact[],
  options: MorningBriefOptions = {}
): MorningBrief {
  const now = options.now ?? Date.now();
  const { after, before } = resolveBriefWindow(options);

  const calendar = Object.freeze(
    normalizeCalendarEvents(events, options.maxEvents ?? DEFAULT_MAX_EVENTS)
  );

  const windowed = filterMessages(normalizeEmailMessages(emails), {
    after,
    before,
    unreadOnly: options.unreadOnly,
  });
  const summary = summarizeMessages(windowed);
  const email: BriefEmailSection = Object.freeze({
    unread: Object.freeze(windowed.filter((message) => message.unread)),
    unreadCount: summary.unread,
    totalCount: summary.total,
  });

  const maxFacts = options.maxFacts ?? DEFAULT_MAX_FACTS;
  const factFacts = Object.freeze(
    (Array.isArray(facts) ? facts : [])
      .filter((fact) => fact && typeof fact.key === "string" && typeof fact.value === "string")
      .slice(0, Math.max(0, maxFacts))
      .map((fact) =>
        Object.freeze({
          key: cap(fact.key.trim(), FACT_KEY_LIMIT),
          value: cap(fact.value.replace(/\s+/g, " ").trim(), FACT_VALUE_LIMIT),
        })
      )
  );
  const memory: BriefMemorySection = Object.freeze({ facts: factFacts });

  return Object.freeze({
    date: new Date(now).toISOString().slice(0, 10),
    calendar,
    email,
    memory,
    hasContent: calendar.length > 0 || email.totalCount > 0 || memory.facts.length > 0,
  });
}

/** Renders the brief as short plain text for display or delivery. */
export function formatMorningBrief(brief: MorningBrief): string {
  const lines: string[] = [`Morning brief — ${brief.date}`, ""];

  lines.push("Calendar:");
  if (brief.calendar.length === 0) {
    lines.push("  (no events)");
  } else {
    for (const event of brief.calendar) {
      const start = new Date(event.startsAt).toISOString().slice(11, 16);
      const where = event.location ? ` @ ${event.location}` : "";
      lines.push(`  - ${start}${where} ${event.title}`);
    }
  }

  lines.push("");
  lines.push(`Email: ${brief.email.unreadCount} unread of ${brief.email.totalCount} in window`);

  if (brief.memory.facts.length > 0) {
    lines.push("");
    lines.push("Standing facts:");
    for (const fact of brief.memory.facts) {
      lines.push(`  - ${fact.key}: ${fact.value}`);
    }
  }

  return lines.join("\n");
}
