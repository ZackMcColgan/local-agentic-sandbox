import fs from "fs";
import path from "path";
import { atomicWriteFileSync } from "../fsAtomic";
import { FileCheckpointSaver } from "./checkpointSaver";
export { FileCheckpointSaver };
import { buildVerificationAdapters } from "./verification";
export { buildVerificationAdapters };
export { runSycophancyProbe } from "./probes";
export {
  OvernightStateAnnotation,
  createOvernightGraph,
  type CreateGraphOptions,
} from "./overnightGraph";
import {
  runMilestoneTestRunner,
  createProductionStepExecutor,
  BUILDER_BANK_INTERVAL_MS,
  type StepExecutorResult,
  type StepExecutor,
  type StepExecutorContext,
  type ProductionStepExecutorOptions,
  type MilestoneTestRunResult,
} from "./stepExecutor";
export {
  runMilestoneTestRunner,
  createProductionStepExecutor,
  BUILDER_BANK_INTERVAL_MS,
  type StepExecutorResult,
  type StepExecutor,
  type StepExecutorContext,
  type ProductionStepExecutorOptions,
  type MilestoneTestRunResult,
};
import {
  BankOrReportWatchdog,
  clearBuilderActivity,
  getBuilderActivity,
  listUncommittedWorktreeFiles,
  readCommitFileStats,
  recordBuilderActivity,
  type BankCommitFileStat,
} from "./builderActivity";
import type { TurnFileDiff } from "../chatDiffs";
import { TaskManifest, Milestone, CheckpointState, TaskStatus } from "./types";
import { getResolvedGitSha } from "./workerPool";
import { TelemetryTracer } from "../telemetry";
import {
  generateOvernightMorningReport,
  persistOvernightMorningReport,
  MORNING_REPORT_CHECKPOINT_DIR,
  getCanonicalCheckpointDir,
} from "./morningReport";
export {
  generateOvernightMorningReport,
  persistOvernightMorningReport,
  MORNING_REPORT_CHECKPOINT_DIR,
  getCanonicalCheckpointDir,
};
import { getSharedRunLedger, RunLedgerStatus } from "../ledger/runLedger";
import { FlywheelSkillsStore, extractSkillsFromCompletedTask } from "../flywheel/skillsStore";
import {
  verifyJobCompletion,
  writeMilestoneHandoff,
  readMilestoneHandoff,
} from "./finishVerificationGate";
import {
  resolveSupervisorChunkResume,
  resolveThreadChunkBudget,
  handleLiveTurnChunkBudget,
  type ChunkBudgetConfig,
} from "../jobChunking";
import { getHostSettings } from "../hostSettings";
import { touchActiveTurn, ThreadStore, resolveThreadsDir } from "../threads/threadStore";
import { buildJobTokenRollup, sumRoundPromptTokens } from "../tokenEconomics";
import {
  MAX_MILESTONE_ATTEMPTS,
  MAX_MILESTONE_BANK_COMMITS,
  SAME_SIGNATURE_CONSECUTIVE_CAP,
  SAME_SIGNATURE_TOTAL_CAP,
  applyBlockedTransitionToTask,
  ensurePersistentAccounting,
  evaluateCircuitBreaker,
  getMilestoneAttempts,
  getMilestoneBankCommits,
  getMilestoneRewrittenFiles,
  incrementMilestoneAttempt,
  incrementMilestoneBankCommit,
  incrementTaskResumeCount,
  isTaskAutoResumeBlocked,
  recordMilestoneFailureSignature,
  recordMilestoneRewrittenFile,
  type CircuitBreakerBlockerRecord,
  type CircuitBreakerTrigger,
} from "./circuitBreaker";
export {
  MAX_MILESTONE_ATTEMPTS,
  MAX_MILESTONE_BANK_COMMITS,
  SAME_SIGNATURE_CONSECUTIVE_CAP,
  SAME_SIGNATURE_TOTAL_CAP,
  ensurePersistentAccounting,
  evaluateCircuitBreaker,
  isTaskAutoResumeBlocked,
  type CircuitBreakerBlockerRecord,
  type CircuitBreakerTrigger,
};
import type { StructuredDiagnosticVerdict } from "./diagnosticVerdict";
import { STALL_WINDOW_MS } from "../threads/inAppSupervisor";
import { DEFAULT_PRIMARY_MODEL } from "../../config/models";
import {
  verifyCompletionClaims,
  stampCompletion,
  type CompletionClaims,
  type VerificationAdapters,
} from "../finishVerification";
import { evaluatePrePrGate } from "../prePrPipeline";
import { WorkerGitOps, StaleWorktreeBaseError, ensureIsolatedWorktree } from "../git/workerGitOps";
import { SelfDeployPipeline } from "../deploy/selfDeploy";
import { notify } from "../notifications";
import {
  readExecutorMode,
  routeTaskExecutor,
  type ExecutorRoute,
} from "../threads/directExecutorRoute";
import { createAgentStreamEmitter, type AgentLoopOptions } from "../agent/loop";
import type { AgentModelClient } from "../agent/modelClient";
import {
  getGitHeadSha,
  type AgentVerificationResult,
  type VerifyAgentWorkInput,
} from "../agent/verifier";
import type { WorkerUsageEvent } from "./workerPool";

export const ZERO_EVIDENCE_COMPLETION_REASON =
  "Completion-truth guard rejected zero-evidence completion: no diff, no tokens, no justification.";

export interface CompletionTruthInput {
  changedFiles?: string[];
  targetFile?: string;
  diff?: string;
  bankedCommitCount?: number;
  promptTokens?: number;
  outputTokens?: number;
  noChangeReason?: string;
}

/**
 * Completion-truth guard shared across both executor routes (tower and direct).
 * A step or task may graduate to "completed" only with evidence of work:
 * - a non-empty changed-files / diff / banked-commit set, OR
 * - recorded token spend greater than zero, OR
 * - an explicit no-change justification recorded by the executor.
 */
export function evaluateCompletionTruth(input: CompletionTruthInput): {
  ok: boolean;
  reason?: string;
} {
  const hasChangedFiles =
    (Array.isArray(input.changedFiles) &&
      input.changedFiles.some((f) => typeof f === "string" && f.trim().length > 0)) ||
    Boolean(typeof input.targetFile === "string" && input.targetFile.trim().length > 0) ||
    Boolean(typeof input.diff === "string" && input.diff.trim().length > 0) ||
    (typeof input.bankedCommitCount === "number" && input.bankedCommitCount > 0);
  const promptTok =
    typeof input.promptTokens === "number" &&
    Number.isFinite(input.promptTokens) &&
    input.promptTokens > 0
      ? input.promptTokens
      : 0;
  const outputTok =
    typeof input.outputTokens === "number" &&
    Number.isFinite(input.outputTokens) &&
    input.outputTokens > 0
      ? input.outputTokens
      : 0;
  const hasJustification =
    typeof input.noChangeReason === "string" && input.noChangeReason.trim().length > 0;

  if (hasChangedFiles || promptTok + outputTok > 0 || hasJustification) {
    return { ok: true };
  }
  return { ok: false, reason: ZERO_EVIDENCE_COMPLETION_REASON };
}

/**
 * Resolves genuine Git commit SHA via getResolvedGitSha.
 * Per the Provenance rule, never synthesizes fake SHAs.
 */
export function getRealGitSha(repoRoot?: string): string {
  return getResolvedGitSha(repoRoot);
}

export interface DispatchTaskExecutorOptions {
  /** Override worktree/cwd (e.g. effectiveRepoRoot after worktree provisioning). */
  cwd?: string;
  /** Model override for the direct agent loop. */
  model?: string;
  /** AbortSignal for cancellation. */
  signal?: AbortSignal;
  /** Optional model client override for direct mode tests. */
  modelClient?: AgentModelClient;
  /** Optional verifier override for direct mode tests. */
  verifier?: (
    input: VerifyAgentWorkInput
  ) => AgentVerificationResult | Promise<AgentVerificationResult>;
  /** Live token usage observer for direct loop turns. */
  onUsage?: (usage: WorkerUsageEvent) => void;
  /** Optional threads directory for unified stream persistence. */
  threadsDirectory?: string;
  /** Optional checkpoint persistence callback on state-changing agent events. */
  onPersist?: () => void;
  /** Additional agent loop option overrides. */
  agentOptions?: Partial<Omit<AgentLoopOptions, "worktreeRoot" | "taskGoal">>;
  /** Optional env override for tests. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Routes one queued task's dispatch through the executor flag router.
 * Returns a direct route when TASK_EXECUTOR_MODE=direct wired to the clean-sheet
 * agent loop (whole task goal, unified stream emitter); otherwise returns the
 * tower route untouched.
 */
export function dispatchTaskExecutor(
  task: TaskManifest,
  options?: DispatchTaskExecutorOptions
): ExecutorRoute {
  const cwd =
    options?.cwd ||
    (task as TaskManifest & { worktreePath?: string }).worktreePath ||
    process.env.WORKSPACE_DIR ||
    process.cwd();
  const goal = (task.goal || "").trim();
  const mode = readExecutorMode(options?.env);
  if (mode !== "direct") {
    return routeTaskExecutor({ cwd, taskId: task.taskId, goal }, options?.env);
  }

  const onEvent = createAgentStreamEmitter({
    task,
    threadId: task.threadId,
    threadsDirectory: options?.threadsDirectory,
    onPersist: options?.onPersist,
  });

  const agentOptions: Partial<Omit<AgentLoopOptions, "worktreeRoot" | "taskGoal">> = {
    model: options?.model,
    signal: options?.signal,
    modelClient: options?.modelClient,
    verifier: options?.verifier,
    env: options?.env,
    onEvent,
    onUsage: options?.onUsage
      ? (usage) => {
          options.onUsage?.({
            role: "builder",
            promptTokens: usage.promptTokens,
            outputTokens: usage.completionTokens,
            durationMs: 0,
            model: usage.model || options.model || "unknown",
          });
        }
      : undefined,
    ...(options?.agentOptions || {}),
  };

  return routeTaskExecutor({ cwd, taskId: task.taskId, goal, agentOptions }, options?.env);
}

export interface SupervisorOptions {
  checkpointDirectory?: string;
  threadsDirectory?: string;
  stallTimeoutMs?: number;
  tracer?: TelemetryTracer;
}

export interface StepExecutorOptions {
  stepExecutor?: StepExecutor;
  gitOps?: WorkerGitOps;
  gateRunner?: () => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  chunkBudget?: ChunkBudgetConfig | null;
  repoRoot?: string;
  threadsDirectory?: string;
  signal?: AbortSignal;
  /** Override bank-or-report watchdog interval (defaults to BUILDER_BANK_INTERVAL_MS). */
  bankIntervalMs?: number;
  /** Optional model client override for direct agent mode tests. */
  agentModelClient?: AgentModelClient;
  /** Optional verifier override for direct agent mode tests. */
  agentVerifier?: (
    input: VerifyAgentWorkInput
  ) => AgentVerificationResult | Promise<AgentVerificationResult>;
  /** Additional options forwarded to runAgentLoop in direct mode. */
  agentOptions?: Partial<Omit<AgentLoopOptions, "worktreeRoot" | "taskGoal">>;
  /** Optional env override for executor routing in tests. */
  env?: NodeJS.ProcessEnv;
}

interface GlobalSupervisorState {
  pausedTasks: Set<string>;
  abortControllers: Map<string, AbortController>;
}

const supervisorGlobal = globalThis as { __supervisorGlobalState?: GlobalSupervisorState };
const globalSupervisorState: GlobalSupervisorState =
  supervisorGlobal.__supervisorGlobalState ||
  (supervisorGlobal.__supervisorGlobalState = {
    pausedTasks: new Set<string>(),
    abortControllers: new Map<string, AbortController>(),
  });

/**
 * Aborts an active task execution and evicts its AbortController from memory.
 */
export function cancelTask(taskId: string): boolean {
  const controller = globalSupervisorState.abortControllers.get(taskId);
  if (controller) {
    controller.abort();
    globalSupervisorState.abortControllers.delete(taskId);
    return true;
  }
  return false;
}

/**
 * Overnight Supervisor / Watchdog
 * Reconciles desired task state against actual state, persists LangGraph checkpoints,
 * handles automatic crash recovery, and performs stall detection.
 */
export class OvernightSupervisor {
  private customCheckpointDirectory?: string;
  private customThreadsDirectory?: string;
  get checkpointDirectory(): string {
    return (
      this.customCheckpointDirectory ||
      process.env.AGENT_CHECKPOINT_DIR ||
      process.env.CHECKPOINT_DIR ||
      getCanonicalCheckpointDir()
    );
  }
  readonly stallTimeoutMs: number;
  readonly checkpointer: FileCheckpointSaver;
  readonly tracer?: TelemetryTracer;

