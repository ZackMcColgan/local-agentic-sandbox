import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import type { Thread, ResumeStateCapsule } from "./types";
import type { TaskManifest } from "../subagents/types";
import { listUncommittedWorktreeFiles } from "../subagents/builderActivity";

export type { ResumeStateCapsule };

/**
 * Default inactivity window before a streaming turn is declared stalled.
 * 10 minutes (600,000 ms) gives legitimate long tool or model rounds enough
 * headroom when they heartbeat via touchActiveTurn / builderActivity, while catching hung turns.
 */
export const STALL_WINDOW_MS = 600_000;

/** Hard cap on automatic resume turns per job before surfacing needs-attention. */
export const MAX_AUTO_RESUMES = 2;

export interface StallDetectionResult {
  stalled: boolean;
  inactiveMs: number;
  lastActivityAtMs: number;
}

export interface StallDetectionOptions {
  /** Fresh in-memory or builder-activity epoch timestamp (ms) that overrides stale disk updatedAt. */
  lastActivityAtMs?: number;
}

export interface SupervisorThreadAdapter {
  saveThread: (thread: Thread) => void;
  createFreshThread: (opts: {
    title: string;
    taskId: string;
    resumedFromThreadId: string;
  }) => Thread;
  dispatchTurn: (threadId: string, prompt: string) => void;
}

export interface SupervisorJobStore {
  hasBankedState: (jobId: string) => boolean;
  getAutoResumeCount: (jobId: string) => number;
  incrementAutoResumeCount: (jobId: string) => number;
  markNeedsAttention: (jobId: string, reason: string) => void;
  /** Generates a compact settle-time state capsule for the job/thread. */
  buildStateCapsule?: (jobId: string, thread: Thread, now: number) => ResumeStateCapsule;
  /** Settles the persisted task record so it stops claiming "active" once its thread settles. */
  settleTaskRecord?: (
    jobId: string,
    opts: {
      status: "stopped" | "parked" | "failed";
      reason: string;
      capsule?: ResumeStateCapsule;
      supersededByThreadId?: string;
    }
  ) => void;
  /** Aborts any dangling in-flight execution for a legitimately stalled thread before resuming. */
  abortInFlightTurn?: (jobId: string, threadId: string) => void;
}

export type SuperviseOutcome =
  | { action: "not_stalled" }
  | { action: "skipped_drain_owned" }
  | { action: "ended_only" }
  | { action: "needs_attention"; reason: string }
  | { action: "resumed"; freshThreadId: string; attempt: number; capsule: ResumeStateCapsule };

function isTurnStreaming(thread: Thread): boolean {
  if (thread.status === "active" || thread.status === "running") return true;
  return Boolean(thread.messages?.some((m) => m.role === "assistant" && m.status === "streaming"));
}

function resolveEffectiveLastActivityAtMs(
  thread: Thread,
  opts?: StallDetectionOptions
): number {
  const candidates: number[] = [];
  const recordMs = Date.parse(thread.updatedAt || thread.createdAt || "");
  if (Number.isFinite(recordMs)) candidates.push(recordMs);

  const hb = thread.builderActivity;
  if (hb) {
    if (typeof hb.lastActivityAtMs === "number" && Number.isFinite(hb.lastActivityAtMs)) {
      candidates.push(hb.lastActivityAtMs);
    } else if (hb.lastActivityAt) {
      const parsedHb = Date.parse(hb.lastActivityAt);
      if (Number.isFinite(parsedHb)) candidates.push(parsedHb);
    }
  }

  if (typeof opts?.lastActivityAtMs === "number" && Number.isFinite(opts.lastActivityAtMs)) {
    candidates.push(opts.lastActivityAtMs);
  }

  return candidates.length > 0 ? Math.max(...candidates) : Number.NaN;
}

/**
 * Detects whether a streaming turn has gone without record or builder activity past windowMs.
 * Completed or settled turns are never flagged.
 * A turn with fresh builder activity (slow, not dead) is never flagged.
 */
