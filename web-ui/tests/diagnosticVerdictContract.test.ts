import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  STDERR_EXCERPT_MAX_BYTES,
  STDERR_EXCERPT_MAX_LINES,
  buildStructuredDiagnosticVerdict,
  classifyFailure,
  stripAnsi,
} from "../lib/subagents/diagnosticVerdict";

const execFileAsync = promisify(execFile);

describe("Layer 4 — Structured diagnostic verdict contract regression tests", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function runRealTestFailure(
    dir: string,
    testFile: string
  ): Promise<{ exitCode: number; output: string }> {
    // Strip node:test runner context markers inherited from this test process;
    // otherwise the child detects recursive invocation and skips all files (exit 0).
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;

    try {
      const result = (await execFileAsync("node", ["--test", testFile], {
        cwd: dir,
        encoding: "utf8",
        env,
      })) as { code?: number | null; stdout: string; stderr: string };
      return { exitCode: result.code ?? 0, output: (result.stdout ?? "") + (result.stderr ?? "") };
    } catch (err: unknown) {
      const execErr = err as { code?: number | null; stdout?: string; stderr?: string };
      return {
        exitCode: typeof execErr.code === "number" ? execErr.code : 1,
        output: (execErr.stdout ?? "") + (execErr.stderr ?? ""),
      };
    }
  }

  it("produces needs_fix with exact failing test name, failure_class, ANSI-stripped stderr_excerpt, and stable failure_signature from a real deterministically failing test", async () => {
    const dir = makeTempDir("verdict-contract-");
    const testFile = "deterministic-fail.test.mjs";
    fs.writeFileSync(
      path.join(dir, testFile),
      [
        'import { describe, it } from "node:test";',
        'import assert from "node:assert/strict";',
        'describe("job runner", () => {',
        '  it("computes expected checksum", () => {',
        "    assert.equal(2 + 2, 5);",
        "  });",
        "});",
        "",
      ].join("\n"),
      "utf8"
    );

    const testCommand = `node --test ${testFile}`;

    const run1 = await runRealTestFailure(dir, testFile);
    assert.notEqual(run1.exitCode, 0, "deterministic failing test must exit non-zero");

    const d1 = buildStructuredDiagnosticVerdict({
      command: testCommand,
      exitCode: run1.exitCode,
      output: run1.output,
    });

    assert.equal(d1.command, testCommand);
    assert.equal(d1.exit_code, run1.exitCode);
    assert.equal(d1.failure_class, "test_assertion");
    assert.ok(
      d1.failing_tests.some((name) => name.includes("computes expected checksum")),
      `expected failing_tests to include exact failing test name, got: ${JSON.stringify(d1.failing_tests)}`
    );
    assert.ok(d1.failing_tests.length <= 10);
    assert.ok(d1.suspected_locations.length >= 1 && d1.suspected_locations.length <= 5);
    assert.ok(d1.stderr_excerpt.length > 0);
    assert.ok(Buffer.byteLength(d1.stderr_excerpt, "utf8") <= STDERR_EXCERPT_MAX_BYTES);
    assert.ok(d1.stderr_excerpt.split("\n").length <= STDERR_EXCERPT_MAX_LINES);
    assert.equal(
      d1.stderr_excerpt,
      stripAnsi(d1.stderr_excerpt),
      "stderr_excerpt must be ANSI-stripped"
    );
    assert.ok(d1.failure_signature.length > 0);

    // Same failure run a second time -> identical failure_signature
    const run2 = await runRealTestFailure(dir, testFile);
    const d2 = buildStructuredDiagnosticVerdict({
      command: testCommand,
      exitCode: run2.exitCode,
      output: run2.output,
    });
    assert.equal(
      d2.failure_signature,
      d1.failure_signature,
      "same failure must produce identical failure_signature"
    );

    // Different failure -> different failure_signature
    const otherTestFile = "different-fail.test.mjs";
    fs.writeFileSync(
      path.join(dir, otherTestFile),
      [
        'import { describe, it } from "node:test";',
        'import assert from "node:assert/strict";',
        'describe("job runner", () => {',
        '  it("rejects empty queue payload", () => {',
        '    assert.equal("actual-alpha", "expected-beta");',
        "  });",
        "});",
        "",
      ].join("\n"),
      "utf8"
    );
    const otherCommand = `node --test ${otherTestFile}`;
    const run3 = await runRealTestFailure(dir, otherTestFile);
    assert.notEqual(run3.exitCode, 0, "second deterministic failing test must exit non-zero");
    const d3 = buildStructuredDiagnosticVerdict({
      command: otherCommand,
      exitCode: run3.exitCode,
      output: run3.output,
    });
    assert.notEqual(
      d3.failure_signature,
      d1.failure_signature,
      "different failure must produce a different failure_signature"
    );
  });

  it("classifies all 6 failure_class categories and preserves first concrete error under ANSI + size cap", () => {
    assert.equal(
      classifyFailure("SyntaxError: Unexpected token '}' at src/a.ts:4:1", 1),
      "syntax_error"
    );
    assert.equal(
      classifyFailure(
        "src/a.ts(10,3): error TS2322: Type 'string' is not assignable to type 'number'",
        2
      ),
      "type_error"
    );
    assert.equal(
      classifyFailure("Error [ERR_MODULE_NOT_FOUND]: Cannot find module './missing.js'", 1),
      "import_error"
    );
    assert.equal(
      classifyFailure("AssertionError [ERR_ASSERTION]: Expected 1 to equal 2", 1),
      "test_assertion"
    );
    assert.equal(classifyFailure("Command timed out after 30000ms (ETIMEDOUT)", 124), "timeout");
    assert.equal(
      classifyFailure("RangeError: Maximum call stack size exceeded", 1),
      "runtime_crash"
    );

    // Long noisy ANSI output: first concrete error must be preserved and excerpt <= 2.5 KB
    const noisyTail = Array.from(
      { length: 120 },
      (_, i) => `\x1b[31mnoise line ${i}: ${"z".repeat(40)}\x1b[0m`
    ).join("\n");
    const raw = `\x1b[33mCompiling...\x1b[0m\n\x1b[31msrc/host/jobs.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\x1b[0m\n${noisyTail}`;
    const v = buildStructuredDiagnosticVerdict({
      command: "npx tsc --noEmit",
      exitCode: 2,
      output: raw,
    });
    assert.equal(v.failure_class, "type_error");
    assert.ok(v.stderr_excerpt.includes("error TS2322"), "first concrete error must be preserved");
    assert.ok(!v.stderr_excerpt.includes("\x1b["), "ANSI sequences must be stripped");
    assert.ok(Buffer.byteLength(v.stderr_excerpt, "utf8") <= STDERR_EXCERPT_MAX_BYTES);
    assert.ok(
      v.suspected_locations.some(
        (l) => l.file === "src/host/jobs.ts" && l.line === 12 && l.col === 5
      )
    );
  });
});