  isPaused(taskId?: string): boolean {
    return !!taskId && globalSupervisorState.pausedTasks.has(taskId);
  }

  resumeTask(taskId: string): void {
    if (taskId) {
      globalSupervisorState.pausedTasks.delete(taskId);
    }
  }

  getAbortController(taskId: string): AbortController | undefined {
    return globalSupervisorState.abortControllers.get(taskId);
  }

  setAbortController(taskId: string, controller: AbortController): void {
    globalSupervisorState.abortControllers.set(taskId, controller);
  }

  deleteAbortController(taskId: string): void {
    globalSupervisorState.abortControllers.delete(taskId);
  }

  constructor(options?: SupervisorOptions) {
    this.customCheckpointDirectory = options?.checkpointDirectory;
    this.customThreadsDirectory = options?.threadsDirectory;
    // Default stall detection threshold: unified STALL_WINDOW_MS (10 minutes)
    this.stallTimeoutMs = options?.stallTimeoutMs ?? STALL_WINDOW_MS;
    this.checkpointer = new FileCheckpointSaver(this.checkpointDirectory);
    this.tracer = options?.tracer;
  }

  /**
   * Atomically transitions both the task record and its linked thread (if present)
   * to `blocked`, hard-blocks auto-resume, and persists one structured blocker record.
   */
  private transitionTaskAndThreadToBlocked(params: {
    task: TaskManifest;
    milestone: Milestone;
    trigger: CircuitBreakerTrigger;
    reason: string;
    verdict?: StructuredDiagnosticVerdict;
    repoRoot?: string;
    threadsDirectory?: string;
  }): CircuitBreakerBlockerRecord {
    const record = applyBlockedTransitionToTask({
      task: params.task,
      milestone: params.milestone,
      trigger: params.trigger,
      reason: params.reason,
      verdict: params.verdict,
      repoRoot: params.repoRoot,
    });
    this.saveCheckpoint(params.task);

    const activeThreadId = params.task.threadId;
    if (activeThreadId) {
      try {
        const dir = params.threadsDirectory || this.customThreadsDirectory || resolveThreadsDir();
        const store = new ThreadStore(dir);
        const threadFile = path.join(dir, `${activeThreadId}.json`);
        if (fs.existsSync(threadFile)) {
          const raw = JSON.parse(fs.readFileSync(threadFile, "utf8")) as {
            id: string;
            status: string;
            liveness?: string;
            needsAttention?: boolean;
            autoResumeBlocked?: boolean;
            parkedReason?: string;
            updatedAt?: string;
            messages?: Array<{
              role: string;
              status?: string;
              isStopped?: boolean;
              content?: string;
            }>;
          };
          raw.status = "blocked";
          raw.liveness = "settled";
          raw.needsAttention = true;
          raw.autoResumeBlocked = true;
          raw.parkedReason = params.reason;
          raw.updatedAt = record.timestamp;
          if (Array.isArray(raw.messages)) {
            for (const msg of raw.messages) {
              if (msg.role === "assistant" && msg.status === "streaming") {
                msg.status = "incomplete";
                msg.isStopped = true;
              }
            }
          }
          store.saveThread(raw as Parameters<ThreadStore["saveThread"]>[0]);
        }
      } catch (tErr: unknown) {
        console.warn(
          `[supervisor] Could not transition linked thread ${activeThreadId} to blocked:`,
          tErr instanceof Error ? tErr.message : tErr
        );
      }
    }
    return record;
  }

  /**
   * Executes a task milestone lifecycle with distributed telemetry tracing.
   * Spans propagate with strict parent-child linkage:
   * supervisor -> planner -> worker (builder) -> critic
   */
  async executeMilestoneWithTelemetry(
    task: TaskManifest,
    milestoneIndex: number,
    executor: (
      milestone: Milestone
    ) => Promise<{ diff: string; gitSha: string; approved: boolean; feedback: string[] }>
  ): Promise<{
    milestone: Milestone;
    traceId: string;
    supervisorSpanId: string;
    plannerSpanId: string;
    workerSpanId: string;
    criticSpanId: string;
  }> {
    const tracer = this.tracer || new TelemetryTracer(`task_${task.taskId}`);
    const traceId = tracer.getTraceId();

    // 1. Root Supervisor Span
    const supSpan = tracer.startSpan("supervisor.task", undefined, {
      taskId: task.taskId,
      milestoneIndex,
    });
    const supervisorSpanId = supSpan.spanId;

    // 2. Planner Span (Child of Supervisor)
    const plannerSpan = tracer.startSpan("supervisor.planner", supervisorSpanId, {
      taskId: task.taskId,
      milestoneId: task.milestones[milestoneIndex]?.id,
    });
    const plannerSpanId = plannerSpan.spanId;
    plannerSpan.end("ok");

    // 3. Worker / Builder Span (Child of Planner)
    const workerSpan = tracer.startSpan("supervisor.worker", plannerSpanId, {
      taskId: task.taskId,
      milestoneId: task.milestones[milestoneIndex]?.id,
    });
    const workerSpanId = workerSpan.spanId;

    const milestone = task.milestones[milestoneIndex];
    const execRes = await executor(milestone);
    workerSpan.end("ok", { gitSha: execRes.gitSha, diffLength: execRes.diff.length });

    // 4. Critic Span (Child of Worker)
    const criticSpan = tracer.startSpan("supervisor.critic", workerSpanId, {
      taskId: task.taskId,
      milestoneId: milestone?.id,
    });
    const criticSpanId = criticSpan.spanId;
    criticSpan.end(execRes.approved ? "ok" : "error", {
      approved: execRes.approved,
      feedback: execRes.feedback.join("; "),
    });

    supSpan.end("ok");

    return {
      milestone,
      traceId,
      supervisorSpanId,
      plannerSpanId,
      workerSpanId,
      criticSpanId,
    };
  }

  getCheckpointFilePath(taskId: string): string {
    return path.join(this.checkpointDirectory, `${taskId}-checkpoint.json`);
  }

  private persistTaskManifest(task: TaskManifest): void {
    if (!fs.existsSync(this.checkpointDirectory)) {
      fs.mkdirSync(this.checkpointDirectory, { recursive: true });
    }
    task.updatedAt = new Date().toISOString();
    atomicWriteFileSync(
      this.getCheckpointFilePath(task.taskId),
      JSON.stringify(task, null, 2),
      0o660
    );
  }