export function detectStalledTurn(
  thread: Thread,
  now: number = Date.now(),
  windowMs: number = STALL_WINDOW_MS,
  opts?: StallDetectionOptions
): StallDetectionResult {
  const lastActivityAtMs = resolveEffectiveLastActivityAtMs(thread, opts);
  if (thread.queuedForExecution) {
    return {
      stalled: false,
      inactiveMs: 0,
      lastActivityAtMs: Number.isFinite(lastActivityAtMs) ? lastActivityAtMs : now,
    };
  }
  if (!isTurnStreaming(thread)) {
    return {
      stalled: false,
      inactiveMs: Number.isFinite(lastActivityAtMs) ? Math.max(0, now - lastActivityAtMs) : 0,
      lastActivityAtMs: Number.isFinite(lastActivityAtMs) ? lastActivityAtMs : now,
    };
  }
  if (!Number.isFinite(lastActivityAtMs)) {
    return { stalled: true, inactiveMs: windowMs + 1, lastActivityAtMs: 0 };
  }
  const inactiveMs = Math.max(0, now - lastActivityAtMs);
  return {
    stalled: inactiveMs > windowMs,
    inactiveMs,
    lastActivityAtMs,
  };
}

/**
 * Ends a stalled turn honestly: stamps a non-streaming status, records the
 * stall cause, and marks any streaming assistant message as incomplete.
 */
export function endStalledTurnHonestly(
  thread: Thread,
  now: number = Date.now(),
  windowMs: number = STALL_WINDOW_MS,
  opts?: StallDetectionOptions
): boolean {
  const detection = detectStalledTurn(thread, now, windowMs, opts);
  if (!detection.stalled) return false;

  const mins = Math.max(1, Math.round(windowMs / 60_000));
  const reason = `Turn stalled: no activity for ${mins}m`;

  thread.status = "stopped";
  thread.liveness = "stalled";
  thread.stalledReason = reason;

  if (thread.messages && thread.messages.length > 0) {
    for (const msg of thread.messages) {
      if (msg.role === "assistant" && msg.status === "streaming") {
        msg.status = "incomplete";
        msg.isStopped = true;
        const trimmed = (msg.content || "").trim();
        if (!trimmed.includes("Turn stalled:")) {
          msg.content = trimmed ? `${trimmed}\n\n⚠️ [${reason}]` : `⚠️ [${reason}]`;
        }
      }
    }
  }

  return true;
}

function readRecentGitCommits(repoRoot: string | undefined): Array<{ sha: string; message?: string }> {
  if (!repoRoot) return [];
  try {
    if (!fs.existsSync(path.join(repoRoot, ".git"))) return [];
    const out = execFileSync("git", ["log", "-n", "5", "--format=%H%x1f%s"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(repoRoot)),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [sha, ...rest] = line.split("\x1f");
        return { sha: sha.trim(), message: rest.join(" ").trim() || undefined };
      })
      .filter((c) => Boolean(c.sha));
  } catch {
    return [];
  }
}

/**
 * Builds a compact, actionable state capsule at thread settle time capturing:
 * - what is banked (commits + files + completed milestones)
 * - what was in flight (current milestone + last edit/tool state + uncommitted files)
 * - the exact next step
 */
