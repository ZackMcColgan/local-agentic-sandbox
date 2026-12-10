import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

import { formatTestFailureForBuilder } from "../lib/ci/workerCiFeedback";

describe("Sprint A2 — Wire Production Acceptance Test Runner & Self-Healing Retries", () => {
  const savedEnv = { ...process.env };
  let tmpDir: string;

  beforeEach(() => {
    process.env = { ...savedEnv };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-test-runner-"));
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("Task 2: Feed failing test stdout/stderr into builder self-healing retries", () => {
    it("formatTestFailureForBuilder formats command, exit code, and truncates output to last 4000 chars", () => {
      const longOutput = "a".repeat(6000) + "\nAssertionError: expected false to be true";
      const formatted = formatTestFailureForBuilder("npm test", 1, longOutput);

      assert.ok(formatted.includes("Acceptance test command failed (exit code 1)"));
      assert.ok(formatted.includes("$ npm test"));
      assert.ok(formatted.includes("AssertionError: expected false to be true"));
      assert.ok(formatted.length <= 4500, "Must truncate output to last 4000 characters");
      assert.ok(
        !formatted.startsWith("a".repeat(3000)),
        "Must preserve the end of the log, not the beginning"
      );
    });
  });

  describe("Task 3: Deliverables attachment on task completion in threads route", () => {
    it("threads/route.ts does not contain hardcoded weather.svg fallback", () => {
      const threadsRoutePath = fs.existsSync(
        path.resolve(process.cwd(), "web-ui/app/api/threads/route.ts")
      )
        ? path.resolve(process.cwd(), "web-ui/app/api/threads/route.ts")
        : path.resolve(process.cwd(), "app/api/threads/route.ts");
      const content = fs.readFileSync(threadsRoutePath, "utf8");

      assert.ok(
        !content.includes('|| "weather.svg"'),
        "threads/route.ts must not have hardcoded 'weather.svg' fallback"
      );
      assert.ok(
        content.includes("allFiles") || content.includes("deliverables"),
        "threads/route.ts must collect deliverables across completed milestones"
      );
    });
  });

  describe("Task 4: POST /api/tasks triggers executeTaskWithRecovery", () => {
    it("tasks/route.ts triggers asynchronous executeTaskWithRecovery when autoExecute !== false", () => {
      const tasksRoutePath = fs.existsSync(
        path.resolve(process.cwd(), "web-ui/app/api/tasks/route.ts")
      )
        ? path.resolve(process.cwd(), "web-ui/app/api/tasks/route.ts")
        : path.resolve(process.cwd(), "app/api/tasks/route.ts");
      const content = fs.readFileSync(tasksRoutePath, "utf8");

      assert.ok(
        content.includes("executeTaskWithRecovery"),
        "tasks/route.ts must call executeTaskWithRecovery"
      );
      assert.ok(
        content.includes("autoExecute !== false"),
        "tasks/route.ts must support autoExecute option defaulting to true"
      );
    });
  });
});
