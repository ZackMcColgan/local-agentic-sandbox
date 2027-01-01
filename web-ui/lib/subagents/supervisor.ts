import fs from "fs";
import path from "path";
import { execSync, execFileSync } from "child_process";
import { getModelContextWindowTokens, type ReasoningEffort } from "../../config/models";
import { atomicWriteFileSync } from "../fsAtomic";
import { buildVerificationAdapters } from "./verification";
export { buildVerificationAdapters };
import { clearBuilderActivity, getBuilderActivity } from "./builderActivity";
import { TaskManifest, Milestone, CheckpointState, TaskStatus } from "./types";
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
import { verifyJobCompletion } from "./finishVerificationGate";
import { evaluateEvidenceCompletion, type EvidenceArtifacts } from "../evidenceCompletion";
import { activeExecutionSet, touchActiveTurn, ThreadStore } from "../threads/threadStore";
import { buildJobTokenRollup, sumRoundPromptTokens } from "../tokenEconomics";
import {
  loadAgentRecoveryState,
  saveAgentRecoveryState,
  type AgentRecoveryState,
} from "../agent/recoveryState";
import { MAX_CONSECUTIVE_UNPROGRESSED_RESUMES } from "../agent/watchdog";
import {
  MAX_MILESTONE_ATTEMPTS,
  MAX_MILESTONE_BANK_COMMITS,
  SAME_SIGNATURE_CONSECUTIVE_CAP,
  SAME_SIGNATURE_TOTAL_CAP,
  ensurePersistentAccounting,
  evaluateCircuitBreaker,
  incrementTaskResumeCount,
  isTaskAutoResumeBlocked,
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
  createAgentStreamEmitter,
  type AgentLoopOptions,
  type AgentRunResult,
} from "../agent/streamEmitter";
import { runPiHostTurn } from "../agent/piTurnRunner";
import { DEFAULT_PI_RESERVE_TOKENS } from "../../../host-bridge/harness/piSession";
import type { AgentModelClient } from "../agent/modelClient";
import {
  handleLiveTurnChunkBudget,
  resolveThreadChunkBudget,
  type ChunkBudgetConfig,
} from "../jobChunking";
import { getHostSettings } from "../hostSettings";
import {
  getGitHeadSha,
  type AgentVerificationResult,
  type VerifyAgentWorkInput,
} from "../agent/verifier";

export interface WorkerUsageEvent {
  role: string;
  promptTokens: number;
  outputTokens: number;
  durationMs: number;
  model: string;
  cachedTokens?: number;
  reasoningTokens?: number;
  compactions?: number;
}

export interface DirectExecutorRoute {
  mode: "direct";
  isDirect: true;
  runDirect: () => Promise<AgentRunResult>;
}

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
  evidenceArtifacts?: EvidenceArtifacts | null;
  hostEvidence?: readonly string[];
}

/**
 * Completion-truth guard for task runs.
 * A task may graduate to "completed" only with evidence of work:
 * - a non-empty changed-files / diff / banked-commit set, OR
 * - host file diffs / evidence artifacts, OR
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
  const hasHostEvidence =
    (Array.isArray(input.hostEvidence) &&
      input.hostEvidence.some((item) => typeof item === "string" && item.trim().length > 0)) ||
    Boolean(
      input.evidenceArtifacts &&
      ((input.evidenceArtifacts.files?.length ?? 0) > 0 ||
        (input.evidenceArtifacts.screenshots?.length ?? 0) > 0 ||
        (input.evidenceArtifacts.artifacts?.length ?? 0) > 0)
    );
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

  if (hasChangedFiles || hasHostEvidence || promptTok + outputTok > 0 || hasJustification) {
    return { ok: true };
  }
  return { ok: false, reason: ZERO_EVIDENCE_COMPLETION_REASON };
}

/**
 * Resolves genuine Git commit SHA from a repository root or workspace candidates.
 * Per the Provenance rule, never synthesizes fake SHAs.
 */