export function buildResumeStateCapsule(params: {
  jobId: string;
  thread: Thread;
  task?: TaskManifest | null;
  repoRoot?: string;
  now?: number;
}): ResumeStateCapsule {
  const { jobId, thread, task } = params;
  const now = params.now ?? Date.now();
  const settledAt = new Date(now).toISOString();
  const effectiveRepoRoot =
    params.repoRoot || (task as (TaskManifest & { worktreePath?: string }) | null)?.worktreePath;

  const commitMap = new Map<string, { sha: string; message?: string }>();
  const fileSet = new Set<string>();
  const completedMilestones: string[] = [];

  if (task && Array.isArray(task.milestones)) {
    for (const m of task.milestones) {
      if (m.status === "completed") {
        completedMilestones.push(`${m.id}: ${m.title}`);
      }
      if (Array.isArray(m.bankedCommits)) {
        for (const c of m.bankedCommits) {
          if (c.sha && c.sha !== "HEAD") {
            commitMap.set(c.sha, { sha: c.sha, message: c.message });
          }
          for (const f of c.files || []) {
            if (f && f.trim()) fileSet.add(f.trim());
          }
        }
      }
      if (m.commitSha && m.commitSha !== "HEAD" && !commitMap.has(m.commitSha)) {
        commitMap.set(m.commitSha, { sha: m.commitSha, message: `milestone ${m.id}` });
      }
      for (const f of m.modifiedFiles || []) {
        if (f && f.trim()) fileSet.add(f.trim());
      }
    }
  }

  if (task && Array.isArray(task.checkpoints)) {
    for (const cp of task.checkpoints) {
      if (cp.gitHeadSha && cp.gitHeadSha !== "HEAD" && !commitMap.has(cp.gitHeadSha)) {
        commitMap.set(cp.gitHeadSha, { sha: cp.gitHeadSha, message: `checkpoint ${cp.milestoneId}` });
      }
    }
  }

  // Fallback to thread diffs if task manifest did not list files
  for (const msg of thread.messages || []) {
    for (const diff of msg.diffs || []) {
      const diffPath = (diff as { filePath?: string; path?: string }).filePath ||
        (diff as { filePath?: string; path?: string }).path;
      if (diffPath && diffPath.trim()) {
        fileSet.add(diffPath.trim());
      }
    }
  }

  if (commitMap.size === 0 && effectiveRepoRoot) {
    for (const c of readRecentGitCommits(effectiveRepoRoot)) {
      commitMap.set(c.sha, c);
    }
  }

  const uncommittedFiles = listUncommittedWorktreeFiles(effectiveRepoRoot);

  // Extract in-flight milestone & last edit/tool state
  const currentMilestone =
    task && Array.isArray(task.milestones)
      ? task.milestones[task.currentMilestoneIndex] ||
        task.milestones.find((m) => m.status !== "completed")
      : undefined;

  const hb = task?.builderActivity || thread.builderActivity;
  let lastTool = hb?.tool;
  let lastTargetFile = hb?.targetFile;
  let lastActivity = hb?.activity;

  if (!lastTool || !lastTargetFile) {
    for (let i = (thread.messages?.length ?? 0) - 1; i >= 0; i--) {
      const traces = thread.messages[i]?.traces;
      if (Array.isArray(traces) && traces.length > 0) {
        const lastTrace = traces[traces.length - 1] as {
          tool?: string;
          name?: string;
          args?: Record<string, unknown>;
        };
        if (!lastTool && (lastTrace.tool || lastTrace.name)) {
          lastTool = lastTrace.tool || lastTrace.name;
        }
        const tracePath =
          typeof lastTrace.args?.path === "string"
            ? lastTrace.args.path
            : typeof lastTrace.args?.filePath === "string"
              ? lastTrace.args.filePath
              : undefined;
        if (!lastTargetFile && tracePath) {
          lastTargetFile = tracePath;
        }
        if (!lastActivity && lastTool) {
          lastActivity = lastTargetFile ? `${lastTool} on ${lastTargetFile}` : lastTool;
        }
        break;
      }
    }
  }

  const lastJournalEntry =
    task && Array.isArray(task.journal) && task.journal.length > 0
      ? [...task.journal]
          .reverse()
          .find((j) => typeof j?.message === "string" && j.message.trim().length > 0)
          ?.message.slice(0, 220)
      : undefined;

  // Derive exact next step
  let nextStep: string;
  if (uncommittedFiles.length > 0 && currentMilestone) {
    nextStep = `Commit uncommitted worktree changes (${uncommittedFiles.slice(0, 5).join(", ")}) as small per-file patch(es), then continue milestone ${currentMilestone.id} (${currentMilestone.title}).`;
  } else if (uncommittedFiles.length > 0) {
    nextStep = `Commit uncommitted worktree changes (${uncommittedFiles.slice(0, 5).join(", ")}) and continue job ${jobId} without re-planning.`;
  } else if (currentMilestone) {
    const remainingPlanned = (currentMilestone.plannedFiles || []).filter(
      (f) => f && !fileSet.has(f)
    );
    if (remainingPlanned.length > 0) {
      nextStep = `Continue milestone ${currentMilestone.id} (${currentMilestone.title}): land small per-file patches for ${remainingPlanned.slice(0, 4).join(", ")} and run acceptance checks.`;
    } else if (lastTargetFile) {
      nextStep = `Resume milestone ${currentMilestone.id} (${currentMilestone.title}) on ${lastTargetFile}, commit per-file changes, and verify acceptance criteria.`;
    } else {
      nextStep = `Continue milestone ${currentMilestone.id} (${currentMilestone.title}) from the banked state and run its acceptance criteria.`;
    }
  } else if (lastActivity) {
    nextStep = `Resume from in-flight action (${lastActivity}) and bank the next small patch without restarting.`;
  } else {
    nextStep = `Continue job ${jobId} from the banked state without re-planning or restarting.`;
  }

  return {
    jobId,
    ...(task?.branchName ? { branchName: task.branchName } : {}),
    settledAt,
    banked: {
      commits: Array.from(commitMap.values()).slice(-6),
      files: Array.from(fileSet).slice(0, 20),
      completedMilestones,
    },
    inFlight: {
      ...(currentMilestone
        ? { milestoneId: currentMilestone.id, milestoneTitle: currentMilestone.title }
        : {}),
      ...(lastActivity ? { lastActivity } : {}),
      ...(lastTool ? { lastTool } : {}),
      ...(lastTargetFile ? { lastTargetFile } : {}),
      ...(lastJournalEntry ? { lastJournalEntry } : {}),
      ...(uncommittedFiles.length > 0 ? { uncommittedFiles: uncommittedFiles.slice(0, 12) } : {}),
    },
    nextStep,
  };
}

