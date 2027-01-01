#!/usr/bin/env node
/**
 * Unit tests for scripts/preflight.mjs (CI "Unit Tests" mirror: node --test).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs, resolveSteps, main } from "../preflight.mjs";

const STEP_NAMES = ["prettier", "lint", "typecheck", "unit"];

describe("scripts/preflight.mjs", () => {
  it("exposes the four CI-mirroring steps in order", () => {
    const { names } = resolveSteps([], []);
    assert.deepEqual(names, STEP_NAMES);
  });

  it("parseArgs handles --list", () => {
    assert.equal(parseArgs(["--list"]).list, true);
    assert.equal(parseArgs([]).list, false);
  });

  it("parseArgs supports --only and --skip (both forms)", () => {
    assert.deepEqual(parseArgs(["--only", "lint"]).only, ["lint"]);
    assert.deepEqual(parseArgs(["--only=lint"]).only, ["lint"]);
    assert.deepEqual(parseArgs(["--skip", "unit"]).skip, ["unit"]);
    assert.deepEqual(parseArgs(["--skip=unit,typecheck"]).skip, ["unit,typecheck"]);
    assert.notEqual(parseArgs(["--only"]).error, null);
    assert.notEqual(parseArgs(["--wat"]).error, null);
  });

  it("resolveSteps filters by --only and --skip", () => {
    assert.deepEqual(resolveSteps(["lint", "typecheck"], []).names, ["lint", "typecheck"]);
    assert.deepEqual(resolveSteps([], ["unit"]).names, ["prettier", "lint", "typecheck"]);
    assert.deepEqual(resolveSteps(["lint"], ["lint"]).names, []);
    const bad = resolveSteps(["bogus"], []);
    assert.match(bad.error, /unknown step\(s\): bogus/);
  });

  it("main returns 2 for unknown steps and 0 for --list", () => {
    assert.equal(main(["--only", "bogus"]), 2);
    assert.equal(main(["--list"]), 0);
  });

  it("preflight.mjs exists next to these tests", () => {
    assert.ok(existsSync(path.join(import.meta.dirname, "..", "preflight.mjs")));
  });
});
