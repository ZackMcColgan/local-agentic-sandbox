import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { Milestone, TaskManifest } from "./types";
import type { StructuredDiagnosticVerdict } from "./diagnosticVerdict";

/** Cumulative attempt cap per milestone across supervisor restarts and resumes. */
export const MAX_MILESTONE_ATTEMPTS = 4;

/** Cumulative bank commit cap per milestone across supervisor restarts and resumes. */
export const MAX_MILESTONE_BANK_COMMITS = 12;

/** Consecutive identical failure_signature occurrences that trip the breaker (K=2). */
export const SAME_SIGNATURE_CONSECUTIVE_CAP = 2;

/** Total identical failure_signature occurrences within a milestone that trip the breaker. */
export const SAME_SIGNATURE_TOTAL_CAP = 3;

export type CircuitBreakerTrigger =
  | "consecutive_failure_signature"
  | "total_failure_signature"
  | "max_milestone_attempts"
  | "max_bank_commits";

export interface CircuitBreakerBlockerRecord {
  milestone: string;
  milestone_title?: string;
  cumulative_attempts: number;
  milestone_bank_commits: number;
  task_resume_count: number;
  signature: string;
  command: string;
  stderr_excerpt: string;
  git_diff_stat: string;
  trigger: CircuitBreakerTrigger;
  reason: string;
  timestamp: string;
}

export interface CircuitBreakerEvaluation {
  tripped: boolean;
  trigger?: CircuitBreakerTrigger;
  reason?: string;
  signature?: string;
  cumulativeAttempts: number;
  bankCommits: number;
}

/**
 * Ensures persistent attempt, bank commit, resume, failure signature, and rewrite
 * accounting fields exist on the task record without ever resetting existing values.
 */
export function ensurePersistentAccounting(task: TaskManifest): void {
  if (!task.milestone_attempts || typeof task.milestone_attempts !== "object") {
    task.milestone_attempts = {};
  }
  if (!task.milestone_bank_commits || typeof task.milestone_bank_commits !== "object") {
    task.milestone_bank_commits = {};
  }
  if (typeof task.task_resume_count !== "number" || !Number.isFinite(task.task_resume_count)) {
    task.task_resume_count = 0;
  }
  if (!task.milestone_failure_signatures || typeof task.milestone_failure_signatures !== "object") {
    task.milestone_failure_signatures = {};
  }
  if (!task.milestone_rewritten_files || typeof task.milestone_rewritten_files !== "object") {
    task.milestone_rewritten_files = {};
  }

  // Hydrate bank commits floor from persisted milestone records (never decrease)
  for (const m of task.milestones || []) {
    const existingBanks = task.milestone_bank_commits[m.id] ?? 0;
    const milestoneBanks = Array.isArray(m.bankedCommits) ? m.bankedCommits.length : 0;
    if (milestoneBanks > existingBanks) {
      task.milestone_bank_commits[m.id] = milestoneBanks;
    }
  }
}

export function getMilestoneAttempts(task: TaskManifest, milestoneId: string): number {
  ensurePersistentAccounting(task);
  const val = task.milestone_attempts![milestoneId];
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;
}

export function incrementMilestoneAttempt(task: TaskManifest, milestoneId: string): number {
  ensurePersistentAccounting(task);
  const next = getMilestoneAttempts(task, milestoneId) + 1;
  task.milestone_attempts![milestoneId] = next;
  return next;
}

export function getMilestoneBankCommits(task: TaskManifest, milestoneId: string): number {
  ensurePersistentAccounting(task);
  const val = task.milestone_bank_commits![milestoneId];
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;
}

export function incrementMilestoneBankCommit(task: TaskManifest, milestoneId: string): number {
  ensurePersistentAccounting(task);
  const next = getMilestoneBankCommits(task, milestoneId) + 1;
  task.milestone_bank_commits![milestoneId] = next;
  return next;
}

export function incrementTaskResumeCount(task: TaskManifest): number {
  ensurePersistentAccounting(task);
  const next = (task.task_resume_count ?? 0) + 1;
  task.task_resume_count = next;
  return next;
}

