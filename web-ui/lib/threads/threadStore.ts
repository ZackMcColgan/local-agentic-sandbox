import fs from "fs";
import path from "path";
import { TaskManifest, TaskScope } from "../subagents/types";
import type { EvidenceArtifacts } from "../evidenceCompletion";
import { OvernightSupervisor, cancelTask } from "../subagents/supervisor";
import {
  clearBuilderActivity,
  getBuilderActivity,
  listUncommittedWorktreeFiles,
  readRecentWorktreeCommits,
  type BuilderActivityHeartbeat,
} from "../subagents/builderActivity";
import { coalesceTurnDiffs, type TurnFileDiff } from "../chatDiffs";
import { estimateTokens, CHAT_CONTEXT_BUDGET_TOKENS } from "../contextBudget";
import { COMPACTION_THRESHOLD_RATIO } from "../modelLimits";
import {
  summarizeTurnHistory,
  runHybridCompaction,
  resolveCompactionStrategy,
} from "../conversationCompaction";
import type {
  CompactionMessage,
  HybridFallbackReason,
  SummarizeRequest,
  SummarizeResult,
} from "../conversationCompaction";
import { computeThreadTokenEconomics, type JobTokenRollup } from "../tokenEconomics";
import { getHostSettings } from "../hostSettings";
import {
  buildResumeStateCapsule,
  MAX_AUTO_RESUMES,
  superviseStalledThread,
} from "./inAppSupervisor";
import { incrementTaskResumeCount, isTaskAutoResumeBlocked } from "../subagents/circuitBreaker";
import { listBoardOwnedThreadIds } from "../board/boardStore";
import { DEFAULT_PRIMARY_MODEL, type ReasoningEffort } from "../../config/models";
import type { ChunkBudgetConfig } from "../jobChunking";
import { assertValidSafeId, isStrictlyInsideRoot, isValidSafeId } from "../securityHardening";
import { atomicWriteFile, atomicWriteFileSync } from "../fsAtomic";
import { getRegistrableDomain, normalizeDomainHost } from "../../../host-bridge/browserClassifier";
import { deleteTraceSessionsForThread } from "../telemetry";

/** Prefix reserved for ephemeral, non-persisted temporary chat threads. */
export const TEMPORARY_THREAD_ID_PREFIX = "temp-";

export function isTemporaryThreadId(threadId: string | null | undefined): boolean {
  return typeof threadId === "string" && threadId.startsWith(TEMPORARY_THREAD_ID_PREFIX);
}

/**
 * Atomically removes browser-ops.jsonl entries belonging to a specific threadId
 * (matching `threadId` or `ownerKey`). Only runs when an explicit logPath is passed
 * or HOST_BROWSER_AUDIT_LOG_PATH is configured so default/owner logs are never touched
 * unexpectedly by unit tests.
 */
export function purgeLocalBrowserOpsLog(
  threadId: string,
  explicitLogPath?: string
): { removed: number; remaining: number } {
  const trimmed = typeof threadId === "string" ? threadId.trim() : "";
  const logPath = explicitLogPath?.trim() || process.env.HOST_BROWSER_AUDIT_LOG_PATH?.trim() || "";
  if (!trimmed || !logPath || !fs.existsSync(logPath)) {
    return { removed: 0, remaining: 0 };
  }
  let removed = 0;
  let remaining = 0;
  try {
    const raw = fs.readFileSync(logPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const kept: string[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let matches = false;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed && (parsed.threadId === trimmed || parsed.ownerKey === trimmed)) {
          matches = true;
        }
      } catch {
        matches = false;
      }
      if (matches) {
        removed += 1;
      } else {
        kept.push(line);
        remaining += 1;
      }
    }
    if (removed > 0) {
      atomicWriteFileSync(logPath, kept.length > 0 ? `${kept.join("\n")}\n` : "", 0o660);
    }
  } catch {}
  return { removed, remaining };
}

import type {
  TurnConversationPreparation,
  TurnStartCompactionOptions,
  ThreadAttachment,
  ThreadMessage,
  ThreadLiveness,
  ThreadCompactionBoundary,
  ThreadSummary,
  Thread,
  ActiveTurnInfo,
  ResumeStateCapsule,
} from "./types";

export type {
  TurnConversationPreparation,
  TurnStartCompactionOptions,
  ThreadAttachment,
  ThreadMessage,
  ThreadLiveness,
  ThreadCompactionBoundary,
  ThreadSummary,
  Thread,
  ActiveTurnInfo,
  ResumeStateCapsule,
};

export const COMPACTION_TRIGGER_TOKENS = Math.floor(
  CHAT_CONTEXT_BUDGET_TOKENS * COMPACTION_THRESHOLD_RATIO
);

import { THREAD_TITLE_MAX_CHARS, deriveStoredThreadTitle, deriveThreadTitle } from "./titles";

export { THREAD_TITLE_MAX_CHARS, deriveStoredThreadTitle, deriveThreadTitle };

import {
  TURN_STALL_WINDOW_MS,
  ZOMBIE_TURN_AGE_CAP_MS,
  isRecordStaleBeyond,
  isZombiePresence,
  computeTurnLiveness as computeTurnLivenessPure,
} from "./liveness";

export { TURN_STALL_WINDOW_MS, ZOMBIE_TURN_AGE_CAP_MS, isRecordStaleBeyond, isZombiePresence };

function isSettledThreadStatus(status: Thread["status"]): boolean {
  return (
    status === "stopped" ||
    status === "completed" ||
    status === "failed" ||
    status === "paused" ||
    status === "needs_input" ||
    status === "blocked"
  );
}

/**
 * Returns the latest live activity epoch timestamp (ms) across turn heartbeats
 * and real builder-activity heartbeats for a thread (and its linked task when not superseded).
 */
export function getLatestLiveActivityMs(
  threadId: string,
  taskId?: string,
  allowTaskFallback: boolean = true
): number | undefined {
  const candidates: number[] = [];
  const tHb = getActiveTurnHeartbeatMs(threadId);
  if (typeof tHb === "number" && Number.isFinite(tHb)) candidates.push(tHb);
  const bHb = getBuilderActivity(threadId)?.lastActivityAtMs;
  if (typeof bHb === "number" && Number.isFinite(bHb)) candidates.push(bHb);
  if (allowTaskFallback && taskId) {
    const taskTurnHb = getActiveTurnHeartbeatMs(taskId);
    if (typeof taskTurnHb === "number" && Number.isFinite(taskTurnHb)) candidates.push(taskTurnHb);
    const taskBuilderHb = getBuilderActivity(taskId)?.lastActivityAtMs;
    if (typeof taskBuilderHb === "number" && Number.isFinite(taskBuilderHb)) {
      candidates.push(taskBuilderHb);
    }
  }
  return candidates.length > 0 ? Math.max(...candidates) : undefined;
}

/**
 * Derives liveness from the record's last-activity timestamp (updatedAt, builderActivity,
 * or in-memory heartbeat) against the live-execution state. A live-but-stale turn is NEVER
 * reconciled to completed here; reconciliation stays owned by reconcileThread.
 */
export function computeTurnLiveness(thread: Thread, now: number = Date.now()): ThreadLiveness {
  const superseded = Boolean(thread.resumedToThreadId);
  const settled = isSettledThreadStatus(thread.status);
  const isLiveOverride =
    activeExecutionSet.has(thread.id) ||
    Boolean(getActiveTurn(thread.id)) ||
    (!superseded && !settled && thread.taskId ? activeExecutionSet.has(thread.taskId) : false);
  if (isTurnQueued(thread.id) || thread.queuedForExecution) {
    return isLiveOverride || thread.status === "active" || thread.status === "running"
      ? "alive"
      : "settled";
  }
  const heartbeatMs = getLatestLiveActivityMs(thread.id, thread.taskId, !superseded && !settled);
  const recordUpdatedMs = Date.parse(thread.updatedAt || thread.createdAt || "");
  if (
    typeof heartbeatMs === "number" &&
    heartbeatMs <= now &&
    (!Number.isFinite(recordUpdatedMs) || heartbeatMs > recordUpdatedMs)
  ) {
    return computeTurnLivenessPure(
      { ...thread, updatedAt: new Date(heartbeatMs).toISOString() },
      now,
      isLiveOverride
    );
  }
  return computeTurnLivenessPure(thread, now, isLiveOverride);
}

/**
 * TURN-LIVENESS heartbeat: updates the in-memory last-activity timestamp in
 * activeTurnRegistry without reading or rewriting the thread JSON file or
 * invalidating .summaries-index.json mtimes.
 */
export function touchActiveTurn(threadId: string, _threadsDir?: string): void {
  if (!threadId || !isValidSafeId(threadId)) return;
  const nowMs = Date.now();
  turnHeartbeatMsMap.set(threadId, nowMs);
  const existing = activeTurnRegistry.get(threadId);
  if (existing) {
    existing.lastActivityAtMs = nowMs;
  }
}

export function resolveThreadsDir(): string {
  let resolvedDir = process.env.THREADS_DIR;
  if (!resolvedDir) {
    const candidates = [
      process.env.WORKSPACE_DIR ? path.resolve(process.env.WORKSPACE_DIR, ".agent/threads") : null,
      fs.existsSync("/workspace") ? path.resolve("/workspace/.agent/threads") : null,
      fs.existsSync(path.resolve(process.cwd(), "../workspace"))
        ? path.resolve(process.cwd(), "../workspace/.agent/threads")
        : null,
      path.resolve(process.cwd(), ".agent/threads"),
      path.resolve("/tmp/.agent/threads"),
    ].filter(Boolean) as string[];

    for (const dir of candidates) {
      try {
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true, mode: 0o770 });
        }
        try {
          fs.chmodSync(dir, 0o770);
          fs.chmodSync(path.dirname(dir), 0o770);
        } catch {}
        fs.accessSync(dir, fs.constants.W_OK);
        resolvedDir = dir;
        break;
      } catch {}
    }
  }
  return resolvedDir || path.resolve("/tmp/.agent/threads");
}

// In-memory set of actively executing task/thread IDs in the current Node process.
// Attached to globalThis so Next.js / tsx module path aliases (@/lib/... vs ../lib/...) share the exact same singleton state.
const g = globalThis as {
  __sandboxActiveExecutionSet?: Set<string>;
  __sandboxActiveTurnRegistry?: Map<string, ActiveTurnInfo>;
  __sandboxTurnHeartbeatMsMap?: Map<string, number>;
  __sandboxQueuedTurnSet?: Set<string>;
  __sandboxActiveTurnAbortControllers?: Map<string, AbortController>;
  __sandboxActiveRoundAbortControllers?: Map<string, AbortController>;
  __sandboxDeletedThreadIds?: Set<string>;
  __sandboxSupervisorSweepTimer?: ReturnType<typeof setInterval> | null;
  [key: string]: unknown;
};
export const activeExecutionSet: Set<string> =
  g.__sandboxActiveExecutionSet || (g.__sandboxActiveExecutionSet = new Set<string>());

const activeTurnRegistry: Map<string, ActiveTurnInfo> =
  g.__sandboxActiveTurnRegistry ||
  (g.__sandboxActiveTurnRegistry = new Map<string, ActiveTurnInfo>());
const turnHeartbeatMsMap: Map<string, number> =
  g.__sandboxTurnHeartbeatMsMap || (g.__sandboxTurnHeartbeatMsMap = new Map<string, number>());

/** Returns the latest in-memory heartbeat timestamp (ms) recorded by touchActiveTurn, if any. */
export function getActiveTurnHeartbeatMs(threadId: string): number | undefined {
  const mapMs = turnHeartbeatMsMap.get(threadId);
  const regMs = activeTurnRegistry.get(threadId)?.lastActivityAtMs;
  if (typeof mapMs === "number" && typeof regMs === "number") {
    return Math.max(mapMs, regMs);
  }
  return mapMs ?? regMs;
}
const queuedTurnSet: Set<string> =
  g.__sandboxQueuedTurnSet || (g.__sandboxQueuedTurnSet = new Set<string>());
const activeTurnAbortControllers: Map<string, AbortController> =
  g.__sandboxActiveTurnAbortControllers ||
  (g.__sandboxActiveTurnAbortControllers = new Map<string, AbortController>());
const activeRoundAbortControllers: Map<string, AbortController> =
  g.__sandboxActiveRoundAbortControllers ||
  (g.__sandboxActiveRoundAbortControllers = new Map<string, AbortController>());
const deletedThreadIds: Set<string> =
  g.__sandboxDeletedThreadIds || (g.__sandboxDeletedThreadIds = new Set<string>());

export function registerTurnAbortController(threadId: string, controller: AbortController): void {
  activeTurnAbortControllers.set(threadId, controller);
}

export function registerRoundAbortController(threadId: string, controller: AbortController): void {
  activeRoundAbortControllers.set(threadId, controller);
}

