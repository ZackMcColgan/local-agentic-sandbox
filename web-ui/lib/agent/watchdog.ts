import fs from "node:fs";
import path from "node:path";
import { getCanonicalCheckpointDir } from "../subagents/morningReport";
import { getHostSettings } from "../hostSettings";
import { cancelHostBridgeOwnerJobs } from "../hostMode";
import {
  activeExecutionSet,
  abortActiveTurn,
  getActiveTurnHeartbeatMs,
  ThreadStore,
} from "../threads/threadStore";
import { STALL_WINDOW_MS } from "../threads/inAppSupervisor";
import { getBuilderActivity } from "../subagents/builderActivity";
import { isTaskAutoResumeBlocked } from "../subagents/circuitBreaker";
import { atomicWriteFileSync } from "../fsAtomic";
import type { TaskManifest, TaskStatus } from "../subagents/types";
import type { Thread } from "../threads/types";
import {
  loadAgentRecoveryState,
  saveAgentRecoveryState,
  type AgentRecoveryState,
} from "./recoveryState";

export const MAX_CONSECUTIVE_UNPROGRESSED_RESUMES = 3;
export const WATCHDOG_SWEEP_INTERVAL_MS = 30_000;

const TERMINAL_OR_USER_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "stopped",
  "paused",
  "cancelled",
  "blocked",
  "needs-evidence",
]);

const RESUMABLE_STATUSES: ReadonlySet<string> = new Set(["active", "running", "crashed"]);

export interface DirectResumeRequest {
  task: TaskManifest;
  thread?: Thread | null;
  recoveryState: AgentRecoveryState;
  effectiveHostAccess: boolean;
  effectiveIsScheduled: boolean;
  effectiveIsSubagent: boolean;
}

export interface DirectTaskWatchdogOptions {
  checkpointDir?: string;
  threadsDir?: string;
  stallWindowMs?: number;
  sweepIntervalMs?: number;
  maxUnprogressedResumes?: number;
  now?: () => number;
  isTaskActive?: (taskId: string, threadId?: string) => boolean;
  getLatestActivityMs?: (
    task: TaskManifest,
    state: AgentRecoveryState | null,
    thread: Thread | null
  ) => number;
  abortTask?: (taskId: string, threadId?: string) => void;
  cancelHostOwnerJobs?: (ownerKey: string) => Promise<number>;
  getHostSettingsEnabled?: () => boolean;
  launchDirectResume?: (req: DirectResumeRequest) => Promise<void> | void;
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function defaultGetLatestActivityMs(
  task: TaskManifest,
  state: AgentRecoveryState | null,
  thread: Thread | null
): number {
  const candidates: number[] = [];
  if (task.threadId) {
    const hb = getActiveTurnHeartbeatMs(task.threadId);
    if (typeof hb === "number" && Number.isFinite(hb)) candidates.push(hb);
  }
  const builderHb = getBuilderActivity(task.taskId);
  if (builderHb && typeof builderHb.lastActivityAtMs === "number") {
    candidates.push(builderHb.lastActivityAtMs);
  }
  if (task.builderActivity && typeof task.builderActivity.lastActivityAtMs === "number") {
    candidates.push(task.builderActivity.lastActivityAtMs);
  }
  if (state?.lastActivityAt) {
    const parsed = Date.parse(state.lastActivityAt);
    if (Number.isFinite(parsed)) candidates.push(parsed);
  }
  const updatedMs = Date.parse(task.updatedAt || task.startedAt || "");
  if (Number.isFinite(updatedMs)) candidates.push(updatedMs);
  if (thread?.updatedAt) {
    const parsed = Date.parse(thread.updatedAt);
    if (Number.isFinite(parsed)) candidates.push(parsed);
  }
  return candidates.length > 0 ? Math.max(...candidates) : Number.NaN;
}

/**
 * Supervises unattended direct agent tasks across pod restarts and mid-run stalls.
 * - Boot scan: resumes active/running/crashed direct tasks missing from activeExecutionSet.
 * - Periodic sweep: respects live & tool heartbeats; aborts and resumes truly stalled runs.
 * - Progress-reset recovery budget: consecutiveResumesWithoutProgress resets to 0 on
 *   any forward progress; exhausting the budget transitions fail-closed to blocked.
 * - Monotonic security policy: re-evaluates host access & scheduled/subagent denial on
 *   every recovery attempt so a tampered recovery file can never escalate privileges.
 */
export class DirectTaskWatchdog {
  readonly checkpointDir: string;
  readonly threadsDir: string;
  readonly stallWindowMs: number;
  readonly sweepIntervalMs: number;
  readonly maxUnprogressedResumes: number;
  private readonly nowFn: () => number;
  private readonly isTaskActiveFn: (taskId: string, threadId?: string) => boolean;
  private readonly getLatestActivityMsFn: (
    task: TaskManifest,
    state: AgentRecoveryState | null,
    thread: Thread | null
  ) => number;
  private readonly abortTaskFn: (taskId: string, threadId?: string) => void;
  private readonly cancelHostOwnerJobsFn: (ownerKey: string) => Promise<number>;
  private readonly getHostSettingsEnabledFn: () => boolean;
  private readonly launchDirectResumeFn: (req: DirectResumeRequest) => Promise<void> | void;