  saveCheckpoint(task: TaskManifest, gitSha?: string): CheckpointState {
    if (!fs.existsSync(this.checkpointDirectory)) {
      fs.mkdirSync(this.checkpointDirectory, { recursive: true });
    }

    const currentMilestone = task.milestones[task.currentMilestoneIndex];
    const completed = task.milestones.filter((m) => m.status === "completed").map((m) => m.id);

    const checkpoint: CheckpointState = {
      checkpointId: `chk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      taskId: task.taskId,
      milestoneId: currentMilestone ? currentMilestone.id : "END",
      milestoneIndex: task.currentMilestoneIndex,
      gitHeadSha: gitSha || "HEAD",
      completedMilestones: completed,
      timestamp: new Date().toISOString(),
      recoveryAttempted: false,
    };

    if (!task.checkpoints) {
      task.checkpoints = [];
    }
    task.checkpoints.push(checkpoint);
    task.updatedAt = new Date().toISOString();

    console.log(`[supervisor] saving checkpoint for ${task.taskId}`);
    try {
      atomicWriteFileSync(
        this.getCheckpointFilePath(task.taskId),
        JSON.stringify(task, null, 2),
        0o660
      );
      console.log(`[supervisor] checkpoint saved for ${task.taskId}`);
      this.syncTaskToRunLedger(task);
      if (task.status === "completed") {
        try {
          const extracted = extractSkillsFromCompletedTask(task);
          if (extracted && extracted.length > 0) {
            const store = new FlywheelSkillsStore();
            try {
              store.saveSkills(extracted);
              console.log(
                `[supervisor] Saved ${extracted.length} flywheel skills for completed task ${task.taskId}`
              );
            } finally {
              store.close();
            }
          }
        } catch (fErr: unknown) {
          console.warn(
            `[supervisor] Flywheel skill extraction failed for task ${task.taskId}:`,
            fErr instanceof Error ? fErr.message : fErr
          );
        }
      }
      if (
        task.status === "completed" ||
        task.status === "parked" ||
        task.status === "blocked" ||
        task.status === "failed" ||
        task.status === "stopped"
      ) {
        this.syncOvernightMorningReport().catch(() => {});
      }
    } catch (err: unknown) {
      console.error(
        `[supervisor] Failed to persist checkpoint ${checkpoint.checkpointId} for task ${task.taskId} (milestone: ${checkpoint.milestoneId}):`,
        err instanceof Error ? err.message : err
      );
      const cpExt = checkpoint as typeof checkpoint & { failed?: boolean; error?: string };
      cpExt.failed = true;
      cpExt.error = err instanceof Error ? err.message : String(err);
      throw err;
    }

    return checkpoint;
  }

  syncTaskToRunLedger(task: TaskManifest): void {
    try {
      const ledger = getSharedRunLedger();
      const statusMap: Record<string, RunLedgerStatus> = {
        queued: "running",
        active: "running",
        in_progress: "running",
        paused: "paused",
        crashed: "crashed",
        stopped: "stopped",
        cancelled: "stopped",
        completed: "completed",
        parked: "parked",
        blocked: "blocked",
        failed: "failed",
      };
      const mappedStatus: RunLedgerStatus = statusMap[task.status] || "running";
      const gitShas = Array.from(
        new Set([
          ...(task.milestones || []).map((m) => m.commitSha).filter(Boolean),
          ...(task.checkpoints || []).map((c) => c.gitHeadSha).filter((s) => s && s !== "HEAD"),
        ] as string[])
      );
      const model =
        task.milestones?.find((m) => m.builderModel)?.builderModel ||
        process.env.CODER_MODEL ||
        process.env.BUILDER_MODEL ||
        process.env.MODEL_NAME ||
        DEFAULT_PRIMARY_MODEL;

      ledger.recordRunStart({
        runId: task.taskId,
        parentRunId: task.parentRunId,
        threadId: task.threadId || `thread-${task.taskId}`,
        prompt: task.goal || "Autonomous engineering task",
        status: mappedStatus,
        startedAt: task.startedAt || new Date().toISOString(),
        completedAt: task.completedAt,
        lastHeartbeatAt: task.updatedAt || new Date().toISOString(),
        model,
        gitShas,
        milestoneSummary: (task.milestones || []).map((m) => ({
          id: m.id,
          title: m.title,
          status:
            m.status === "completed"
              ? "completed"
              : m.status === "failed" || m.status === "rejected"
                ? "failed"
                : m.status === "in_progress"
                  ? "in_progress"
                  : "pending",
          commitSha: m.commitSha,
        })),
        deploymentRef: task.deploymentUrl || task.deploymentNamespace || "local",
        checkpointPath: this.getCheckpointFilePath(task.taskId),
        resumable:
          !isTaskAutoResumeBlocked(task) &&
          (mappedStatus === "paused" || mappedStatus === "crashed" || mappedStatus === "stopped"),
        errorMessage: task.parkedReason || task.errorSummary,
      });
    } catch (err: unknown) {
      console.warn(
        `[supervisor] Could not sync task ${task.taskId} to RunLedger:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  async syncOvernightMorningReport(): Promise<void> {
    try {
      const allTasks = await this.listAllTasks();
      const report = generateOvernightMorningReport(allTasks);
      persistOvernightMorningReport(report, this.checkpointDirectory);
    } catch (err: unknown) {
      console.warn(
        `[supervisor] Could not sync overnight morning report:`,
        err instanceof Error ? err.message : err
      );
    }
  }

  async resumeTaskFromCheckpoint(taskId: string): Promise<TaskManifest | null> {
    const file = this.getCheckpointFilePath(taskId);
    if (!fs.existsSync(file)) return null;

    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8")) as TaskManifest;
      return data;
    } catch (err: unknown) {
      console.error(
        `[supervisor] Failed to read or parse checkpoint file for task ${taskId} at ${file}:`,
        err instanceof Error ? err.message : err
      );
      return null;
    }
  }

  /**
   * Scans checkpoint directory for all persisted task manifests
   */
  async listAllTasks(): Promise<TaskManifest[]> {
    if (!fs.existsSync(this.checkpointDirectory)) return [];
    try {
      const files = fs.readdirSync(this.checkpointDirectory);
      const tasks: TaskManifest[] = [];
      for (const file of files) {
        if (file.endsWith("-checkpoint.json")) {
          try {
            const content = fs.readFileSync(path.join(this.checkpointDirectory, file), "utf8");
            const parsed = JSON.parse(content) as TaskManifest;
            if (parsed && parsed.taskId) {
              tasks.push(parsed);
            }
          } catch (err: unknown) {
            console.warn(
              `[supervisor] Skipping corrupt checkpoint file ${file}:`,
              err instanceof Error ? err.message : err
            );
          }
        }
      }
      return tasks.sort(
        (a, b) =>
          new Date(b.updatedAt || b.startedAt).getTime() -
          new Date(a.updatedAt || a.startedAt).getTime()
      );
    } catch (err: unknown) {
      console.error(
        `[supervisor] Failed to list tasks from checkpoint directory ${this.checkpointDirectory}:`,
        err instanceof Error ? err.message : err
      );
      return [];
    }
  }

  async executeSingleMilestone(
    task: TaskManifest,
    milestoneIndex: number,
    options?: {
      gitSha?: string;
      diff?: string;
      testsPassed?: number;
      testsFailed?: number;
      testFile?: string;
    }
  ): Promise<TaskManifest> {
    task.currentMilestoneIndex = milestoneIndex;
    const m = task.milestones[milestoneIndex];
    const realSha = options?.gitSha || getRealGitSha();
    if (m) {
      m.status = (options?.testsFailed ?? 0) > 0 ? "failed" : "completed";
      m.completedAt = new Date().toISOString();
      m.commitSha = realSha;
      if (options?.diff) m.diffSummary = options.diff;
      if (options?.testsPassed !== undefined) m.testsPassed = options.testsPassed;
      if (options?.testsFailed !== undefined) m.testsFailed = options.testsFailed;
      if (options?.testFile !== undefined) m.testFile = options.testFile;
    }

    task.currentMilestoneIndex = milestoneIndex + 1;
    this.saveCheckpoint(task, realSha);
    return task;
  }

  /**
   * Executes task across milestones with self-healing crash recovery.
   * Resumes seamlessly from last valid checkpoint if a worker throws mid-milestone.
   */
  async executeTaskWithRecovery(
    task: TaskManifest,
    options?: StepExecutorOptions
  ): Promise<TaskManifest> {
    console.log(
      `[supervisor] executeTaskWithRecovery start taskId=${task.taskId} milestones=${task.milestones.length}`
    );
    console.log(`[task:${task.taskId}] phase=start milestones=${task.milestones.length}`);
    ensurePersistentAccounting(task);
    if (isTaskAutoResumeBlocked(task)) {
      console.log(
        `[task:${task.taskId}] phase=blocked reason=auto-resume hard-blocked by circuit breaker`
      );
      return task;
    }
    const isResumedRun =
      (Array.isArray(task.checkpoints) && task.checkpoints.length > 0) ||
      Object.values(task.milestone_attempts || {}).some((n) => n > 0);
    if (isResumedRun) {
      incrementTaskResumeCount(task);
      this.persistTaskManifest(task);
    }
    const isDirectMode = readExecutorMode(options?.env) === "direct";
    if (!isDirectMode && (!Array.isArray(task.milestones) || task.milestones.length === 0)) {
      const emptyMsg = "Task has no milestones to execute (milestones: []).";
      task.status = "failed";
      task.errorSummary = emptyMsg;
      task.parkedReason = emptyMsg;
      task.completedAt = new Date().toISOString();
      task.journal.push({
        timestamp: new Date().toISOString(),
        role: "supervisor",
        action: "Empty milestones guard",
        message: emptyMsg,
      });
      this.saveCheckpoint(task);
      console.log(`[task:${task.taskId}] phase=terminal status=failed reason=${emptyMsg}`);
      return task;
    }
    const executor = options?.stepExecutor;
    const hasPending = task.milestones
      .slice(task.currentMilestoneIndex)
      .some((m) => m.status !== "completed");
    if (!isDirectMode && !executor && hasPending) {
      throw new Error("No stepExecutor provided; refusing to fake completion.");
    }

    const explicitRepoRoot =
      options?.repoRoot ||
      (task as TaskManifest & { worktreePath?: string }).worktreePath ||
      process.env.WORKSPACE_DIR;
    const isTestEnv = Boolean(
      process.env.NODE_TEST_CONTEXT ||
      process.env.FAST_GRAPH_TEST === "1" ||
      process.env.FORCE_MOCK === "1"
    );
    let repoRoot = explicitRepoRoot || "";
    if (!repoRoot) {
      const fallbackCandidates = ["/workspace", process.cwd(), path.resolve(process.cwd(), "..")];
      repoRoot = fallbackCandidates[0];
      for (const d of fallbackCandidates) {
        if (fs.existsSync(path.join(d, ".git"))) {
          repoRoot = d;
          break;
        }
      }
    }
    let effectiveRepoRoot = repoRoot;

    let gitOps =
      options?.gitOps ||
      new WorkerGitOps({
        runId: task.taskId,
        repoDir: explicitRepoRoot || !isTestEnv ? effectiveRepoRoot : undefined,
      });

    const shouldRunGitOps =
      options?.gitOps !== undefined ||
      (!isTestEnv &&
        process.env.DISABLE_GITOPS !== "true" &&
        (task.enableGitOps === true ||
          (task.enableGitOps !== false &&
            Boolean(process.env.WORKSPACE_DIR || fs.existsSync("/workspace/.git"))))) ||
      (task.enableGitOps === true &&
        Boolean(explicitRepoRoot || !isTestEnv) &&
        fs.existsSync(path.join(repoRoot, ".git")));

    if (shouldRunGitOps && !task.gitOpsBranchCreated) {
      const branchToUse = task.branchName || `feat/task-${task.taskId.slice(0, 12)}`;
      console.log(`[task:${task.taskId}] phase=gitops branch=${branchToUse}`);
      try {
        if (options?.gitOps === undefined && fs.existsSync(path.join(repoRoot, ".git"))) {
          const wt = ensureIsolatedWorktree({
            baseRepoDir: repoRoot,
            taskId: task.taskId,
            branchName: branchToUse,
          });
          effectiveRepoRoot = wt.worktreePath;
          (task as TaskManifest & { worktreePath?: string }).worktreePath = wt.worktreePath;
          gitOps = new WorkerGitOps({
            runId: task.taskId,
            repoDir: effectiveRepoRoot,
          });
          task.gitOpsBranchCreated = true;
          task.journal.push({
            timestamp: new Date().toISOString(),
            role: "gitops",
            message: `${wt.reused ? "Reused" : "Created"} isolated worktree at \`${wt.worktreePath}\` on branch \`${branchToUse}\``,
          });
          console.log(
            `[supervisor] GitOps isolated worktree ready: ${wt.worktreePath} (${branchToUse})`
          );
        } else {
          await gitOps.createAndSwitchBranch(branchToUse);
          task.gitOpsBranchCreated = true;
          task.journal.push({
            timestamp: new Date().toISOString(),
            role: "gitops",
            message: `Created and switched to isolated task branch \`${branchToUse}\``,
          });
          console.log(`[supervisor] GitOps switched to branch ${branchToUse}`);
        }
      } catch (gErr: unknown) {
        const errMsg = gErr instanceof Error ? gErr.message : String(gErr);
        const isStaleBase = gErr instanceof StaleWorktreeBaseError;
        console.error(`[supervisor] GitOps bootstrap failed:`, errMsg);
        task.status = isStaleBase ? "blocked" : "failed";
        if (isStaleBase) {
          task.autoResumeBlocked = true;
        }
        task.errorSummary = errMsg;
        task.parkedReason = errMsg;
        task.completedAt = new Date().toISOString();
        task.journal.push({
          timestamp: new Date().toISOString(),
          role: "gitops",
          message: errMsg,
        });
        this.saveCheckpoint(task);
        console.log(`[task:${task.taskId}] phase=terminal status=${task.status} reason=${errMsg}`);
        return task;
      }
    }

    const controller = this.getAbortController(task.taskId) || new AbortController();
    this.setAbortController(task.taskId, controller);
    const signal = options?.signal || controller.signal;
    const isPaused = () => Boolean(task.status === "paused" || this.isPaused(task.taskId));
    const isAbortedOrCancelled = () =>
      Boolean(!isPaused() && (signal?.aborted || (task.status as TaskStatus) === "cancelled"));
    const jobChunkingEnabled = getHostSettings().jobChunkingEnabled;
    const chunkBudget = jobChunkingEnabled
      ? (options?.chunkBudget ??
        resolveThreadChunkBudget(task as Parameters<typeof resolveThreadChunkBudget>[0]))
      : undefined;
    const runStartTime = Date.now();
    let roundsUsed = 0;
    const jobRoundPromptTokens: number[] = Array.isArray(task.roundPromptTokens)
      ? task.roundPromptTokens.filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0)
      : [];
    let jobPromptTokens =
      typeof task.tokenEconomics?.promptTokens === "number" &&
      Number.isFinite(task.tokenEconomics.promptTokens) &&
      task.tokenEconomics.promptTokens > 0
        ? task.tokenEconomics.promptTokens
        : sumRoundPromptTokens(jobRoundPromptTokens);
    let jobOutputTokens =
      typeof task.tokenEconomics?.outputTokens === "number" &&
      Number.isFinite(task.tokenEconomics.outputTokens) &&
      task.tokenEconomics.outputTokens > 0
        ? task.tokenEconomics.outputTokens
        : 0;
    let jobRounds =
      typeof task.tokenEconomics?.rounds === "number" &&
      Number.isFinite(task.tokenEconomics.rounds) &&
      task.tokenEconomics.rounds > 0
        ? task.tokenEconomics.rounds
        : jobRoundPromptTokens.length;

    const persistLiveUsage = () => {
      const rollup = buildJobTokenRollup({
        rounds: jobRounds,
        promptTokens: jobPromptTokens,
        outputTokens: jobOutputTokens,
        compactions: task.tokenEconomics?.compactions ?? 0,
      });
      task.tokenEconomics = rollup;
      task.roundPromptTokens = [...jobRoundPromptTokens];
      try {
        this.persistTaskManifest(task);
      } catch (mErr: unknown) {
        console.warn(
          `[supervisor] Could not persist live token usage on manifest ${task.taskId}:`,
          mErr instanceof Error ? mErr.message : mErr
        );
      }
      const activeThreadId = task.threadId;
      if (activeThreadId) {
        touchActiveTurn(activeThreadId);
        try {
          const store = new ThreadStore();
          store.upsertTaskProgress(activeThreadId, task.taskId, {
            roundPromptTokens: [...jobRoundPromptTokens],
            outputTokens: rollup.outputTokens,
            tokenEconomics: rollup,
          });
        } catch (uErr: unknown) {
          console.warn(
            `[supervisor] Could not persist live token usage to thread ${activeThreadId}:`,
            uErr instanceof Error ? uErr.message : uErr
          );
        }
      }
    };

    const directChangedFiles: string[] = [];
    let directCommitSha: string | undefined;
    let directNoChangeReason: string | undefined;
    let directVerifierGatePassed = false;
    let directVerifierSummary = "";
    // Base git ref for this run, used by the finish-verification gate to treat
    // claimed artifacts whose change is a deletion as satisfied by absence.
    let directBaseShaRef: string | undefined;

    try {
      if (isDirectMode) {
        if (isPaused()) {
          task.status = "paused";
          this.saveCheckpoint(task);
          return task;
        }
        if (isAbortedOrCancelled()) {
          task.status = "cancelled";
          this.saveCheckpoint(task);
          return task;
        }

        const directBaseSha = options?.agentOptions?.baseSha ?? getGitHeadSha(effectiveRepoRoot);
        directBaseShaRef = directBaseSha;

        const route = dispatchTaskExecutor(task, {
          cwd: effectiveRepoRoot,
          signal,
          modelClient: options?.agentModelClient,
          verifier: options?.agentVerifier,
          agentOptions: {
            ...(options?.agentOptions || {}),
            ...(directBaseSha ? { baseSha: directBaseSha } : {}),
          },
          threadsDirectory: options?.threadsDirectory || this.customThreadsDirectory,
          env: options?.env,
          onUsage: (usage) => {
            const p =
              typeof usage.promptTokens === "number" &&
              Number.isFinite(usage.promptTokens) &&
              usage.promptTokens > 0
                ? usage.promptTokens
                : 0;
            const o =
              typeof usage.outputTokens === "number" &&
              Number.isFinite(usage.outputTokens) &&
              usage.outputTokens > 0
                ? usage.outputTokens
                : 0;
            if (p <= 0 && o <= 0) return;
            jobRounds += 1;
            if (p > 0) jobRoundPromptTokens.push(p);
            jobPromptTokens += p;
            jobOutputTokens += o;
            persistLiveUsage();
          },
          onPersist: () => {
            try {
              this.saveCheckpoint(task);
            } catch {
              // Best-effort checkpoint during direct agent loop progress
            }
          },
        });

        const directResult = await route.runDirect!();

        if (isPaused()) {
          task.status = "paused";
          this.saveCheckpoint(task);
          return task;
        }
        if (isAbortedOrCancelled()) {
          task.status = "cancelled";
          this.saveCheckpoint(task);
          return task;
        }

        if (directResult.status !== "finished") {
          const failReason =
            directResult.reason ||
            `Direct agent loop ended with status "${directResult.status}" after ${directResult.turns} turns.`;
          task.status = directResult.status === "blocked" ? "blocked" : "failed";
          task.errorSummary = failReason;
          task.parkedReason = failReason;
          task.completedAt = new Date().toISOString();
          for (const m of task.milestones) {
            if (m.status !== "completed") {
              m.status = "failed";
              m.lastError = failReason;
            }
          }
          task.journal.push({
            timestamp: task.completedAt,
            role: "supervisor",
            action: `direct:${directResult.status}`,
            message: failReason,
          });
          this.saveCheckpoint(task);
          console.log(
            `[task:${task.taskId}] phase=terminal status=${task.status} reason=${failReason}`
          );
          return task;
        }

        directNoChangeReason = directResult.noChangesNeeded
          ? directResult.finalMessage?.trim() || "No file changes required."
          : undefined;
        directChangedFiles.push(...directResult.changedFiles);
        directVerifierGatePassed = Boolean(directResult.verifierTestGatePassed);
        directVerifierSummary = directResult.verifierSummary || "";

        const directTruth = evaluateCompletionTruth({
          changedFiles: directChangedFiles,
          promptTokens: Math.max(jobPromptTokens, directResult.usage.promptTokens),
          outputTokens: Math.max(jobOutputTokens, directResult.usage.completionTokens),
          noChangeReason: directNoChangeReason,
        });
        if (!directTruth.ok) {
          const guardReason = directTruth.reason || ZERO_EVIDENCE_COMPLETION_REASON;
          task.status = "failed";
          task.errorSummary = guardReason;
          task.parkedReason = guardReason;
          task.completedAt = new Date().toISOString();
          for (const m of task.milestones) {
            if (m.status !== "completed") {
              m.status = "failed";
              m.lastError = guardReason;
            }
          }
          task.journal.push({
            timestamp: task.completedAt,
            role: "supervisor",
            action: "Completion-truth guard",
            message: guardReason,
          });
          this.saveCheckpoint(task);
          console.log(`[task:${task.taskId}] phase=terminal status=failed reason=${guardReason}`);
          return task;
        }

        // Single end-of-task commit performed by supervisor after direct loop finishes.
        if (shouldRunGitOps && gitOps && directChangedFiles.length > 0) {
          const commitMsg = `feat: complete task ${task.taskId} - ${(task.goal || "agent task").slice(0, 50)}`;
          let commitErrorDetail: string | undefined;
          let commitEventMarkdown: string | undefined;

          try {
            const commitRes = await gitOps.stageAndCommit(directChangedFiles, commitMsg);
            const resolvedSha =
              typeof commitRes?.commitSha === "string" ? commitRes.commitSha.trim() : "";
            if (resolvedSha && resolvedSha !== "HEAD") {
              directCommitSha = resolvedSha;
              commitEventMarkdown = commitRes.eventMarkdown;
            } else {
              commitErrorDetail =
                commitRes?.eventMarkdown?.trim() || "stageAndCommit returned no commit SHA";
            }
          } catch (commitErr: unknown) {
            commitErrorDetail = commitErr instanceof Error ? commitErr.message : String(commitErr);
          }

          if (!directCommitSha) {
            const currentHeadSha = getGitHeadSha(effectiveRepoRoot);
            if (currentHeadSha && directBaseSha && currentHeadSha !== directBaseSha) {
              directCommitSha = currentHeadSha;
              commitEventMarkdown = `Captured commit \`${currentHeadSha.slice(0, 7)}\` (HEAD advanced past base \`${directBaseSha.slice(0, 7)}\`)`;
            }
          }

          if (!directCommitSha) {
            const parkReason = `End-of-task git commit failed for ${directChangedFiles.length} changed file(s): ${commitErrorDetail || "no commit SHA produced"}`;
            task.status = "parked";
            task.errorSummary = parkReason;
            task.parkedReason = parkReason;
            task.completedAt = new Date().toISOString();
            for (const m of task.milestones) {
              if (m.status !== "completed") {
                m.status = "failed";
                m.lastError = parkReason;
              }
            }
            task.journal.push({
              timestamp: task.completedAt,
              role: "gitops",
              action: "commit-failed",
              message: parkReason,
              data: { files: directChangedFiles, error: commitErrorDetail },
            });
            this.saveCheckpoint(task);
            console.log(`[task:${task.taskId}] phase=terminal status=parked reason=${parkReason}`);
            return task;
          }

          task.journal.push({
            timestamp: new Date().toISOString(),
            role: "gitops",
            action: "commit",
            message: commitEventMarkdown || `Committed \`${directCommitSha.slice(0, 7)}\``,
            data: { commitSha: directCommitSha, files: directChangedFiles },
          });
        }

        const completedIso = new Date().toISOString();
        for (const m of task.milestones) {
          m.status = "completed";
          m.completedAt = completedIso;
          if (directChangedFiles.length > 0) {
            m.modifiedFiles = [...directChangedFiles];
          }
          if (directCommitSha) {
            m.commitSha = directCommitSha;
          }
          if (directNoChangeReason) {
            m.noChangeReason = directNoChangeReason;
          }
        }
        task.currentMilestoneIndex = task.milestones.length;
        this.saveCheckpoint(task, directCommitSha);
      }

      while (task.currentMilestoneIndex < task.milestones.length) {
        if (isPaused()) {
          task.status = "paused";
          console.log(
            `[supervisor] Task ${task.taskId} paused. Halting milestone loop at boundary.`
          );
          break;
        }
        if (isAbortedOrCancelled()) {
          task.status = "cancelled";
          console.log(
            `[supervisor] Task ${task.taskId} aborted/cancelled. Halting milestone loop at boundary.`
          );
          break;
        }
        const mIdx = task.currentMilestoneIndex;
        const milestone = task.milestones[mIdx];
        ensurePersistentAccounting(task);
        let crashCountInRun = 0;
        const handoffPath = path.join(this.checkpointDirectory, `${task.taskId}.handoff.json`);
        const priorHandoff = readMilestoneHandoff(handoffPath);
        if (priorHandoff) {
          if (priorHandoff.chunkComplete) {
            const taskChunkExt = task as TaskManifest & { chunkResumeCount?: number };
            const currentResumes = taskChunkExt.chunkResumeCount ?? 0;
            const decision = resolveSupervisorChunkResume(currentResumes);
            if (decision.action === "needs-attention") {
              task.status = "parked";
              task.parkedReason =
                "needs-attention: exceeded max auto-resumes for chunk-complete job";
              this.saveCheckpoint(task);
              break;
            }
            taskChunkExt.chunkResumeCount = decision.nextResumeCount;
          }
          task.journal.push({
            timestamp: new Date().toISOString(),
            role: "supervisor",
            message: `Resumed with handoff from ${priorHandoff.nextMilestone || priorHandoff.jobId}`,
          });
        }
        let milestoneCompleted = false;

        while (!milestoneCompleted) {
          if (isPaused()) {
            task.status = "paused";
            break;
          }
          if (isAbortedOrCancelled()) {
            task.status = "cancelled";
            break;
          }
          const preCheck = evaluateCircuitBreaker(task, milestone.id, { checkAttemptCap: true });
          if (preCheck.tripped) {
            this.transitionTaskAndThreadToBlocked({
              task,
              milestone,
              trigger: preCheck.trigger || "max_milestone_attempts",
              reason:
                preCheck.reason ||
                `Circuit breaker tripped on milestone ${milestone.id} before attempt.`,
              verdict: milestone.lastVerdict,
              repoRoot: effectiveRepoRoot,
              threadsDirectory: options?.threadsDirectory,
            });
            return task;
          }
          const attempt = incrementMilestoneAttempt(task, milestone.id);
          try {
            if (executor) {
              console.log(`[supervisor] executing milestone ${milestone.id} attempt ${attempt}`);
              console.log(
                `[task:${task.taskId}] phase=step milestone=${milestone.id} attempt=${attempt}`
              );
              const taskThreadId = (task as TaskManifest & { threadId?: string }).threadId;
              if (taskThreadId) {
                touchActiveTurn(taskThreadId);
              }
              const stepStartIso = new Date().toISOString();
              if (milestone.status === "pending") {
                milestone.status = "in_progress";
                milestone.startedAt = milestone.startedAt || stepStartIso;
              }
              task.builderActivity = recordBuilderActivity({
                taskId: task.taskId,
                threadId: taskThreadId,
                milestoneId: milestone.id,
                phase: "editing",
                activity: `Working on milestone ${milestone.id}: ${milestone.title}`,
                bankedCommitCount: milestone.bankedCommits?.length ?? 0,
                lastBankedAt: milestone.lastBankedAt,
              });
              task.updatedAt = stepStartIso;
              this.saveCheckpoint(task);
              const hasExplicitOrIsolatedRepo = Boolean(
                explicitRepoRoot || task.gitOpsBranchCreated
              );
              const effectiveBankIntervalMs = options?.bankIntervalMs ?? BUILDER_BANK_INTERVAL_MS;
              const bankWatchdog = new BankOrReportWatchdog({
                milestoneId: milestone.id,
                intervalMs: effectiveBankIntervalMs,
              });

              const persistBankRecord = (info: {
                milestoneId: string;
                files: string[];
                commitSha: string;
                message: string;
                fileStats?: BankCommitFileStat[];
              }) => {
                const nowIso = new Date().toISOString();
                const resolvedStats =
                  Array.isArray(info.fileStats) && info.fileStats.length > 0
                    ? info.fileStats
                    : readCommitFileStats(effectiveRepoRoot, info.commitSha, info.files);
                const hasStats = resolvedStats.length > 0;
                bankWatchdog.recordBank({
                  sha: info.commitSha,
                  files: info.files,
                  message: info.message,
                  timestamp: nowIso,
                  ...(hasStats ? { fileStats: resolvedStats } : {}),
                });
                if (milestone.status === "pending") {
                  milestone.status = "in_progress";
                  milestone.startedAt = milestone.startedAt || nowIso;
                }
                milestone.bankedCommits = milestone.bankedCommits || [];
                if (!milestone.bankedCommits.some((c) => c.sha === info.commitSha)) {
                  incrementMilestoneBankCommit(task, milestone.id);
                  milestone.bankedCommits.push({
                    sha: info.commitSha,
                    files: info.files,
                    message: info.message,
                    timestamp: nowIso,
                    ...(hasStats ? { fileStats: resolvedStats } : {}),
                  });
                }
                milestone.commitSha = info.commitSha;
                milestone.lastBankedAt = nowIso;
                if (info.files.length > 0) {
                  const filesForManifest = options?.gitOps
                    ? info.files.filter((f) => fs.existsSync(path.resolve(effectiveRepoRoot, f)))
                    : info.files;
                  if (filesForManifest.length > 0) {
                    const merged = new Set([
                      ...(milestone.modifiedFiles || []),
                      ...filesForManifest,
                    ]);
                    milestone.modifiedFiles = Array.from(merged);
                  }
                }
                task.journal.push({
                  timestamp: nowIso,
                  role: "builder",
                  action: "bank",
                  message: `Banked commit ${info.commitSha.slice(0, 7)} for ${milestone.id}: ${info.files.join(", ") || "worktree"} — ${info.message}`,
                  data: {
                    milestoneId: milestone.id,
                    commitSha: info.commitSha,
                    files: info.files,
                    ...(hasStats ? { fileStats: resolvedStats } : {}),
                  },
                });
                const hb = recordBuilderActivity({
                  taskId: task.taskId,
                  threadId: taskThreadId,
                  milestoneId: milestone.id,
                  phase: "banking",
                  activity: `Banked ${info.files.join(", ") || "changes"} (${info.commitSha.slice(0, 7)})`,
                  targetFile: info.files[0],
                  tool: "git_commit",
                  bankedCommitCount: milestone.bankedCommits.length,
                  lastBankedAt: nowIso,
                });
                task.builderActivity = hb;
                if (taskThreadId) {
                  touchActiveTurn(taskThreadId);
                  if (hasStats) {
                    const textDiffs: TurnFileDiff[] = resolvedStats
                      .filter((s) => !s.binary)
                      .map((s) => ({
                        path: s.path,
                        diff: s.diff || "",
                        addedLines: s.addedLines,
                        removedLines: s.removedLines,
                      }));
                    if (textDiffs.length > 0) {
                      try {
                        const store = new ThreadStore();
                        store.upsertTaskProgress(taskThreadId, task.taskId, {
                          diffs: textDiffs,
                        });
                      } catch (dErr: unknown) {
                        console.warn(
                          `[supervisor] Could not persist banked diffs to thread ${taskThreadId}:`,
                          dErr instanceof Error ? dErr.message : dErr
                        );
                      }
                    }
                  }
                }
                this.saveCheckpoint(task, info.commitSha);
              };

              const persistBlockerRecord = (info: { milestoneId: string; reason: string }) => {
                const nowIso = new Date().toISOString();
                bankWatchdog.recordBlocker(info.reason);
                milestone.blockers = milestone.blockers || [];
                milestone.blockers.push({ timestamp: nowIso, reason: info.reason });
                task.journal.push({
                  timestamp: nowIso,
                  role: "builder",
                  action: "blocker",
                  message: `Blocker in ${milestone.id}: ${info.reason}`,
                  data: { milestoneId: milestone.id, reason: info.reason },
                });
                const hb = recordBuilderActivity({
                  taskId: task.taskId,
                  threadId: taskThreadId,
                  milestoneId: milestone.id,
                  phase: "blocked",
                  activity: `Blocker: ${info.reason.slice(0, 180)}`,
                });
                task.builderActivity = hb;
                if (taskThreadId) {
                  touchActiveTurn(taskThreadId);
                }
                this.saveCheckpoint(task);
              };

              let stepUsageObserved = false;
              let stepPromptObserved = 0;
              let stepOutputObserved = 0;
              let verdictRecordedDuringStep = false;

              const execCtx: StepExecutorContext = {
                ...(hasExplicitOrIsolatedRepo || !isTestEnv ? { repoRoot: effectiveRepoRoot } : {}),
                bankIntervalMs: effectiveBankIntervalMs,
                recordBank: persistBankRecord,
                recordBlocker: persistBlockerRecord,
                consumeMilestoneAttempt: (mId) => {
                  const currentCheck = evaluateCircuitBreaker(task, mId, { checkAttemptCap: true });
                  if (currentCheck.tripped) {
                    return {
                      allowed: false,
                      cumulativeAttempts: currentCheck.cumulativeAttempts,
                      trigger: currentCheck.trigger,
                      reason: currentCheck.reason,
                    };
                  }
                  const nextAttempts = incrementMilestoneAttempt(task, mId);
                  this.persistTaskManifest(task);
                  return { allowed: true, cumulativeAttempts: nextAttempts };
                },
                recordFailureVerdict: ({ milestoneId: mId, verdict }) => {
                  verdictRecordedDuringStep = true;
                  milestone.lastVerdict = verdict;
                  recordMilestoneFailureSignature(task, mId, verdict.failure_signature);
                  this.saveCheckpoint(task);
                  const breakerCheck = evaluateCircuitBreaker(task, mId, {
                    checkAttemptCap: false,
                  });
                  return {
                    tripped: breakerCheck.tripped,
                    trigger: breakerCheck.trigger,
                    reason: breakerCheck.reason,
                  };
                },
                canBankCommit: (mId) => {
                  const bankCommits = getMilestoneBankCommits(task, mId);
                  if (bankCommits >= MAX_MILESTONE_BANK_COMMITS) {
                    return {
                      allowed: false,
                      bankCommits,
                      trigger: "max_bank_commits",
                      reason: `Circuit breaker tripped on ${mId}: cumulative bank commits (${bankCommits}) reached cap (${MAX_MILESTONE_BANK_COMMITS}).`,
                    };
                  }
                  return { allowed: true, bankCommits };
                },
                getRewrittenFiles: (mId) => getMilestoneRewrittenFiles(task, mId),
                onFileRewritten: (mId, file) => {
                  recordMilestoneRewrittenFile(task, mId, file);
                  this.persistTaskManifest(task);
                },
                onUsage: (usage) => {
                  const p =
                    typeof usage.promptTokens === "number" &&
                    Number.isFinite(usage.promptTokens) &&
                    usage.promptTokens > 0
                      ? usage.promptTokens
                      : 0;
                  const o =
                    typeof usage.outputTokens === "number" &&
                    Number.isFinite(usage.outputTokens) &&
                    usage.outputTokens > 0
                      ? usage.outputTokens
                      : 0;
                  if (p <= 0 && o <= 0) return;
                  stepUsageObserved = true;
                  stepPromptObserved += p;
                  stepOutputObserved += o;
                  jobRounds += 1;
                  if (p > 0) jobRoundPromptTokens.push(p);
                  jobPromptTokens += p;
                  jobOutputTokens += o;
                  milestone.tokenThroughput = {
                    promptTokens: (milestone.tokenThroughput?.promptTokens || 0) + p,
                    completionTokens: (milestone.tokenThroughput?.completionTokens || 0) + o,
                  };
                  persistLiveUsage();
                },
                recordActivity: (act) => {
                  const hb = recordBuilderActivity({
                    taskId: task.taskId,
                    threadId: taskThreadId,
                    milestoneId: act.milestoneId,
                    phase: act.phase,
                    activity: act.activity,
                    targetFile: act.targetFile,
                    tool: act.tool,
                    bankedCommitCount: milestone.bankedCommits?.length ?? 0,
                    lastBankedAt: milestone.lastBankedAt,
                  });
                  task.builderActivity = hb;
                  task.updatedAt = hb.lastActivityAt;
                  if (taskThreadId) {
                    touchActiveTurn(taskThreadId);
                  }
                },
                getSteeringDirectives: () => bankWatchdog.consumeSteeringDirectives(),
              };

              const pollCadenceMs = Math.max(
                15,
                Math.min(Math.floor(effectiveBankIntervalMs / 2), 30_000)
              );
              const watchdogTimer = setInterval(() => {
                const uncommittedFiles = listUncommittedWorktreeFiles(effectiveRepoRoot);
                const check = bankWatchdog.check(Date.now(), uncommittedFiles);
                if (check.lapsed && check.steeringMessage) {
                  const nowIso = new Date().toISOString();
                  task.journal.push({
                    timestamp: nowIso,
                    role: "supervisor",
                    action: "no-bank",
                    message: check.steeringMessage,
                    data: {
                      milestoneId: milestone.id,
                      elapsedMs: check.elapsedMs,
                      intervalMs: check.intervalMs,
                      noBankCount: check.noBankCount,
                      uncommittedFiles,
                      steeringMessage: check.steeringMessage,
                    },
                  });
                  try {
                    this.saveCheckpoint(task);
                  } catch {
                    // Best-effort checkpoint during watchdog tick
                  }
                }
              }, pollCadenceMs);
              if (typeof watchdogTimer.unref === "function") {
                watchdogTimer.unref();
              }

              let res: StepExecutorResult;
              try {
                res = await executor(milestone, attempt, execCtx);
              } finally {
                clearInterval(watchdogTimer);
              }
              if (!stepUsageObserved) {
                const stepRoundsArr = Array.isArray(res.roundPromptTokens)
                  ? res.roundPromptTokens.filter(
                      (n) => typeof n === "number" && Number.isFinite(n) && n > 0
                    )
                  : [];
                const stepPrompt =
                  typeof res.promptTokens === "number" &&
                  Number.isFinite(res.promptTokens) &&
                  res.promptTokens > 0
                    ? res.promptTokens
                    : sumRoundPromptTokens(stepRoundsArr);
                const stepOutput =
                  typeof res.outputTokens === "number" &&
                  Number.isFinite(res.outputTokens) &&
                  res.outputTokens > 0
                    ? res.outputTokens
                    : 0;
                const stepRoundsCount =
                  typeof res.rounds === "number" && Number.isFinite(res.rounds) && res.rounds > 0
                    ? res.rounds
                    : stepRoundsArr.length > 0
                      ? stepRoundsArr.length
                      : stepPrompt > 0 || stepOutput > 0
                        ? 1
                        : 0;
                if (stepRoundsCount > 0 || stepPrompt > 0 || stepOutput > 0) {
                  stepPromptObserved += stepPrompt;
                  stepOutputObserved += stepOutput;
                  if (stepRoundsArr.length > 0) {
                    jobRoundPromptTokens.push(...stepRoundsArr);
                  } else if (stepPrompt > 0) {
                    jobRoundPromptTokens.push(stepPrompt);
                  }
                  jobPromptTokens += stepPrompt;
                  jobOutputTokens += stepOutput;
                  jobRounds += stepRoundsCount;
                  milestone.tokenThroughput = {
                    promptTokens: (milestone.tokenThroughput?.promptTokens || 0) + stepPrompt,
                    completionTokens:
                      (milestone.tokenThroughput?.completionTokens || 0) + stepOutput,
                  };
                  persistLiveUsage();
                }
              }
              if (isPaused()) {
                task.status = "paused";
                console.log(
                  `[supervisor] Task ${task.taskId} paused during/after milestone ${milestone.id}. Halting.`
                );
                break;
              }
              if (isAbortedOrCancelled()) {
                task.status = "cancelled";
                console.log(
                  `[supervisor] Task ${task.taskId} aborted during milestone ${milestone.id}. Halting.`
                );
                break;
              }
              console.log(
                `[supervisor] milestone ${milestone.id} attempt ${attempt} returned: ${JSON.stringify(res).slice(0, 200)}`
              );
              if (res.status === "completed") {
                const stepTruth = evaluateCompletionTruth({
                  changedFiles: [
                    ...(Array.isArray(res.modifiedFiles) ? res.modifiedFiles : []),
                    ...(Array.isArray(milestone.modifiedFiles) ? milestone.modifiedFiles : []),
                  ],
                  targetFile: res.targetFile,
                  diff: res.diff,
                  bankedCommitCount: milestone.bankedCommits?.length ?? 0,
                  promptTokens: Math.max(
                    stepPromptObserved,
                    milestone.tokenThroughput?.promptTokens ?? 0
                  ),
                  outputTokens: Math.max(
                    stepOutputObserved,
                    milestone.tokenThroughput?.completionTokens ?? 0
                  ),
                  noChangeReason: res.noChangeReason ?? milestone.noChangeReason,
                });
                if (!stepTruth.ok) {
                  const guardReason = stepTruth.reason || ZERO_EVIDENCE_COMPLETION_REASON;
                  milestone.status = "failed";
                  milestone.lastError = guardReason;
                  task.status = "failed";
                  task.errorSummary = guardReason;
                  task.parkedReason = guardReason;
                  task.completedAt = new Date().toISOString();
                  task.journal.push({
                    timestamp: task.completedAt,
                    role: "supervisor",
                    action: "Completion-truth guard",
                    message: guardReason,
                    data: { milestoneId: milestone.id },
                  });
                  this.saveCheckpoint(task);
                  console.log(
                    `[task:${task.taskId}] phase=terminal status=failed reason=${guardReason}`
                  );
                  return task;
                }

                milestone.status = "completed";
                if (res.gitSha) milestone.commitSha = res.gitSha;
                if (res.diff) milestone.diffSummary = res.diff;
                if (res.modifiedFiles) milestone.modifiedFiles = res.modifiedFiles;
                if (res.noChangeReason) milestone.noChangeReason = res.noChangeReason;
                if (res.builderIterations !== undefined)
                  milestone.builderIterations = res.builderIterations;
                if (res.criticRounds !== undefined) milestone.criticRounds = res.criticRounds;
                if (res.builderModel) milestone.builderModel = res.builderModel;
                milestone.completedAt = new Date().toISOString();
                milestoneCompleted = true;

                if (shouldRunGitOps && gitOps && res.targetFile) {
                  try {
                    const commitMsg = `feat: complete milestone ${milestone.id} - ${milestone.title.slice(0, 50)}`;
                    const filesToStage =
                      Array.isArray(res.modifiedFiles) && res.modifiedFiles.length > 0
                        ? res.modifiedFiles
                        : [res.targetFile];
                    const commitRes = await gitOps.stageAndCommit(filesToStage, commitMsg);
                    if (commitRes.commitSha) {
                      milestone.commitSha = commitRes.commitSha;
                      if (!milestone.bankedCommits?.some((c) => c.sha === commitRes.commitSha)) {
                        persistBankRecord({
                          milestoneId: milestone.id,
                          files: filesToStage,
                          commitSha: commitRes.commitSha,
                          message: commitMsg,
                        });
                      }
                    }
                  } catch (cErr: unknown) {
                    console.warn(
                      `[supervisor] GitOps milestone commit warning:`,
                      cErr instanceof Error ? cErr.message : cErr
                    );
                  }
                }

                if (res.thinking) {
                  milestone.builderThinking = res.thinking;
                  task.builderThinking = res.thinking;
                  task.journal.push({
                    timestamp: new Date().toISOString(),
                    role: "builder",
                    message: `Builder reasoning: ${res.thinking}`,
                  });
                }

                task.journal.push({
                  timestamp: new Date().toISOString(),
                  role: "builder",
                  message: `Generated deliverable ${res.targetFile || milestone.title} (${res.deliverableContent?.length || 0} bytes).`,
                });
              } else {
                // Step returned status === "failed": record diagnostics (if not already recorded) and evaluate circuit breaker
                if (res.diagnostics) {
                  milestone.lastVerdict = res.diagnostics;
                  if (!verdictRecordedDuringStep) {
                    recordMilestoneFailureSignature(
                      task,
                      milestone.id,
                      res.diagnostics.failure_signature
                    );
                  }
                }
                this.saveCheckpoint(task);
                const postStepCheck = evaluateCircuitBreaker(task, milestone.id, {
                  checkAttemptCap: true,
                });
                if (res.circuitBreakerTripped || postStepCheck.tripped) {
                  const trigger =
                    res.circuitBreakerTrigger || postStepCheck.trigger || "max_milestone_attempts";
                  const reason =
                    postStepCheck.reason ||
                    res.reason ||
                    `Circuit breaker tripped on milestone ${milestone.id}.`;
                  this.transitionTaskAndThreadToBlocked({
                    task,
                    milestone,
                    trigger,
                    reason,
                    verdict: res.diagnostics || milestone.lastVerdict,
                    repoRoot: effectiveRepoRoot,
                    threadsDirectory: options?.threadsDirectory,
                  });
                  return task;
                }
              }
            } else {
              throw new Error("No stepExecutor provided; refusing to fake completion.");
            }
          } catch (err: unknown) {
            crashCountInRun++;
            const errName = err instanceof Error ? err.name : undefined;
            const errMsg = err instanceof Error ? err.message : String(err);
            const errStack = err instanceof Error ? err.stack : undefined;
            if (isPaused() || isAbortedOrCancelled() || errName === "AbortError") {
              if (isPaused()) {
                task.status = "paused";
                console.log(
                  `[supervisor] Task ${task.taskId} caught pause during milestone ${milestone.id}. Halting.`
                );
              } else {
                task.status = "cancelled";
                console.log(
                  `[supervisor] Task ${task.taskId} caught abort during milestone ${milestone.id}. Halting.`
                );
              }
              break;
            }
            console.error(
              `[supervisor] stepExecutor threw for milestone ${milestone.id}:`,
              errStack || err
            );
            if (
              errMsg &&
              (/no stepExecutor provided/i.test(errMsg) ||
                /requires a modelTurn hook/i.test(errMsg))
            ) {
              throw err;
            }
            // Worker crashed mid-milestone: record crash in journal and resume from checkpoint
            task.journal.push({
              timestamp: new Date().toISOString(),
              role: "supervisor",
              message: `Worker crash detected in milestone ${milestone.id} (attempt ${attempt}): ${errMsg}. Resuming from checkpoint...`,
            });

            // Reload state from checkpoint or re-arm milestone.
            // Preserve "in_progress" whenever banked commits or modified files have already landed.
            const hasLandedWork =
              (milestone.bankedCommits?.length ?? 0) > 0 ||
              (milestone.modifiedFiles?.length ?? 0) > 0;
            milestone.status = hasLandedWork ? "in_progress" : "pending";
            if (attempt >= 2) {
              // Self-healing retry with fresh checkpoint reload (NEVER reset persistent accounting!)
              const savedAttempts = { ...(task.milestone_attempts || {}) };
              const savedBanks = { ...(task.milestone_bank_commits || {}) };
              const savedResumes = task.task_resume_count ?? 0;
              const savedSigs = { ...(task.milestone_failure_signatures || {}) };
              const savedRewrites = { ...(task.milestone_rewritten_files || {}) };
              const reloaded = await this.resumeTaskFromCheckpoint(task.taskId);
              if (reloaded) {
                const currentJournal = task.journal;
                task = reloaded;
                task.journal = currentJournal;
                task.milestone_attempts = savedAttempts;
                task.milestone_bank_commits = savedBanks;
                task.task_resume_count = savedResumes;
                task.milestone_failure_signatures = savedSigs;
                task.milestone_rewritten_files = savedRewrites;
                if (jobRounds > 0 || jobPromptTokens > 0 || jobOutputTokens > 0) {
                  task.tokenEconomics = buildJobTokenRollup({
                    rounds: jobRounds,
                    promptTokens: jobPromptTokens,
                    outputTokens: jobOutputTokens,
                    compactions: task.tokenEconomics?.compactions ?? 0,
                  });
                  task.roundPromptTokens = [...jobRoundPromptTokens];
                }
              }
            }
            this.saveCheckpoint(task);
            const crashBreaker = evaluateCircuitBreaker(task, milestone.id, {
              checkAttemptCap: true,
            });
            if (crashBreaker.tripped) {
              this.transitionTaskAndThreadToBlocked({
                task,
                milestone,
                trigger: crashBreaker.trigger || "max_milestone_attempts",
                reason:
                  crashBreaker.reason ||
                  `Circuit breaker tripped on milestone ${milestone.id} after ${getMilestoneAttempts(task, milestone.id)} attempts.`,
                verdict: milestone.lastVerdict,
                repoRoot: effectiveRepoRoot,
                threadsDirectory: options?.threadsDirectory,
              });
              return task;
            }
            if (crashCountInRun >= 3) {
              break;
            }
          }
        }

        if (isPaused()) {
          task.status = "paused";
          console.log(`[supervisor] Task ${task.taskId} paused. Halting milestone loop.`);
          break;
        }

        if (isAbortedOrCancelled()) {
          task.status = "cancelled";
          console.log(
            `[supervisor] Task ${task.taskId} aborted/cancelled. Halting milestone loop.`
          );
          break;
        }

        if (milestoneCompleted) {
          roundsUsed += 1;
          writeMilestoneHandoff(handoffPath, {
            jobId: task.taskId,
            completedMilestones: task.milestones.slice(0, mIdx + 1).map((m) => m.id),
            nextMilestone: task.milestones[mIdx + 1]?.id ?? null,
            summary: milestone.title,
            updatedAt: milestone.completedAt || new Date().toISOString(),
          });
          task.currentMilestoneIndex = mIdx + 1;
          this.saveCheckpoint(task, milestone.commitSha);

          if (chunkBudget && task.currentMilestoneIndex < task.milestones.length) {
            const runlogPath = path.join(this.checkpointDirectory, `${task.taskId}-runlog.md`);
            const nextMilestone = task.milestones[task.currentMilestoneIndex];
            const chunkResult = await handleLiveTurnChunkBudget({
              roundsUsed,
              elapsedMs: Date.now() - runStartTime,
              budget: chunkBudget,
              jobId: task.taskId,
              workspaceRoot: effectiveRepoRoot,
              handoffPath,
              runlogPath,
              currentState: `Completed milestone ${milestone.id} (${milestone.title})`,
              nextStep: nextMilestone
                ? `Execute milestone ${nextMilestone.id}: ${nextMilestone.title}`
                : "Finish verification",
              openQuestions: [],
            });

            if (chunkResult.exceeded) {
              task.status = "paused";
              task.parkedReason = chunkResult.marker;
              task.journal.push({
                timestamp: new Date().toISOString(),
                role: "supervisor",
                action: "chunk-complete",
                message: `Paused at chunk boundary (${chunkResult.reason}) after ${roundsUsed} rounds. Banked handoff at ${handoffPath}.`,
              });
              this.saveCheckpoint(task, milestone.commitSha);
              console.log(
                `[task:${task.taskId}] phase=chunk-complete reason=${chunkResult.reason} rounds=${roundsUsed}`
              );

              const activeThreadId = (task as TaskManifest & { threadId?: string }).threadId;
              if (activeThreadId) {
                const port = process.env.PORT || "3000";
                try {
                  await fetch(`http://127.0.0.1:${port}/api/threads/${activeThreadId}`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ action: "resume" }),
                  });
                } catch (resumeErr: unknown) {
                  console.warn(
                    `[supervisor] Chunk auto-resume dispatch failed:`,
                    resumeErr instanceof Error ? resumeErr.message : resumeErr
                  );
                }
              }
              return task;
            }
          }
        } else {
          // Failed after retries: park task and flag ambiguity
          milestone.status = "failed";
          if (task.milestones[mIdx]) {
            task.milestones[mIdx].status = "failed";
          }
          task.status = "parked";
          task.parkedReason = `Milestone ${milestone.id} failed after 3 recovery attempts`;
          task.ambiguityFlags.push({
            id: `amb-${Date.now()}`,
            milestoneId: milestone.id,
            question: `Milestone ${milestone.title} encountered repeated unrecoverable failures.`,
            judgmentCall: "Parked task to preserve git integrity and avoid infinite loop.",
            reasoning: "Autonomy policy: Never spin forever on failing steps without human review.",
            revertAction: { type: "re_plan", target: milestone.id },
            reviewed: false,
          });
          this.saveCheckpoint(task);
          return task;
        }
      }

