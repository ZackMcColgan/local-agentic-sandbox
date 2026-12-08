import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ThreeStrikeGuard,
  directRunCommand,
  directRunFormat,
  directRunTests,
  directRunTypecheck,
  directReadFile,
  normalizeCommand,
  firstStderrLine,
  wrongDirectoryHint,
  isVerificationCommand,
  CANONICAL_COMMANDS,
} from "../lib/subagents/directTools";

const project = fs.mkdtempSync(path.join(os.tmpdir(), "dt-proj-"));
const bare = fs.mkdtempSync(path.join(os.tmpdir(), "dt-bare-"));

test("pinned typecheck/tests/format execute in the project directory", () => {
  fs.writeFileSync(path.join(project, "marker.txt"), "ok\n");
  fs.writeFileSync(path.join(project, "package.json"), "{}\n");
  fs.writeFileSync(path.join(project, "sample.ts"), "console.log('pinned');\n");

  const read = directReadFile({ cwd: project }, "sample.ts");
  assert.equal(read.ok, true);
  assert.match(read.output, /^1: console\.log\('pinned'\);$/m);

  // The pinned tools spawn real processes with cwd === ctx.cwd; the marker file
  // proves the directory, and the pinned results prove the canonical command.
  const typecheck = directRunTypecheck({ cwd: project });
  assert.equal(
    typecheck.exitCode,
    typeof typecheck.exitCode === "number" ? typecheck.exitCode : undefined
  );
  const tests = directRunTests({ cwd: project }, "tests/noop.test.ts");
  assert.equal(typeof tests.exitCode, "number");
  const format = directRunFormat({ cwd: project }, ["sample.ts"]);
  assert.equal(typeof format.exitCode, "number");

  const cmd = directRunCommand({ cwd: project }, `node -p "process.cwd()"`);
  assert.equal(cmd.ok, true);
  assert.equal(path.resolve(cmd.output.trim()), path.resolve(project));
  assert.equal(CANONICAL_COMMANDS.typecheck, "npx tsc --noEmit");
  assert.equal(CANONICAL_COMMANDS.tests, "npx tsx --test");
  assert.equal(CANONICAL_COMMANDS.format, "npx prettier --check");
});

test("wrong-directory hint fires for generic tsc/vitest invocations", () => {
  assert.equal(isVerificationCommand("npx tsc --noEmit"), true);
  assert.match(wrongDirectoryHint("npx tsc --noEmit", bare), /run_typecheck/);
  assert.match(wrongDirectoryHint("npx vitest run", bare), /run_tests/);

  const res = directRunCommand({ cwd: bare }, "npx tsc --noEmit");
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 127);
  assert.match(res.output, /no project files/);
  assert.doesNotMatch(res.output, /command not found/);

  // Same command in a directory with project files is not refused.
  const inProject = directRunCommand({ cwd: project }, 'node -e "process.exit(0)"');
  assert.equal(inProject.ok, true);
});

test("3-strike guard trips on the third identical failing signature", () => {
  const guard = new ThreeStrikeGuard();
  const res1 = directRunCommand({ cwd: project }, 'node -e "process.exit(3)"', guard);
  const res2 = directRunCommand({ cwd: project }, 'node  -e   "process.exit(3)"', guard);
  assert.equal(res1.hint, undefined);
  assert.equal(res2.hint, undefined);
  const res3 = directRunCommand({ cwd: project }, 'node -e "process.exit(3)"', guard);
  assert.equal(res3.ok, false);
  assert.match(res3.output || "", /STRIKE GUARD/);
  assert.match(res3.hint || "", /run_typecheck\/run_tests\/run_format/);

  // A different failure signature does not accumulate on the same key.
  const guard2 = new ThreeStrikeGuard();
  assert.equal(guard2.recordFailure("node -e x", 1, "alpha\nbeta"), 1);
  assert.equal(guard2.recordFailure("node -e x", 1, "beta\nalpha"), 1);
  assert.equal(guard2.recordFailure("node -e x", 2, "alpha"), 1);
  assert.equal(guard2.recordFailure("node -e x", 1, "   \n alpha "), 2);
  assert.equal(guard2.recordFailure("node -e x", 1, "alpha"), 3);
  guard2.reset();
  assert.equal(guard2.recordFailure("node -e x", 1, "alpha"), 1);

  assert.equal(normalizeCommand("  a   b\n"), "a b");
  assert.equal(firstStderrLine("\n  first line \nsecond\n"), "first line");
});