/**
 * Builds the compact state-capsule brief for an auto-resumed job turn.
 * Hands the builder concrete banked commits/files, in-flight tool/edit state,
 * and the exact next step instead of asking it to re-derive state from logs.
 */
export function buildRegroundingBrief(
  jobId: string,
  attempt: number,
  capsule?: ResumeStateCapsule
): string {
  const effectiveCapsule: ResumeStateCapsule = capsule ?? {
    jobId,
    settledAt: new Date().toISOString(),
    banked: { commits: [], files: [], completedMilestones: [] },
    inFlight: {},
    nextStep: `Continue job ${jobId} from the banked state without re-planning or restarting.`,
  };

  const commitSummary =
    effectiveCapsule.banked.commits.length > 0
      ? effectiveCapsule.banked.commits
          .map((c) => `${c.sha.slice(0, 7)}${c.message ? ` (${c.message})` : ""}`)
          .join("; ")
      : "none";
  const filesSummary =
    effectiveCapsule.banked.files.length > 0
      ? effectiveCapsule.banked.files.join(", ")
      : "none";
  const completedSummary =
    effectiveCapsule.banked.completedMilestones.length > 0
      ? effectiveCapsule.banked.completedMilestones.join("; ")
      : "none";

  const inFlightParts: string[] = [];
  if (effectiveCapsule.inFlight.milestoneId) {
    inFlightParts.push(
      `milestone ${effectiveCapsule.inFlight.milestoneId}${effectiveCapsule.inFlight.milestoneTitle ? ` (${effectiveCapsule.inFlight.milestoneTitle})` : ""}`
    );
  }
  if (effectiveCapsule.inFlight.lastTool) {
    inFlightParts.push(`lastTool=${effectiveCapsule.inFlight.lastTool}`);
  }
  if (effectiveCapsule.inFlight.lastTargetFile) {
    inFlightParts.push(`targetFile=${effectiveCapsule.inFlight.lastTargetFile}`);
  }
  if (effectiveCapsule.inFlight.lastActivity) {
    inFlightParts.push(`activity="${effectiveCapsule.inFlight.lastActivity}"`);
  }
  const inFlightSummary = inFlightParts.length > 0 ? inFlightParts.join(", ") : "idle";

  const lines = [
    `Auto-resume attempt ${attempt}/${MAX_AUTO_RESUMES} for job ${jobId}.`,
    "Continue directly from the settle-time state capsule below. Do not re-plan or restart from scratch.",
    "",
    "[STATE CAPSULE]",
    ...(effectiveCapsule.branchName ? [`- Branch: ${effectiveCapsule.branchName}`] : []),
    `- Banked commits: ${commitSummary}`,
    `- Banked files: ${filesSummary}`,
    `- Completed milestones: ${completedSummary}`,
    `- In-flight state: ${inFlightSummary}`,
    ...(effectiveCapsule.inFlight.uncommittedFiles &&
    effectiveCapsule.inFlight.uncommittedFiles.length > 0
      ? [`- Uncommitted files: ${effectiveCapsule.inFlight.uncommittedFiles.join(", ")}`]
      : []),
    ...(effectiveCapsule.inFlight.lastJournalEntry
      ? [`- Last journal entry: ${effectiveCapsule.inFlight.lastJournalEntry}`]
      : []),
    `- Exact next step: ${effectiveCapsule.nextStep}`,
  ];

  return lines.join("\n");
}

