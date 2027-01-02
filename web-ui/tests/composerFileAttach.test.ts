import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Operator screen (screen01) spec: "file upload attach composer".
// Pins the composer file-attach wiring end-to-end in ChatStream.tsx:
// paperclip button -> hidden multi-file input -> attachment chips ->
// send path carries attachment metadata on the user message.
// Mirrors the source-characterization style used in p05StrayUi.test.ts.

const webUi = path.resolve(__dirname, "..");

describe("Composer file-upload attach wiring", () => {
  it("composer exposes a paperclip attach button that opens the file input", () => {
    const src = fs.readFileSync(path.join(webUi, "components/ChatStream.tsx"), "utf8");
    assert.match(
      src,
      /onClick=\{\(\) => fileInputRef\.current\?\.click\(\)\}/,
      "paperclip opens the hidden file input"
    );
    assert.match(src, /aria-label="Attach files"/, "attach button is labeled");
    assert.ok(src.includes("<Paperclip"), "Paperclip icon is rendered");
  });

  it("hidden file input accepts multiple files with the documented accept list", () => {
    const src = fs.readFileSync(path.join(webUi, "components/ChatStream.tsx"), "utf8");
    assert.match(src, /type="file"\s*\n\s*multiple/, "file input is multi-file");
    assert.match(
      src,
      /accept="image\/\*,\.pdf,\.md,\.txt,\.drawio,\.xml,\.json,\.csv"/,
      "accept list matches the documented types"
    );
  });

  it("send path carries attachments onto the persisted user message", () => {
    const src = fs.readFileSync(path.join(webUi, "components/ChatStream.tsx"), "utf8");
    assert.match(
      src,
      /attachments: currentAttachments\.map\(\(a\) => \(\{/i,
      "user message maps attachments"
    );
    assert.match(src, /setAttachedFiles\(\[\]\)/, "attachments are cleared after send");
  });

  it("attachment chips render above the composer with remove controls", () => {
    const src = fs.readFileSync(path.join(webUi, "components/ChatStream.tsx"), "utf8");
    assert.match(src, /Attachment Chips above input/, "attachment chips block exists");
    assert.match(
      src,
      /onClick=\{\(\) => handleRemoveAttachment\(att\.id\)\}/,
      "each chip has a remove control"
    );
  });
});
