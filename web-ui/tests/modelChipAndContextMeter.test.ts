import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToString } from "react-dom/server";
import { ChatStream } from "../components/ChatStream";
import { formatShortModelLabel } from "../lib/chatUtils";
import { getModelContextWindowTokens, getModelProfile } from "../config/models";

describe("Header model chip label (formatShortModelLabel)", () => {
  it("maps qwen4 IQ3 IDs (lowercase and uppercase IQ3) to Qwen4, never Qwen3.8 or Swift-1.5", () => {
    assert.equal(formatShortModelLabel("qwen4-35b-a3b-ud-iq3_xxs"), "Qwen4");
    assert.equal(formatShortModelLabel("Qwen4-35B-A3B-UD-IQ3_XXS"), "Qwen4");
    assert.equal(formatShortModelLabel("qwen4-35b-a3b-q4_k_m"), "Qwen4");
    assert.equal(formatShortModelLabel("qwen4-35b-a3b-ud-iq4_xs"), "Qwen4");
  });

  it("maps the previous flash-next ID to Flash-Next", () => {
    assert.equal(formatShortModelLabel("qwen3.8-flash-next-gyro-gyro-s"), "Flash-Next");
    assert.equal(formatShortModelLabel("qwen3.8-flash-next"), "Flash-Next");
  });

  it("maps swift IDs accurately without leaking IQ3 onto non-swift models", () => {
    assert.equal(formatShortModelLabel("Swift-1.5-Qwen3.8-27B-IQ3_XS"), "Swift-1.5 (IQ3_XS)");
    assert.equal(formatShortModelLabel("swift-15-27b-mtp"), "Swift-1.5");
    assert.equal(formatShortModelLabel("swift-27b"), "Swift-27B");
    assert.equal(formatShortModelLabel("swift-qwen4-35b-a3b-gsq-iq3_xxs"), "Swift-35B");
    assert.equal(formatShortModelLabel("swift"), "Swift-35B");
  });

  it("does not fall back generic qwen IDs to hardcoded Qwen3.8", () => {
    assert.equal(formatShortModelLabel("qwen3.8:27b-q3_k_m"), "Qwen3.8");
    assert.equal(formatShortModelLabel("qwen3-32b"), "Qwen3");
    assert.equal(formatShortModelLabel("qwen-custom-7b"), "Qwen");
  });
});

describe("Served Qwen4 model profile and header context meter denominator", () => {
  it("resolves qwen4-35b-a3b-ud-iq3_xxs profile with 131072 native context window", () => {
    const profile = getModelProfile("qwen4-35b-a3b-ud-iq3_xxs");
    assert.ok(profile, "profile must exist for qwen4-35b-a3b-ud-iq3_xxs");
    assert.equal(profile?.contextWindowTokens, 131072);
    assert.equal(getModelContextWindowTokens("qwen4-35b-a3b-ud-iq3_xxs"), 131072);
  });

  it("renders Qwen4 chip and / 131K (131072) context meter in ChatStream header", () => {
    const html = renderToString(
      React.createElement(ChatStream, {
        onTracesUpdate: () => {},
        activeModel: "qwen4-35b-a3b-ud-iq3_xxs",
        reasoningEffort: "medium",
        messages: [],
      })
    );

    assert.ok(
      html.includes('aria-label="Configure model: currently Qwen4"'),
      "header chip aria-label must identify Qwen4"
    );
    assert.ok(!html.includes("currently Qwen3.8"), "header chip must not fall back to Qwen3.8");
    assert.ok(!html.includes("currently Swift-1.5"), "header chip must not map IQ3 to Swift-1.5");
    assert.ok(
      html.includes("Context budget: 0 / 131072 tokens"),
      "context meter tooltip must report 131072 tokens"
    );
    assert.ok(
      html.includes("/ <!-- -->131<!-- -->K") || html.includes("/ 131K"),
      "context meter denominator must render 131K per existing whole-K convention"
    );
    assert.ok(
      !html.includes("/ <!-- -->100<!-- -->K") && !html.includes("/ 100K"),
      "context meter must not display stale 100K denominator"
    );
  });
});