/**
 * Supervises a single thread: detects stall (respecting live Fix 1 activity signals),
 * ends it honestly, settles the linked task record, generates a compact settle-time
 * state capsule, and for job threads with banked state within the hard cap, issues
 * one resume turn in a fresh thread.
 */
export function superviseStalledThread(
  thread: Thread,
  deps: {
    now?: number;
    windowMs?: number;
    lastActivityAtMs?: number;
    threadAdapter: SupervisorThreadAdapter;
    jobStore: SupervisorJobStore;
    isDrainOwnedThread?: (threadId: string) => boolean;
  }
): SuperviseOutcome {
  // Board-drain-owned threads are recovered exclusively by BoardOrchestrator.
  // The in-app stall supervisor must never end or resume them.
  if (thread.boardItemId || deps.isDrainOwnedThread?.(thread.id)) {
    return { action: "skipped_drain_owned" };
  }

  const now = deps.now ?? Date.now();
  const windowMs = deps.windowMs ?? STALL_WINDOW_MS;

  const ended = endStalledTurnHonestly(thread, now, windowMs, {
    lastActivityAtMs: deps.lastActivityAtMs,
  });
  if (!ended) return { action: "not_stalled" };

  // Interactive owner turns are never auto-resumed.
  if (!thread.taskId) {
    deps.threadAdapter.saveThread(thread);
    return { action: "ended_only" };
  }

  const jobId = thread.taskId;

  // Abort any dangling execution handles for the genuinely stalled thread before settling/resuming.
  deps.jobStore.abortInFlightTurn?.(jobId, thread.id);

  // Generate compact state capsule at settle time.
  const capsule = deps.jobStore.buildStateCapsule
    ? deps.jobStore.buildStateCapsule(jobId, thread, now)
    : buildResumeStateCapsule({ jobId, thread, now });
  thread.resumeStateCapsule = capsule;

  if (!deps.jobStore.hasBankedState(jobId)) {
    const reason = "Stalled with no banked state to resume from";
    thread.needsAttention = true;
    deps.jobStore.markNeedsAttention(jobId, reason);
    deps.jobStore.settleTaskRecord?.(jobId, { status: "parked", reason, capsule });
    deps.threadAdapter.saveThread(thread);
    return { action: "needs_attention", reason };
  }

  const currentCount = deps.jobStore.getAutoResumeCount(jobId);
  if (currentCount >= MAX_AUTO_RESUMES) {
    const reason = `Auto-resume cap (${MAX_AUTO_RESUMES}) reached`;
    thread.needsAttention = true;
    deps.jobStore.markNeedsAttention(jobId, reason);
    deps.jobStore.settleTaskRecord?.(jobId, { status: "parked", reason, capsule });
    deps.threadAdapter.saveThread(thread);
    return { action: "needs_attention", reason };
  }

  const attempt = deps.jobStore.incrementAutoResumeCount(jobId);
  const baseTitle = thread.title.replace(/\s*\(Resume \d+\/\d+\)\s*$/i, "").trimEnd();
  const fresh = deps.threadAdapter.createFreshThread({
    title: `${baseTitle} (Resume ${attempt}/${MAX_AUTO_RESUMES})`,
    taskId: jobId,
    resumedFromThreadId: thread.id,
  });
  fresh.autoResumeCount = attempt;
  fresh.resumeStateCapsule = capsule;
  thread.resumedToThreadId = fresh.id;
  thread.autoResumeCount = attempt;

  // Record truth: settled thread's task record must stop claiming "active".
  deps.jobStore.settleTaskRecord?.(jobId, {
    status: "stopped",
    reason: thread.stalledReason || "Turn stalled",
    capsule,
    supersededByThreadId: fresh.id,
  });

  deps.threadAdapter.saveThread(thread);
  deps.threadAdapter.saveThread(fresh);
  deps.threadAdapter.dispatchTurn(fresh.id, buildRegroundingBrief(jobId, attempt, capsule));

  return { action: "resumed", freshThreadId: fresh.id, attempt, capsule };
}
