/**
 * Read-only email connector (slice 1).
 *
 * Normalizes raw message payloads (IMAP-ish records or API-shaped objects) into
 * a safe, pure display model for the web UI. Every input is treated as
 * untrusted: unknown fields are dropped, unparsable headers are omitted rather
 * than fabricated, and the read surface exposes only getters — there is no
 * send/move/delete path in this slice.
 */

export interface EmailAddress {
  /** Display name when the header carried one, e.g. "Ada Lovelace". */
  name?: string;
  /** Mailbox token, e.g. "ada@example.com". Never case-folded. */
  address: string;
}

export interface EmailMessage {
  id: string;
  /** Subject as delivered; "" when the sender sent no subject. */
  subject: string;
  /** Delivery instant as epoch milliseconds (the message's `Date` header). */
  receivedAt: number;
  /** Envelope sender; omitted when the `From` header is missing or malformed. */
  from?: EmailAddress;
  /** Envelope recipients; empty when none survived normalization. */
  to: EmailAddress[];
  unread: boolean;
  /** Folder token, upper-cased; defaults to "INBOX". */
  folder: string;
  /** Whitespace-collapsed, length-capped body excerpt. */
  preview?: string;
}

export interface EmailFetchOptions {
  /** Inclusive window lower bound on `receivedAt` (epoch ms). */
  after?: number;
  /** Exclusive window upper bound on `receivedAt` (epoch ms). */
  before?: number;
  /** When true, keeps only unread messages. */
  unreadOnly?: boolean;
  /** When true, keeps only messages in the given folder (case-insensitive). */
  folder?: string;
  /** Case-insensitive substring match across subject and address fields. */
  query?: string;
}

export interface EmailViewSummary {
  total: number;
  unread: number;
  /** Oldest `receivedAt` in the view; 0 when empty. */
  oldest: number;
  /** Newest `receivedAt` in the view; 0 when empty. */
  newest: number;
}

export interface EmailView {
  messages: readonly EmailMessage[];
  summary: EmailViewSummary;
}

/** Raw records accepted by the read surface; anything untrusted is tolerated. */
export type EmailMessageInput = Record<string, unknown>;

/** Maximum characters retained in `preview`. */
const PREVIEW_LIMIT = 240;

/** Conservative mailbox shape: one token, an `@`, and a dotted domain. */
const ADDRESS_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/**
 * Coerces an unknown timestamp field into epoch milliseconds.
 * Accepts finite numbers and parseable date strings; rejects everything else
 * (including the epoch-zero fallback Date gives for "not a date").
 */
export function parseMessageTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * Parses one header value into an address. Accepts "Name <addr>", a bare
 * address, or an already-split { address } object; returns null otherwise.
 */
export function normalizeEmailAddress(value: unknown): EmailAddress | null {
  let name = "";
  let address = "";

  if (typeof value === "string") {
    const bracketed = /^\s*([^<>]*)<\s*([^<>]+?)\s*>\s*$/.exec(value);
    if (bracketed) {
      name = bracketed[1].trim();
      address = bracketed[2].trim();
    } else {
      address = value.trim();
    }
  } else if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const rawName = typeof record.name === "string" ? record.name : "";
    const rawAddress = typeof record.address === "string" ? record.address : "";
    name = rawName.trim();
    address = rawAddress.trim();
  }

  if (!ADDRESS_PATTERN.test(address)) {
    return null;
  }
  const parsed: EmailAddress = { address };
  if (name) {
    parsed.name = name;
  }
  return parsed;
}

/** Parses a header list ("a@x.com, b@y.com" or an array) and drops the invalid. */
export function normalizeEmailAddresses(value: unknown): EmailAddress[] {
  const tokens = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  const addresses: EmailAddress[] = [];
  for (const token of tokens) {
    const address = normalizeEmailAddress(token);
    if (address) {
      addresses.push(address);
    }
  }
  return addresses;
}

/** Collapses whitespace and caps the excerpt so listings stay bounded. */
export function truncatePreview(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return null;
  }
  return collapsed.length > PREVIEW_LIMIT
    ? `${collapsed.slice(0, PREVIEW_LIMIT).trimEnd()}…`
    : collapsed;
}

