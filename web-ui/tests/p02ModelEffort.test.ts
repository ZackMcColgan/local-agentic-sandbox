import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PRIMARY_MODEL, PRESET_MODEL_PROFILES } from "../config/models.js";
import { resolveEffectiveReasoningEffort } from "../lib/chatUtils.js";
import { createLlmGenerate } from "../lib/subagents/llmClient.js";

// Owner ruling (Nov 27, 2026): medium is the standing thinking level for the
// resident model (Flash-Next / Gyro-S), replacing the old low rule. All other
// profiles keep "low" as their default.
// Dec 4, 2026: the installed resident model is now Qwen4-35B-A3B on the local
// llama.cpp engine; its profile carries the same medium default.
const RESIDENT_MODEL = "qwen3.8-flash-next-gyro-gyro-s";
const QWEN4_MODELS = new Set([
  "swift-qwen4-35b-a3b-gsq-iq3_xxs",
  "qwen4-35b-a3b-ud-iq3_xxs",
  "qwen4-35b-a3b-q4_k_m",
]);

describe("P0.2 — reasoning effort defaults & DEFAULT_PRIMARY_MODEL", () => {
  it("defaults resolveEffectiveReasoningEffort to medium for legacy Flash-Next and xhigh for DEFAULT_PRIMARY_MODEL (Qwen4)", () => {
    assert.equal(resolveEffectiveReasoningEffort(RESIDENT_MODEL, undefined), "medium");
    assert.equal(resolveEffectiveReasoningEffort(DEFAULT_PRIMARY_MODEL, undefined), "xhigh");
  });

  it("defaults resolveEffectiveReasoningEffort to xhigh for the Qwen4 models", () => {
    assert.equal(resolveEffectiveReasoningEffort("qwen4-35b-a3b-ud-iq3_xxs", undefined), "xhigh");
    assert.equal(resolveEffectiveReasoningEffort("qwen4-35b-a3b-q4_k_m", undefined), "xhigh");
  });

  it("an explicitly requested effort still wins over the profile default", () => {
    assert.equal(resolveEffectiveReasoningEffort(RESIDENT_MODEL, "low"), "low");
    assert.equal(resolveEffectiveReasoningEffort(RESIDENT_MODEL, "medium"), "medium");
    assert.equal(resolveEffectiveReasoningEffort(RESIDENT_MODEL, "high"), "high");
    assert.equal(resolveEffectiveReasoningEffort(RESIDENT_MODEL, "xhigh"), "xhigh");
  });

  it("other profiles keep low as their default when no effort is requested", () => {
    assert.equal(resolveEffectiveReasoningEffort("gemma4:e4b", undefined), "low");
    assert.equal(resolveEffectiveReasoningEffort("Swift-1.5-Qwen3.8-27B-IQ3_XS", undefined), "low");
    assert.equal(resolveEffectiveReasoningEffort("qwen3.8:27b-q3_k_m", undefined), "low");
  });

  it("sets defaultReasoningEffort to xhigh on Qwen4, medium on legacy Flash-Next, and low on the rest", () => {
    for (const m of PRESET_MODEL_PROFILES) {
      if (!m.supportsReasoningEffort) continue;
      const expected = QWEN4_MODELS.has(m.id)
        ? "xhigh"
        : m.id === RESIDENT_MODEL
          ? "medium"
          : "low";
      assert.equal(
        m.defaultReasoningEffort,
        expected,
        `Expected ${m.id} defaultReasoningEffort to be ${expected}`
      );
    }
  });

  it("createLlmGenerate does not swallow plain response without <think> tags", async () => {
    const generate = createLlmGenerate({
      baseUrl: "http://127.0.0.1:11434",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ response: "Hello world without think tags.", done: true }) + "\n",
          { status: 200, headers: { "Content-Type": "application/x-ndjson" } }
        )) as typeof fetch,
    });

    const res = await generate({
      model: DEFAULT_PRIMARY_MODEL,
      prompt: "hi",
    });
    assert.equal(res.text.trim(), "Hello world without think tags.");
  });
});
