/**
 * Read-only calendar connector (slice 1).
 *
 * Normalizes raw calendar event payloads (ICS-ish records or API-shaped
 * objects) into a safe, pure display model for the web UI. Every input is
 * treated as untrusted: unknown fields are dropped, malformed dates and
 * missing titles are rejected honestly, and the read surface exposes only
 * getters — there is no create/update/delete path in this slice.
 */

export interface CalendarEvent {
  id: string;
  title: string;
  /** Start instant as epoch milliseconds. */
  startsAt: number;
  /** End instant as epoch milliseconds (may precede startsAt in malformed data). */
  endsAt: number;
  allDay: boolean;
  /** Original ICS-style timezone token, e.g. "America/New_York", when provided. */
  timeZone?: string;
  location?: string;
  description?: string;
}

export interface CalendarFetchOptions {
  /** Inclusive window lower bound (epoch ms). */
  after?: number;
  /** Exclusive window upper bound (epoch ms). */
  before?: number;
  /** When true, keeps only events whose start falls on the given calendar date. */
  onDate?: Date;
}

export interface CalendarWindow {
  start: number;
  end: number;
}

export interface CalendarView {
  events: readonly CalendarEvent[];
  window: Readonly<CalendarWindow>;
}

/** Raw records accepted by `normalizeCalendarEvents` (unknown fields ignored). */
export type CalendarEventInput = Record<string, unknown>;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Coerces an unknown timestamp field into epoch milliseconds.
 * Accepts finite numbers and ISO-8601-ish strings; rejects everything else
 * (including the epoch-zero fallback Date gives for "not a date").
 */
export function parseEventTimestamp(value: unknown): number | null {
  if (isFiniteNumber(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * Normalizes one raw record into a CalendarEvent, or returns null when the
 * record is unusable (missing/blank id or title, missing or unparsable start).
 * End times fall back to the start time when absent or malformed, so a valid
 * event is never silently dropped over a bad `end` field.
 */
export function normalizeCalendarEvent(input: CalendarEventInput): CalendarEvent | null {
  const id = typeof input.id === "string" && input.id.trim() !== "" ? input.id.trim() : "";
  if (!id) {
    return null;
  }
  const rawTitle = typeof input.title === "string" ? input.title : "";
  const title = rawTitle.trim();
  if (!title) {
    return null;
  }

  const startsAt = parseEventTimestamp(input.start);
  if (startsAt === null) {
    return null;
  }
  const parsedEnd = parseEventTimestamp(input.end);
  const endsAt = parsedEnd === null ? startsAt : parsedEnd;

  const allDay = input.allDay === true;
  const event: CalendarEvent = { id, title, startsAt, endsAt, allDay };

  if (typeof input.timeZone === "string" && input.timeZone.trim() !== "") {
    event.timeZone = input.timeZone.trim();
  }
  if (typeof input.location === "string" && input.location.trim() !== "") {
    event.location = input.location.trim();
  }
  if (typeof input.description === "string" && input.description.trim() !== "") {
    event.description = input.description.trim();
  }
  return event;
}

/**
 * Normalizes a list of raw records and sorts the survivors by start time.
 * Unusable records are skipped; ordering is stable (ties keep input order).
 */
export function normalizeCalendarEvents(inputs: readonly CalendarEventInput[]): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  for (const input of inputs) {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      continue;
    }
    const event = normalizeCalendarEvent(input);
    if (event) {
      events.push(event);
    }
  }
  return events.sort((a, b) => a.startsAt - b.startsAt);
}

/**
 * Filters events to the half-open window [after, before). Omitted bounds are
 * unbounded; an empty (or inverted) window yields no events.
 */
export function filterByWindow(
  events: readonly CalendarEvent[],
  options: CalendarFetchOptions = {}
): CalendarEvent[] {
  const after = options.after;
  const before = options.before;
  if (after !== undefined && before !== undefined && after > before) {
    return [];
  }
  return events.filter((event) => {
    if (after !== undefined && event.startsAt < after) {
      return false;
    }
    if (before !== undefined && event.startsAt >= before) {
      return false;
    }
    return true;
  });
}

/** Keeps events whose start falls on the given local calendar date. */
export function filterByDate(events: readonly CalendarEvent[], day: Date): CalendarEvent[] {
  const key = day.toDateString();
  return events.filter((event) => new Date(event.startsAt).toDateString() === key);
}

/**
 * Read-only calendar view: normalized and sorted, with a frozen window
 * spanning the covered range. The only surface is getters — there is no
 * create/update/delete path in this slice.
 */
export function createCalendarReadView(source: readonly CalendarEventInput[]): CalendarView {
  const normalized = normalizeCalendarEvents(source);

  return {
    events: Object.freeze([...normalized]),
    window: Object.freeze({
      start: normalized.length > 0 ? normalized[0].startsAt : 0,
      end: normalized.length > 0 ? normalized[normalized.length - 1].endsAt : 0,
    }),
  };
}