/**
 * Normalizes one raw record into an EmailMessage, or returns null when the
 * record is unusable (missing id, or missing/unparsable date). Malformed
 * headers are omitted from the result instead of invented.
 */
export function normalizeEmailMessage(input: EmailMessageInput): EmailMessage | null {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) {
    return null;
  }
  const receivedAt = parseMessageTimestamp(input.receivedAt ?? input.date);
  if (receivedAt === null) {
    return null;
  }

  const rawSubject = typeof input.subject === "string" ? input.subject : "";
  const message: EmailMessage = {
    id,
    subject: rawSubject.trim(),
    receivedAt,
    to: normalizeEmailAddresses(input.to ?? input.recipients),
    unread: input.unread === true,
    folder:
      typeof input.folder === "string" && input.folder.trim() !== ""
        ? input.folder.trim().toUpperCase()
        : "INBOX",
  };

  const from = normalizeEmailAddress(input.from);
  if (from) {
    message.from = from;
  }
  const preview = truncatePreview(input.preview ?? input.body);
  if (preview !== null) {
    message.preview = preview;
  }
  return message;
}

/**
 * Normalizes a list of raw records into newest-first order. Unusable records
 * are skipped; ordering is stable (same instant keeps input order).
 */
export function normalizeEmailMessages(inputs: readonly unknown[]): EmailMessage[] {
  const messages: EmailMessage[] = [];
  for (const input of inputs) {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      continue;
    }
    const message = normalizeEmailMessage(input as EmailMessageInput);
    if (message) {
      messages.push(message);
    }
  }
  return messages.sort((a, b) => b.receivedAt - a.receivedAt);
}

/**
 * Applies the read filters: half-open window [after, before), unread-only,
 * folder, and substring query. An empty (or inverted) window yields nothing.
 */
export function filterMessages(
  messages: readonly EmailMessage[],
  options: EmailFetchOptions = {}
): EmailMessage[] {
  const after = options.after;
  const before = options.before;
  if (after !== undefined && before !== undefined && after > before) {
    return [];
  }
  const folder = options.folder?.trim().toUpperCase();
  const query = options.query?.trim().toLowerCase();

  return messages.filter((message) => {
    if (after !== undefined && message.receivedAt < after) {
      return false;
    }
    if (before !== undefined && message.receivedAt >= before) {
      return false;
    }
    if (options.unreadOnly === true && !message.unread) {
      return false;
    }
    if (folder !== undefined && folder !== "" && message.folder !== folder) {
      return false;
    }
    if (query !== undefined && query !== "" && !matchesQuery(message, query)) {
      return false;
    }
    return true;
  });
}

/** Case-insensitive match across the subject and every address field. */
function matchesQuery(message: EmailMessage, query: string): boolean {
  if (message.subject.toLowerCase().includes(query)) {
    return true;
  }
  const senders = message.from ? [message.from] : [];
  return [...senders, ...message.to].some(
    (address) =>
      address.address.toLowerCase().includes(query) ||
      (address.name !== undefined && address.name.toLowerCase().includes(query))
  );
}

/** Counts the view: totals plus the oldest/newest instants present. */
export function summarizeMessages(messages: readonly EmailMessage[]): EmailViewSummary {
  if (messages.length === 0) {
    return { total: 0, unread: 0, oldest: 0, newest: 0 };
  }
  let unread = 0;
  let oldest = messages[0].receivedAt;
  let newest = messages[0].receivedAt;
  for (const message of messages) {
    if (message.unread) {
      unread += 1;
    }
    if (message.receivedAt < oldest) {
      oldest = message.receivedAt;
    }
    if (message.receivedAt > newest) {
      newest = message.receivedAt;
    }
  }
  return { total: messages.length, unread, oldest, newest };
}

/**
 * Read-only inbox view: normalized, newest-first, and frozen. The only
 * mutation surface is returning fresh arrays — never the source store.
 */
export function createEmailReadView(source: readonly EmailMessageInput[]): EmailView {
  const messages = normalizeEmailMessages(source);
  return {
    messages: Object.freeze([...messages]),
    summary: Object.freeze(summarizeMessages(messages)),
  };
}