export function recordMilestoneFailureSignature(
  task: TaskManifest,
  milestoneId: string,
  signature: string
): string[] {
  ensurePersistentAccounting(task);
  const clean = (signature || "").trim();
  if (!clean) return task.milestone_failure_signatures![milestoneId] || [];
  const list = task.milestone_failure_signatures![milestoneId] || [];
  list.push(clean);
  task.milestone_failure_signatures![milestoneId] = list;
  return list;
}

export function getMilestoneRewrittenFiles(task: TaskManifest, milestoneId: string): Set<string> {
  ensurePersistentAccounting(task);
  return new Set(task.milestone_rewritten_files![milestoneId] || []);
}

export function recordMilestoneRewrittenFile(
  task: TaskManifest,
  milestoneId: string,
  filePath: string
): void {
  ensurePersistentAccounting(task);
  const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const list = task.milestone_rewritten_files![milestoneId] || [];
  if (!list.includes(norm)) {
    list.push(norm);
    task.milestone_rewritten_files![milestoneId] = list;
  }
}

export function isTaskAutoResumeBlocked(task: TaskManifest | null | undefined): boolean {
  if (!task) return false;
  return task.status === "blocked" || task.autoResumeBlocked === true;
}

/**
 * Evaluates all Layer 3 circuit breaker rules for a milestone against persistent counters:
 * 1. K=2 consecutive identical failure_signatures
 * 2. 3 total occurrences of the same failure_signature in a milestone
 * 3. >= 12 cumulative bank commits in a milestone
 * 4. >= 4 cumulative attempts in a milestone (when checkAttemptCap is true)
 */
export function evaluateCircuitBreaker(
  task: TaskManifest,
  milestoneId: string,
  opts?: { checkAttemptCap?: boolean }
): CircuitBreakerEvaluation {
  ensurePersistentAccounting(task);
  const cumulativeAttempts = getMilestoneAttempts(task, milestoneId);
  const bankCommits = getMilestoneBankCommits(task, milestoneId);
  const sigs = task.milestone_failure_signatures![milestoneId] || [];

  // 1. Consecutive identical failure_signature (K=2)
  if (sigs.length >= SAME_SIGNATURE_CONSECUTIVE_CAP) {
    const last = sigs[sigs.length - 1];
    let consecutive = 1;
    for (let i = sigs.length - 2; i >= 0; i--) {
      if (sigs[i] === last) consecutive++;
      else break;
    }
    if (consecutive >= SAME_SIGNATURE_CONSECUTIVE_CAP) {
      return {
        tripped: true,
        trigger: "consecutive_failure_signature",
        signature: last,
        cumulativeAttempts,
        bankCommits,
        reason: `Circuit breaker tripped on ${milestoneId}: identical failure_signature (${last}) occurred ${consecutive} consecutive times (cap K=${SAME_SIGNATURE_CONSECUTIVE_CAP}).`,
      };
    }
  }

  // 2. Total identical failure_signature occurrences in milestone (cap 3)
  const counts = new Map<string, number>();
  for (const sig of sigs) {
    const next = (counts.get(sig) ?? 0) + 1;
    counts.set(sig, next);
    if (next >= SAME_SIGNATURE_TOTAL_CAP) {
      return {
        tripped: true,
        trigger: "total_failure_signature",
        signature: sig,
        cumulativeAttempts,
        bankCommits,
        reason: `Circuit breaker tripped on ${milestoneId}: failure_signature (${sig}) occurred ${next} total times in milestone (cap ${SAME_SIGNATURE_TOTAL_CAP}).`,
      };
    }
  }

  // 3. Cumulative bank commits cap (12)
  if (bankCommits >= MAX_MILESTONE_BANK_COMMITS) {
    return {
      tripped: true,
      trigger: "max_bank_commits",
      signature: sigs[sigs.length - 1],
      cumulativeAttempts,
      bankCommits,
      reason: `Circuit breaker tripped on ${milestoneId}: cumulative bank commits (${bankCommits}) reached cap (${MAX_MILESTONE_BANK_COMMITS}).`,
    };
  }

  // 4. Cumulative attempts cap (4)
  if (opts?.checkAttemptCap && cumulativeAttempts >= MAX_MILESTONE_ATTEMPTS) {
    return {
      tripped: true,
      trigger: "max_milestone_attempts",
      signature: sigs[sigs.length - 1],
      cumulativeAttempts,
      bankCommits,
      reason: `Circuit breaker tripped on ${milestoneId}: cumulative milestone attempts (${cumulativeAttempts}) reached cap (${MAX_MILESTONE_ATTEMPTS}).`,
    };
  }

  return {
    tripped: false,
    cumulativeAttempts,
    bankCommits,
  };
}