  private readonly inFlightResumes = new Set<string>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;

  constructor(options: DirectTaskWatchdogOptions = {}) {
    this.checkpointDir =
      options.checkpointDir ||
      process.env.AGENT_CHECKPOINT_DIR ||
      process.env.CHECKPOINT_DIR ||
      getCanonicalCheckpointDir();
    this.threadsDir =
      options.threadsDir || process.env.THREADS_DIR || path.join(process.cwd(), "data", "threads");
    this.stallWindowMs = options.stallWindowMs ?? STALL_WINDOW_MS;
    this.sweepIntervalMs = options.sweepIntervalMs ?? WATCHDOG_SWEEP_INTERVAL_MS;
    this.maxUnprogressedResumes =
      options.maxUnprogressedResumes ??
      parsePositiveIntEnv(
        process.env.AGENT_MAX_UNPROGRESSED_RESUMES,
        MAX_CONSECUTIVE_UNPROGRESSED_RESUMES
      );
    this.nowFn = options.now ?? (() => Date.now());
    this.isTaskActiveFn =
      options.isTaskActive ??
      ((taskId, threadId) =>
        activeExecutionSet.has(taskId) || Boolean(threadId && activeExecutionSet.has(threadId)));
    this.getLatestActivityMsFn = options.getLatestActivityMs ?? defaultGetLatestActivityMs;
    this.abortTaskFn =
      options.abortTask ??
      ((taskId, threadId) => {
        // Dynamically call cancelTask to avoid module-init circular import ordering issues.
        void import("../subagents/supervisor")
          .then((mod) => mod.cancelTask(taskId))
          .catch(() => {});
        if (threadId) {
          abortActiveTurn(threadId);
        }
      });
    this.cancelHostOwnerJobsFn = options.cancelHostOwnerJobs ?? cancelHostBridgeOwnerJobs;
    this.getHostSettingsEnabledFn =
      options.getHostSettingsEnabled ?? (() => getHostSettings().hostAccessEnabled);
    this.launchDirectResumeFn = options.launchDirectResume ?? this.defaultLaunchResume.bind(this);
  }

  private async defaultLaunchResume(req: DirectResumeRequest): Promise<void> {
    const { launchDirectTaskExecution } = await import("../subagents/supervisor");
    await launchDirectTaskExecution({
      task: req.task,
      threadId: req.thread?.id ?? req.task.threadId,
      threadsDirectory: this.threadsDir,
      checkpointDirectory: this.checkpointDir,
      recoveryState: req.recoveryState,
    });
  }

  private listCandidateTaskIds(): string[] {
    if (!fs.existsSync(this.checkpointDir)) return [];
    const ids = new Set<string>();
    try {
      for (const entry of fs.readdirSync(this.checkpointDir)) {
        if (entry.endsWith("-checkpoint.json")) {
          ids.add(entry.slice(0, -"-checkpoint.json".length));
        } else if (entry.endsWith("-agent-state.json")) {
          ids.add(entry.slice(0, -"-agent-state.json".length));
        }
      }
    } catch {
      return [];
    }
    return Array.from(ids);
  }

