#!/usr/bin/env node
/**
 * Local preflight mirroring the CI pipeline gates from .github/workflows/ci.yml.
 *
 * Steps (same commands CI runs):
 *   - prettier     -> CI "Lint & Format" job (npx prettier --check .)
 *   - lint         -> CI "Lint & Format" job (npx eslint . --max-warnings 0)
 *   - typecheck    -> CI "Typecheck" job      (npx tsc --noEmit -p web-ui/tsconfig.json)
 *   - unit         -> CI "Unit Tests" job     (npm test)
 *
 * Usage:
 *   node scripts/preflight.mjs
 *   node scripts/preflight.mjs --list
 *   node scripts/preflight.mjs --only lint,typecheck
 *   node scripts/preflight.mjs --skip unit
 *
 * Exit codes: 0 all passed, 1 a step failed, 2 bad usage.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const STEPS = [
  {
    name: "prettier",
    ciJob: "lint-and-format",
    command: "npx prettier --check .",
  },
  {
    name: "lint",
    ciJob: "lint-and-format",
    command: "npx eslint . --max-warnings 0",
  },
  {
    name: "typecheck",
    ciJob: "typecheck",
    command: "npx tsc --noEmit -p web-ui/tsconfig.json",
  },
  {
    name: "unit",
    ciJob: "test-and-typecheck (unit tests)",
    command: "npm test",
  },
];

/** Parse argv into { only, skip, list, error }. Never exits. */
export function parseArgs(argv) {
  const only = [];
  const skip = [];
  let list = false;
  let error = null;
  for (let i = 0; i < argv.length && !error; i++) {
    const arg = argv[i];
    if (arg === "--list") {
      list = true;
    } else if (arg === "--only" || arg === "--skip") {
      const value = argv[++i];
      if (value === undefined) {
        error = `${arg} requires a comma-separated list of step names`;
      } else {
        (arg === "--only" ? only : skip).push(value);
      }
    } else if (arg.startsWith("--only=")) {
      only.push(arg.slice("--only=".length));
    } else if (arg.startsWith("--skip=")) {
      skip.push(arg.slice("--skip=".length));
    } else {
      error = `unknown argument "${arg}"`;
    }
  }
  return { only, skip, list, error };
}

/** Validate step names; returns { names, error }. */
export function resolveSteps(only, skip) {
  const names = [...only, ...skip].flatMap((v) =>
    v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const unknown = names.filter((n) => !STEPS.some((s) => s.name === n));
  if (unknown.length > 0) {
    return { error: `unknown step(s): ${unknown.join(", ")}`, names: [] };
  }
  const onlySet = new Set(only.flatMap((v) => v.split(",").map((s) => s.trim())).filter(Boolean));
  const skipSet = new Set(skip.flatMap((v) => v.split(",").map((s) => s.trim())).filter(Boolean));
  let selected = STEPS;
  if (onlySet.size > 0) {
    selected = STEPS.filter((s) => onlySet.has(s.name));
  }
  return { names: selected.filter((s) => !skipSet.has(s.name)).map((s) => s.name), error: null };
}

export function runSteps(steps) {
  const results = [];
  for (const step of steps) {
    console.log(`\n=== [${step.name}] ${step.command} (CI: ${step.ciJob}) ===`);
    const started = Date.now();
    const proc = spawnSync(step.command, {
      cwd: repoRoot,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    const durationMs = Date.now() - started;
    const ok = proc.status === 0;
    results.push({ name: step.name, ok, durationMs, ciJob: step.ciJob });
    console.log(`=== [${step.name}] ${ok ? "PASS" : "FAIL"} in ${durationMs}ms ===\n`);
  }
  return results;
}

export function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    console.error(`Error: ${parsed.error}`);
    return 2;
  }
  if (parsed.list) {
    for (const step of STEPS) {
      console.log(`${step.name}\t(mirrors CI job: ${step.ciJob})\t${step.command}`);
    }
    return 0;
  }
  const resolved = resolveSteps(parsed.only, parsed.skip);
  if (resolved.error) {
    console.error(`Error: ${resolved.error}`);
    return 2;
  }
  const selected = STEPS.filter((s) => resolved.names.includes(s.name));
  if (selected.length === 0) {
    console.log("Preflight: no steps selected.");
    return 0;
  }
  console.log(`Preflight: running ${selected.length} step(s) from repo root ${repoRoot}\n`);
  const results = runSteps(selected);
  console.log("Preflight summary:");
  for (const r of results) {
    console.log(
      `  ${r.ok ? "PASS" : "FAIL"}  ${r.name} (${(r.durationMs / 1000).toFixed(1)}s) - CI job: ${r.ciJob}`
    );
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    console.log(`Preflight FAILED: ${failed.map((r) => r.name).join(", ")}`);
    return 1;
  }
  console.log("Preflight PASSED: all steps green.");
  return 0;
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  process.exit(main());
}