export function clearRoundAbortController(threadId: string, controller?: AbortController): void {
  if (!controller || activeRoundAbortControllers.get(threadId) === controller) {
    activeRoundAbortControllers.delete(threadId);
  }
}

export function interruptActiveTurnStream(threadId: string): boolean {
  const controller = activeRoundAbortControllers.get(threadId);
  if (controller) {
    if (!controller.signal.aborted) {
      controller.abort();
    }
    activeRoundAbortControllers.delete(threadId);
    return true;
  }
  return false;
}

export function abortActiveTurn(threadId: string): boolean {
  const controller = activeTurnAbortControllers.get(threadId);
  if (controller) {
    if (!controller.signal.aborted) {
      controller.abort();
    }
    activeTurnAbortControllers.delete(threadId);
    return true;
  }
  return false;
}

export function clearTurnAbortController(threadId: string): void {
  activeTurnAbortControllers.delete(threadId);
}

export function markTurnActive(threadId: string, startedAtIso?: string): void {
  if (!activeTurnRegistry.has(threadId)) {
    activeTurnRegistry.set(threadId, {
      threadId,
      startedAt: startedAtIso ?? new Date().toISOString(),
      status: "streaming",
    });
  }
}

export function getActiveTurn(threadId: string): ActiveTurnInfo | null {
  return activeTurnRegistry.get(threadId) ?? null;
}

export function clearTurnActive(threadId: string): void {
  activeTurnRegistry.delete(threadId);
  queuedTurnSet.delete(threadId);
  turnHeartbeatMsMap.delete(threadId);
}

/**
 * Marks a thread as queued waiting for a queue/slot before round-0 execution starts.
 * Queued time does not age against the stall window.
 */
export function markTurnQueued(threadId: string, threadsDir?: string): void {
  queuedTurnSet.add(threadId);
  const existing = activeTurnRegistry.get(threadId);
  if (existing) {
    existing.queued = true;
  }
  try {
    const filePath = path.join(threadsDir ?? resolveThreadsDir(), `${threadId}.json`);
    if (!fs.existsSync(filePath)) return;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Thread;
    if (!raw || raw.id !== threadId) return;
    raw.queuedForExecution = true;
    atomicWriteFileSync(filePath, JSON.stringify(raw, null, 2), 0o660);
  } catch {}
}

/**
 * Transitions a queued thread into active execution, clearing queuedForExecution and
 * resetting updatedAt / presence startedAt so the stall clock starts at execution.
 */
export function markTurnExecuting(threadId: string, threadsDir?: string): void {
  queuedTurnSet.delete(threadId);
  const nowIso = new Date().toISOString();
  const existing = activeTurnRegistry.get(threadId);
  if (existing) {
    existing.queued = false;
    existing.startedAt = nowIso;
  }
  try {
    const filePath = path.join(threadsDir ?? resolveThreadsDir(), `${threadId}.json`);
    if (!fs.existsSync(filePath)) return;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Thread;
    if (!raw || raw.id !== threadId) return;
    delete raw.queuedForExecution;
    raw.updatedAt = nowIso;
    atomicWriteFileSync(filePath, JSON.stringify(raw, null, 2), 0o660);
  } catch {}
}

/**
 * Clears queued state (e.g. on pre-start abort before execution ever begins).
 */
export function clearTurnQueued(threadId: string, threadsDir?: string): void {
  queuedTurnSet.delete(threadId);
  try {
    const filePath = path.join(threadsDir ?? resolveThreadsDir(), `${threadId}.json`);
    if (!fs.existsSync(filePath)) return;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Thread;
    if (!raw || raw.id !== threadId || !raw.queuedForExecution) return;
    delete raw.queuedForExecution;
    atomicWriteFileSync(filePath, JSON.stringify(raw, null, 2), 0o660);
  } catch {}
}

export function isTurnQueued(threadId: string): boolean {
  return queuedTurnSet.has(threadId);
}

export interface TaskProgressPatch {
  roundPromptTokens?: number[];
  outputTokens?: number;
  tokenEconomics?: JobTokenRollup;
  diffs?: TurnFileDiff[];
  builderActivity?: BuilderActivityHeartbeat;
}

export class ThreadStore {
  private threadsDir: string;
  private supervisor: OvernightSupervisor;

  constructor(threadsDir?: string, supervisor?: OvernightSupervisor) {
    this.threadsDir = threadsDir || resolveThreadsDir();
    this.supervisor = supervisor || new OvernightSupervisor();
    if (!fs.existsSync(this.threadsDir)) {
      try {
        fs.mkdirSync(this.threadsDir, { recursive: true, mode: 0o770 });
      } catch {}
    }
    try {
      fs.chmodSync(path.dirname(this.threadsDir), 0o770);
    } catch {}
    try {
      fs.chmodSync(this.threadsDir, 0o770);
    } catch {}
    this.startSupervisorSweep();
  }

  getFilePath(threadId: string): string {
    const safeId = assertValidSafeId(threadId, "threadId");
    const target = path.resolve(this.threadsDir, `${safeId}.json`);
    if (!isStrictlyInsideRoot(this.threadsDir, target)) {
      throw new Error(`Security Violation: Thread path traversal outside threadsDir (${threadId})`);
    }
    return target;
  }

  getSteerFilePath(threadId: string): string {
    const safeId = assertValidSafeId(threadId, "threadId");
    const target = path.resolve(this.threadsDir, `${safeId}.steer.json`);
    if (!isStrictlyInsideRoot(this.threadsDir, target)) {
      throw new Error(`Security Violation: Steer path traversal outside threadsDir (${threadId})`);
    }
    return target;
  }

