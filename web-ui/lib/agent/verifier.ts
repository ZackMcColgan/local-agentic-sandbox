import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { runTestGate, type TestGateOptions, type TestGateOutcome } from "../testGate";

let verificationQueue: Promise<unknown> = Promise.resolve();
export function withVerificationLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = verificationQueue.then(fn, fn);
  verificationQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export const VERIFIER_OUTPUT_TAIL_CHARS = 3_000;

export interface AgentVerificationResult {
  ok: boolean;
  changedFiles: string[];
  summary: string;
  output: string;
  noChangesNeeded?: boolean;
  testGatePassed?: boolean;
}

export interface VerifyAgentWorkInput {
  repoRoot: string;
  baseSha?: string;
  finalMessage?: string;
  /** Optional explicit hint from the finish tool that no file changes were required. */
  noChangesNeeded?: boolean;
  /** Optional override for unit tests that stub the gate; defaults to real runTestGate. */
  testGateRunner?: (options: TestGateOptions) => TestGateOutcome;
}

/**
 * Resolves HEAD commit SHA in repoRoot, or undefined when unavailable.
 */
export function getGitHeadSha(repoRoot: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

export function hasNodeModulesSegment(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return false;
  return normalized.split("/").includes("node_modules");
}

function getGitIgnoredPaths(repoRoot: string, candidates: readonly string[]): Set<string> {
  const ignored = new Set<string>();
  if (candidates.length === 0) return ignored;

  try {
    const out = execFileSync("git", ["check-ignore", "--stdin", "-z"], {
      cwd: repoRoot,
      input: `${candidates.join("\0")}\0`,
      encoding: "utf8",
      shell: false,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
    for (const entry of out.split("\0")) {
      if (entry) {
        ignored.add(entry.replace(/\\/g, "/"));
      }
    }
  } catch (err: unknown) {
    // Exit status 1 means none of the candidate paths are git-ignored;
    // any other error (e.g. non-git dir) leaves ignored empty.
    const e = err as { status?: number; stdout?: string | Buffer };
    if (e?.status === 0 && e.stdout) {
      const out = typeof e.stdout === "string" ? e.stdout : e.stdout.toString("utf8");
      for (const entry of out.split("\0")) {
        if (entry) {
          ignored.add(entry.replace(/\\/g, "/"));
        }
      }
    }
  }

  return ignored;
}

/**
 * Parses `git status --porcelain` output into normalized repo-root-relative paths.
 */
export function parseGitStatusPorcelainPaths(statusOut: string): string[] {
  const paths: string[] = [];
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let filePath = rawLine.slice(3).trim().replace(/^"|"$/g, "");
    if (filePath.includes(" -> ")) {
      filePath = filePath.split(" -> ")[1].trim().replace(/^"|"$/g, "");
    }
    if (filePath) {
      paths.push(filePath.replace(/\\/g, "/"));
    }
  }
  return paths;
}

/**
 * Filters collected changed file paths by excluding any path containing a
 * `node_modules` segment and any path matched by git ignore rules.
 */
export function filterCollectedChangedFiles(
  repoRoot: string,
  rawFiles: Iterable<string>
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawFiles) {
    const normalized = raw.replace(/\\/g, "/").trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    if (hasNodeModulesSegment(normalized)) continue;
    candidates.push(normalized);
  }

  if (candidates.length === 0) return [];
  const ignored = getGitIgnoredPaths(repoRoot, candidates);
  return candidates.filter((filePath) => !ignored.has(filePath)).sort();
}

/**
 * Collects repo-root-relative changed files from:
 * 1) `git status --porcelain` (working tree staged, unstaged, and untracked)
 * 2) `git diff --name-only <baseSha>` (when baseSha is provided)
 * Excludes any path containing a `node_modules` segment and git-ignored paths.
 */
export function collectChangedFiles(repoRoot: string, baseSha?: string): string[] {
  const files = new Set<string>();

  try {
    const statusOut = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: repoRoot,
      encoding: "utf8",
      shell: false,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const filePath of parseGitStatusPorcelainPaths(statusOut)) {
      files.add(filePath);
    }
  } catch {
    // Non-git directory or git unavailable
  }

  if (baseSha && baseSha.trim().length > 0) {
    try {
      const diffOut = execFileSync("git", ["diff", "--name-only", baseSha.trim()], {
        cwd: repoRoot,
        encoding: "utf8",
        shell: false,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const rawLine of diffOut.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed) {
          files.add(trimmed.replace(/\\/g, "/"));
        }
      }
    } catch {
      // Ignore invalid baseSha or non-git directory
    }
  }

  return filterCollectedChangedFiles(repoRoot, files);
}

/**
 * Computes a SHA-256 digest over all changed/untracked worktree files and their
 * on-disk bytes ("DELETED" when absent). Hashes file bytes rather than `git diff`
 * so edits to untracked files count as progress.
 */
export function computeWorktreeSnapshotHash(
  repoRoot: string,
  baseSha?: string,
  precomputedFiles?: readonly string[]
): string {
  const files = precomputedFiles
    ? [...precomputedFiles].sort()
    : collectChangedFiles(repoRoot, baseSha);
  const hash = crypto.createHash("sha256");

  for (const relPath of files) {
    hash.update(relPath, "utf8");
    hash.update("\0");
    const absPath = path.join(repoRoot, relPath);
    try {
      const stat = fs.statSync(absPath);
      if (stat.isFile()) {
        const bytes = fs.readFileSync(absPath);
        hash.update("FILE\0");
        hash.update(String(bytes.length));
        hash.update("\0");
        hash.update(bytes);
        hash.update("\0");
      } else {
        hash.update("NONFILE\0");
      }
    } catch {
      hash.update("DELETED\0");
    }
  }

  return hash.digest("hex");
}

