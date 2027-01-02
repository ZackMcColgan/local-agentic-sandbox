import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parseClientLocation,
  formatClientLocationDirective,
} from "../lib/chat/clientLocation";

describe("clientLocation", () => {
  it("parses and rounds valid coarse coordinates and label", () => {
    const parsed = parseClientLocation({
      lat: 30.267153,
      lon: -97.743061,
      label: "Austin,\nTX<tag>",
      timezone: "America/Chicago",
    });
    assert.ok(parsed);
    assert.equal(parsed.lat, 30.27);
    assert.equal(parsed.lon, -97.74);
    assert.equal(parsed.label, "Austin, TX tag");
    assert.equal(parsed.timezone, "America/Chicago");
  });

  it("rejects out-of-range coordinates without label", () => {
    assert.equal(parseClientLocation({ lat: 999, lon: -97 }), null);
    assert.equal(parseClientLocation({ lat: NaN, lon: 10 }), null);
    assert.equal(parseClientLocation({ timezone: "America/Chicago" }), null);
    assert.equal(parseClientLocation(null), null);
  });

  it("accepts manual city label without coordinates", () => {
    const parsed = parseClientLocation({ label: "Denver, CO", timezone: "America/Denver" });
    assert.deepEqual(parsed, { label: "Denver, CO", timezone: "America/Denver" });
  });

  it("drops unsafe timezone strings", () => {
    const parsed = parseClientLocation({ label: "NYC", timezone: "America/New_York; rm -rf /" });
    assert.ok(parsed);
    assert.equal(parsed.timezone, undefined);
  });

  it("formats concise search_web weather directive", () => {
    const directive = formatClientLocationDirective({
      lat: 30.27,
      lon: -97.74,
      label: "Austin, TX",
      timezone: "America/Chicago",
    });
    assert.match(directive, /area="Austin, TX"/);
    assert.match(directive, /approx_coords=30\.27,-97\.74/);
    assert.match(directive, /search_web/);
    assert.equal(formatClientLocationDirective(null), "");
  });
});
