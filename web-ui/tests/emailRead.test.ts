import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createEmailReadView,
  filterMessages,
  normalizeEmailAddress,
  normalizeEmailAddresses,
  normalizeEmailMessage,
  normalizeEmailMessages,
  parseMessageTimestamp,
  summarizeMessages,
  truncatePreview,
  type EmailMessage,
  type EmailMessageInput,
} from "../lib/emailRead";

const base = Date.UTC(2026, 0, 15, 9, 30, 0); // 2026-01-15T09:30:00Z

describe("emailRead — parseMessageTimestamp", () => {
  it("accepts finite numbers and date strings", () => {
    assert.equal(parseMessageTimestamp(base), base);
    assert.equal(parseMessageTimestamp("2026-01-15T09:30:00Z"), base);
  });

  it("rejects non-finite numbers, blanks, and garbage", () => {
    assert.equal(parseMessageTimestamp(Number.NaN), null);
    assert.equal(parseMessageTimestamp(Number.POSITIVE_INFINITY), null);
    assert.equal(parseMessageTimestamp(""), null);
    assert.equal(parseMessageTimestamp("Thu, 15 Jan 2026 09:30:00 GMT"), base);
    assert.equal(parseMessageTimestamp("not a date"), null);
    assert.equal(parseMessageTimestamp(null), null);
    assert.equal(parseMessageTimestamp(undefined), null);
  });
});

describe("emailRead — normalizeEmailAddress", () => {
  it('parses the "Name <addr>" form', () => {
    assert.deepEqual(normalizeEmailAddress(" Ada Lovelace <ada@example.com> "), {
      name: "Ada Lovelace",
      address: "ada@example.com",
    });
  });

  it("parses bare addresses and split objects", () => {
    assert.deepEqual(normalizeEmailAddress("ada@example.com"), { address: "ada@example.com" });
    assert.deepEqual(normalizeEmailAddress({ address: "ada@example.com" }), {
      address: "ada@example.com",
    });
  });

  it("rejects malformed and non-string input", () => {
    assert.equal(normalizeEmailAddress("no-at-sign"), null);
    assert.equal(normalizeEmailAddress("a@b"), null);
    assert.equal(normalizeEmailAddress(""), null);
    assert.equal(normalizeEmailAddress(42), null);
    assert.equal(normalizeEmailAddress(["a@b.co"]), null);
  });
});

describe("emailRead — normalizeEmailAddresses", () => {
  it("splits comma-separated headers and drops the invalid entry", () => {
    assert.deepEqual(normalizeEmailAddresses("Ada <ada@example.com>, broken, sam@x.io"), [
      { name: "Ada", address: "ada@example.com" },
      { address: "sam@x.io" },
    ]);
  });

  it("accepts arrays and returns empty for other input", () => {
    assert.equal(normalizeEmailAddresses(["sam@x.io"]).length, 1);
    assert.deepEqual(normalizeEmailAddresses(undefined), []);
    assert.deepEqual(normalizeEmailAddresses(7), []);
  });
});

describe("emailRead — truncatePreview", () => {
  it("collapses whitespace", () => {
    assert.equal(truncatePreview("  hello\n\n  world  "), "hello world");
  });

  it("caps long bodies and rejects non-strings", () => {
    const capped = truncatePreview("x".repeat(300));
    assert.equal(capped?.length, 241);
    assert.ok(capped?.endsWith("…"));
    assert.equal(truncatePreview(42), null);
    assert.equal(truncatePreview("   "), null);
  });
});

describe("emailRead — normalizeEmailMessage", () => {
  it("normalizes a complete record and upper-cases the folder", () => {
    const message = normalizeEmailMessage({
      id: " msg-1 ",
      subject: "  Release plan  ",
      receivedAt: base,
      from: " Ada Lovelace <ada@example.com>",
      to: "sam@x.io",
      unread: true,
      folder: " work ",
      preview: " ship it ",
    });
    assert.deepEqual(message, {
      id: "msg-1",
      subject: "Release plan",
      receivedAt: base,
      from: { name: "Ada Lovelace", address: "ada@example.com" },
      to: [{ address: "sam@x.io" }],
      unread: true,
      folder: "WORK",
      preview: "ship it",
    });
  });

  it("drops records with missing id or date", () => {
    assert.equal(normalizeEmailMessage({ subject: "s", receivedAt: base }), null);
    assert.equal(normalizeEmailMessage({ id: "  ", receivedAt: base }), null);
    assert.equal(normalizeEmailMessage({ id: "a" }), null);
    assert.equal(normalizeEmailMessage({ id: "a", receivedAt: "garbage" }), null);
  });

  it("accepts a raw date header as the timestamp", () => {
    assert.equal(normalizeEmailMessage({ id: "a", date: base })?.receivedAt, base);
  });

  it("defaults the folder and keeps subject optional", () => {
    const message = normalizeEmailMessage({ id: "a", receivedAt: base });
    assert.equal(message?.folder, "INBOX");
    assert.equal(message?.subject, "");
    assert.deepEqual(message?.to, []);
    assert.equal(message?.unread, false);
    assert.equal(message?.from, undefined);
    assert.equal(message?.preview, undefined);
  });

  it("omits a malformed sender instead of inventing one", () => {
    const message = normalizeEmailMessage({ id: "a", receivedAt: base, from: "not-an-email" });
    assert.equal(message?.from, undefined);
  });

  it("keeps unread only when literally true and ignores unknown fields", () => {
    assert.equal(
      normalizeEmailMessage({ id: "a", receivedAt: base, unread: "true" })?.unread,
      false
    );
    const message = normalizeEmailMessage({
      id: "a",
      receivedAt: base,
      xPriority: 1,
      attachments: ["a.pdf"],
    });
    assert.deepEqual(Object.keys(message ?? {}), [
      "id",
      "subject",
      "receivedAt",
      "to",
      "unread",
      "folder",
    ]);
  });
});

