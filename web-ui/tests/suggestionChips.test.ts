import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_SUGGESTION_CHIPS,
  getSuggestionChips,
  type SuggestionChip,
} from "../lib/suggestionChips";

describe("suggestionChips", () => {
  it("provides a non-empty chips list", () => {
    assert.ok(DEFAULT_SUGGESTION_CHIPS.length > 0);
  });

  it("chips have unique ids and non-empty labels/prompts", () => {
    const ids = new Set<string>();
    for (const chip of DEFAULT_SUGGESTION_CHIPS) {
      assert.ok(chip.id.length > 0);
      assert.ok(chip.label.length > 0);
      assert.ok(chip.prompt.length > 0);
      assert.ok(!ids.has(chip.id), `duplicate id: ${chip.id}`);
      ids.add(chip.id);
    }
  });

  it("returns all chips when no category given", () => {
    assert.equal(getSuggestionChips().length, DEFAULT_SUGGESTION_CHIPS.length);
  });

  it("filters by category", () => {
    const filtered: SuggestionChip[] = getSuggestionChips("debug");
    assert.ok(filtered.length > 0);
    assert.ok(filtered.every((chip) => chip.category === "debug"));
  });
});