  private loadTaskCheckpoint(taskId: string): TaskManifest | null {
    const cpPath = path.join(this.checkpointDir, `${taskId}-checkpoint.json`);
    return readJsonSafe<TaskManifest>(cpPath);
  }

  private saveTaskCheckpoint(task: TaskManifest): void {
    fs.mkdirSync(this.checkpointDir, { recursive: true, mode: 0o770 });
    task.updatedAt = new Date(this.nowFn()).toISOString();
    const cpPath = path.join(this.checkpointDir, `${task.taskId}-checkpoint.json`);
    atomicWriteFileSync(cpPath, JSON.stringify(task, null, 2), 0o660);
  }

  private loadThreadRaw(threadId: string | undefined): Thread | null {
    if (!threadId) return null;
    const directPath = path.join(this.threadsDir, `${threadId}.json`);
    const found = readJsonSafe<Thread>(directPath);
    if (found) return found;
    return readJsonSafe<Thread>(path.join(this.threadsDir, `thread-${threadId}.json`));
  }

  private markBlockedExhausted(
    task: TaskManifest,
    state: AgentRecoveryState,
    thread: Thread | null,
    reason: string
  ): void {
    const nowIso = new Date(this.nowFn()).toISOString();
    task.status = "blocked";
    task.autoResumeBlocked = true;
    task.errorSummary = reason;
    task.parkedReason = reason;
    task.completedAt = nowIso;
    task.journal = task.journal || [];
    task.journal.push({
      timestamp: nowIso,
      role: "supervisor",
      action: "watchdog:exhausted",
      message: reason,
    });
    this.saveTaskCheckpoint(task);

    state.lastError = reason;
    state.lastActivityAt = nowIso;
    saveAgentRecoveryState(this.checkpointDir, state);

    if (thread) {
      try {
        const store = new ThreadStore(this.threadsDir);
        thread.status = "blocked";
        thread.needsAttention = true;
        thread.error = reason;
        store.saveThread(thread);
      } catch {
        // best-effort thread update
      }
    }
  }

  private ensureRecoveryState(
    task: TaskManifest,
    existing: AgentRecoveryState | null
  ): AgentRecoveryState {
    const nowIso = new Date(this.nowFn()).toISOString();
    if (existing) return existing;
    return {
      schemaVersion: 1,
      taskId: task.taskId,
      threadId: task.threadId,
      goal: task.goal,
      scope: task.scope,
      hostAccess: task.hostAccess,
      isScheduled: task.isScheduled,
      isSubagent: task.isSubagent,
      evidenceRequired: task.evidenceRequired,
      worktreeRoot:
        (task as TaskManifest & { worktreePath?: string }).worktreePath || process.cwd(),
      progressFile: "progress.md",
      turn: 0,
      resumeGeneration: 0,
      consecutiveResumesWithoutProgress: 0,
      startedAt: task.startedAt || nowIso,
      lastActivityAt: nowIso,
      lastProgressTurn: 0,
      lastSnapshotHash: "",
      staleTurns: 0,
      nudgeSentForCurrentIdleWindow: false,
      readOnlyStreak: 0,
      explorationNudgeSentForWindow: false,
      explorationDirectiveSentForWindow: false,
      hostMutatedPaths: [],
      hostMutationDigests: {},
      hostEvidence: [],
      recentActions: [],
      compactionRearmFloorChars: 0,
      compactions: 0,
      usage: {
        promptTokens: 0,
        cachedTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        roundPromptTokens: [],
      },
    };
  }

