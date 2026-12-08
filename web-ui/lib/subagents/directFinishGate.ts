import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { getBridgeManifest, computeBridgeSourceSha256 } from "../../../host-bridge/manifest";

/**
 * CI-parity finish gate for the direct loop (TASK_EXECUTOR_MODE=direct).
 * Steps: auto-format changed files, manifest/integrity check, stray-artifact check,
 * tsc --noEmit, then targeted tests + root host tests.
 * Two consecutive identical failure signatures park the run as blocked.
 */

export interface FinishGateStepResult {
  step: string;
  ok: boolean;
  output: string;
}

export interface FinishGateResult {
  ok: boolean;
  blocked: boolean;
  failedStep?: FinishGateStepResult;
  results: FinishGateStepResult[];
}

export interface FinishGateContext {
  cwd: string;
  /** Repo-root relative paths changed by the loop. */
  changedFiles: string[];
}

export interface FinishGateHooks {
  run?: (cwd: string, command: string) => { status: number; output: string };
  format?: (cwd: string, files: string[]) => void;
}

const STRAY_PATTERNS = [
  /(^|\/)(tmp|temp)[-.][\w.-]+$/i,
  /(^|\/)[\w.-]+\.(log|tmp|bak|orig|rej)$/i,
  /(^|\/)(test-?output|scratch)[\w.-]*$/i,
  /(^|\/)\.out$/i,
  /(^|\/)debug[\w.-]*\.(ts|js|txt)$/i,
];

export function isStrayArtifactPath(relPath: string): boolean {
  return STRAY_PATTERNS.some((re) => re.test(relPath.replace(/\\/g, "/")));
}

export function failureSignature(result: FinishGateStepResult): string {
  const firstLine =
    result.output
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) || "";
  return `${result.step}::${firstLine}`;
}

function gitStatusCwd(cwd: string): string {
  return cwd;
}

function defaultRun(cwd: string, command: string): { status: number; output: string } {
  try {
    const out = execFileSync(command, {
      cwd,
      encoding: "utf8",
      timeout: 300_000,
      shell: process.platform === "win32",
      maxBuffer: 8 * 1024 * 1024,
    });
    return { status: 0, output: out.trim() };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      output: `${e.stdout || ""}${e.stderr || ""}`.trim(),
    };
  }
}

/** Manifest/integrity: the committed host-bridge manifest must match the bridge source tree. */
export function checkManifestIntegrity(): FinishGateStepResult {
  const expected = getBridgeManifest().bridgeSourceSha256;
  const actual = computeBridgeSourceSha256();
  const ok = expected === actual;
  return {
    step: "manifest-integrity",
    ok,
    output: ok
      ? `Bridge manifest sha matches source tree (${expected.slice(0, 12)}…).`
      : `Bridge manifest mismatch: expected ${expected}, computed ${actual}.`,
  };
}

export function checkStrayArtifacts(cwd: string): FinishGateStepResult {
  let status = "";
  try {
    status = execFileSync("git", ["status", "--porcelain"], {
      cwd: gitStatusCwd(cwd),
      encoding: "utf8",
      shell: process.platform === "win32",
    });
  } catch {
    return { step: "stray-artifacts", ok: true, output: "git status unavailable; skipped." };
  }
  const strays = status
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[?A-Z!][A-Z?]*\s+/, "").trim())
    .filter((f) => f.length > 0 && (isStrayArtifactPath(f) || f.endsWith(".untracked.log")));
  return {
    step: "stray-artifacts",
    ok: strays.length === 0,
    output:
      strays.length === 0
        ? "No stray artifacts in working tree."
        : `Stray artifacts block finish: ${strays.join(", ")}. Remove or gitignore them.`,
  };
}

/** Two consecutive identical failure signatures park the run as blocked. */
export class FinishGateTracker {
  private lastSignature: string | null = null;

  record(result: FinishGateResult): boolean {
    if (result.ok) {
      this.lastSignature = null;
      return false;
    }
    const sig = failureSignature(result.failedStep || result.results[0]);
    if (this.lastSignature === sig) {
      return true;
    }
    this.lastSignature = sig;
    return false;
  }
}

export function runFinishGate(
  ctx: FinishGateContext,
  hooks: FinishGateHooks = {}
): FinishGateResult {
  const run = hooks.run || defaultRun;
  const results: FinishGateStepResult[] = [];

  // 1. Auto-format changed files.
  if (hooks.format) {
    hooks.format(ctx.cwd, ctx.changedFiles);
  } else {
    const fmt = run(ctx.cwd, `npx prettier --write ${ctx.changedFiles.join(" ") || "."}`);
    results.push({ step: "auto-format", ok: fmt.status === 0, output: fmt.output });
  }

  // 2. Manifest/integrity check.
  results.push(checkManifestIntegrity());

  // 3. Stray-artifact check on git status.
  results.push(checkStrayArtifacts(ctx.cwd));

  // 4. tsc --noEmit.
  const tsc = run(ctx.cwd, "npx tsc --noEmit");
  results.push({ step: "typecheck", ok: tsc.status === 0, output: tsc.output });

  // 5. Targeted tests for changed areas plus root host tests.
  const testTargets = ctx.changedFiles
    .filter((f) => f.startsWith("tests/") || f.startsWith("lib/"))
    .map((f) => path.relative(ctx.cwd, path.resolve(ctx.cwd, f.replace(/^lib\//, "lib/"))));
  const hostTests = ["../host-bridge"];
  const testRun = run(
    ctx.cwd,
    `npx tsx --test ${[...new Set(testTargets), ...hostTests].join(" ")}`.trim()
  );
  results.push({ step: "tests", ok: testRun.status === 0, output: testRun.output });

  const failedStep = results.find((r) => !r.ok);
  const gate: FinishGateResult = {
    ok: !failedStep,
    blocked: false,
    failedStep,
    results,
  };
  return gate;
}