const NO_CHANGES_NEEDED_PATTERNS: RegExp[] = [
  /\bNO_CHANGES_NEEDED\s*:/,
  /\bno\s+(?:file\s+|code\s+)?changes?\s+(?:are\s+|were\s+)?(?:needed|required)\b/i,
];

export function statesNoChangesNeeded(finalMessage: string | undefined): boolean {
  if (!finalMessage || !finalMessage.trim()) return false;
  return NO_CHANGES_NEEDED_PATTERNS.some((re) => re.test(finalMessage));
}

function formatGateFailureOutput(outcome: TestGateOutcome): string {
  const parts: string[] = [];
  if (outcome.error && outcome.error.trim().length > 0) {
    parts.push(`Error: ${outcome.error.trim()}`);
  }
  if (Array.isArray(outcome.uncoveredFiles) && outcome.uncoveredFiles.length > 0) {
    parts.push(`Uncovered files: ${outcome.uncoveredFiles.join(", ")}`);
  }
  if (outcome.output && outcome.output.trim().length > 0) {
    const raw = outcome.output.trim();
    const tail =
      raw.length > VERIFIER_OUTPUT_TAIL_CHARS ? raw.slice(-VERIFIER_OUTPUT_TAIL_CHARS) : raw;
    parts.push(tail);
  }
  return parts.join("\n\n") || "Verification gate failed with no diagnostic output.";
}

/**
 * External completion verifier for the agent loop.
 * - Gathers changed files via git status --porcelain + git diff --name-only <baseSha>.
 * - Zero changes fails unless the model's final message states no changes are needed.
 * - Otherwise runs runTestGate({ repoRoot, changedFiles }) and formats the result.
 */
/**
 * Runs the test gate in a child process so its memory footprint (and any
 * crashes) is isolated from this process. Falls back to the in-process
 * runTestGate on any failure to spawn or parse the child's result.
 */
export async function runGateInChild(options: TestGateOptions): Promise<TestGateOutcome> {
  try {
    const childScript = path.join(__dirname, "runGateChild.ts");
    const { stdout } = await execFileAsync("npx", ["tsx", childScript, JSON.stringify(options)], {
      env: { ...process.env, NODE_OPTIONS: "--max-old-space-size=1536" },
      maxBuffer: 64 * 1024 * 1024,
    });
    const lines = stdout.trim().split("\n");
    const lastLine = lines[lines.length - 1];
    if (!lastLine) throw new Error("no output from gate child");
    return JSON.parse(lastLine) as TestGateOutcome;
  } catch {
    return runTestGate(options);
  }
}

export function verifyAgentWork(input: VerifyAgentWorkInput): AgentVerificationResult {
  const changedFiles = collectChangedFiles(input.repoRoot, input.baseSha);

  if (changedFiles.length === 0) {
    if (input.noChangesNeeded === true || statesNoChangesNeeded(input.finalMessage)) {
      return {
        ok: true,
        changedFiles: [],
        summary: "No file changes required.",
        output: "",
        noChangesNeeded: true,
      };
    }
    return {
      ok: false,
      changedFiles: [],
      summary: "Verification failed: no file changes detected.",
      output:
        "No file changes detected in the worktree. Apply the required edits or explain why no changes are needed.",
    };
  }

  // Seed tsbuildinfo before the test gate runs so an incremental build
  // cache exists in the worktree even on fresh checkouts.
  const seed = "/opt/gate-toolchain/tsconfig.tsbuildinfo";
  const dest = path.join(input.repoRoot, "web-ui", "tsconfig.tsbuildinfo");
  try {
    if (!fs.existsSync(dest) && fs.existsSync(seed)) fs.copyFileSync(seed, dest);
  } catch {}

  // The child-process runner returns a promise; sync test stubs resolve too.
  const gateRunner: (options: TestGateOptions) => TestGateOutcome | Promise<TestGateOutcome> =
    input.testGateRunner ?? runGateInChild;
  const gatePromise = Promise.resolve(
    gateRunner({
      repoRoot: input.repoRoot,
      changedFiles,
    })
  ).then((outcome) => {
    if (outcome.status === "passed") {
      return {
        ok: true,
        changedFiles,
        summary: `Verified ${changedFiles.length} changed file(s) (${outcome.passed} passed, ${outcome.failed} failed).`,
        output: "",
        testGatePassed: true,
      };
    }

    const failureOutput = formatGateFailureOutput(outcome);
    return {
      ok: false,
      changedFiles,
      summary: outcome.error || "Test gate verification failed.",
      output: failureOutput,
    };
  });

  return buildSyncResult(gatePromise);
}

/**
 * Blocks the current event loop until `promise` settles and returns its
 * value. Required so verifyAgentWork can await the child-process gate
 * runner while keeping a synchronous return type for existing callers.
 */
function buildSyncResult<T>(promise: Promise<T>): T {
  let settled = false;
  let resolved: T | undefined;
  let rejected: unknown;
  promise.then(
    (value) => {
      settled = true;
      resolved = value;
    },
    (error) => {
      settled = true;
      rejected = error;
    }
  );
  while (!settled) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  if (rejected !== undefined) throw rejected;
  return resolved as T;
}