describe("emailRead — normalizeEmailMessages", () => {
  it("orders newest-first and skips unusable records", () => {
    const inputs = [
      { id: "new", receivedAt: base + 60_000 },
      "not-an-object",
      null,
      { id: "blank", subject: "" },
      { id: "old", receivedAt: base - 60_000 },
      { id: "mid", receivedAt: base },
    ];
    const messages = normalizeEmailMessages(inputs);
    assert.deepEqual(
      messages.map((m) => m.id),
      ["new", "mid", "old"]
    );
  });
});

describe("emailRead — filterMessages", () => {
  const messages = normalizeEmailMessages([
    { id: "early", subject: "Storage", receivedAt: base - 3600_000, from: "ada@example.com" },
    { id: "mid", subject: "Release plan", receivedAt: base, from: "Ada <sam@x.io>", unread: true },
    { id: "late", subject: "Telemetry", receivedAt: base + 3600_000, folder: "WORK" },
  ]);

  it("applies the half-open window [after, before)", () => {
    const windowed = filterMessages(messages, { after: base, before: base + 3600_000 });
    assert.deepEqual(
      windowed.map((m) => m.id),
      ["mid"]
    );
  });

  it("treats omitted bounds as unbounded", () => {
    assert.equal(filterMessages(messages).length, 3);
    assert.equal(filterMessages(messages, { after: base }).length, 2);
    assert.equal(filterMessages(messages, { before: base }).length, 1);
  });

  it("returns nothing for an inverted window", () => {
    assert.deepEqual(filterMessages(messages, { after: base + 1000, before: base }), []);
  });

  it("filters on unread and folder", () => {
    assert.deepEqual(
      filterMessages(messages, { unreadOnly: true }).map((m) => m.id),
      ["mid"]
    );
    assert.deepEqual(
      filterMessages(messages, { folder: " work " }).map((m) => m.id),
      ["late"]
    );
    assert.equal(filterMessages(messages, { folder: "  " }).length, 3);
  });

  it("matches the query against subject, sender name, and address", () => {
    assert.deepEqual(
      filterMessages(messages, { query: "release" }).map((m) => m.id),
      ["mid"]
    );
    // Newest-first: "mid" (base) is newer than "early" (base - 1h).
    assert.deepEqual(
      filterMessages(messages, { query: "ADA" }).map((m) => m.id),
      ["mid", "early"]
    );
    assert.deepEqual(
      filterMessages(messages, { query: "sam@x.io" }).map((m) => m.id),
      ["mid"]
    );
    assert.deepEqual(filterMessages(messages, { query: "nothing" }), []);
  });
});

describe("emailRead — summarizeMessages", () => {
  it("counts unread and spans oldest to newest", () => {
    const messages = normalizeEmailMessages([
      { id: "a", receivedAt: base, unread: true },
      { id: "b", receivedAt: base + 60_000 },
      { id: "c", receivedAt: base - 60_000, unread: true },
    ]);
    assert.deepEqual(summarizeMessages(messages), {
      total: 3,
      unread: 2,
      oldest: base - 60_000,
      newest: base + 60_000,
    });
  });

  it("reports an empty summary for an empty view", () => {
    assert.deepEqual(summarizeMessages([]), { total: 0, unread: 0, oldest: 0, newest: 0 });
  });
});

describe("emailRead — createEmailReadView", () => {
  it("exposes frozen newest-first messages and a matching summary", () => {
    const view = createEmailReadView([
      { id: "a", subject: "First", receivedAt: base, unread: true },
      { id: "b", subject: "Second", receivedAt: base + 60_000 },
    ]);
    assert.deepEqual(
      view.messages.map((m) => m.id),
      ["b", "a"]
    );
    assert.deepEqual(view.summary, {
      total: 2,
      unread: 1,
      oldest: base,
      newest: base + 60_000,
    });
    assert.throws(() => {
      (view.messages as EmailMessage[]).push({
        id: "c",
        subject: "",
        receivedAt: base,
        to: [],
        unread: false,
        folder: "INBOX",
      });
    });
  });

  it("empty source yields an empty frozen view", () => {
    const view = createEmailReadView([]);
    assert.deepEqual(view.messages, []);
    assert.deepEqual(view.summary, { total: 0, unread: 0, oldest: 0, newest: 0 });
  });

  it("does not mutate or alias the source array", () => {
    const source: EmailMessageInput[] = [
      { id: "a", receivedAt: base },
      { id: "b", receivedAt: base + 1 },
    ];
    const view = createEmailReadView(source);
    assert.equal(source.length, 2);
    assert.equal(view.messages.length, 2);
    assert.notStrictEqual(view.messages, source);
  });
});