export function getRealGitSha(repoRoot?: string, opts?: { strict?: boolean }): string {
  const envWorkspace = process.env.WORKSPACE_DIR;
  const candidates = (
    opts?.strict
      ? [repoRoot]
      : [
          repoRoot,
          envWorkspace,
          fs.existsSync("/workspace") ? "/workspace" : undefined,
          process.cwd(),
          path.resolve(process.cwd(), ".."),
          path.resolve(process.cwd(), "../.."),
        ]
  ).filter(Boolean) as string[];

  for (const dir of candidates) {
    try {
      const top = execSync("git -c safe.directory=* rev-parse --show-toplevel", {
        cwd: dir,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "ignore"],
      }).trim();
      if (opts?.strict && path.resolve(top).toLowerCase() !== path.resolve(dir).toLowerCase()) {
        continue;
      }
      const sha = execSync("git -c safe.directory=* rev-parse HEAD", {
        cwd: dir,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "ignore"],
      }).trim();
      if (/^[0-9a-f]{40}$/i.test(sha)) {
        return sha;
      }
    } catch {}
  }
  throw new Error(
    `No git repository found (searched: ${candidates.join(", ")}); refusing to fabricate a commit SHA.`
  );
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
 * Wires one task's dispatch to the direct clean-sheet agent loop
 * (whole task goal, unified stream emitter).
 */
export function dispatchTaskExecutor(
  task: TaskManifest,
  options?: DispatchTaskExecutorOptions
): DirectExecutorRoute {
  const cwd =
    options?.cwd ||
    (task as TaskManifest & { worktreePath?: string }).worktreePath ||
    process.env.WORKSPACE_DIR ||
    process.cwd();
  const goal = (task.goal || "").trim();

  const onEvent = createAgentStreamEmitter({
    task,
    threadId: task.threadId,
    threadsDirectory: options?.threadsDirectory,
    onPersist: options?.onPersist,
  });

  const _agentOptions: Partial<Omit<AgentLoopOptions, "worktreeRoot" | "taskGoal">> = {
    taskId: task.taskId,
    scope: task.scope,
    hostAccess: task.hostAccess,
    isScheduled: task.isScheduled,
    isSubagent: task.isSubagent,
    evidenceRequired: task.evidenceRequired,
    evidenceArtifacts: task.evidenceArtifacts,
    ...(task.visualVerificationRequired !== undefined
      ? { visualVerificationRequired: task.visualVerificationRequired }
      : {}),
    ...(Array.isArray(task.visualCriteria) && task.visualCriteria.length > 0
      ? { visualCriteria: task.visualCriteria }
      : {}),
    collectHostEvidence: () => task.evidenceArtifacts,
    contextWindowTokens: getModelContextWindowTokens(options?.model),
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
            cachedTokens: usage.cachedTokens,
            reasoningTokens: usage.reasoningTokens,
            compactions: usage.compactions,
            durationMs: usage.durationMs ?? 0,
            model: usage.model || options.model || "unknown",
          });
        }
      : undefined,
    ...(options?.agentOptions || {}),
  };

  const effectiveHostCheckout = (
    options?.env?.HOST_CHECKOUT_PATH ??
    process.env.HOST_CHECKOUT_PATH ??
    ""
  ).trim();
  const piWorktreePath =
    task.scope === "HOST" && effectiveHostCheckout && cwd.startsWith("/")
      ? effectiveHostCheckout
      : cwd;
  const taskChunkBudget = (task as TaskManifest & { chunkBudget?: { maxRounds?: number } })
    .chunkBudget;
  const maxRounds =
    typeof taskChunkBudget?.maxRounds === "number" && taskChunkBudget.maxRounds > 0
      ? taskChunkBudget.maxRounds
      : 30;

  // PR-F: FULL CUTOVER — every task (HOST, WORKTREE, chat, browser, board, subagent)
  // drives turns through the isolated host-bridge Pi worker child process. No legacy loop, no flag.
  return {
    mode: "direct",
    isDirect: true,
    runDirect: () =>
      runPiHostTurn({
        runId: task.taskId,
        threadId: task.threadId || task.taskId,
        prompt: goal,
        worktreePath: piWorktreePath,
        model: options?.model,
        enableTools: true,
        maxRounds,
        contextWindowTokens: getModelContextWindowTokens(options?.model),
        reserveTokens: DEFAULT_PI_RESERVE_TOKENS,
        inMemory: true,
        approvalPolicy: "manual",
        signal: options?.signal,
        env: options?.env,
        timeoutMs: options?.agentOptions?.maxTurns
          ? Math.max(120_000, options.agentOptions.maxTurns * 120_000)
          : 1_800_000,
        ...(options?.onUsage
          ? {
              onUsage: (usage) => {
                options.onUsage?.({
                  role: "builder",
                  promptTokens: usage.promptTokens,
                  outputTokens: usage.completionTokens,
                  cachedTokens: usage.cachedTokens,
                  compactions: usage.compactions,
                  durationMs: 0,
                  model: usage.model || options.model || "unknown",
                });
              },
            }
          : {}),
        onEvent,
      }),
  };
}