  private resolveEffectivePolicy(
    task: TaskManifest,
    state: AgentRecoveryState,
    thread: Thread | null
  ): {
    effectiveHostAccess: boolean;
    effectiveIsScheduled: boolean;
    effectiveIsSubagent: boolean;
  } {
    // Monotonic security denial: if ANY source marks scheduled or subagent, ALWAYS deny host tools.
    const effectiveIsScheduled = Boolean(
      task.isScheduled || thread?.isScheduled || state.isScheduled
    );
    const effectiveIsSubagent = Boolean(task.isSubagent || thread?.isSubagent || state.isSubagent);
    const scope = task.scope || thread?.scope || state.scope;
    const requestedHostAccess = Boolean(task.hostAccess && scope === "HOST");
    const settingsOn = this.getHostSettingsEnabledFn() === true;
    const effectiveHostAccess =
      requestedHostAccess && settingsOn && !effectiveIsScheduled && !effectiveIsSubagent;
    return { effectiveHostAccess, effectiveIsScheduled, effectiveIsSubagent };
  }

  private async attemptResume(
    task: TaskManifest,
    state: AgentRecoveryState,
    thread: Thread | null,
    reasonPrefix: string
  ): Promise<boolean> {
    if (this.inFlightResumes.has(task.taskId)) return false;
    this.inFlightResumes.add(task.taskId);
    try {
      const policy = this.resolveEffectivePolicy(task, state, thread);
      if (state.consecutiveResumesWithoutProgress >= this.maxUnprogressedResumes) {
        const reason = `${reasonPrefix}: exceeded ${this.maxUnprogressedResumes} consecutive auto-resumes without forward progress.`;
        this.markBlockedExhausted(task, state, thread, reason);
        return false;
      }

      const nowIso = new Date(this.nowFn()).toISOString();
      state.resumeGeneration += 1;
      state.consecutiveResumesWithoutProgress += 1;
      state.lastActivityAt = nowIso;
      state.lastError = reasonPrefix;
      // Enforce monotonic policy on persisted recovery state before launching resume.
      state.isScheduled = policy.effectiveIsScheduled || undefined;
      state.isSubagent = policy.effectiveIsSubagent || undefined;
      state.hostAccess = policy.effectiveHostAccess;
      saveAgentRecoveryState(this.checkpointDir, state);

      task.status = "active" as TaskStatus;
      task.isScheduled = policy.effectiveIsScheduled || undefined;
      task.isSubagent = policy.effectiveIsSubagent || undefined;
      task.hostAccess = policy.effectiveHostAccess;
      task.journal = task.journal || [];
      task.journal.push({
        timestamp: nowIso,
        role: "supervisor",
        action: "watchdog:resume",
        message: `Recovering direct task ${task.taskId} (resumeGeneration=${state.resumeGeneration}, unprogressed=${state.consecutiveResumesWithoutProgress}/${this.maxUnprogressedResumes}): ${reasonPrefix}`,
      });
      this.saveTaskCheckpoint(task);

      console.log(
        `[watchdog] Recovering interrupted direct task ${task.taskId} (resumeGeneration=${state.resumeGeneration})`
      );
      await this.launchDirectResumeFn({
        task,
        thread,
        recoveryState: state,
        ...policy,
      });
      return true;
    } finally {
      this.inFlightResumes.delete(task.taskId);
    }
  }

  private shouldSkipTask(task: TaskManifest | null, thread: Thread | null): boolean {
    if (!task) return true;
    if (TERMINAL_OR_USER_STATUSES.has(task.status)) return true;
    if (!RESUMABLE_STATUSES.has(task.status)) return true;
    if (isTaskAutoResumeBlocked(task)) return true;
    if (thread?.boardItemId) return true;
    if (thread && TERMINAL_OR_USER_STATUSES.has(thread.status)) return true;
    return false;
  }

  /**
   * Scans checkpoint/state files on boot and automatically resumes active/running/crashed
   * direct tasks that have no live in-memory executor.
   */
  async recoverInterruptedOnBoot(): Promise<number> {
    let resumed = 0;
    for (const taskId of this.listCandidateTaskIds()) {
      const task = this.loadTaskCheckpoint(taskId);
      const thread = this.loadThreadRaw(task?.threadId);
      if (!task || this.shouldSkipTask(task, thread)) continue;
      if (this.isTaskActiveFn(task.taskId, task.threadId)) continue;
      const existingState = loadAgentRecoveryState(this.checkpointDir, task.taskId);
      // Only claim direct-task checkpoints that either have agent-state.json or no milestones.
      if (!existingState && Array.isArray(task.milestones) && task.milestones.length > 0) {
        continue;
      }
      const state = this.ensureRecoveryState(task, existingState);
      const ok = await this.attemptResume(
        task,
        state,
        thread,
        "Boot crash recovery after process restart"
      );
      if (ok) resumed += 1;
    }
    return resumed;
  }