  appendSteer(threadId: string, text: string): number {
    const trimmed = text.trim();
    if (!trimmed) return this.getPendingSteers(threadId).length;
    const steerFile = this.getSteerFilePath(threadId);
    let pending: string[] = [];
    try {
      if (fs.existsSync(steerFile)) {
        const raw = fs.readFileSync(steerFile, "utf8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) pending = parsed.filter((s) => typeof s === "string");
      }
    } catch {}
    pending.push(trimmed);
    try {
      atomicWriteFileSync(steerFile, JSON.stringify(pending, null, 2), 0o660);
    } catch {}
    return pending.length;
  }

  getPendingSteers(threadId: string): string[] {
    const steerFile = this.getSteerFilePath(threadId);
    try {
      if (fs.existsSync(steerFile)) {
        const raw = fs.readFileSync(steerFile, "utf8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.filter((s) => typeof s === "string");
      }
    } catch {}
    return [];
  }

  consumeSteers(threadId: string): string[] {
    const steerFile = this.getSteerFilePath(threadId);
    const pending = this.getPendingSteers(threadId);
    if (fs.existsSync(steerFile)) {
      try {
        fs.unlinkSync(steerFile);
      } catch {}
    }
    return pending;
  }

  clearSteers(threadId: string): void {
    const steerFile = this.getSteerFilePath(threadId);
    if (fs.existsSync(steerFile)) {
      try {
        fs.unlinkSync(steerFile);
      } catch {}
    }
  }

  /**
   * Seeds the approved Mockup 1 & 3 initial threads if no threads exist yet.
   */
  async ensureSeeded(): Promise<void> {
    if (process.env.SEED_MOCKUP_THREADS !== "true") {
      return;
    }
    if (!fs.existsSync(this.threadsDir)) {
      try {
        fs.mkdirSync(this.threadsDir, { recursive: true, mode: 0o770 });
      } catch {}
      try {
        fs.chmodSync(this.threadsDir, 0o770);
      } catch {}
    }

    const files = fs.readdirSync(this.threadsDir).filter((f) => f.endsWith(".json"));
    if (files.length > 0) return;

    const now = Date.now();

    // 1. Task for "Rebuild settings in Material 3"
    const taskRebuildSettings: TaskManifest = {
      taskId: "task-rebuild-settings",
      goal: "Let's rebuild the settings experience using Material 3. Keep it clean, add the migration checklist and a way to stop the run.",
      toolchain: "node:22",
      branch: "feat/unified-ui",
      branchName: "feat/unified-ui",
      status: "active",
      startedAt: new Date(now - 1000 * 60 * 18).toISOString(),
      updatedAt: new Date(now - 1000 * 30).toISOString(),
      currentMilestoneIndex: 1,
      milestones: [
        {
          id: "m1",
          title: "Migrate config schema to M3 tokens",
          description: "Update theme definitions and config to use M3 tokens",
          acceptanceCriteria: [{ id: "ac1", assertion: "All tokens conform to M3" }],
          status: "completed",
          builderIterations: 1,
          criticRounds: 1,
          testsPassed: 4,
          testsFailed: 0,
          diffSummary: "Tokens refactored to M3 design tokens",
        },
        {
          id: "m2",
          title: "Update UI components to M3",
          description: "Refactor sidebar, cards, and input controls to M3 styles",
          acceptanceCriteria: [{ id: "ac2", assertion: "Components match M3 mockups" }],
          status: "in_progress",
          builderIterations: 2,
          criticRounds: 1,
          testsPassed: 6,
          testsFailed: 0,
          diffSummary: "Updated components with Material You styling",
        },
        {
          id: "m3",
          title: "Validate component theming & accessibility",
          description: "Run visual inspection and accessibility checks",
          acceptanceCriteria: [{ id: "ac3", assertion: "Contrast and layout pass accessibility" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      journal: [
        {
          timestamp: new Date(now - 1000 * 60 * 15).toISOString(),
          role: "builder",
          message: "Analyzing config dependencies... ✨",
        },
        {
          timestamp: new Date(now - 1000 * 60 * 10).toISOString(),
          role: "builder",
          message: "Validating theme tokens... ✨",
        },
        {
          timestamp: new Date(now - 1000 * 60 * 2).toISOString(),
          role: "builder",
          message: "Reconciling M3 color scheme... ✨",
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
    };

    try {
      this.supervisor.saveCheckpoint(taskRebuildSettings);
    } catch {}

    activeExecutionSet.add("task-rebuild-settings");
    activeExecutionSet.add("thread-rebuild-settings");

    const thread1: Thread = {
      id: "thread-rebuild-settings",
      title: "Rebuild settings in Material 3",
      status: "active",
      workerInfo: "Worker 2",
      createdAt: new Date(now - 1000 * 60 * 18).toISOString(),
      updatedAt: new Date(now - 1000 * 30).toISOString(),
      model: "swift-15-27b-mtp",
      reasoningEffort: "medium",
      taskId: "task-rebuild-settings",
      messages: [
        {
          id: "msg-1",
          role: "user",
          content:
            "Let's rebuild the settings experience using Material 3. Keep it clean, add the migration checklist and a way to stop the run.",
          timestamp: "Today · 10:42 AM",
        },
      ],
    };

    const thread2: Thread = {
      id: "thread-critic-approval",
      title: "How does the critic decide?",
      status: "completed",
      timeLabel: "2h ago",
      createdAt: new Date(now - 1000 * 60 * 60 * 2).toISOString(),
      updatedAt: new Date(now - 1000 * 60 * 60 * 2).toISOString(),
      model: "swift-15-27b-mtp",
      reasoningEffort: "medium",
      messages: [
        {
          id: "msg-c1",
          role: "user",
          content: "How does the critic decide to approve?",
          timestamp: "Today · 8:42 AM",
        },
        {
          id: "msg-c2",
          role: "assistant",
          thought:
            "Checking critic diff acceptance criteria and synthetic marker checks in workerPool.ts...",
          content:
            "The critic checks the diff against each acceptance criterion, then verifies no synthetic markers exist. If the model is unreachable it abstains instead of approving.",
          timestamp: "Today · 8:43 AM",
          traces: [
            {
              tool: "file",
              args: { path: "workerPool.ts:342" },
              result: "Diff verified against acceptance criteria; no synthetic markers found",
              durationMs: 45,
              timestamp: new Date(now - 1000 * 60 * 60 * 2).toISOString(),
            },
          ],
        },
      ],
    };

    const thread3: Thread = {
      id: "thread-qdrant-eval",
      title: "Qdrant memory eval",
      status: "stopped",
      timeLabel: "Yesterday",
      createdAt: new Date(now - 1000 * 60 * 60 * 24).toISOString(),
      updatedAt: new Date(now - 1000 * 60 * 60 * 24).toISOString(),
      model: "swift-15-27b-mtp",
      reasoningEffort: "medium",
      messages: [
        {
          id: "msg-q1",
          role: "user",
          content: "Run vector recall evaluation against Qdrant collection",
          timestamp: "Yesterday",
        },
        {
          id: "msg-q2",
          role: "assistant",
          content: "Evaluation run stopped after 14 iterations.",
          isStopped: true,
          timestamp: "Yesterday",
        },
      ],
    };

    this.saveThread(thread1);
    this.saveThread(thread2);
    this.saveThread(thread3);
  }

  /**
   * Loads all threads from disk and reconciles status honestly against the
   * running process state.
   */
  /**
   * Starts a background interval that sweeps stalled threads and applies
   * honest-end / bounded auto-resume dispositions. Unreffed so it never
   * blocks process exit or test runners.
   */
  startSupervisorSweep(intervalMs = 60_000): void {
    if (g.__sandboxSupervisorSweepTimer) return;
    const timer = setInterval(() => {
      void this.sweepStalledThreads().catch(() => {
        // Never crash the process from a background sweep
      });
    }, intervalMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    g.__sandboxSupervisorSweepTimer = timer;
  }

  /**
   * Stops the background supervisor sweep timer.
   */
  stopSupervisorSweep(): void {
    if (g.__sandboxSupervisorSweepTimer) {
      clearInterval(g.__sandboxSupervisorSweepTimer);
      g.__sandboxSupervisorSweepTimer = null;
    }
  }

  private readTaskCheckpointSync(jobId: string): TaskManifest | null {
    try {
      const checkpointFile = this.supervisor.getCheckpointFilePath(jobId);
      if (!fs.existsSync(checkpointFile)) return null;
      return JSON.parse(fs.readFileSync(checkpointFile, "utf8")) as TaskManifest;
    } catch {
      return null;
    }
  }

  private settleTaskCheckpointSync(
    jobId: string,
    opts: {
      status: "stopped" | "parked" | "failed";
      reason: string;
      capsule?: ResumeStateCapsule;
      supersededByThreadId?: string;
      threadId?: string;
    }
  ): void {
    const task = this.readTaskCheckpointSync(jobId);
    if (!task) return;
    const isClaimingActive =
      task.status === "active" || task.status === "planning" || task.status === "queued";
    const ownsTask = !opts.threadId || !task.threadId || task.threadId === opts.threadId;
    if (!isClaimingActive && !opts.capsule) return;
    if (!ownsTask && activeExecutionSet.has(jobId)) return;

    const nowIso = new Date().toISOString();
    if (isClaimingActive) {
      task.status = opts.status;
    }
    task.parkedReason = opts.reason;
    task.updatedAt = nowIso;
    if (opts.capsule) {
      task.resumeStateCapsule = opts.capsule;
    }
    task.journal = task.journal || [];
    const capsuleNote = opts.capsule
      ? ` Banked commits: ${opts.capsule.banked.commits.length}, files: ${opts.capsule.banked.files.length}. Next: ${opts.capsule.nextStep}`
      : "";
    const resumeNote = opts.supersededByThreadId
      ? ` Auto-resume handed off to thread ${opts.supersededByThreadId}.`
      : "";
    task.journal.push({
      timestamp: nowIso,
      role: "supervisor",
      action: "settle",
      message: `Task settled (${task.status}): ${opts.reason}.${resumeNote}${capsuleNote}`,
    });
    try {
      this.supervisor.saveCheckpoint(task);
    } catch {
      // Best-effort settlement persistence
    }
  }

  /**
   * Explicit supervisor sweep: inspects all threads and applies honest-end /
   * bounded auto-resume dispositions to stalled turns. Passive reads
   * (`reconcileThread`) never flip a streaming turn to `stopped`.
   */
  async sweepStalledThreads(now: number = Date.now()): Promise<number> {
    let acted = 0;
    const summaries = await this.listThreadSummaries();
    let drainOwnedThreadIds: Set<string> | null = null;
    for (const s of summaries) {
      if (s.resumedToThreadId) {
        continue;
      }
      const isStreaming = s.status === "active" || s.status === "running" || s.hasStreamingMessage;
      if (!isStreaming) {
        continue;
      }
      // Check live in-memory / Fix 1 builder activity before considering a turn stale.
      // Slow is not dead: fresh builder activity prevents premature auto-resume.
      const liveActivityCandidates: number[] = [];
      const summaryUpdatedMs = Date.parse(s.updatedAt || s.createdAt || "");
      if (Number.isFinite(summaryUpdatedMs)) liveActivityCandidates.push(summaryUpdatedMs);
      const memActivityMs = getLatestLiveActivityMs(s.id, s.taskId, true);
      if (typeof memActivityMs === "number" && memActivityMs <= now) {
        liveActivityCandidates.push(memActivityMs);
      }
      if (s.builderActivity?.lastActivityAtMs && s.builderActivity.lastActivityAtMs <= now) {
        liveActivityCandidates.push(s.builderActivity.lastActivityAtMs);
      }
      const diskTask = s.taskId ? this.readTaskCheckpointSync(s.taskId) : null;
      if (
        diskTask?.builderActivity?.lastActivityAtMs &&
        diskTask.builderActivity.lastActivityAtMs <= now
      ) {
        liveActivityCandidates.push(diskTask.builderActivity.lastActivityAtMs);
      }
      const latestActivityMs =
        liveActivityCandidates.length > 0 ? Math.max(...liveActivityCandidates) : Number.NaN;
      const isStale =
        Number.isFinite(latestActivityMs) && now - latestActivityMs > TURN_STALL_WINDOW_MS;
      if (!isStale) {
        continue;
      }
      // Queued/pre-round-0 threads must not age against the stall window.
      if (s.queuedForExecution || isTurnQueued(s.id)) {
        continue;
      }
      // Board-drain-owned threads are recovered exclusively by BoardOrchestrator.
      if (s.boardItemId) {
        continue;
      }
      drainOwnedThreadIds ??= listBoardOwnedThreadIds();
      if (drainOwnedThreadIds.has(s.id)) {
        continue;
      }
      // For non-board taskId candidates, read raw JSON before reconcileThread so
      // post-restart reconciliation does not flip "active" -> "stopped" before
      // superviseStalledThread can inspect and auto-resume the stalled job.
      const thread = s.taskId ? this.readRawThreadFile(s.id) : await this.getThread(s.id);
      if (!thread) {
        continue;
      }
      if (thread.boardItemId || drainOwnedThreadIds.has(thread.id) || thread.resumedToThreadId) {
        continue;
      }
      // For direct tasks (tasks with -agent-state.json or no legacy milestones),
      // delegate stall recovery to direct task resume preserving scope/hostAccess/
      // isScheduled/isSubagent/model/evidenceRequired instead of POST /api/chat.
      if (s.taskId && !this.supervisorDispatchTurn) {
        const directTask = this.readTaskCheckpointSync(s.taskId);
        const statePath = path.join(
          this.supervisor.checkpointDirectory,
          `${s.taskId.replace(/[^a-zA-Z0-9._-]/g, "_")}-agent-state.json`
        );
        const isDirectTask =
          directTask &&
          (fs.existsSync(statePath) ||
            !Array.isArray(directTask.milestones) ||
            directTask.milestones.length === 0);
        if (isDirectTask && directTask) {
          const { DirectTaskWatchdog } = await import("../agent/watchdog");
          const watchdog = new DirectTaskWatchdog({
            checkpointDir: this.supervisor.checkpointDirectory,
            threadsDir: this.threadsDir,
            stallWindowMs: TURN_STALL_WINDOW_MS,
            now: () => now,
          });
          const count = await watchdog.sweepStalledTasks();
          acted += count;
          continue;
        }
      }
      const outcome = superviseStalledThread(thread, {
        now,
        lastActivityAtMs: Number.isFinite(latestActivityMs) ? latestActivityMs : undefined,
        isDrainOwnedThread: (id) => Boolean(thread.boardItemId || drainOwnedThreadIds?.has(id)),
        threadAdapter: {
          saveThread: (t) => this.saveThread(t),
          createFreshThread: (opts) =>
            this.createThread({
              title: opts.title,
              taskId: opts.taskId,
              resumedFromThreadId: opts.resumedFromThreadId,
            }),
          dispatchTurn: (threadId, prompt) => this.dispatchSupervisorTurn(threadId, prompt),
        },
        jobStore: {
          hasBankedState: (jobId) => {
            const runlogPath = path.join(this.threadsDir, "tasks", jobId, "runlog.md");
            if (fs.existsSync(runlogPath)) return true;
            try {
              return fs.existsSync(this.supervisor.getCheckpointFilePath(jobId));
            } catch {
              return false;
            }
          },
          getAutoResumeCount: () => thread.autoResumeCount ?? 0,
          incrementAutoResumeCount: (jobId) => {
            const task = this.readTaskCheckpointSync(jobId);
            if (task) {
              incrementTaskResumeCount(task);
              try {
                this.supervisor.saveCheckpoint(task);
              } catch {
                // Best-effort resume count persistence
              }
            }
            return (thread.autoResumeCount ?? 0) + 1;
          },
          isAutoResumeBlocked: (jobId) =>
            isTaskAutoResumeBlocked(this.readTaskCheckpointSync(jobId)),
          markNeedsAttention: () => {
            thread.needsAttention = true;
          },
          buildStateCapsule: (jobId, t, settleNow) => {
            const task = this.readTaskCheckpointSync(jobId);
            const worktreePath = (task as (TaskManifest & { worktreePath?: string }) | null)
              ?.worktreePath;
            return buildResumeStateCapsule({
              jobId,
              thread: t,
              task,
              recentCommits: readRecentWorktreeCommits(worktreePath),
              uncommittedFiles: listUncommittedWorktreeFiles(worktreePath),
              now: settleNow,
            });
          },
          abortInFlightTurn: (jobId, threadId) => {
            abortActiveTurn(threadId);
            clearTurnActive(threadId);
            cancelTask(jobId);
            activeExecutionSet.delete(threadId);
            activeExecutionSet.delete(jobId);
            clearBuilderActivity(threadId);
            clearBuilderActivity(jobId);
          },
          settleTaskRecord: (jobId, settleOpts) => {
            this.settleTaskCheckpointSync(jobId, {
              ...settleOpts,
              threadId: thread.id,
            });
          },
        },
      });
      if (outcome.action !== "not_stalled" && outcome.action !== "skipped_drain_owned") {
        acted += 1;
      }
    }
    return acted;
  }

  private isTaskRecoverableDirect(
    taskId: string | undefined,
    boardItemId: string | undefined
  ): boolean {
    if (!taskId) return false;
    try {
      const checkpointFile = this.supervisor.getCheckpointFilePath(taskId);
      if (!fs.existsSync(checkpointFile)) return false;
      const data = JSON.parse(fs.readFileSync(checkpointFile, "utf8"));
      if (!data) return false;
      if (data.status === "crashed") return true;
      return (
        (data.status === "active" || data.status === "running") &&
        !data.autoResumeBlocked &&
        !boardItemId &&
        fs.existsSync(
          path.join(
            this.supervisor.checkpointDirectory,
            `${taskId.replace(/[^a-zA-Z0-9._-]/g, "_")}-agent-state.json`
          )
        )
      );
    } catch {
      return false;
    }
  }

  private isTaskRecoverableJob(summary: ThreadSummary): boolean {
    if (!summary.taskId || summary.boardItemId || summary.resumedToThreadId) return false;
    if (summary.status !== "active" && summary.status !== "running") return false;
    if (summary.error) return false;
    if ((summary.autoResumeCount ?? 0) >= MAX_AUTO_RESUMES) return false;
    try {
      const checkpointFile = this.supervisor.getCheckpointFilePath(summary.taskId);
      if (fs.existsSync(checkpointFile)) {
        const data = JSON.parse(fs.readFileSync(checkpointFile, "utf8"));
        if (
          !data ||
          data.autoResumeBlocked ||
          (data.status !== "active" && data.status !== "running" && data.status !== "crashed")
        ) {
          return false;
        }
        return true;
      }
    } catch {
      return false;
    }
    const tasksRoot = path.join(this.threadsDir, "tasks");
    const runlogPath = path.join(tasksRoot, summary.taskId, "runlog.md");
    return isStrictlyInsideRoot(tasksRoot, runlogPath) && fs.existsSync(runlogPath);
  }

  /**
   * Reconciles a thread's status against live activeExecutionSet (S2)
   * and derives title from content if "New thread" (S4).
   */
  reconcileThread(thread: Thread): boolean {
    let changed = false;

    // qa-6: reap zombie live signals first. A leaked presence entry older
    // than the hard cap with a stale record is deleted so it cannot keep a
    // dead turn "live" forever; a leaked execution-set entry is discounted
    // (not deleted — the set is shared bookkeeping) when the record has
    // been untouched past the same cap.
    const now = Date.now();
    const superseded = Boolean(thread.resumedToThreadId);
    const alreadySettled = isSettledThreadStatus(thread.status);
    const presence = getActiveTurn(thread.id);
    const heartbeatMs = getLatestLiveActivityMs(
      thread.id,
      thread.taskId,
      !superseded && !alreadySettled
    );
    const diskUpdatedMs = Date.parse(thread.updatedAt || thread.createdAt || "");
    const hasFreshHeartbeat =
      typeof heartbeatMs === "number" &&
      (!Number.isFinite(diskUpdatedMs) || heartbeatMs > diskUpdatedMs);
    const effectiveThread = hasFreshHeartbeat
      ? { ...thread, updatedAt: new Date(heartbeatMs).toISOString() }
      : thread;
    const presenceZombie = isZombiePresence(presence, effectiveThread, now);
    if (presenceZombie) {
      clearTurnActive(thread.id);
    }
    let executionLive =
      activeExecutionSet.has(thread.id) ||
      (!superseded && !alreadySettled && thread.taskId
        ? activeExecutionSet.has(thread.taskId)
        : false);
    if (executionLive && isRecordStaleBeyond(effectiveThread, now, ZOMBIE_TURN_AGE_CAP_MS)) {
      executionLive = false;
    }

    const isLive = executionLive || (Boolean(presence) && !presenceZombie);

    // S2: Reconcile active/running status against live activeExecutionSet / activeTurnRegistry
    if ((thread.status === "active" || thread.status === "running") && !isLive) {
      let isTaskPaused = false;
      let isTaskRecoverableDirect = false;
      if (thread.taskId) {
        try {
          const checkpointFile = this.supervisor.getCheckpointFilePath(thread.taskId);
          if (fs.existsSync(checkpointFile)) {
            const data = JSON.parse(fs.readFileSync(checkpointFile, "utf8"));
            if (data && data.status === "paused") {
              isTaskPaused = true;
            }
          }
        } catch {}
        isTaskRecoverableDirect =
          !isTaskPaused && this.isTaskRecoverableDirect(thread.taskId, thread.boardItemId);
      }

      if (isTaskRecoverableDirect) {
        // Leave recoverable direct task intact so DirectTaskWatchdog can resume it on boot/sweep.
        return changed;
      }

      if (isTaskPaused) {
        thread.status = "paused";
      } else {
        thread.status = "stopped";
        // Record truth: when a thread settles to stopped, its task checkpoint must stop claiming "active".
        if (thread.taskId && !activeExecutionSet.has(thread.taskId)) {
          this.settleTaskCheckpointSync(thread.taskId, {
            status: "stopped",
            reason: thread.stalledReason || "Linked thread settled without live execution",
            threadId: thread.id,
          });
        }
      }
      if (thread.queuedForExecution) {
        delete thread.queuedForExecution;
      }
      changed = true;
      if (thread.messages && thread.messages.length > 0) {
        const lastMsg = thread.messages[thread.messages.length - 1];
        if (
          lastMsg.role === "assistant" &&
          !lastMsg.content.includes("Stopped") &&
          !lastMsg.content.includes("Paused")
        ) {
          lastMsg.isStopped = !isTaskPaused;
        }
      }
    }

    // CHAT-10 & Deliverable 4: Reconcile any orphaned 'streaming' assistant message when turn is no longer live
    // On thread read, a message in "streaming" status with no live execution registered is finalized as "incomplete", content preserved.
    // Exception: if the thread was already finalized as "completed" with a delivered answer,
    // promote the stale "streaming" status to "completed" instead of falsely stamping Turn incomplete.
    if (!isLive && thread.messages && thread.messages.length > 0) {
      for (const msg of thread.messages) {
        if (msg.role === "assistant" && msg.status === "streaming") {
          const trimmed = (msg.content || "").trim();
          if (thread.status === "completed" && trimmed.length > 0) {
            msg.status = "completed";
            changed = true;
            continue;
          }
          msg.status = "incomplete";
          msg.isStopped = true;
          if (!msg.content || !msg.content.includes("⚠️ [Turn incomplete:")) {
            msg.content = trimmed
              ? `${trimmed}\n\n⚠️ [Turn incomplete: Server restarted or turn interrupted.]`
              : `⚠️ [Turn incomplete: Server restarted or turn interrupted.]`;
          }
          if (thread.status === "active" || thread.status === "completed") {
            thread.status = "stopped";
          }
          changed = true;
        }
      }
    }

    // S4: Titles from content: retroactively title if placeholder or chopped mid-word
    const firstUserMsg = thread.messages?.find((m) => m.role === "user");
    const isPlaceholderTitle =
      !thread.title ||
      thread.title.toLowerCase() === "new thread" ||
      thread.title.toLowerCase() === "untitled thread" ||
      thread.title.toLowerCase() === "new task" ||
      thread.title.toLowerCase() === "new session";

    if (firstUserMsg && firstUserMsg.content && firstUserMsg.content.trim()) {
      const derived = deriveStoredThreadTitle(firstUserMsg.content);
      const isChoppedPrefix =
        Boolean(thread.title) &&
        derived.length > thread.title.length &&
        derived.startsWith(thread.title);
      if ((isPlaceholderTitle || isChoppedPrefix) && derived && derived !== thread.title) {
        thread.title = derived;
        changed = true;
      }
    } else if (!thread.title) {
      thread.title = "New thread";
      changed = true;
    }

    if (changed) {
      this.saveThread(thread);
    } else if (isLive && hasFreshHeartbeat && typeof heartbeatMs === "number") {
      // Apply the in-memory heartbeat timestamp on read without rewriting disk JSON.
      thread.updatedAt = new Date(heartbeatMs).toISOString();
    }

    // Surface live builder activity on read without mutating disk JSON.
    const liveBuilderActivity =
      getBuilderActivity(thread.id) ||
      (!superseded && !alreadySettled && thread.taskId ? getBuilderActivity(thread.taskId) : null);
    if (liveBuilderActivity) {
      thread.builderActivity = liveBuilderActivity;
    }

    // TURN-LIVENESS: stamp the derived heartbeat state on the returned record. Derived
    // AFTER reconciliation and never counted as a change, so a stale updatedAt is not
    // rewritten (a save would refresh updatedAt and mask a stalled turn).
    thread.liveness = computeTurnLiveness(thread, Date.now());

    return changed;
  }

  /**
   * Loads all threads from disk and reconciles status honestly against the
   * running process state.
   */
  async listThreads(): Promise<Thread[]> {
    await this.ensureSeeded();

    const threads: Thread[] = [];
    try {
      const files = fs.readdirSync(this.threadsDir);
      for (const file of files) {
        if (file.endsWith(".json")) {
          try {
            const raw = fs.readFileSync(path.join(this.threadsDir, file), "utf8");
            const thread = JSON.parse(raw) as Thread;
            if (thread && thread.id) {
              this.reconcileThread(thread);
              threads.push(thread);
            }
          } catch {}
        }
      }
    } catch {}

    // Also import any checkpointed tasks from supervisor that don't have a thread yet
    try {
      const tasks = await this.supervisor.listAllTasks();
      for (const task of tasks) {
        const matching = threads.find((t) => t.taskId === task.taskId || t.id === task.taskId);
        if (!matching) {
          const isActivelyRunning = activeExecutionSet.has(task.taskId);
          const honestStatus = isActivelyRunning
            ? "active"
            : task.status === "blocked"
              ? "blocked"
              : task.status === "paused"
                ? "paused"
                : task.status === "parked"
                  ? "parked"
                  : task.status === "failed"
                    ? "failed"
                    : task.status === "completed"
                      ? "completed"
                      : "stopped";

          const newThread: Thread = {
            id: `thread-${task.taskId}`,
            title: deriveThreadTitle(task.goal),
            status: honestStatus as Thread["status"],
            createdAt: task.startedAt || new Date().toISOString(),
            updatedAt: task.updatedAt || task.startedAt || new Date().toISOString(),
            model: "swift-15-27b-mtp",
            reasoningEffort: "medium",
            taskId: task.taskId,
            messages: [
              {
                id: `msg-${Date.now()}-user`,
                role: "user",
                content: task.goal,
                timestamp: task.startedAt || new Date().toISOString(),
              },
              {
                id: `msg-${Date.now()}-assistant`,
                role: "assistant",
                content:
                  honestStatus === "completed"
                    ? "Task completed successfully."
                    : honestStatus === "stopped"
                      ? "Task stopped."
                      : "Task in progress.",
                timestamp: task.updatedAt || new Date().toISOString(),
                taskId: task.taskId,
                isStopped: honestStatus === "stopped",
              },
            ],
          };
          threads.push(newThread);
          this.saveThread(newThread);
        }
      }
    } catch {}

    // Sort descending by updatedAt
    return threads.sort(
      (a, b) =>
        new Date(b.updatedAt || b.createdAt).getTime() -
        new Date(a.updatedAt || a.createdAt).getTime()
    );
  }

  private static readonly SEARCH_DIGEST_MAX_CHARS = 8192;

  private get summaryCache(): Map<
    string,
    {
      mtimeMs: number;
      summary: ThreadSummary;
      searchDigest?: string;
      searchDigestComplete?: boolean;
    }
  > {
    const g = globalThis as unknown as {
      __lasSummaryCache?: Map<
        string,
        Map<
          string,
          {
            mtimeMs: number;
            summary: ThreadSummary;
            searchDigest?: string;
            searchDigestComplete?: boolean;
          }
        >
      >;
    };
    if (!g.__lasSummaryCache) {
      g.__lasSummaryCache = new Map();
    }
    let cache = g.__lasSummaryCache.get(this.threadsDir);
    if (!cache) {
      cache = new Map();
      g.__lasSummaryCache.set(this.threadsDir, cache);
      while (g.__lasSummaryCache.size > 200) {
        const oldest = g.__lasSummaryCache.keys().next();
        if (oldest.done) break;
        g.__lasSummaryCache.delete(oldest.value);
      }
    }
    return cache;
  }
  private summaryIndexLoaded = false;

  private get summaryIndexDirtyDirs(): Set<string> {
    const g = globalThis as unknown as {
      __lasSummaryIndexDirtyDirs?: Set<string>;
    };
    if (!g.__lasSummaryIndexDirtyDirs) {
      g.__lasSummaryIndexDirtyDirs = new Set();
    }
    return g.__lasSummaryIndexDirtyDirs;
  }

  private get summaryIndexPath(): string {
    return path.join(this.threadsDir, ".summaries-index.json");
  }

  private summaryIndexWriteChain: Promise<void> = Promise.resolve();
  private summaryIndexWriteQueued = false;

  private async loadSummaryIndex(): Promise<void> {
    if (this.summaryIndexLoaded) return;
    this.summaryIndexLoaded = true;
    try {
      const raw = await fs.promises.readFile(this.summaryIndexPath, "utf8");
      const parsed = JSON.parse(raw) as Record<
        string,
        {
          mtimeMs: number;
          summary: ThreadSummary;
          searchDigest?: string;
          searchDigestComplete?: boolean;
        }
      >;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (
            v &&
            typeof v.mtimeMs === "number" &&
            v.summary &&
            typeof v.summary.id === "string" &&
            !this.summaryCache.has(k)
          ) {
            this.summaryCache.set(k, v);
          }
        }
      }
    } catch {
      // Index does not exist yet or is malformed; will be rebuilt
    }
  }

  private scheduleSummaryIndexSave(): void {
    if (this.summaryIndexWriteQueued) return;
    this.summaryIndexWriteQueued = true;
    this.summaryIndexWriteChain = this.summaryIndexWriteChain
      .then(async () => {
        this.summaryIndexWriteQueued = false;
        await this.saveSummaryIndex();
      })
      .catch(() => {
        this.summaryIndexWriteQueued = false;
      });
  }

  public async flushSummaryIndexForTest(): Promise<void> {
    if (this.summaryIndexDirtyDirs.has(this.threadsDir) && !this.summaryIndexWriteQueued) {
      this.scheduleSummaryIndexSave();
    }
    await this.summaryIndexWriteChain;
  }

  private async saveSummaryIndex(): Promise<void> {
    try {
      if (!this.summaryIndexLoaded) {
        await this.loadSummaryIndex();
      }
      const obj: Record<
        string,
        {
          mtimeMs: number;
          summary: ThreadSummary;
          searchDigest?: string;
          searchDigestComplete?: boolean;
        }
      > = {};
      for (const [k, v] of this.summaryCache.entries()) {
        obj[k] = v;
      }
      await atomicWriteFile(this.summaryIndexPath, JSON.stringify(obj), 0o660);
    } catch {
      // Best-effort sidecar persistence
    }
  }

  private buildSummaryAndDigest(t: Thread): {
    summary: ThreadSummary;
    searchDigest: string;
    searchDigestComplete: boolean;
  } {
    const msgs = Array.isArray(t.messages) ? t.messages : [];
    const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
    const fallbackRoundNarration =
      Array.isArray(lastMsg?.roundNarrations) && lastMsg.roundNarrations.length > 0
        ? lastMsg.roundNarrations[lastMsg.roundNarrations.length - 1]?.text || ""
        : "";
    const rawPreview = (lastMsg?.content || fallbackRoundNarration).replace(/\s+/g, " ").trim();
    const lastMessagePreview =
      rawPreview.length > 140 ? rawPreview.slice(0, 140) + "…" : rawPreview;
    const hasDiffs = msgs.some((m) => Array.isArray(m.diffs) && m.diffs.length > 0);
    const hasStreamingMessage = msgs.some(
      (m) => m.role === "assistant" && m.status === "streaming"
    );
    const traceCount = msgs.reduce(
      (sum, m) => sum + (Array.isArray(m.traces) ? m.traces.length : 0),
      0
    );
    const firstUserMsg = msgs.find((m) => m.role === "user" && m.content?.trim());
    const title =
      t.title && t.title !== "New session"
        ? t.title
        : firstUserMsg
          ? deriveStoredThreadTitle(firstUserMsg.content)
          : t.title || "New session";
    const summary: ThreadSummary = {
      id: t.id,
      title,
      status: t.status,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      ...(t.model !== undefined ? { model: t.model } : {}),
      ...(t.reasoningEffort !== undefined ? { reasoningEffort: t.reasoningEffort } : {}),
      ...(t.taskId !== undefined ? { taskId: t.taskId } : {}),
      ...(t.boardItemId !== undefined ? { boardItemId: t.boardItemId } : {}),
      ...((t as { error?: string }).error !== undefined
        ? { error: (t as { error?: string }).error }
        : {}),
      ...((t as { parkedReason?: string }).parkedReason !== undefined
        ? { parkedReason: (t as { parkedReason?: string }).parkedReason }
        : {}),
      ...(t.needsAttention !== undefined ? { needsAttention: t.needsAttention } : {}),
      ...(t.stalledReason !== undefined ? { stalledReason: t.stalledReason } : {}),
      ...(t.autoResumeCount !== undefined ? { autoResumeCount: t.autoResumeCount } : {}),
      ...(t.resumedFromThreadId !== undefined
        ? { resumedFromThreadId: t.resumedFromThreadId }
        : {}),
      ...(t.resumedToThreadId !== undefined ? { resumedToThreadId: t.resumedToThreadId } : {}),
      ...(t.builderActivity !== undefined ? { builderActivity: t.builderActivity } : {}),
      ...(t.scope !== undefined ? { scope: t.scope } : {}),
      ...(t.hostAccess !== undefined ? { hostAccess: t.hostAccess } : {}),
      traceCount,
      messageCount: msgs.length,
      lastMessagePreview,
      hasDiffs,
      hasStreamingMessage,
      ...(hasStreamingMessage
        ? {
            streamingChars: msgs.reduce(
              (n, m) => n + (m.content ? m.content.replace(/\s/g, "").length : 0),
              0
            ),
          }
        : {}),
      ...(t.queuedForExecution ? { queuedForExecution: true } : {}),
      ...(t.pinned ? { pinned: true } : {}),
    };

    const digestParts: string[] = [];
    let digestLen = 0;
    let searchDigestComplete = true;
    for (const m of msgs) {
      if (typeof m.content !== "string" || !m.content) continue;
      const lower = m.content.toLowerCase();
      if (digestLen + lower.length <= ThreadStore.SEARCH_DIGEST_MAX_CHARS) {
        digestParts.push(lower);
        digestLen += lower.length + 1;
      } else {
        const remaining = Math.max(0, ThreadStore.SEARCH_DIGEST_MAX_CHARS - digestLen);
        if (remaining > 0) {
          digestParts.push(lower.slice(0, remaining));
        }
        searchDigestComplete = false;
        break;
      }
    }

    return {
      summary,
      searchDigest: digestParts.join("\n"),
      searchDigestComplete,
    };
  }

  private reconcileSummaryStatus(summary: ThreadSummary): ThreadSummary {
    const now = Date.now();
    const superseded = Boolean(summary.resumedToThreadId);
    const alreadySettled = isSettledThreadStatus(summary.status);
    const presence = getActiveTurn(summary.id);
    const liveBuilderActivity =
      getBuilderActivity(summary.id) ||
      (!superseded && !alreadySettled && summary.taskId
        ? getBuilderActivity(summary.taskId)
        : null);
    const heartbeatMs = getLatestLiveActivityMs(
      summary.id,
      summary.taskId,
      !superseded && !alreadySettled
    );
    const summaryUpdatedMs = Date.parse(summary.updatedAt || summary.createdAt || "");
    const effectiveUpdatedAt =
      (Boolean(presence) ||
        isTurnQueued(summary.id) ||
        activeExecutionSet.has(summary.id) ||
        summary.status === "active" ||
        summary.status === "running") &&
      typeof heartbeatMs === "number" &&
      (!Number.isFinite(summaryUpdatedMs) || heartbeatMs > summaryUpdatedMs)
        ? new Date(heartbeatMs).toISOString()
        : summary.updatedAt;
    const effectiveBuilderActivity = liveBuilderActivity || summary.builderActivity;
    const syntheticThread: Thread = {
      id: summary.id,
      title: summary.title,
      status: summary.status,
      createdAt: summary.createdAt,
      updatedAt: effectiveUpdatedAt,
      ...(effectiveBuilderActivity ? { builderActivity: effectiveBuilderActivity } : {}),
      model: summary.model || "",
      reasoningEffort: summary.reasoningEffort || "low",
      messages: [],
    };
    const presenceZombie = isZombiePresence(presence, syntheticThread, now);
    let executionLive =
      activeExecutionSet.has(summary.id) ||
      isTurnQueued(summary.id) ||
      (!superseded && !alreadySettled && summary.taskId
        ? activeExecutionSet.has(summary.taskId)
        : false);
    if (executionLive && isRecordStaleBeyond(syntheticThread, now, ZOMBIE_TURN_AGE_CAP_MS)) {
      executionLive = false;
    }
    const isActivelyRunning = executionLive || (Boolean(presence) && !presenceZombie);

    const computeSummaryLiveness = (
      status: Thread["status"],
      isLiveOverride: boolean
    ): ThreadLiveness =>
      computeTurnLivenessPure(
        {
          ...syntheticThread,
          status,
        },
        now,
        isLiveOverride
      );

    if (!superseded && isActivelyRunning) {
      if (summary.status !== "running") {
        return {
          ...summary,
          updatedAt: effectiveUpdatedAt,
          ...(effectiveBuilderActivity ? { builderActivity: effectiveBuilderActivity } : {}),
          status: "running",
          liveness: computeSummaryLiveness("running", true),
        };
      }
      return {
        ...summary,
        updatedAt: effectiveUpdatedAt,
        ...(effectiveBuilderActivity ? { builderActivity: effectiveBuilderActivity } : {}),
        liveness: computeSummaryLiveness(summary.status, true),
      };
    }

    // Do NOT promote a dead thread solely because it has an orphaned streaming message.
    // Leave recoverable direct-task and banked job checkpoints intact so recovery sweeps can resume them.
    if (!superseded && !isActivelyRunning && !alreadySettled) {
      if (this.isTaskRecoverableDirect(summary.taskId, summary.boardItemId)) {
        return {
          ...summary,
          updatedAt: effectiveUpdatedAt,
          ...(effectiveBuilderActivity ? { builderActivity: effectiveBuilderActivity } : {}),
          liveness: computeSummaryLiveness(summary.status, false),
        };
      }
      if (this.isTaskRecoverableJob(summary)) {
        const preservedStatus = summary.status === "running" ? "active" : summary.status;
        return {
          ...summary,
          status: preservedStatus,
          updatedAt: effectiveUpdatedAt,
          ...(effectiveBuilderActivity ? { builderActivity: effectiveBuilderActivity } : {}),
          liveness: computeSummaryLiveness(preservedStatus, false),
        };
      }
      if (
        summary.status === "running" ||
        summary.status === "active" ||
        summary.hasStreamingMessage
      ) {
        const cleanedSummary: ThreadSummary = { ...summary };
        delete cleanedSummary.queuedForExecution;
        cleanedSummary.hasStreamingMessage = false;
        delete cleanedSummary.streamingChars;
        if (summary.error) {
          return {
            ...cleanedSummary,
            ...(effectiveBuilderActivity ? { builderActivity: effectiveBuilderActivity } : {}),
            status: "failed",
            liveness: "settled",
          };
        }
        if (summary.taskId) {
          try {
            const checkpointFile = this.supervisor.getCheckpointFilePath(summary.taskId);
            if (fs.existsSync(checkpointFile)) {
              const data = JSON.parse(fs.readFileSync(checkpointFile, "utf8"));
              if (
                data &&
                (data.status === "paused" ||
                  data.status === "parked" ||
                  data.status === "blocked" ||
                  data.status === "failed" ||
                  data.status === "completed")
              ) {
                return {
                  ...cleanedSummary,
                  ...(effectiveBuilderActivity
                    ? { builderActivity: effectiveBuilderActivity }
                    : {}),
                  status: data.status,
                  liveness: "settled",
                };
              }
            }
          } catch {}
        }
        return {
          ...cleanedSummary,
          ...(effectiveBuilderActivity ? { builderActivity: effectiveBuilderActivity } : {}),
          status: "stopped",
          liveness: "settled",
        };
      }
    }

    if (alreadySettled && summary.hasStreamingMessage) {
      const cleanedSummary: ThreadSummary = { ...summary };
      delete cleanedSummary.queuedForExecution;
      cleanedSummary.hasStreamingMessage = false;
      delete cleanedSummary.streamingChars;
      return {
        ...cleanedSummary,
        updatedAt: effectiveUpdatedAt,
        ...(effectiveBuilderActivity ? { builderActivity: effectiveBuilderActivity } : {}),
        liveness: "settled",
      };
    }

    return {
      ...summary,
      updatedAt: effectiveUpdatedAt,
      ...(effectiveBuilderActivity ? { builderActivity: effectiveBuilderActivity } : {}),
      liveness: computeSummaryLiveness(summary.status, false),
    };
  }

  async listThreadSummaries(query?: string): Promise<ThreadSummary[]> {
    const q = query?.trim().toLowerCase() || "";
    if (!q) {
      if (!fs.existsSync(this.threadsDir)) return [];
      await this.ensureSeeded();
      await this.loadSummaryIndex();
      const files = (await fs.promises.readdir(this.threadsDir)).filter(
        (f) =>
          f.endsWith(".json") &&
          !f.startsWith(".") &&
          f !== ".summaries-index.json" &&
          !f.endsWith(".steer.json")
      );
      const summaries: ThreadSummary[] = [];
      const seen = new Set<string>();
      let indexDirty = false;
      for (const file of files) {
        seen.add(file);
        const fullPath = path.join(this.threadsDir, file);
        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(fullPath);
        } catch {
          continue;
        }
        const cached = this.summaryCache.get(file);
        if (
          cached &&
          cached.mtimeMs === stat.mtimeMs &&
          typeof cached.summary.hasStreamingMessage === "boolean" &&
          typeof cached.summary.traceCount === "number" &&
          typeof cached.searchDigest === "string"
        ) {
          summaries.push(this.reconcileSummaryStatus(cached.summary));
          continue;
        }
        try {
          const raw = await fs.promises.readFile(fullPath, "utf8");
          const t = JSON.parse(raw) as Thread;
          const built = this.buildSummaryAndDigest(t);
          this.summaryCache.set(file, {
            mtimeMs: stat.mtimeMs,
            summary: built.summary,
            searchDigest: built.searchDigest,
            searchDigestComplete: built.searchDigestComplete,
          });
          indexDirty = true;
          summaries.push(this.reconcileSummaryStatus(built.summary));
        } catch {
          // ignore malformed thread file
        }
      }
      for (const key of this.summaryCache.keys()) {
        if (!seen.has(key)) {
          this.summaryCache.delete(key);
          indexDirty = true;
        }
      }
      if (
        indexDirty ||
        this.summaryIndexDirtyDirs.has(this.threadsDir) ||
        (files.length > 0 && !fs.existsSync(this.summaryIndexPath))
      ) {
        await this.saveSummaryIndex();
        this.summaryIndexDirtyDirs.delete(this.threadsDir);
      }
      summaries.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
      return summaries;
    }

    // Search path (q present): use indexed searchDigest first, and on disk fallback
    // pre-check raw.toLowerCase().includes(q) BEFORE JSON.parse(raw).
    if (!fs.existsSync(this.threadsDir)) return [];
    await this.ensureSeeded();
    await this.loadSummaryIndex();
    const files = (await fs.promises.readdir(this.threadsDir)).filter(
      (f) =>
        f.endsWith(".json") &&
        !f.startsWith(".") &&
        f !== ".summaries-index.json" &&
        !f.endsWith(".steer.json")
    );
    const summaries: ThreadSummary[] = [];
    const defaultTitleMatches = "new session".includes(q);
    const hasJsonSpecial =
      q.includes('"') ||
      q.includes("\\") ||
      q.includes("\n") ||
      q.includes("\r") ||
      q.includes("\t");

    for (const file of files) {
      const fullPath = path.join(this.threadsDir, file);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(fullPath);
      } catch {
        continue;
      }

      const cached = this.summaryCache.get(file);
      const cacheFresh = Boolean(
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        typeof cached.summary.hasStreamingMessage === "boolean" &&
        typeof cached.summary.traceCount === "number"
      );

      if (cacheFresh && cached && typeof cached.searchDigest === "string") {
        const reconciled = this.reconcileSummaryStatus(cached.summary);
        const titleMatches = reconciled.title.toLowerCase().includes(q);
        const digestMatches = cached.searchDigest.includes(q);
        if (!titleMatches && !digestMatches && cached.searchDigestComplete) {
          continue;
        }
        if (titleMatches && !digestMatches && cached.searchDigestComplete) {
          summaries.push(reconciled);
          continue;
        }
      }

      try {
        const raw = await fs.promises.readFile(fullPath, "utf8");
        if (!hasJsonSpecial && !defaultTitleMatches && !raw.toLowerCase().includes(q)) {
          continue;
        }
        const t = JSON.parse(raw) as Thread;
        const built = this.buildSummaryAndDigest(t);
        const reconciled = this.reconcileSummaryStatus(built.summary);
        const titleMatches = reconciled.title.toLowerCase().includes(q);
        const msgs = Array.isArray(t.messages) ? t.messages : [];
        let bodyMatchContent: string | undefined;
        let matchIdx = -1;
        for (const m of msgs) {
          if (typeof m.content === "string") {
            const idx = m.content.toLowerCase().indexOf(q);
            if (idx !== -1) {
              bodyMatchContent = m.content;
              matchIdx = idx;
              break;
            }
          }
        }
        if (!titleMatches && matchIdx === -1) {
          continue;
        }
        let matchSnippet: string | undefined;
        if (bodyMatchContent && matchIdx !== -1) {
          const start = Math.max(0, matchIdx - 32);
          const end = Math.min(bodyMatchContent.length, matchIdx + q.length + 48);
          const slice = bodyMatchContent.slice(start, end).replace(/\s+/g, " ").trim();
          matchSnippet = `${start > 0 ? "…" : ""}${slice}${end < bodyMatchContent.length ? "…" : ""}`;
        }
        summaries.push({
          ...reconciled,
          ...(matchSnippet ? { matchSnippet } : {}),
        });
      } catch {
        // ignore malformed thread file
      }
    }

    summaries.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    return summaries;
  }

  private readRawThreadFile(threadId: string): Thread | null {
    let filePath = this.getFilePath(threadId);
    if (!fs.existsSync(filePath)) {
      const prefixedPath = this.getFilePath(`thread-${threadId}`);
      if (fs.existsSync(prefixedPath)) {
        filePath = prefixedPath;
      } else {
        return null;
      }
    }

    try {
      const raw = fs.readFileSync(filePath, "utf8");
      return JSON.parse(raw) as Thread;
    } catch {
      return null;
    }
  }

  async getThread(threadId: string): Promise<Thread | null> {
    const thread = this.readRawThreadFile(threadId);
    if (!thread) return null;
    this.reconcileThread(thread);
    return thread;
  }

  getBrowserAllowedDomains(threadId: string): string[] {
    if (!threadId || !isValidSafeId(threadId)) return [];
    const thread = this.readRawThreadFile(threadId);
    if (!thread || !Array.isArray(thread.browserAllowedDomains)) return [];
    const normalized = new Set<string>();
    for (const raw of thread.browserAllowedDomains) {
      if (typeof raw !== "string") continue;
      const host = getRegistrableDomain(raw) || normalizeDomainHost(raw);
      if (host) normalized.add(host);
    }
    return Array.from(normalized);
  }

  saveBrowserAllowedDomains(threadId: string, domains: Iterable<string>): string[] {
    if (!threadId || !isValidSafeId(threadId) || isTemporaryThreadId(threadId)) return [];
    const thread = this.readRawThreadFile(threadId);
    if (!thread) return [];
    const merged = new Set<string>();
    if (Array.isArray(thread.browserAllowedDomains)) {
      for (const raw of thread.browserAllowedDomains) {
        if (typeof raw !== "string") continue;
        const host = getRegistrableDomain(raw) || normalizeDomainHost(raw);
        if (host) merged.add(host);
      }
    }
    const prevSize = merged.size;
    for (const raw of domains) {
      const host = getRegistrableDomain(String(raw)) || normalizeDomainHost(String(raw));
      if (host) merged.add(host);
    }
    const next = Array.from(merged);
    if (
      next.length !== prevSize ||
      !Array.isArray(thread.browserAllowedDomains) ||
      thread.browserAllowedDomains.length !== next.length
    ) {
      thread.browserAllowedDomains = next;
      this.saveThread(thread);
    }
    return next;
  }

  private supervisorDispatchTurn?: (threadId: string, prompt: string) => void;

  setSupervisorDispatchTurn(fn: (threadId: string, prompt: string) => void): void {
    this.supervisorDispatchTurn = fn;
  }

  private dispatchSupervisorTurn(threadId: string, prompt: string): void {
    if (this.supervisorDispatchTurn) {
      this.supervisorDispatchTurn(threadId, prompt);
      return;
    }
    const port = process.env.PORT || "3000";
    void fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId,
        messages: [{ role: "user", content: prompt }],
      }),
    })
      .then(async (res) => {
        if (!res.ok) {
          let bodyText = "";
          try {
            bodyText = await res.text();
          } catch {
            bodyText = "";
          }
          const detail = bodyText ? ` — ${bodyText.slice(0, 500)}` : "";
          const errorMsg = `Supervisor auto-resume dispatch failed (HTTP ${res.status})${detail}`;
          console.error(`[ThreadStore] ${errorMsg} (threadId=${threadId})`);
          const thread = await this.getThread(threadId);
          if (thread) {
            thread.error = errorMsg;
            thread.needsAttention = true;
            thread.status = "failed";
            this.saveThread(thread);
          }
        }
      })
      .catch(async (err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err);
        const errorMsg = `Supervisor auto-resume dispatch error: ${reason}`;
        console.error(`[ThreadStore] ${errorMsg} (threadId=${threadId})`);
        const thread = await this.getThread(threadId);
        if (thread) {
          thread.error = errorMsg;
          thread.needsAttention = true;
          thread.status = "failed";
          this.saveThread(thread);
        }
      });
  }