export interface SupervisorOptions {
  checkpointDirectory?: string;
  threadsDirectory?: string;
  stallTimeoutMs?: number;
  tracer?: TelemetryTracer;
}

export interface StepExecutorOptions {
  gitOps?: WorkerGitOps;
  gateRunner?: () => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  repoRoot?: string;
  threadsDirectory?: string;
  model?: string;
  signal?: AbortSignal;
  /** Optional model client override for direct agent mode tests. */
  agentModelClient?: AgentModelClient;
  /** Optional verifier override for direct agent mode tests. */
  agentVerifier?: (
    input: VerifyAgentWorkInput
  ) => AgentVerificationResult | Promise<AgentVerificationResult>;
  /** Additional options forwarded to runAgentLoop in direct mode. */
  agentOptions?: Partial<Omit<AgentLoopOptions, "worktreeRoot" | "taskGoal">>;
  /** Optional env override for tests. */
  env?: NodeJS.ProcessEnv;
  /** Optional chunk budget override; defaults to the manifest/thread budget. */
  chunkBudget?: ChunkBudgetConfig;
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
 * Manages worktree provisioning, direct agent execution, durable JSON checkpoints,
 * finish verification, git commit/push, and stall detection.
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
    this.tracer = options?.tracer;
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

    const isHostTask = task.scope === "HOST";
    const shouldRunGitOps =
      options?.gitOps !== undefined ||
      (!isHostTask &&
        !isTestEnv &&
        process.env.DISABLE_GITOPS !== "true" &&
        (task.enableGitOps === true ||
          (task.enableGitOps !== false &&
            Boolean(process.env.WORKSPACE_DIR || fs.existsSync("/workspace/.git"))))) ||
      (!isHostTask &&
        task.enableGitOps === true &&
        Boolean(explicitRepoRoot || !isTestEnv) &&
        fs.existsSync(path.join(repoRoot, ".git")));

    // Track whether this run provisioned an isolated worktree so it can be
    // removed once the task commits or terminates (finally-style cleanup).
    let ownsIsolatedWorktree = false;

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
          ownsIsolatedWorktree = true;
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
    let jobCachedTokens =
      typeof task.tokenEconomics?.cachedTokens === "number" &&
      Number.isFinite(task.tokenEconomics.cachedTokens) &&
      task.tokenEconomics.cachedTokens > 0
        ? task.tokenEconomics.cachedTokens
        : 0;
    let jobReasoningTokens =
      typeof task.tokenEconomics?.reasoningTokens === "number" &&
      Number.isFinite(task.tokenEconomics.reasoningTokens) &&
      task.tokenEconomics.reasoningTokens > 0
        ? task.tokenEconomics.reasoningTokens
        : 0;
    let jobCompactions =
      typeof task.tokenEconomics?.compactions === "number" &&
      Number.isFinite(task.tokenEconomics.compactions) &&
      task.tokenEconomics.compactions > 0
        ? task.tokenEconomics.compactions
        : 0;