      if (isPaused()) {
        task.status = "paused";
        this.saveCheckpoint(task);
        return task;
      }

      if (isAbortedOrCancelled()) {
        task.status = "cancelled";
        this.saveCheckpoint(task);
        return task;
      }

      if (task.currentMilestoneIndex >= task.milestones.length) {
        console.log(`[task:${task.taskId}] phase=finish milestones=${task.milestones.length}`);
        const expectedArtifacts = Array.from(
          new Set([
            ...task.milestones.flatMap((m) => m.modifiedFiles || m.plannedFiles || []),
            ...directChangedFiles,
          ])
        );
        const finishVerification = verifyJobCompletion({
          workspaceRoot: effectiveRepoRoot,
          expectedArtifacts,
          gatePassed: task.milestones.every((m) => m.status === "completed"),
          deletionBaseRef: directBaseShaRef,
        });
        if (!finishVerification.ok) {
          const finishMsg = `Finish verification gate blocked completion: ${finishVerification.reasons.join("; ")}`;
          task.status = "failed";
          task.errorSummary = finishMsg;
          task.parkedReason = finishMsg;
          task.completedAt = new Date().toISOString();
          task.journal.push({
            timestamp: new Date().toISOString(),
            role: "supervisor",
            action: "Finish verification gate blocked completion",
            message: finishMsg,
          });
          console.log(`[task:${task.taskId}] phase=terminal status=failed reason=${finishMsg}`);
        } else {
          let gateExitCode = 0;
          let gateOut = "";

          if (shouldRunGitOps) {
            if (isDirectMode && directVerifierGatePassed && !options?.gateRunner) {
              gateExitCode = 0;
              gateOut =
                directVerifierSummary ||
                "Direct verifier already passed runTestGate; skipped duplicate gitOps.runGateTest().";
              task.gatePassed = true;
              task.gateOutput = gateOut;
              task.journal.push({
                timestamp: new Date().toISOString(),
                role: "gitops",
                message:
                  "Direct verifier already passed runTestGate for this run; skipping duplicate pre-merge test:gate execution.",
              });
            } else {
              console.log(
                `[supervisor] Running test:gate pre-merge verification for task ${task.taskId}`
              );
              task.journal.push({
                timestamp: new Date().toISOString(),
                role: "gitops",
                message: "Running pre-merge test:gate verification (<90s budget)...",
              });

              if (options?.gateRunner) {
                try {
                  const gateRes = await options.gateRunner();
                  gateExitCode = gateRes.exitCode;
                  gateOut = gateRes.stdout || gateRes.stderr;
                } catch (gErr: unknown) {
                  gateExitCode = 1;
                  gateOut = gErr instanceof Error ? gErr.message : String(gErr);
                }
              } else {
                try {
                  const gateRes = await gitOps.runGateTest();
                  gateExitCode = gateRes.exitCode;
                  gateOut = gateRes.stdout || gateRes.stderr;
                } catch (gateErr: unknown) {
                  console.error(`[supervisor] test:gate run failed:`, gateErr);
                  gateExitCode = 1;
                  gateOut = gateErr instanceof Error ? gateErr.message : String(gateErr);
                }
              }

              task.gatePassed = gateExitCode === 0;
              task.gateOutput = gateOut;
            }
          }

          const optsExt = options as
            | (typeof options & {
                verificationAdapters?: VerificationAdapters;
                completionClaims?: CompletionClaims;
              })
            | undefined;
          const adapters: VerificationAdapters =
            optsExt?.verificationAdapters || buildVerificationAdapters(effectiveRepoRoot);
          const milestoneCommits = Array.from(
            new Set([
              ...task.milestones
                .map((m) => (m as Milestone & { commitSha?: string }).commitSha)
                .filter((sha): sha is string => Boolean(sha)),
              ...(directCommitSha ? [directCommitSha] : []),
            ])
          );
          const claims: CompletionClaims = optsExt?.completionClaims || {
            commits: milestoneCommits,
            files: expectedArtifacts,
            gatePassed: task.gatePassed,
          };
          const claimVerification = await verifyCompletionClaims(claims, adapters);
          const stamped = stampCompletion(task, claimVerification);
          task.completionStamp = stamped.completionStamp;
          task.verificationGaps = stamped.verificationGaps;

          if (task.gatePassed === false) {
            const gateFailMsg = `Pre-merge gate test:gate failed with exit code ${gateExitCode}.`;
            task.status = "failed";
            task.completionStamp = "completed-unverified";
            if (!task.verificationGaps.some((g) => g.kind === "gate")) {
              task.verificationGaps.push({
                kind: "gate",
                claim: "test:gate",
                checked: "persisted gate result",
                found: gateFailMsg,
              });
            }
            task.errorSummary = task.errorSummary || gateFailMsg;
            task.parkedReason = task.parkedReason || gateFailMsg;
            task.journal.push({
              timestamp: new Date().toISOString(),
              role: "gitops",
              message: gateFailMsg,
            });
            console.log(`[task:${task.taskId}] phase=terminal status=failed reason=${gateFailMsg}`);
          } else {
            const taskChangedFiles = [
              ...task.milestones.flatMap((m) =>
                Array.isArray(m.modifiedFiles) ? m.modifiedFiles : []
              ),
              ...directChangedFiles,
            ];
            const taskHasDiff = task.milestones.some(
              (m) =>
                Boolean(m.diff && m.diff.trim()) || Boolean(m.diffSummary && m.diffSummary.trim())
            );
            const taskBankedCommits =
              task.milestones.reduce((sum, m) => sum + (m.bankedCommits?.length ?? 0), 0) +
              (directCommitSha ? 1 : 0);
            const taskPromptTotal = Math.max(
              jobPromptTokens,
              task.tokenEconomics?.promptTokens ?? 0,
              task.milestones.reduce((s, m) => s + (m.tokenThroughput?.promptTokens ?? 0), 0)
            );
            const taskOutputTotal = Math.max(
              jobOutputTokens,
              task.tokenEconomics?.outputTokens ?? 0,
              task.milestones.reduce((s, m) => s + (m.tokenThroughput?.completionTokens ?? 0), 0)
            );
            const taskNoChangeReason =
              directNoChangeReason ??
              task.milestones.find(
                (m) => typeof m.noChangeReason === "string" && m.noChangeReason.trim().length > 0
              )?.noChangeReason;
            const taskTruth = evaluateCompletionTruth({
              changedFiles: taskChangedFiles,
              diff: taskHasDiff ? "present" : undefined,
              bankedCommitCount: taskBankedCommits,
              promptTokens: taskPromptTotal,
              outputTokens: taskOutputTotal,
              noChangeReason: taskNoChangeReason,
            });
            if (!taskTruth.ok) {
              const guardReason = taskTruth.reason || ZERO_EVIDENCE_COMPLETION_REASON;
              task.status = "failed";
              task.errorSummary = guardReason;
              task.parkedReason = guardReason;
              task.journal.push({
                timestamp: new Date().toISOString(),
                role: "supervisor",
                action: "Completion-truth guard",
                message: guardReason,
              });
              console.log(
                `[task:${task.taskId}] phase=terminal status=failed reason=${guardReason}`
              );
            } else {
              task.status = "completed";
              console.log(`[task:${task.taskId}] phase=terminal status=completed`);
              if (claimVerification.status === "completed-unverified") {
                task.journal.push({
                  timestamp: new Date().toISOString(),
                  role: "supervisor",
                  action: "Completion stamped completed-unverified",
                  message: `Completion claims unverified: ${claimVerification.gaps.map((g) => `${g.claim} (${g.found})`).join("; ")}`,
                });
              }

              if (shouldRunGitOps && gateExitCode === 0) {
                task.journal.push({
                  timestamp: new Date().toISOString(),
                  role: "gitops",
                  message: "Pre-merge gate test:gate passed. 1-Click Rollout ready.",
                });

                const prePr = evaluatePrePrGate({
                  flowChecksPassed: task.milestones.every(
                    (m) => m.status === "completed" && (m.testsFailed ?? 0) === 0
                  ),
                  reviewerApproved: task.milestones.every((m) => m.criticVerdict !== "FAIL"),
                  gatePassed: true,
                });
                if (!prePr.ready) {
                  task.pushStatus = `blocked: ${prePr.reasons.join("; ")}`;
                  task.journal.push({
                    timestamp: new Date().toISOString(),
                    role: "gitops",
                    message: `Pre-PR gate blocked push: ${prePr.reasons.join("; ")}`,
                  });
                } else {
                  // BUILD-1 Honesty Rule: wire pushBranch into terminal path
                  const pushCheck = await gitOps.isPushConfigured();
                  if (!pushCheck.configured) {
                    task.pushStatus = "completed — local only, push not configured";
                    task.journal.push({
                      timestamp: new Date().toISOString(),
                      role: "gitops",
                      message: "completed — local only, push not configured",
                    });
                    console.log(
                      `[supervisor] Push not configured: ${pushCheck.reason || "local bundle"}`
                    );
                  } else {
                    try {
                      const pushRes = await gitOps.pushBranch(task.branchName);
                      if (pushRes && pushRes.success) {
                        task.pushStatus = "pushed";
                        task.journal.push({
                          timestamp: new Date().toISOString(),
                          role: "gitops",
                          message:
                            pushRes.eventMarkdown ||
                            `Pushed branch \`${task.branchName}\` to origin`,
                        });
                      } else {
                        task.pushStatus = "completed — local only, push failed";
                        task.journal.push({
                          timestamp: new Date().toISOString(),
                          role: "gitops",
                          message: "completed — local only, push failed",
                        });
                      }
                    } catch (pErr: unknown) {
                      const pErrMsg = pErr instanceof Error ? pErr.message : String(pErr);
                      task.pushStatus = `failed: ${pErrMsg}`;
                      task.journal.push({
                        timestamp: new Date().toISOString(),
                        role: "gitops",
                        message: `failed: ${pErrMsg}`,
                      });
                      console.warn(`[supervisor] pushBranch failed:`, pErrMsg);
                    }
                  }
                }

                // Check if autoDeployOnGreen is enabled
                if (task.autoDeployOnGreen) {
                  task.journal.push({
                    timestamp: new Date().toISOString(),
                    role: "deploy",
                    message:
                      "autoDeployOnGreen is active — triggering SelfDeployPipeline.executeDeploy rollout...",
                  });

                  try {
                    const pipeline = new SelfDeployPipeline();
                    const lastSha =
                      task.milestones[task.milestones.length - 1]?.commitSha || "HEAD";
                    const deployRec = await pipeline.executeDeploy({
                      branchName: task.branchName,
                      previousSha: "develop",
                      newSha: lastSha,
                      skipPreRollout: true,
                    });
                    task.journal.push({
                      timestamp: new Date().toISOString(),
                      role: "deploy",
                      message: `Self-deploy finished with status: ${deployRec.status}`,
                    });
                  } catch (dErr: unknown) {
                    console.error(`[supervisor] autoDeployOnGreen deploy failed:`, dErr);
                    task.journal.push({
                      timestamp: new Date().toISOString(),
                      role: "deploy",
                      message: `autoDeployOnGreen deploy error: ${dErr instanceof Error ? dErr.message : dErr}`,
                    });
                  }
                }
              }
            }
          }
        }
        task.completedAt = new Date().toISOString();

        // Defense-in-depth: revert any premature completion stamp if test:gate failed
        if (task.gatePassed === false) {
          if (task.status === "completed") {
            task.status = "failed";
          }
          if (task.completionStamp === "completed" || !task.completionStamp) {
            task.completionStamp = "completed-unverified";
          }
          if (!Array.isArray(task.verificationGaps)) {
            task.verificationGaps = [];
          }
          if (!task.verificationGaps.some((g) => g.kind === "gate")) {
            task.verificationGaps.push({
              kind: "gate",
              claim: "test:gate",
              checked: "persisted gate result",
              found: "gate did not pass",
            });
          }
        }

        if (task.gatePassed === false || task.status === "failed") {
          notify("task.failed", {
            title: `Task Failed: ${task.taskId}`,
            body: task.errorSummary || `Pre-merge gate test failed: ${task.goal?.slice(0, 100)}`,
          }).catch(() => {});
        } else {
          notify("task.completed", {
            title: `Task Completed: ${task.taskId}`,
            body: `All ${task.milestones.length} milestones completed: ${task.goal?.slice(0, 100)}`,
          }).catch(() => {});
        }

        this.saveCheckpoint(task);
      }
      return task;
    } finally {
      const taskThreadId = (task as TaskManifest & { threadId?: string }).threadId;
      clearBuilderActivity(task.taskId);
      if (taskThreadId) {
        clearBuilderActivity(taskThreadId);
      }
      this.deleteAbortController(task.taskId);
    }
  }

  /**
   * Stall detection: checks if no forward progress has been made for stallTimeoutMs.
   * If stalled, triggers one recovery attempt or parks task and flags ambiguity in morning report.
   */
  async checkStallAndReconcile(task: TaskManifest): Promise<TaskManifest> {
    const taskThreadId = (task as TaskManifest & { threadId?: string }).threadId;
    const liveHb =
      getBuilderActivity(task.taskId) ||
      (taskThreadId ? getBuilderActivity(taskThreadId) : null) ||
      task.builderActivity;
    const diskUpdateMs = new Date(task.updatedAt || task.startedAt).getTime();
    const lastUpdate = Math.max(
      Number.isFinite(diskUpdateMs) ? diskUpdateMs : 0,
      liveHb?.lastActivityAtMs ?? 0
    );
    const elapsed = Date.now() - lastUpdate;

    if (elapsed > this.stallTimeoutMs) {
      // Stall detected
      const currentMilestone = task.milestones[task.currentMilestoneIndex] || task.milestones[0];

      // Check if one recovery was already attempted for this milestone
      const currentMilestoneKey = currentMilestone ? currentMilestone.id : "END";
      const lastCheckpoint = task.checkpoints[task.checkpoints.length - 1];
      const alreadyAttemptedForMilestone = task.checkpoints.some(
        (c) => c.milestoneId === currentMilestoneKey && c.recoveryAttempted
      );
      if (lastCheckpoint && !lastCheckpoint.recoveryAttempted && !alreadyAttemptedForMilestone) {
        // Attempt one recovery: re-plan current milestone
        lastCheckpoint.recoveryAttempted = true;
        task.journal.push({
          timestamp: new Date().toISOString(),
          role: "supervisor",
          message: `Stall detected (${Math.round(elapsed / 1000)}s idle). Triggering recovery attempt for ${currentMilestone.id}...`,
        });
        task.updatedAt = new Date().toISOString();
        this.saveCheckpoint(task);
        return task;
      }

      // Already attempted recovery or exceeded tolerance -> park task
      task.status = "parked";
      task.parkedReason = `Stall detected: no progress for ${Math.round(elapsed / 1000)}s`;
      task.ambiguityFlags.push({
        id: `amb-stall-${Date.now()}`,
        milestoneId: currentMilestone ? currentMilestone.id : "GLOBAL",
        question: `Execution stalled with no forward progress on ${currentMilestone ? currentMilestone.title : "task"}.`,
        judgmentCall: "Parked task and recorded snapshot state for morning inspection.",
        reasoning: "Autonomy policy: never spin forever; snapshot state and await operator review.",
        revertAction: {
          type: "re_plan",
          target: currentMilestone ? currentMilestone.id : "all",
        },
        reviewed: false,
      });

      this.saveCheckpoint(task);
    }

    return task;
  }

  /**
   * Parks the task when user stops the run or halts execution.
   * Sets task status to "stopped", logs journal entry, and persists checkpoint to disk.
   */
  parkTask(task: TaskManifest, reason: string = "User stopped run"): TaskManifest {
    task.status = "stopped";
    task.parkedReason = reason;
    task.updatedAt = new Date().toISOString();
    task.journal.push({
      timestamp: new Date().toISOString(),
      role: "supervisor",
      message: `Task stopped: ${reason}. Workers halted, VRAM released.`,
    });
    this.saveCheckpoint(task);
    return task;
  }

  pauseTask(task: TaskManifest, reason: string = "User paused run"): TaskManifest {
    if (task.taskId) {
      globalSupervisorState.pausedTasks.add(task.taskId);
      const controller = globalSupervisorState.abortControllers.get(task.taskId);
      if (controller) {
        controller.abort();
      }
    }
    task.status = "paused";
    task.parkedReason = reason;
    task.updatedAt = new Date().toISOString();
    task.journal.push({
      timestamp: new Date().toISOString(),
      role: "supervisor",
      message: `Task paused at milestone ${task.currentMilestoneIndex + 1}: ${reason}. Checkpoint saved.`,
    });
    this.saveCheckpoint(task);
    return task;
  }

  restartTask(original: TaskManifest): TaskManifest {
    if (original.taskId) {
      globalSupervisorState.pausedTasks.delete(original.taskId);
    }
    const newTaskId = `task-${Date.now()}`;
    const nowIso = new Date().toISOString();
    const restarted: TaskManifest = {
      ...original,
      taskId: newTaskId,
      parentRunId: original.taskId,
      status: "active",
      currentMilestoneIndex: 0,
      startedAt: nowIso,
      updatedAt: nowIso,
      completedAt: undefined,
      parkedReason: undefined,
      errorSummary: undefined,
      checkpoints: [],
      ambiguityFlags: [],
      milestones: (original.milestones || []).map((m) => ({
        ...m,
        status: "pending",
        commitSha: undefined,
        diffSummary: undefined,
        completedAt: undefined,
        builderIterations: 0,
        criticRounds: 0,
      })),
      journal: [
        {
          timestamp: nowIso,
          role: "supervisor",
          message: `Restarted run from parent task ${original.taskId} with fresh milestone state.`,
        },
      ],
    };
    this.saveCheckpoint(restarted);
    return restarted;
  }
}