/**
 * Safely collects `git diff --stat` from repoRoot (or last commit diff stat if working tree is clean).
 * Never throws.
 */
export function readGitDiffStat(repoRoot?: string): string {
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, ".git"))) {
    return "(git diff --stat unavailable: no git repo)";
  }
  const gitEnv = {
    ...process.env,
    GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(repoRoot)),
  };
  try {
    const workingStat = execFileSync("git", ["diff", "--stat"], {
      cwd: repoRoot,
      env: gitEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (workingStat) return workingStat;

    // Working tree clean (changes were banked as commits): show stat of latest commit
    const commitStat = execFileSync("git", ["diff", "--stat", "HEAD~1..HEAD"], {
      cwd: repoRoot,
      env: gitEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (commitStat) return commitStat;

    const showStat = execFileSync("git", ["show", "--stat", "--format=", "HEAD"], {
      cwd: repoRoot,
      env: gitEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return showStat || "(no diff)";
  } catch {
    return "(git diff --stat unavailable)";
  }
}

/**
 * Transitions the task record to `blocked`, hard-blocks auto-resume, and appends
 * exactly ONE structured blocker record in `task.journal`.
 */
export function applyBlockedTransitionToTask(params: {
  task: TaskManifest;
  milestone: Milestone;
  trigger: CircuitBreakerTrigger;
  reason: string;
  verdict?: StructuredDiagnosticVerdict;
  repoRoot?: string;
}): CircuitBreakerBlockerRecord {
  const { task, milestone, trigger, reason, verdict, repoRoot } = params;
  ensurePersistentAccounting(task);
  const nowIso = new Date().toISOString();

  const sigList = task.milestone_failure_signatures![milestone.id] || [];
  const effectiveVerdict = verdict || milestone.lastVerdict;
  const signature = effectiveVerdict?.failure_signature || sigList[sigList.length - 1] || "none";
  const command =
    effectiveVerdict?.command ||
    (milestone.acceptanceCriteria || []).find((c) => c.command)?.command ||
    (milestone.testFile ? `npx tsx --test ${milestone.testFile}` : "unknown");
  const stderrExcerpt =
    effectiveVerdict?.stderr_excerpt || milestone.lastError || "(no stderr captured)";
  const gitDiffStat = readGitDiffStat(repoRoot);

  const record: CircuitBreakerBlockerRecord = {
    milestone: milestone.id,
    milestone_title: milestone.title,
    cumulative_attempts: getMilestoneAttempts(task, milestone.id),
    milestone_bank_commits: getMilestoneBankCommits(task, milestone.id),
    task_resume_count: task.task_resume_count ?? 0,
    signature,
    command,
    stderr_excerpt: stderrExcerpt,
    git_diff_stat: gitDiffStat,
    trigger,
    reason,
    timestamp: nowIso,
  };

  task.status = "blocked";
  task.autoResumeBlocked = true;
  task.parkedReason = reason;
  task.errorSummary = reason;
  task.completedAt = nowIso;
  task.updatedAt = nowIso;
  task.blockedRecord = record;
  milestone.status = "failed";

  // Append EXACTLY ONE structured blocker record to task.journal for this milestone
  task.journal = task.journal || [];
  const alreadyRecorded = task.journal.some(
    (entry) =>
      entry.action === "circuit_breaker_blocked" &&
      (entry.data as { milestone?: string } | undefined)?.milestone === milestone.id
  );
  if (!alreadyRecorded) {
    task.journal.push({
      timestamp: nowIso,
      role: "supervisor",
      action: "circuit_breaker_blocked",
      message: `Task blocked by circuit breaker on milestone ${milestone.id}: ${reason}`,
      data: record,
    });
  }

  return record;
}