    const persistLiveUsage = () => {
      const rollup = buildJobTokenRollup({
        rounds: jobRounds,
        promptTokens: jobPromptTokens,
        outputTokens: jobOutputTokens,
        compactions: jobCompactions,
        cachedTokens: jobCachedTokens,
        reasoningTokens: jobReasoningTokens,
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

    const chunkBudget =
      !isHostTask && getHostSettings().jobChunkingEnabled
        ? (options?.chunkBudget ??
          resolveThreadChunkBudget(task as Parameters<typeof resolveThreadChunkBudget>[0]))
        : undefined;
    const runStartTime = Date.now();
    const directChangedFiles: string[] = [];
    const directHostEvidence: string[] = [];
    let directCommitSha: string | undefined;
    let directNoChangeReason: string | undefined;
    let directVerifierGatePassed = false;
    let directVerifierSummary = "";
    // Base git ref for this run, used by the finish-verification gate to treat
    // claimed artifacts whose change is a deletion as satisfied by absence.
    let directBaseShaRef: string | undefined;

    try {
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

      const directBaseSha = isHostTask
        ? options?.agentOptions?.baseSha
        : (options?.agentOptions?.baseSha ?? getGitHeadSha(effectiveRepoRoot));
      directBaseShaRef = directBaseSha;

      let threadIsScheduled = Boolean(task.isScheduled);
      let threadIsSubagent = Boolean(task.isSubagent);
      let threadModel: string | undefined;
      let threadReasoningEffort: ReasoningEffort | undefined;
      if (task.threadId) {
        try {
          const threadStore = new ThreadStore(
            options?.threadsDirectory || this.customThreadsDirectory
          );
          const taskThread = await threadStore.getThread(task.threadId);
          if (taskThread?.isScheduled) threadIsScheduled = true;
          if (taskThread?.isSubagent) threadIsSubagent = true;
          if (typeof taskThread?.model === "string" && taskThread.model.trim()) {
            threadModel = taskThread.model.trim();
          }
          if (taskThread?.reasoningEffort) {
            threadReasoningEffort = taskThread.reasoningEffort;
          }
        } catch {
          // Best-effort thread policy lookup
        }
      }
      const resolvedModel = options?.model || threadModel;
      const resolvedReasoningEffort =
        options?.agentOptions?.reasoningEffort || threadReasoningEffort;

      const existingRecoveryState =
        options?.agentOptions?.resumeState ??
        loadAgentRecoveryState(this.checkpointDirectory, task.taskId);
      const effectiveIsScheduled = Boolean(threadIsScheduled || existingRecoveryState?.isScheduled);
      const effectiveIsSubagent = Boolean(threadIsSubagent || existingRecoveryState?.isSubagent);
      const hostAccessAllowed =
        Boolean(task.hostAccess) &&
        !effectiveIsScheduled &&
        !effectiveIsSubagent &&
        getHostSettings().hostAccessEnabled === true;

      const route = dispatchTaskExecutor(
        {
          ...task,
          hostAccess: hostAccessAllowed,
          ...(effectiveIsScheduled ? { isScheduled: true } : {}),
          ...(effectiveIsSubagent ? { isSubagent: true } : {}),
        },
        {
          cwd: effectiveRepoRoot,
          model: resolvedModel,
          signal,
          modelClient: options?.agentModelClient,
          verifier: options?.agentVerifier,
          agentOptions: {
            tokenLogPath: path.join(this.checkpointDirectory, `${task.taskId}-tokens.jsonl`),
            checkpointDir: this.checkpointDirectory,
            taskId: task.taskId,
            collectHostEvidence: () => task.evidenceArtifacts,
            contextWindowTokens: getModelContextWindowTokens(resolvedModel),
            ...(resolvedReasoningEffort ? { reasoningEffort: resolvedReasoningEffort } : {}),
            ...(existingRecoveryState ? { resumeState: existingRecoveryState } : {}),
            ...(options?.agentOptions || {}),
            hostAccess: hostAccessAllowed,
            ...(effectiveIsScheduled ? { isScheduled: true } : {}),
            ...(effectiveIsSubagent ? { isSubagent: true } : {}),
            ...(chunkBudget?.maxRounds &&
            chunkBudget.maxRounds > 0 &&
            chunkBudget.marathonOptOut !== true
              ? {
                  maxTurns: Math.min(
                    options?.agentOptions?.maxTurns ?? chunkBudget.maxRounds,
                    chunkBudget.maxRounds
                  ),
                }
              : {}),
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
            const c =
              typeof usage.cachedTokens === "number" &&
              Number.isFinite(usage.cachedTokens) &&
              usage.cachedTokens > 0
                ? usage.cachedTokens
                : 0;
            const r =
              typeof usage.reasoningTokens === "number" &&
              Number.isFinite(usage.reasoningTokens) &&
              usage.reasoningTokens > 0
                ? usage.reasoningTokens
                : 0;
            const k =
              typeof usage.compactions === "number" &&
              Number.isFinite(usage.compactions) &&
              usage.compactions >= 0
                ? usage.compactions
                : jobCompactions;
            if (p <= 0 && o <= 0 && k === jobCompactions) return;
            if (p > 0 || o > 0) jobRounds += 1;
            if (p > 0) jobRoundPromptTokens.push(p);
            jobPromptTokens += p;
            jobOutputTokens += o;
            jobCachedTokens += c;
            jobReasoningTokens += r;
            jobCompactions = Math.max(jobCompactions, k);
            persistLiveUsage();
          },
          onPersist: () => {
            try {
              this.saveCheckpoint(task);
            } catch {
              // Best-effort checkpoint during direct agent loop progress
            }
          },
        }
      );

      console.log(`[task:${task.taskId}] phase=step mode=direct goal=${task.goal}`);
      let directResult: Awaited<ReturnType<typeof route.runDirect>>;
      try {
        directResult = await route.runDirect();
      } catch (loopErr: unknown) {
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
        const errMsg = loopErr instanceof Error ? loopErr.message : String(loopErr);
        const latestState =
          loadAgentRecoveryState(this.checkpointDirectory, task.taskId) ?? existingRecoveryState;
        const unprogressed = latestState?.consecutiveResumesWithoutProgress ?? 0;
        const nowIso = new Date().toISOString();
        if (latestState) {
          saveAgentRecoveryState(this.checkpointDirectory, {
            ...latestState,
            lastError: errMsg,
            lastActivityAt: nowIso,
          });
        }
        if (unprogressed >= MAX_CONSECUTIVE_UNPROGRESSED_RESUMES) {
          task.status = "blocked";
          task.autoResumeBlocked = true;
          task.errorSummary = `Exceeded ${MAX_CONSECUTIVE_UNPROGRESSED_RESUMES} unprogressed recovery attempts: ${errMsg}`;
          task.parkedReason = task.errorSummary;
          task.completedAt = nowIso;
          task.journal.push({
            timestamp: nowIso,
            role: "supervisor",
            action: "direct:exception",
            message: task.errorSummary,
          });
          this.saveCheckpoint(task);
          console.log(
            `[task:${task.taskId}] phase=exception status=${task.status} reason=${errMsg}`
          );
          return task;
        }
        // Preserve existing executor-failure parking/ambiguity contract in the outer catch.
        throw loopErr;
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

      for (const m of task.milestones) {
        m.builderIterations = Math.max(m.builderIterations ?? 0, directResult.turns);
      }

      if (
        directResult.status === "budget_exhausted" &&
        chunkBudget &&
        chunkBudget.marathonOptOut !== true &&
        ((chunkBudget.maxRounds !== undefined && directResult.turns >= chunkBudget.maxRounds) ||
          (chunkBudget.maxDurationMs !== undefined &&
            Date.now() - runStartTime >= chunkBudget.maxDurationMs))
      ) {
        const chunkResult = await handleLiveTurnChunkBudget({
          roundsUsed: directResult.turns,
          elapsedMs: Date.now() - runStartTime,
          budget: chunkBudget,
          jobId: task.taskId,
          workspaceRoot: effectiveRepoRoot,
          handoffPath: path.join(this.checkpointDirectory, `${task.taskId}.handoff.json`),
          runlogPath: path.join(this.checkpointDirectory, `${task.taskId}-runlog.md`),
          currentState: `Direct agent loop paused at chunk boundary after ${directResult.turns} turns`,
          nextStep: `Resume direct execution for goal: ${task.goal}`,
          openQuestions: [],
        });
        if (chunkResult.exceeded) {
          task.status = "paused";
          task.parkedReason = chunkResult.marker;
          task.journal.push({
            timestamp: new Date().toISOString(),
            role: "supervisor",
            action: "chunk-complete",
            message: `Paused at chunk boundary (${chunkResult.reason}) after ${directResult.turns} rounds. Banked handoff at ${path.join(this.checkpointDirectory, `${task.taskId}.handoff.json`)}.`,
          });
          this.saveCheckpoint(task);
          console.log(
            `[task:${task.taskId}] phase=chunk-complete reason=${chunkResult.reason} rounds=${directResult.turns}`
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

      if (directResult.status !== "finished") {
        const failReason =
          directResult.reason ||
          `Direct agent loop ended with status "${directResult.status}" after ${directResult.turns} turns.`;
        const missingEvidence =
          directResult.status === "blocked" &&
          isHostTask &&
          task.evidenceRequired === true &&
          /EVIDENCE REQUIRED|no verified host file changes/i.test(failReason);
        task.status = missingEvidence
          ? "needs-evidence"
          : directResult.status === "blocked"
            ? "blocked"
            : "failed";
        if (directResult.usage.compactions > jobCompactions) {
          jobCompactions = directResult.usage.compactions;
          persistLiveUsage();
        }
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
      if (Array.isArray(directResult.hostEvidence) && directResult.hostEvidence.length > 0) {
        directHostEvidence.push(...directResult.hostEvidence);
      }
      directVerifierGatePassed = Boolean(directResult.verifierTestGatePassed);
      directVerifierSummary = directResult.verifierSummary || "";

      const directTruth = evaluateCompletionTruth({
        changedFiles: directChangedFiles,
        promptTokens: Math.max(jobPromptTokens, directResult.usage.promptTokens),
        outputTokens: Math.max(jobOutputTokens, directResult.usage.completionTokens),
        noChangeReason: directNoChangeReason,
        evidenceArtifacts: task.evidenceArtifacts,
        hostEvidence: directHostEvidence,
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

      // Record direct-run evidence on milestones, but do not mark them
      // completed until finish verification passes below. Marking them first
      // made the finish gate's gatePassed input a tautology and left failed
      // tasks with completed milestones.
      for (const m of task.milestones) {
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
        // Direct mode may legitimately carry milestones: [] (the whole goal
        // runs in one agent loop). Completion is explicit here, not vacuous:
        // it requires the direct loop to have finished and passed its
        // verifier (checked above) plus this finish verification.
        const finishVerification = verifyJobCompletion({
          workspaceRoot: effectiveRepoRoot,
          expectedArtifacts,
          gatePassed: true,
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
          for (const m of task.milestones) {
            if (m.status !== "completed") {
              m.status = "failed";
              m.lastError = finishMsg;
            }
          }
          console.log(`[task:${task.taskId}] phase=terminal status=failed reason=${finishMsg}`);
        } else {
          const completedIso = new Date().toISOString();
          for (const m of task.milestones) {
            m.status = "completed";
            m.completedAt = completedIso;
          }
          let gateExitCode = 0;
          let gateOut = "";

          if (shouldRunGitOps) {
            if (directVerifierGatePassed && !options?.gateRunner) {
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
            } else if (
              task.scope === "HOST" &&
              directChangedFiles.length === 0 &&
              !options?.gateRunner
            ) {
              gateExitCode = 0;
              gateOut =
                directVerifierSummary ||
                "HOST scope task produced no git worktree changes; skipped repo test:gate.";
              task.gatePassed = true;
              task.gateOutput = gateOut;
              task.journal.push({
                timestamp: new Date().toISOString(),
                role: "gitops",
                message: gateOut,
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
              evidenceArtifacts: task.evidenceArtifacts,
              hostEvidence: directHostEvidence,
            });
            const mergedEvidenceArtifacts: EvidenceArtifacts | undefined =
              task.evidenceArtifacts || directHostEvidence.length > 0
                ? {
                    ...(task.evidenceArtifacts?.files
                      ? { files: task.evidenceArtifacts.files }
                      : {}),
                    ...(task.evidenceArtifacts?.screenshots
                      ? { screenshots: task.evidenceArtifacts.screenshots }
                      : {}),
                    artifacts: [
                      ...(task.evidenceArtifacts?.artifacts || []),
                      ...directHostEvidence,
                    ],
                  }
                : undefined;
            const evidenceGate = evaluateEvidenceCompletion({
              taskKind: "code",
              evidenceRequired: task.evidenceRequired,
              changedFiles: taskChangedFiles,
              evidenceArtifacts: mergedEvidenceArtifacts,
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
            } else if (!evidenceGate.satisfied) {
              const evidenceReason =
                evidenceGate.reason ||
                "Evidence required for completion: no evidence artifacts, changed files, or screenshots recorded.";
              task.status = "needs-evidence";
              task.completionStamp = "needs-evidence";
              task.parkedReason = evidenceReason;
              task.verificationGaps = [
                ...(task.verificationGaps || []),
                {
                  kind: "gate",
                  claim: "task completion",
                  checked: "evidenceRequired artifact/file-change/screenshot list",
                  found: "no evidence artifacts, changed files, or screenshots recorded",
                },
              ];
              task.journal.push({
                timestamp: new Date().toISOString(),
                role: "supervisor",
                action: "Evidence gate blocked completion",
                message: evidenceReason,
              });
              console.log(
                `[task:${task.taskId}] phase=terminal status=needs-evidence reason=${evidenceReason}`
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
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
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
      // Executor/model failures park the task with the reason recorded,
      // instead of propagating and leaving it stuck active/pending.
      const currentMilestone = task.milestones[task.currentMilestoneIndex] || task.milestones[0];
      const milestoneId = currentMilestone?.id || "direct";
      const parkReason = `Milestone ${milestoneId} executor failure: ${errMsg}`;
      task.status = "parked";
      task.errorSummary = errMsg;
      task.parkedReason = parkReason;
      task.completedAt = new Date().toISOString();
      for (const m of task.milestones) {
        if (m.status !== "completed") {
          m.status = "failed";
          m.lastError = errMsg;
        }
      }
      if (!Array.isArray(task.ambiguityFlags)) {
        task.ambiguityFlags = [];
      }
      task.ambiguityFlags.push({
        id: `amb-${Date.now()}`,
        milestoneId,
        question: `Executor failed${currentMilestone ? ` on milestone ${currentMilestone.title}` : ""}: ${errMsg}`,
        judgmentCall: "Parked task to preserve git integrity and avoid infinite loop.",
        reasoning: "Autonomy policy: Never spin forever on failing steps without human review.",
        revertAction: { type: "re_plan", target: milestoneId },
        reviewed: false,
      });
      task.journal.push({
        timestamp: task.completedAt,
        role: "supervisor",
        action: "executor-failure-parked",
        message: parkReason,
      });
      this.saveCheckpoint(task);
      console.log(`[task:${task.taskId}] phase=terminal status=parked reason=${parkReason}`);
      return task;
    } finally {
      const taskThreadId = (task as TaskManifest & { threadId?: string }).threadId;
      clearBuilderActivity(task.taskId);
      if (taskThreadId) {
        clearBuilderActivity(taskThreadId);
      }
      this.deleteAbortController(task.taskId);
      // Post-commit/post-termination cleanup: remove the isolated worktree so
      // .worktrees do not accumulate across tasks. Runs only after diff/commit
      // capture completed in the body; errors are intentionally ignored.
      if (ownsIsolatedWorktree) {
        const wtPath = (task as TaskManifest & { worktreePath?: string }).worktreePath;
        if (wtPath && fs.existsSync(wtPath)) {
          try {
            execFileSync(
              "git",
              ["-c", "safe.directory=*", "worktree", "remove", "--force", wtPath],
              {
                cwd: repoRoot,
                stdio: ["ignore", "pipe", "ignore"],
              }
            );
            task.journal.push({
              timestamp: new Date().toISOString(),
              role: "gitops",
              action: "worktree-removed",
              message: `Removed isolated worktree \`${wtPath}\` after task termination.`,
            });
          } catch {
            // ignore removal failures — the .worktrees entry may already be gone
          }
        }
      }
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

export interface LaunchDirectTaskExecutionParams {
  task: TaskManifest;
  threadId?: string;
  threadsDirectory?: string;
  checkpointDirectory?: string;
  repoRoot?: string;
  model?: string;
  recoveryState?: AgentRecoveryState;
  agentModelClient?: AgentModelClient;
  agentVerifier?: (
    input: VerifyAgentWorkInput
  ) => AgentVerificationResult | Promise<AgentVerificationResult>;
}

/**
 * Canonical direct-task launch/resume helper shared by watchdog recovery,
 * stall sweeps, and API resume handlers. Preserves scope/hostAccess/security
 * flags and enforces monotonic scheduled/subagent denial.
 */
export async function launchDirectTaskExecution(
  params: LaunchDirectTaskExecutionParams
): Promise<TaskManifest> {
  const supervisor = new OvernightSupervisor({
    checkpointDirectory: params.checkpointDirectory,
    threadsDirectory: params.threadsDirectory,
  });
  const effectiveThreadId = params.threadId ?? params.task.threadId;
  const task: TaskManifest = {
    ...params.task,
    ...(effectiveThreadId ? { threadId: effectiveThreadId } : {}),
  };
  const lockKey = effectiveThreadId || task.taskId;
  activeExecutionSet.add(task.taskId);
  if (effectiveThreadId) activeExecutionSet.add(effectiveThreadId);
  try {
    return await supervisor.executeTaskWithRecovery(task, {
      repoRoot: params.repoRoot,
      threadsDirectory: params.threadsDirectory,
      model: params.model,
      agentModelClient: params.agentModelClient,
      agentVerifier: params.agentVerifier,
      agentOptions: params.recoveryState ? { resumeState: params.recoveryState } : undefined,
    });
  } finally {
    activeExecutionSet.delete(task.taskId);
    if (lockKey) activeExecutionSet.delete(lockKey);
  }
}
