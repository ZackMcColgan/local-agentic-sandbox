import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { WorkerPool, resolveModelRosterFromEnv } from "../lib/subagents/workerPool.js";

describe("Phase 2 — Item 4: Model Roster Refresh Suite", () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it("resolveModelRosterFromEnv defaults all roles to qwen4-35b-a3b-ud-iq3_xxs", () => {
    delete process.env.BUILDER_MODEL;
    delete process.env.CRITIC_MODEL;
    delete process.env.EXPLORER_MODEL;
    delete process.env.PLANNER_MODEL;
    delete process.env.RECORDER_MODEL;
    delete process.env.MODEL_NAME;

    // DEFAULT_PRIMARY_MODEL = installed local model (qwen4-35b-a3b-ud-iq3_xxs)
    const roster = resolveModelRosterFromEnv();
    assert.equal(roster.builder, "qwen4-35b-a3b-ud-iq3_xxs");
    assert.equal(roster.critic, "qwen4-35b-a3b-ud-iq3_xxs");
    assert.equal(roster.explorer, "qwen4-35b-a3b-ud-iq3_xxs");
    assert.equal(roster.planner, "qwen4-35b-a3b-ud-iq3_xxs");
    assert.equal(roster.recorder, "qwen4-35b-a3b-ud-iq3_xxs");
  });

  it("resolveModelRosterFromEnv honors MODEL_NAME when role-specific env vars are unset", () => {
    delete process.env.BUILDER_MODEL;
    delete process.env.CRITIC_MODEL;
    delete process.env.EXPLORER_MODEL;
    delete process.env.PLANNER_MODEL;
    delete process.env.RECORDER_MODEL;
    process.env.MODEL_NAME = "qwen4-35b-a3b-q4_k_m";

    const roster = resolveModelRosterFromEnv();
    assert.equal(roster.builder, "qwen4-35b-a3b-q4_k_m");
    assert.equal(roster.critic, "qwen4-35b-a3b-q4_k_m");
    assert.equal(roster.explorer, "qwen4-35b-a3b-q4_k_m");
    assert.equal(roster.planner, "qwen4-35b-a3b-q4_k_m");
    assert.equal(roster.recorder, "qwen4-35b-a3b-q4_k_m");
  });

  it("getModelForRole('builder') returns qwen4-35b-a3b-ud-iq3_xxs", () => {
    delete process.env.MODEL_NAME;
    delete process.env.BUILDER_MODEL;
    const pool = new WorkerPool();
    // DEFAULT_PRIMARY_MODEL = resident engine
    assert.equal(pool.getModelForRole("builder"), "qwen4-35b-a3b-ud-iq3_xxs");
  });

  it("getModelForRole('critic') returns qwen4-35b-a3b-ud-iq3_xxs", () => {
    delete process.env.MODEL_NAME;
    delete process.env.CRITIC_MODEL;
    const pool = new WorkerPool();
    // DEFAULT_PRIMARY_MODEL = resident engine
    assert.equal(pool.getModelForRole("critic"), "qwen4-35b-a3b-ud-iq3_xxs");
  });

  it("getModelForRole('explorer') returns qwen4-35b-a3b-ud-iq3_xxs", () => {
    delete process.env.MODEL_NAME;
    delete process.env.EXPLORER_MODEL;
    const pool = new WorkerPool();
    // DEFAULT_PRIMARY_MODEL = resident engine
    assert.equal(pool.getModelForRole("explorer"), "qwen4-35b-a3b-ud-iq3_xxs");
  });

  it("No references to qwen3.8 or gemma4 or hermes3 remain in workerPool.ts", () => {
    const wpPath = path.resolve(process.cwd(), "lib/subagents/workerPool.ts");
    if (fs.existsSync(wpPath)) {
      const content = fs.readFileSync(wpPath, "utf8");
      assert.equal(content.includes("qwen3.8"), false, "Must not reference qwen3.8");
      assert.equal(content.includes("gemma4"), false, "Must not reference gemma4");
      assert.equal(content.includes("hermes3"), false, "Must not reference hermes3");
    }
  });
});