  /**
   * Sweeps live direct tasks for stalls past stallWindowMs (respecting tool and LLM heartbeats).
   * On confirmed stall: aborts handle, cancels host-bridge owner jobs, saves state, resumes.
   */
  async sweepStalledTasks(): Promise<number> {
    if (this.sweeping) return 0;
    this.sweeping = true;
    let acted = 0;
    try {
      const now = this.nowFn();
      for (const taskId of this.listCandidateTaskIds()) {
        const task = this.loadTaskCheckpoint(taskId);
        const thread = this.loadThreadRaw(task?.threadId);
        if (!task || this.shouldSkipTask(task, thread)) continue;
        const existingState = loadAgentRecoveryState(this.checkpointDir, task.taskId);
        if (!existingState && Array.isArray(task.milestones) && task.milestones.length > 0) {
          continue;
        }
        const state = this.ensureRecoveryState(task, existingState);
        const lastActivityMs = this.getLatestActivityMsFn(task, state, thread);
        if (!Number.isFinite(lastActivityMs) || now - lastActivityMs <= this.stallWindowMs) {
          continue;
        }

        if (this.isTaskActiveFn(task.taskId, task.threadId)) {
          try {
            this.abortTaskFn(task.taskId, task.threadId);
          } catch {}
        }
        try {
          await this.cancelHostOwnerJobsFn(task.taskId);
        } catch {
          // best-effort host job cleanup
        }
        const ok = await this.attemptResume(
          task,
          state,
          thread,
          `Watchdog aborted stalled run (inactive ${Math.round((now - lastActivityMs) / 1000)}s)`
        );
        if (ok) acted += 1;
      }
    } finally {
      this.sweeping = false;
    }
    return acted;
  }

  start(): void {
    if (this.sweepTimer) return;
    void this.recoverInterruptedOnBoot().catch((err) => {
      console.error("[watchdog] boot recovery failed:", err);
    });
    this.sweepTimer = setInterval(() => {
      void this.sweepStalledTasks().catch((err) => {
        console.error("[watchdog] stall sweep failed:", err);
      });
    }, this.sweepIntervalMs);
    if (typeof this.sweepTimer.unref === "function") {
      this.sweepTimer.unref();
    }
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
}

const GLOBAL_WATCHDOG_KEY = "__directTaskWatchdogStarted";
const GLOBAL_WATCHDOG_INSTANCE_KEY = "__directTaskWatchdogInstance";

type GlobalWithWatchdog = typeof globalThis & {
  [GLOBAL_WATCHDOG_KEY]?: boolean;
  [GLOBAL_WATCHDOG_INSTANCE_KEY]?: DirectTaskWatchdog;
};

/**
 * Starts the process-wide DirectTaskWatchdog singleton (skipped under NODE_TEST_CONTEXT
 * or when DIRECT_TASK_WATCHDOG_ENABLED === "false").
 */
export function startDirectTaskWatchdog(
  options?: DirectTaskWatchdogOptions
): DirectTaskWatchdog | null {
  if (process.env.NODE_TEST_CONTEXT) return null;
  if (process.env.DIRECT_TASK_WATCHDOG_ENABLED === "false") return null;
  const g = globalThis as GlobalWithWatchdog;
  if (g[GLOBAL_WATCHDOG_KEY] && g[GLOBAL_WATCHDOG_INSTANCE_KEY]) {
    return g[GLOBAL_WATCHDOG_INSTANCE_KEY];
  }
  const watchdog = new DirectTaskWatchdog(options);
  g[GLOBAL_WATCHDOG_KEY] = true;
  g[GLOBAL_WATCHDOG_INSTANCE_KEY] = watchdog;
  watchdog.start();
  console.log("[watchdog] DirectTaskWatchdog started (boot crash recovery complete)");
  return watchdog;
}