  saveThread(thread: Thread): void {
    if (isTemporaryThreadId(thread.id) || deletedThreadIds.has(thread.id)) {
      return;
    }
    if (!fs.existsSync(this.threadsDir)) {
      try {
        fs.mkdirSync(this.threadsDir, { recursive: true, mode: 0o770 });
      } catch {}
      try {
        fs.chmodSync(this.threadsDir, 0o770);
      } catch {}
    }
    thread.updatedAt = new Date().toISOString();
    // TOKEN ECONOMICS (a): the per-job rollup rides on the thread record so the
    // board item surfaces it without a separate UI surface. Recomputed on every
    // save from the per-turn rollups recorded on assistant messages.
    thread.tokenEconomics = computeThreadTokenEconomics(thread);
    const targetFile = this.getFilePath(thread.id);
    atomicWriteFileSync(targetFile, JSON.stringify(thread, null, 2), 0o660);

    try {
      const stat = fs.statSync(targetFile);
      const built = this.buildSummaryAndDigest(thread);
      this.summaryCache.set(`${thread.id}.json`, {
        mtimeMs: stat.mtimeMs,
        summary: built.summary,
        searchDigest: built.searchDigest,
        searchDigestComplete: built.searchDigestComplete,
      });
      this.summaryIndexDirtyDirs.add(this.threadsDir);
      this.scheduleSummaryIndexSave();
    } catch {}
  }

