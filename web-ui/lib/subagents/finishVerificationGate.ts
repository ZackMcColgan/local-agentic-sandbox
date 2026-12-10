import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { atomicWriteFileSync } from "../fsAtomic";

export interface FinishVerificationInput {
  workspaceRoot: string;
  expectedArtifacts?: string[];
  gatePassed?: boolean;
  baseCommit?: string;
  /**
   * Optional git ref (typically the run's base commit). When provided, the gate
   * computes deletions via `git diff --name-only --diff-filter=D <ref>` and
   * treats a claimed artifact as satisfied by its absence when the change
   * relative to that ref is a deletion. Artifacts that are neither present on
   * disk nor recorded as a deletion still block completion.
   */
  deletionBaseRef?: string;
}

export interface FinishVerificationResult {
  ok: boolean;
  reasons: string[];
}

/** Normalizes repo-root-relative paths to forward slashes for comparison. */
function normalizeRelPath(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Collects repo-root-relative paths deleted between `ref` and the working tree,
 * using the same git mechanics as collectChangedFiles in lib/agent/verifier.ts.
 * Returns an empty set when the ref is missing or git cannot compute the diff,
 * so unknown state never silently satisfies a claimed artifact.
 */
export function collectDeletedPathsSince(repoRoot: string, ref?: string): Set<string> {
  const deleted = new Set<string>();
  if (!ref || !ref.trim()) return deleted;
  try {
    const diffOut = execFileSync("git", ["diff", "--name-only", "--diff-filter=D", ref.trim()], {
      cwd: repoRoot,
      encoding: "utf8",
      shell: false,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const rawLine of diffOut.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (trimmed) deleted.add(normalizeRelPath(trimmed));
    }
  } catch {
    // Non-git directory, invalid ref, or git unavailable: treat as no known deletions.
  }
  return deleted;
}

export function verifyJobCompletion(input: FinishVerificationInput): FinishVerificationResult {
  const reasons: string[] = [];

  if (input.gatePassed !== true) {
    reasons.push("Test gate has not passed (gatePassed !== true).");
  }

  const deletedPaths = collectDeletedPathsSince(input.workspaceRoot, input.deletionBaseRef);

  for (const rel of input.expectedArtifacts || []) {
    const abs = path.resolve(input.workspaceRoot, rel);
    if (fs.existsSync(abs)) continue;
    // A claimed artifact whose change relative to the run's base commit is a
    // deletion is satisfied by its absence. Anything else that is missing
    // (no deletions recorded against this ref) still blocks completion.
    if (deletedPaths.has(normalizeRelPath(rel))) continue;
    reasons.push(`Claimed artifact missing: ${rel}`);
  }

  if (input.baseCommit) {
    try {
      const countStr = execFileSync("git", ["rev-list", "--count", `${input.baseCommit}..HEAD`], {
        cwd: input.workspaceRoot,
        encoding: "utf8",
      }).trim();
      if (Number(countStr) <= 0) {
        reasons.push(`No new commits found since baseCommit ${input.baseCommit}.`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      reasons.push(`Failed to verify git commits: ${msg}`);
    }
  }

  return { ok: reasons.length === 0, reasons };
}

export interface MilestoneHandoffState {
  jobId: string;
  completedMilestones: string[];
  nextMilestone: string | null;
  summary: string;
  updatedAt: string;
  // Optional chunk-handoff fields (item 18)
  chunkComplete?: boolean;
  currentState?: string;
  branch?: string;
  headSha?: string;
  nextStep?: string;
  openQuestions?: string[];
  completedSteps?: number;
}

export function writeMilestoneHandoff(handoffPath: string, state: MilestoneHandoffState): void {
  atomicWriteFileSync(handoffPath, JSON.stringify(state, null, 2), 0o660);
}

export function readMilestoneHandoff(handoffPath: string): MilestoneHandoffState | null {
  if (!fs.existsSync(handoffPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(handoffPath, "utf8")) as MilestoneHandoffState;
  } catch {
    return null;
  }
}
