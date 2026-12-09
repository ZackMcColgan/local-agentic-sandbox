import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PRIMARY_MODEL,
  DEFAULT_SUBAGENT_MODEL,
  PRESET_MODEL_PROFILES,
  isReasoningEffortSupported,
} from "../config/models.js";
import {
  canonicalizeModelId,
  isLegacyGyroModelId,
  resolveServableModelId,
} from "../lib/chatUtils.js";
import { _triageComplexity } from "../lib/chat/triage.js";

describe("Web UI Model Configuration Suite", () => {
  it("defaults to installed qwen4-35b-a3b-ud-iq3_xxs for orchestrator", () => {
    assert.equal(DEFAULT_PRIMARY_MODEL, "qwen4-35b-a3b-ud-iq3_xxs");
  });

  it("defaults to installed qwen4-35b-a3b-ud-iq3_xxs for sub-agent execution", () => {
    assert.equal(DEFAULT_SUBAGENT_MODEL, "qwen4-35b-a3b-ud-iq3_xxs");
  });

  it("contains complete profiles for orchestrator and sub-agents", () => {
    assert.ok(PRESET_MODEL_PROFILES.length >= 3);

    const orchestrator = PRESET_MODEL_PROFILES.find((p) => p.id === "qwen3.8:27b-q3_k_m");
    assert.ok(orchestrator, "qwen3.8:27b-q3_k_m profile must exist");
    assert.equal(orchestrator?.role, "orchestrator");
    assert.equal(orchestrator?.supportsReasoningEffort, true);
    // LOW-effort ruling Nov 11: defaultReasoningEffort is "low"
    assert.equal(orchestrator?.defaultReasoningEffort, "low");
    assert.ok(orchestrator?.recommendedVRAM.includes("13.8 GB"));

    const subagent = PRESET_MODEL_PROFILES.find((p) => p.id === "gemma4:e4b");
    assert.ok(subagent, "gemma4:e4b profile must exist");
    assert.equal(subagent?.role, "sub-agent");
    assert.equal(subagent?.supportsReasoningEffort, true);

    const flashNext = PRESET_MODEL_PROFILES.find((p) => p.id === "qwen3.8-flash-next-gyro-gyro-s");
    assert.ok(flashNext, "qwen3.8-flash-next-gyro-gyro-s profile must exist");
    assert.equal(flashNext?.supportsReasoningEffort, true);
    assert.equal(isReasoningEffortSupported("qwen3.8-flash-next-gyro-gyro-s"), true);
  });

  it("canonicalizeModelId and resolveServableModelId never emit the unserved gyro model id for legacy inputs", async () => {
    const DEAD_ID = "qwen3.8-flash-next-gyro-gyro-s";
    const INSTALLED_ID = "qwen4-35b-a3b-ud-iq3_xxs";
    const legacyInputs = [
      DEAD_ID,
      `${DEAD_ID}:latest`,
      "Flash-Next",
      "flash-next",
      "qwen3.8-flash-next",
      "gyro",
      "gyro-s",
      "custom-gyro-alias",
    ];

    const prevModelName = process.env.MODEL_NAME;
    try {
      delete process.env.MODEL_NAME;
      for (const input of legacyInputs) {
        assert.equal(isLegacyGyroModelId(input), true, `${input} must be recognized as legacy`);
        const canon = canonicalizeModelId(input);
        assert.notEqual(canon, DEAD_ID, `canonicalizeModelId(${input}) must never return dead id`);
        assert.equal(
          canon,
          INSTALLED_ID,
          `canonicalizeModelId(${input}) must resolve to installed model`
        );
        const resolved = resolveServableModelId(input);
        assert.notEqual(resolved, DEAD_ID);
        assert.equal(resolved, INSTALLED_ID);
      }

      // Even if MODEL_NAME is poisoned with a legacy gyro name, resolution still lands on installed default
      process.env.MODEL_NAME = DEAD_ID;
      assert.equal(canonicalizeModelId("Flash-Next"), INSTALLED_ID);
      assert.equal(resolveServableModelId("auto"), INSTALLED_ID);

      // When MODEL_NAME is set to a valid servable model, canonicalization and resolution honor it
      process.env.MODEL_NAME = "qwen4-35b-a3b-q4_k_m";
      assert.equal(canonicalizeModelId("gyro-s"), "qwen4-35b-a3b-q4_k_m");
      assert.equal(resolveServableModelId(DEAD_ID), "qwen4-35b-a3b-q4_k_m");

      // Auxiliary chat triage call resolves legacy gyro inputs to a servable model id
      let triageSentModel = "";
      await _triageComplexity("List files", "http://127.0.0.1:8080", DEAD_ID, {
        chat: async (_url, req) => {
          triageSentModel = req.model || "";
          return { message: { content: '{"complexity":"SIMPLE_EXECUTION"}' }, done: true };
        },
      });
      assert.notEqual(triageSentModel, DEAD_ID);
      assert.equal(triageSentModel, "qwen4-35b-a3b-q4_k_m");
    } finally {
      if (prevModelName === undefined) delete process.env.MODEL_NAME;
      else process.env.MODEL_NAME = prevModelName;
    }
  });
});