  createThread(params: {
    id?: string;
    title?: string;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    initialPrompt?: string;
    attachments?: ThreadAttachment[];
    taskId?: string;
    boardItemId?: string;
    error?: string;
    parkedReason?: string;
    scope?: TaskScope;
    isTest?: boolean;
    isSubagent?: boolean;
    isScheduled?: boolean;
    /** In-app supervisor: reason the turn was honestly ended after stalling. */
    stalledReason?: string;
    /** In-app supervisor: true when auto-resume cap is reached or no banked state exists. */
    needsAttention?: boolean;
    /** In-app supervisor: number of auto-resumes issued for this thread/job. */
    autoResumeCount?: number;
    /** In-app supervisor: source thread ID when this thread was created by auto-resume. */
    resumedFromThreadId?: string;
    /** In-app supervisor: fresh thread ID created when this stalled thread was auto-resumed. */
    resumedToThreadId?: string;
    hostAccess?: boolean;
    evidenceRequired?: boolean;
    evidenceArtifacts?: EvidenceArtifacts;
    chunkBudget?: ChunkBudgetConfig | null;
  }): Thread {
    const threadId = params.id || `thread-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (isTemporaryThreadId(threadId)) {
      throw new Error(`Refusing to persist temporary thread ID "${threadId}" in ThreadStore`);
    }
    deletedThreadIds.delete(threadId);
    const title = params.title || deriveThreadTitle(params.initialPrompt);
    const isProhibitedHostContext = Boolean(params.isSubagent || params.isScheduled);
    const hostAccess = isProhibitedHostContext
      ? false
      : params.hostAccess !== undefined
        ? params.hostAccess
        : getHostSettings().hostAccessEnabled;
    const thread: Thread = {
      id: threadId,
      title,
      status: params.taskId ? "active" : "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      model: params.model || DEFAULT_PRIMARY_MODEL,
      reasoningEffort: params.reasoningEffort || "xhigh",
      hostAccess,
      ...(params.evidenceRequired === true ? { evidenceRequired: true } : {}),
      ...(params.evidenceArtifacts !== undefined
        ? { evidenceArtifacts: params.evidenceArtifacts }
        : {}),
      taskId: params.taskId,
      ...(params.boardItemId !== undefined ? { boardItemId: params.boardItemId } : {}),
      scope: params.scope,
      isTest: params.isTest ?? false,
      ...(params.isSubagent !== undefined ? { isSubagent: params.isSubagent } : {}),
      ...(params.isScheduled !== undefined ? { isScheduled: params.isScheduled } : {}),
      ...(params.chunkBudget !== undefined ? { chunkBudget: params.chunkBudget } : {}),
      messages: params.initialPrompt
        ? [
            {
              id: `msg-${Date.now()}-u`,
              role: "user",
              content: params.initialPrompt,
              attachments: params.attachments,
              timestamp: new Date().toISOString(),
            },
          ]
        : [],
    };

    this.saveThread(thread);
    return thread;
  }

  addMessage(threadId: string, message: ThreadMessage): Thread | null {
    if (isTemporaryThreadId(threadId) || deletedThreadIds.has(threadId)) {
      return null;
    }
    const filePath = this.getFilePath(threadId);
    let thread: Thread | null = null;
    if (fs.existsSync(filePath)) {
      try {
        thread = JSON.parse(fs.readFileSync(filePath, "utf8")) as Thread;
      } catch {}
    }
    if (!thread) return null;

    thread.messages = thread.messages || [];
    const existingIdx = thread.messages.findIndex((m) => m.id === message.id);
    if (existingIdx >= 0) {
      const cleanMessage = Object.fromEntries(
        Object.entries(message).filter(([_, v]) => v !== undefined)
      ) as Partial<ThreadMessage>;
      const existing = thread.messages[existingIdx];
      const merged: ThreadMessage = {
        ...existing,
        ...cleanMessage,
      };
      // If a finalized assistant message omits `status`, never inherit a stale "streaming"
      // status from an earlier streamSnapshot write.
      if (
        message.role === "assistant" &&
        message.status === undefined &&
        existing.status === "streaming"
      ) {
        merged.status = "completed";
      }
      thread.messages[existingIdx] = merged;
    } else if (
      message.role === "assistant" &&
      thread.messages.length > 0 &&
      thread.messages[thread.messages.length - 1].role === "assistant" &&
      !(thread.messages[thread.messages.length - 1].content || "").trim()
    ) {
      const cleanMessage = Object.fromEntries(
        Object.entries(message).filter(([_, v]) => v !== undefined)
      ) as Partial<ThreadMessage>;
      const tailIdx = thread.messages.length - 1;
      thread.messages[tailIdx] = {
        ...thread.messages[tailIdx],
        ...cleanMessage,
      };
    } else {
      thread.messages.push(message);
    }

    if (message.role === "user") {
      if (
        !thread.title ||
        thread.title.toLowerCase() === "new thread" ||
        thread.title.toLowerCase() === "untitled thread" ||
        thread.title.toLowerCase() === "new task" ||
        thread.title.toLowerCase() === "new session"
      ) {
        const content = message.content || "";
        if (content.trim()) {
          thread.title = deriveStoredThreadTitle(content);
        }
      }
    } else if (message.role === "assistant") {
      if (thread.taskId && activeExecutionSet.has(thread.taskId)) {
        // The direct agent loop finishing is not task completion: the
        // supervisor still has to commit, gate, and settle the task.
        // Keep the thread active until that terminal handling runs.
        thread.status = "active";
      } else if (message.status === "streaming") {
        thread.status = "active";
      } else if (message.status === "incomplete" || message.status === "error") {
        thread.status = "stopped";
      } else {
        thread.status = "completed";
      }
    }

    this.saveThread(thread);
    return thread;
  }

  upsertMessage(threadId: string, message: ThreadMessage): Thread | null {
    return this.addMessage(threadId, message);
  }

  /**
   * Re-reads the latest thread state from disk, upserts task progress (per-round
   * prompt tokens, output tokens, job tokenEconomics rollup, coalesced banked diffs,
   * builderActivity) onto the task-linked assistant message, recomputes thread-level
   * tokenEconomics, and atomically persists the thread.
   */
  upsertTaskProgress(threadId: string, taskId: string, patch: TaskProgressPatch): Thread | null {
    if (!threadId || !taskId || deletedThreadIds.has(threadId)) {
      return null;
    }
    const thread = this.readRawThreadFile(threadId);
    if (!thread) {
      return null;
    }

    thread.messages = thread.messages || [];
    let targetIdx = -1;
    for (let i = thread.messages.length - 1; i >= 0; i--) {
      const m = thread.messages[i];
      if (
        m.role === "assistant" &&
        m.taskId === taskId &&
        (m.tokenEconomics !== undefined ||
          (Array.isArray(m.roundPromptTokens) && m.roundPromptTokens.length > 0) ||
          (Array.isArray(m.diffs) && m.diffs.length > 0) ||
          m.id === `msg-${taskId}-progress`)
      ) {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx === -1) {
      for (let i = thread.messages.length - 1; i >= 0; i--) {
        const m = thread.messages[i];
        if (m.role === "assistant" && m.taskId === taskId) {
          targetIdx = i;
          break;
        }
      }
    }

    if (targetIdx === -1) {
      thread.messages.push({
        id: `msg-${taskId}-progress`,
        role: "assistant",
        content: "",
        taskId,
        timestamp: new Date().toISOString(),
      });
      targetIdx = thread.messages.length - 1;
    }

    const target = thread.messages[targetIdx];
    if (patch.roundPromptTokens !== undefined) {
      target.roundPromptTokens = [...patch.roundPromptTokens];
    }
    if (patch.outputTokens !== undefined) {
      target.outputTokens = patch.outputTokens;
    }
    if (patch.tokenEconomics !== undefined) {
      target.tokenEconomics = { ...patch.tokenEconomics };
    }
    if (Array.isArray(patch.diffs) && patch.diffs.length > 0) {
      target.diffs = coalesceTurnDiffs([...(target.diffs || []), ...patch.diffs]);
    }
    if (patch.builderActivity !== undefined) {
      thread.builderActivity = patch.builderActivity;
    }

    this.saveThread(thread);
    return thread;
  }

  /**
   * TOKEN ECONOMICS (a): small read path for the board item. Returns the
   * per-job rollup (rounds, prompt-token integral, output tokens, compaction
   * count) aggregated from the thread's per-turn records.
   */
  getTokenEconomics(threadId: string): JobTokenRollup {
    const filePath = this.getFilePath(threadId);
    let thread: Thread | null = null;
    if (fs.existsSync(filePath)) {
      try {
        thread = JSON.parse(fs.readFileSync(filePath, "utf8")) as Thread;
      } catch {}
    }
    if (!thread) return { rounds: 0, promptTokens: 0, outputTokens: 0, compactions: 0 };
    return thread.tokenEconomics ?? computeThreadTokenEconomics(thread);
  }

  async clearThreadMessages(threadId: string): Promise<Thread | null> {
    const thread = await this.getThread(threadId);
    if (!thread) return null;
    thread.messages = [];
    thread.updatedAt = new Date().toISOString();
    this.saveThread(thread);
    return thread;
  }

  async deleteThread(threadId: string): Promise<boolean> {
    const safeId = assertValidSafeId(threadId, "threadId");
    // 1. Abort any active streaming turn first & clear live presence
    abortActiveTurn(safeId);
    clearTurnActive(safeId);
    activeExecutionSet.delete(safeId);
    deletedThreadIds.add(safeId);

    const filePath = this.getFilePath(safeId);
    let thread: Thread | null = null;
    if (fs.existsSync(filePath)) {
      try {
        thread = JSON.parse(fs.readFileSync(filePath, "utf8")) as Thread;
      } catch {}
    }

    let taskId = thread?.taskId;
    if (!taskId && (threadId.startsWith("thread-task-") || threadId.startsWith("task-"))) {
      taskId = threadId.startsWith("thread-task-") ? threadId.replace(/^thread-/, "") : threadId;
    }

    const isGhostTaskThread = Boolean(
      taskId && (threadId === `thread-${taskId}` || threadId.startsWith("thread-task-"))
    );

    if (taskId) {
      activeExecutionSet.delete(taskId);
      if (isGhostTaskThread) {
        // (3) Checkpoint-synthesized ghost thread: remove checkpoint manifest so it never resurrects
        try {
          const checkpointFile = this.supervisor.getCheckpointFilePath(taskId);
          if (fs.existsSync(checkpointFile)) {
            fs.unlinkSync(checkpointFile);
          }
        } catch {}
      } else {
        // (4) REAL thread with taskId: keep today's behavior (cancel task, checkpoint retained)
        try {
          const task = await this.supervisor.resumeTaskFromCheckpoint(taskId);
          if (task) {
            task.status = "cancelled";
            task.updatedAt = new Date().toISOString();
            task.journal.push({
              timestamp: new Date().toISOString(),
              role: "supervisor",
              message: "Run cancelled upon thread deletion.",
            });
            this.supervisor.saveCheckpoint(task);
          }
        } catch {}
      }
    }

    let deletedAny = false;

    // (1) Remove thread record JSON
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        deletedAny = true;
      } catch {}
    }
    this.summaryCache.delete(`${threadId}.json`);
    this.summaryIndexDirtyDirs.add(this.threadsDir);
    if (this.summaryIndexLoaded) {
      this.scheduleSummaryIndexSave();
    }

    // (1) Remove thread's <threadId>/ subdirectory recursively
    const subDir = path.resolve(this.threadsDir, safeId);
    if (isStrictlyInsideRoot(this.threadsDir, subDir) && fs.existsSync(subDir)) {
      try {
        fs.rmSync(subDir, { recursive: true, force: true });
        deletedAny = true;
      } catch {}
    }

    // (1) Remove its <threadId>.steer.json sidecar if present
    const steerFile = this.getSteerFilePath(safeId);
    if (fs.existsSync(steerFile)) {
      try {
        fs.unlinkSync(steerFile);
        deletedAny = true;
      } catch {}
    }

    // (2) Remove leaked task/thread sidecar files (.handoff.json, -runlog.md, and -lg-checkpoint.json for non-task/ghost threads)
    const isRealTaskThread = Boolean(taskId && !isGhostTaskThread);
    const sidecarDirs = Array.from(
      new Set([
        this.threadsDir,
        path.dirname(this.supervisor.getCheckpointFilePath(taskId || threadId)),
      ])
    );
    const sidecarIds = Array.from(new Set([threadId, ...(taskId ? [taskId] : [])]));
    const sidecarSuffixes = isRealTaskThread
      ? [".handoff.json", "-runlog.md"]
      : [".handoff.json", "-runlog.md", "-lg-checkpoint.json"];

    for (const dir of sidecarDirs) {
      for (const id of sidecarIds) {
        for (const suffix of sidecarSuffixes) {
          const sidecarPath = path.join(dir, `${id}${suffix}`);
          if (fs.existsSync(sidecarPath)) {
            try {
              fs.unlinkSync(sidecarPath);
              deletedAny = true;
            } catch {}
          }
        }
      }
    }

    // (3) Remove in-memory telemetry traces and explicitly configured local browser-ops entries
    deleteTraceSessionsForThread(safeId);
    if (process.env.HOST_BROWSER_AUDIT_LOG_PATH?.trim()) {
      const purged = purgeLocalBrowserOpsLog(safeId);
      if (purged.removed > 0) {
        deletedAny = true;
      }
    }

    return deletedAny || isGhostTaskThread || Boolean(thread);
  }

  buildModelMessages(
    thread: Thread
  ): Array<{ role: "system" | "user" | "assistant"; content: string }> {
    const rawMessages = (thread.messages || []).filter(
      (m) => !(m.role === "assistant" && m.status === "streaming" && !m.content)
    );
    if (!thread.compaction || !thread.compaction.throughMessageId) {
      return rawMessages.map((m) => ({
        role: m.role,
        content: m.content,
      }));
    }

    const { throughMessageId, summary } = thread.compaction;
    const boundaryIdx = rawMessages.findIndex((m) => m.id === throughMessageId);
    if (boundaryIdx < 0) {
      // If boundary message id is not found, fallback to all messages
      return rawMessages.map((m) => ({
        role: m.role,
        content: m.content,
      }));
    }

    const after = rawMessages.slice(boundaryIdx + 1);
    const result: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];

    // If there was a leading system message before or at boundary, keep it
    const leadingSystem = rawMessages.find((m) => m.role === "system");
    if (leadingSystem) {
      result.push({ role: "system", content: leadingSystem.content });
    }

    result.push({
      role: "assistant",
      content: summary,
    });

    // Fix D5 (F8e): preserve the leading user brief verbatim if no user message
    // survives in the post-boundary tail (e.g. mid-single-turn compaction).
    const leadingUser = rawMessages.find((m) => m.role === "user");
    const afterHasUser = after.some((m) => m.role === "user");
    if (leadingUser && !afterHasUser) {
      result.push({
        role: "user",
        content: leadingUser.content,
      });
    }

    for (const m of after) {
      result.push({
        role: m.role,
        content: m.content,
      });
    }

    return result;
  }

  applyCompactionBoundary(
    thread: Thread,
    summary: string,
    throughMessageId: string,
    tokensBefore: number,
    tokensAfter: number
  ): Thread {
    thread.compaction = {
      throughMessageId,
      summary,
      compactedAt: new Date().toISOString(),
      tokensBefore,
      tokensAfter,
    };
    this.saveThread(thread);
    return thread;
  }

  clearCompactionBoundary(thread: Thread): Thread {
    delete thread.compaction;
    this.saveThread(thread);
    return thread;
  }

  compactThreadIncremental(thread: Thread): {
    noop: boolean;
    reason?: string;
    tokensBefore: number;
    tokensAfter: number;
    summary?: string;
    throughMessageId?: string;
    thread: Thread;
  } {
    const currentModelView = this.buildModelMessages(thread);
    const tokensBefore = estimateTokens(currentModelView);
    const messages = thread.messages || [];

    if (messages.length <= 4) {
      return {
        noop: true,
        reason: "insufficient_messages",
        tokensBefore,
        tokensAfter: tokensBefore,
        thread,
      };
    }

    const hasSystem = messages[0]?.role === "system";
    const baseStartIdx = hasSystem ? 1 : 0;
    const prevBoundaryIdx = thread.compaction?.throughMessageId
      ? messages.findIndex((m) => m.id === thread.compaction!.throughMessageId)
      : -1;

    const uncompactedStartIdx =
      prevBoundaryIdx >= baseStartIdx ? prevBoundaryIdx + 1 : baseStartIdx;
    const endIdx = Math.max(baseStartIdx, messages.length - 4);

    if (endIdx <= uncompactedStartIdx) {
      return {
        noop: true,
        reason: "already_compacted",
        tokensBefore,
        tokensAfter: tokensBefore,
        summary: thread.compaction?.summary,
        throughMessageId: thread.compaction?.throughMessageId,
        thread,
      };
    }

    const newlyEligible = messages.slice(uncompactedStartIdx, endIdx);
    if (newlyEligible.length === 0) {
      return {
        noop: true,
        reason: "already_compacted",
        tokensBefore,
        tokensAfter: tokensBefore,
        summary: thread.compaction?.summary,
        throughMessageId: thread.compaction?.throughMessageId,
        thread,
      };
    }

    const throughMessage = newlyEligible[newlyEligible.length - 1];
    const priorSummaryAndNewMessages =
      thread.compaction?.summary && prevBoundaryIdx >= baseStartIdx
        ? [{ role: "assistant" as const, content: thread.compaction.summary }, ...newlyEligible]
        : newlyEligible;

    const summary = summarizeTurnHistory(priorSummaryAndNewMessages);

    const candidateModelMessages = [
      ...(hasSystem ? [{ role: "system" as const, content: messages[0].content }] : []),
      { role: "assistant" as const, content: summary },
      ...messages.slice(endIdx).map((m) => ({ role: m.role, content: m.content })),
    ];

    const candidateTokensAfter = estimateTokens(candidateModelMessages);

    if (candidateTokensAfter >= tokensBefore) {
      return {
        noop: true,
        reason: "already_optimal",
        tokensBefore,
        tokensAfter: tokensBefore,
        summary: thread.compaction?.summary,
        throughMessageId: thread.compaction?.throughMessageId,
        thread,
      };
    }

    this.applyCompactionBoundary(
      thread,
      summary,
      throughMessage.id,
      tokensBefore,
      candidateTokensAfter
    );

    return {
      noop: false,
      tokensBefore,
      tokensAfter: candidateTokensAfter,
      summary,
      throughMessageId: throughMessage.id,
      thread,
    };
  }

  async compactThreadIncrementalHybrid(
    thread: Thread,
    opts: {
      summarize: (req: SummarizeRequest) => Promise<SummarizeResult | string>;
      inactivityMs?: number;
      totalDeadlineMs?: number;
      /**
       * Fix D4 (F8d): optional in-memory message array carried by the live round
       * loop. Mid-single-turn threads have <= 4 persisted messages on disk while
       * carrying dozens of in-flight rounds in memory; running the hybrid rung
       * against liveMessages compacts mid-turn and updates the persisted record
       * from the same result.
       */
      liveMessages?: CompactionMessage[];
      maxContentTokens?: number;
      compactionThreshold?: number;
      measuredPromptTokens?: number;
      toolSchemaTokens?: number;
      contextWindowTokens?: number;
      outputReserveTokens?: number;
    }
  ): Promise<{
    noop: boolean;
    reason?: string;
    tokensBefore: number;
    tokensAfter: number;
    summary?: string;
    throughMessageId?: string;
    modelSummaryUsed: boolean;
    fallbackReason?: HybridFallbackReason;
    messages?: CompactionMessage[];
    thread: Thread;
  }> {
    const persistedMessages = thread.messages || [];

    // Fix D4 (F8d): when liveMessages is provided (mid-turn roundLoop path), run
    // the hybrid rung against the live in-memory array rather than no-oping on
    // the <=4 persisted on-disk messages of a single-turn job.
    if (opts.liveMessages && opts.liveMessages.length > 4) {
      const result = await runHybridCompaction(opts.liveMessages, {
        strategy: "hybrid",
        maxContentTokens: opts.maxContentTokens,
        compactionThreshold: opts.compactionThreshold,
        measuredPromptTokens: opts.measuredPromptTokens,
        toolSchemaTokens: opts.toolSchemaTokens,
        contextWindowTokens: opts.contextWindowTokens,
        outputReserveTokens: opts.outputReserveTokens,
        summarize: opts.summarize,
        inactivityMs: opts.inactivityMs,
        totalDeadlineMs: opts.totalDeadlineMs,
      });
      if (!result.compacted) {
        return {
          noop: true,
          reason: "below_threshold",
          tokensBefore: result.tokensBefore,
          tokensAfter: result.tokensAfter,
          modelSummaryUsed: false,
          thread,
        };
      }

      const settledPersisted = persistedMessages.filter(
        (m) => !(m.role === "assistant" && m.status === "streaming" && !m.content)
      );
      let throughMessageId = "mid-turn";
      if (settledPersisted.length > 4) {
        const hasPersistedSystem = settledPersisted[0]?.role === "system";
        const persistedEndIdx = Math.max(hasPersistedSystem ? 1 : 0, settledPersisted.length - 4);
        throughMessageId =
          settledPersisted[Math.max(0, persistedEndIdx - 1)]?.id ??
          settledPersisted[0]?.id ??
          "mid-turn";
      } else if (settledPersisted.length > 0) {
        throughMessageId = settledPersisted[settledPersisted.length - 1].id;
      } else if (persistedMessages.length > 0) {
        throughMessageId = persistedMessages[0].id;
      }

      this.applyCompactionBoundary(
        thread,
        result.liveContent ?? "",
        throughMessageId,
        result.tokensBefore,
        result.tokensAfter
      );
      thread.compaction!.strategy = "hybrid";
      thread.compaction!.extractionDigest = result.extractionDigest;
      if (result.fallback) {
        thread.compaction!.fallbackLogged = true;
        thread.compaction!.fallbackReason = result.fallbackReason;
      }
      this.saveThread(thread);
      return {
        noop: false,
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        summary: result.liveContent,
        throughMessageId,
        modelSummaryUsed: result.modelSummaryUsed,
        fallbackReason: result.fallbackReason,
        messages: result.messages,
        thread,
      };
    }

    const messages = persistedMessages;
    const tokensBefore = estimateTokens(this.buildModelMessages(thread));
    if (messages.length <= 4) {
      return {
        noop: true,
        reason: "insufficient_messages",
        tokensBefore,
        tokensAfter: tokensBefore,
        modelSummaryUsed: false,
        thread,
      };
    }
    const hasSystem = messages[0]?.role === "system";
    const baseStartIdx = hasSystem ? 1 : 0;
    const prevBoundaryIdx = thread.compaction?.throughMessageId
      ? messages.findIndex((m) => m.id === thread.compaction?.throughMessageId)
      : -1;
    const uncompactedStartIdx =
      prevBoundaryIdx >= baseStartIdx ? prevBoundaryIdx + 1 : baseStartIdx;
    const endIdx = Math.max(baseStartIdx, messages.length - 4);
    if (endIdx <= uncompactedStartIdx) {
      return {
        noop: true,
        reason: "already_compacted",
        tokensBefore,
        tokensAfter: tokensBefore,
        modelSummaryUsed: false,
        thread,
      };
    }
    const result = await runHybridCompaction(messages, {
      strategy: "hybrid",
      maxContentTokens: opts.maxContentTokens,
      compactionThreshold: opts.compactionThreshold,
      measuredPromptTokens: opts.measuredPromptTokens,
      toolSchemaTokens: opts.toolSchemaTokens,
      contextWindowTokens: opts.contextWindowTokens,
      outputReserveTokens: opts.outputReserveTokens,
      summarize: opts.summarize,
      inactivityMs: opts.inactivityMs,
      totalDeadlineMs: opts.totalDeadlineMs,
    });
    if (!result.compacted) {
      return {
        noop: true,
        reason: "already_compacted",
        tokensBefore,
        tokensAfter: tokensBefore,
        modelSummaryUsed: false,
        thread,
      };
    }
    const throughMessage = messages[endIdx - 1];
    this.applyCompactionBoundary(
      thread,
      result.liveContent ?? "",
      throughMessage.id,
      result.tokensBefore,
      result.tokensAfter
    );
    thread.compaction!.strategy = "hybrid";
    thread.compaction!.extractionDigest = result.extractionDigest;
    if (result.fallback) {
      thread.compaction!.fallbackLogged = true;
      thread.compaction!.fallbackReason = result.fallbackReason;
    }
    this.saveThread(thread);
    return {
      noop: false,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.tokensAfter,
      summary: result.liveContent,
      throughMessageId: throughMessage.id,
      modelSummaryUsed: result.modelSummaryUsed,
      fallbackReason: result.fallbackReason,
      messages: result.messages,
      thread,
    };
  }

  /**
   * Turn-start conversation preparation.
   *
   * Overload contract: without a summarize callback the call stays synchronous
   * (extraction rung, byte-identical to prior behavior). With a summarize
   * callback the call returns a Promise driven by the hybrid rung.
   */
  prepareTurnConversationMessages(
    thread: Thread | null,
    clientMessages: Array<{
      id?: string;
      role: string;
      content: string;
      timestamp?: string;
    }>,
    maxBudgetTokens: number,
    opts: TurnStartCompactionOptions & {
      summarize: (req: SummarizeRequest) => Promise<SummarizeResult | string>;
    }
  ): Promise<TurnConversationPreparation>;
  prepareTurnConversationMessages(
    thread: Thread | null,
    clientMessages: Array<{
      id?: string;
      role: string;
      content: string;
      timestamp?: string;
    }>,
    maxBudgetTokens?: number,
    opts?: TurnStartCompactionOptions
  ): TurnConversationPreparation;
  prepareTurnConversationMessages(
    thread: Thread | null,
    clientMessages: Array<{
      id?: string;
      role: string;
      content: string;
      timestamp?: string;
    }>,
    maxBudgetTokens: number = CHAT_CONTEXT_BUDGET_TOKENS,
    opts?: TurnStartCompactionOptions
  ): TurnConversationPreparation | Promise<TurnConversationPreparation> {
    if (thread && thread.messages && thread.messages.length > 0) {
      const clientUserMessages = (clientMessages || []).filter((m) => m.role === "user");
      const lastClientUser = clientUserMessages[clientUserMessages.length - 1];

      if (lastClientUser && lastClientUser.content) {
        const threadUserMessages = thread.messages.filter((m) => m.role === "user");
        const lastThreadUser = threadUserMessages[threadUserMessages.length - 1];

        if (!lastThreadUser || lastThreadUser.content !== lastClientUser.content) {
          const newMsg: ThreadMessage = {
            id: lastClientUser.id || `msg-${Date.now()}-u`,
            role: "user",
            content: lastClientUser.content,
            timestamp: new Date().toISOString(),
          };
          thread.messages.push(newMsg);
          this.saveThread(thread);
        }
      }

      let modelView = this.buildModelMessages(thread);
      const triggerThreshold = Math.floor(maxBudgetTokens * COMPACTION_THRESHOLD_RATIO);

      if (estimateTokens(modelView) > triggerThreshold) {
        // TURN-START STRATEGY DISPATCH (compaction-hybrid turn-start fix): the
        // turn-start path must consult COMPACTION_STRATEGY instead of always
        // running the synchronous extraction rung. The hybrid rung previously
        // lived only in the mid-turn fit branch, which turn-start compaction
        // pre-empts, so a flag-on thread crossing the 85% trigger at turn start
        // got the extraction digest with strategy null.
        //
        // strategy=hybrid WITH a summarize callback routes to the hybrid rung:
        // extraction first, then exactly ONE guarded summarization pass when the
        // post-extraction model view still exceeds 65% of the budget (temperature
        // 0.2 pinned, generation capped 8192, 180s inactivity / 5-min total
        // deadline, identifier post-check). ANY failure, timeout, truncation, or
        // post-check rejection falls back to the extraction digest and is logged;
        // the extraction digest is always retained on the thread record as the
        // audit copy. strategy=extraction, hybrid without a callback, or no
        // options at all keep the synchronous extraction call byte-identical.
        const strategy = opts?.strategy ?? resolveCompactionStrategy();
        if (strategy === "hybrid" && opts?.summarize) {
          const summarize = opts.summarize;
          return this.compactThreadIncrementalHybrid(thread, {
            summarize,
            maxContentTokens: maxBudgetTokens,
            contextWindowTokens: opts.contextWindowTokens,
            inactivityMs: opts.inactivityMs,
            totalDeadlineMs: opts.totalDeadlineMs,
          }).then((hybridResult) => {
            if (!hybridResult.noop) {
              return {
                messages: this.buildModelMessages(thread),
                compactedThisTurn: true,
                tokensBeforeCompaction: hybridResult.tokensBefore,
                tokensAfterCompaction: hybridResult.tokensAfter,
                modelSummaryUsed: hybridResult.modelSummaryUsed,
                fallbackReason: hybridResult.fallbackReason,
              };
            }
            return { messages: this.buildModelMessages(thread), compactedThisTurn: false };
          });
        }
        const compResult = this.compactThreadIncremental(thread);
        if (!compResult.noop) {
          modelView = this.buildModelMessages(thread);
          return {
            messages: modelView,
            compactedThisTurn: true,
            tokensBeforeCompaction: compResult.tokensBefore,
            tokensAfterCompaction: compResult.tokensAfter,
          };
        }
      }

      return {
        messages: modelView,
        compactedThisTurn: false,
      };
    }

    return {
      messages: [...(clientMessages || [])],
      compactedThisTurn: false,
    };
  }

  async cleanupTestSessions(): Promise<number> {
    let count = 0;
    try {
      if (!fs.existsSync(this.threadsDir)) return 0;
      const files = fs.readdirSync(this.threadsDir);
      for (const file of files) {
        if (file.endsWith(".json")) {
          try {
            const raw = fs.readFileSync(path.join(this.threadsDir, file), "utf8");
            const thread = JSON.parse(raw) as Thread;
            if (
              thread.isTest ||
              thread.id.startsWith("test-") ||
              thread.id.includes("-test-") ||
              thread.id.includes("tmp-")
            ) {
              await this.deleteThread(thread.id);
              count++;
            }
          } catch {}
        }
      }
    } catch {}
    return count;
  }
}
