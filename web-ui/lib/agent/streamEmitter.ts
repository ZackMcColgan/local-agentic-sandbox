import type { ExecutionTraceItem } from "../../components/ExecutionTrace";
import type { ReasoningEffort } from "../../config/models";
import { CHAT_CONTEXT_BUDGET_TOKENS } from "../contextBudget";
import type { EvidenceArtifacts } from "../evidenceCompletion";
import { getHostSettings } from "../hostSettings";
import {
  recordBuilderActivity,
  type BuilderActivityHeartbeat,
  type BuilderActivityPhase,
} from "../subagents/builderActivity";
import type { TaskManifest, TaskScope } from "../subagents/types";
import {
  activeExecutionSet,
  clearTurnActive,
  markTurnActive,
  touchActiveTurn,
  ThreadStore,
} from "../threads/threadStore";
import type { ThreadMessage } from "../threads/types";
import type { AgentModelClient, AgentSamplingOptions, AgentUsage } from "./modelClient";
import type { AgentRecoveryState } from "./recoveryState";
import type { HostToolExecutor, WebResearchToolExecutor } from "./tools";
import type { AgentVerificationResult, VerifyAgentWorkInput } from "./verifier";

/** @deprecated Opt-in only; no blunt wall-clock kill is applied by default. */
export const DEFAULT_AGENT_MAX_DURATION_MS = 30 * 60 * 1000;
export const DEFAULT_AGENT_TURN_BUDGET_TOKENS = CHAT_CONTEXT_BUDGET_TOKENS;
export const DEFAULT_MAX_IDENTICAL_REPEATS = 3;
export const DEFAULT_MAX_CYCLE_REPEATS = 3;
export const DEFAULT_MAX_IDENTICAL_ERROR_REPEATS = 4;
export const DEFAULT_MAX_VERIFY_FAILURES = 3;
export const DEFAULT_AGENT_STALE_TURNS = 5;
export const DEFAULT_AGENT_EXPLORATION_NUDGE_TURNS = 16;
export const DEFAULT_AGENT_EXPLORATION_DIRECTIVE_TURNS = 32;
export const DEFAULT_AGENT_PROGRESS_NUDGE_TURNS = 20;
export const DEFAULT_AGENT_IDLE_BLOCK_TURNS = 48;
export const DEFAULT_TRANSIENT_RETRY_BACKOFF_MS: readonly number[] = [
  2_000, 5_000, 15_000, 30_000, 60_000,
];

export interface AgentRunUsage extends AgentUsage {
  roundPromptTokens: number[];
  cachedTokens: number;
  reasoningTokens: number;
  compactions: number;
  model?: string;
}

export type AgentRunStatus = "finished" | "blocked" | "budget_exhausted";

export interface AgentRunResult {
  status: AgentRunStatus;
  reason?: string;
  changedFiles: string[];
  hostEvidence?: string[];
  turns: number;
  usage: AgentRunUsage;
  finalMessage?: string;
  noChangesNeeded?: boolean;
  verifierTestGatePassed?: boolean;
  verifierSummary?: string;
}

export type AgentLoopEventType =
  | "turn_start"
  | "assistant"
  | "tool_start"
  | "tool_result"
  | "compaction"
  | "verify"
  | "finished"
  | "blocked"
  | "budget_exhausted";

export interface AgentLoopEvent {
  type: AgentLoopEventType;
  turn: number;
  message: string;
  toolName?: string;
  targetPath?: string;
  commandPreview?: string;
  cwd?: string;
  ok?: boolean;
  compactions?: number;
}

export interface AgentStreamEmitterOptions {
  task: TaskManifest;
  threadId?: string;
  threadsDirectory?: string;
  onPersist?: () => void;
}

export interface AgentLoopOptions {
  /** Absolute path to the task worktree root. */
  worktreeRoot: string;
  /** Full task goal sent as the initial user message. */
  taskGoal: string;
  /** Optional base commit SHA for verifier diff detection. */
  baseSha?: string;
  /** Task execution scope (e.g. "PROJECT", "HOST"). */
  scope?: TaskScope;
  /** Whether host access is enabled for this task. */
  hostAccess?: boolean;
  /** Scheduled tasks are always denied host tools regardless of scope/hostAccess. */
  isScheduled?: boolean;
  /** Subagent tasks are always denied host tools regardless of scope/hostAccess. */
  isSubagent?: boolean;
  /** Optional host bridge executor override for tests/DI. */
  hostToolExecutor?: HostToolExecutor;
  /** Optional browser-mcp Layer 1-2 executor override for tests/DI. */
  webResearchExecutor?: WebResearchToolExecutor;
  /** Optional browser-mcp URL override for background agent Layer 1-2 calls. */
  browserMcpUrl?: string;
  /** Optional explicit Windows host workspace root for read-only progress probing. */
  hostWorkspaceRoot?: string;
  /** When true on HOST scope, finish requires verified evidence. */
  evidenceRequired?: boolean;
  /** When true on HOST scope, finish requires a host_read_image inspection. */
  visualVerificationRequired?: boolean;
  /** Optional explicit visual criteria declared for HOST tasks. */
  visualCriteria?: readonly string[];
  /** Maximum recent full-fidelity screenshots retained after an image-strip sweep. */
  maxRecentImages?: number;
  /** High-water count of screenshots before batch-stripping old ones. */
  imageStripTriggerCount?: number;
  /** Structured evidence artifacts recorded on the task. */
  evidenceArtifacts?: EvidenceArtifacts | null;
  /** Optional dynamic host progress/evidence collector. */
  collectHostEvidence?: () => readonly string[] | EvidenceArtifacts | null | undefined;
  /** Optional JSONL path for per-turn durable token telemetry. */
  tokenLogPath?: string;
  /** Optional physical context window tokens. */
  contextWindowTokens?: number;
  /** Optional reasoning effort forwarded to modelClient requests. */
  reasoningEffort?: ReasoningEffort;
  /** Optional durable crash recovery state to hydrate and resume from. */
  resumeState?: AgentRecoveryState;
  /** Optional checkpoint directory for atomic `<taskId>-agent-state.json` persistence. */
  checkpointDir?: string;
  /** Optional task ID associated with recovery state persistence. */
  taskId?: string;
  /** Optional transient LLM retry backoff schedule (ms). */
  retryBackoffMs?: readonly number[];
  /** Optional callback fired whenever forward progress advances. */
  onProgress?: () => void;
  /** Model client override. */
  modelClient?: AgentModelClient;
  /** Model name override. */
  model?: string;
  /** Optional sampling overrides. */
  sampling?: Partial<AgentSamplingOptions>;
  /** Optional static repo instructions overriding AGENTS.md discovery. */
  repoInstructions?: string;
  /** Optional verifier override. */
  verifier?: (
    input: VerifyAgentWorkInput
  ) => AgentVerificationResult | Promise<AgentVerificationResult>;
  /** Optional stream event callback. */
  onEvent?: (event: AgentLoopEvent) => void;
  /** Optional heartbeat callback fired during long-running tool calls. */
  onHeartbeat?: (toolName: string, elapsedMs: number) => void;
  /** Optional per-turn usage callback for live token telemetry. */
  onUsage?: (usage: AgentUsage & { model?: string; turn: number; compactions?: number }) => void;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Optional environment overrides for budgets/sampling. */
  env?: Record<string, string | undefined>;
  /** Required progress file path passed into the system prompt. */
  progressFile?: string;
  maxTurns?: number;
  maxDurationMs?: number;
  turnBudgetTokens?: number;
  maxIdenticalRepeats?: number;
  maxCycleRepeats?: number;
  maxIdenticalErrorRepeats?: number;
  maxVerifyFailures?: number;
  staleTurns?: number;
  explorationNudgeTurns?: number;
  explorationDirectiveTurns?: number;
  progressNudgeTurns?: number;
  idleBlockTurns?: number;
  compactionThresholdChars?: number;
  compactionKeepRecentTurns?: number;
  compactionRearmDeltaChars?: number;
}

type AgentExecutionTraceItem = ExecutionTraceItem & {
  status?: "running" | "completed" | "error";
};

function buildTraceArgs(event: AgentLoopEvent): Record<string, unknown> {
  return {
    ...(event.targetPath ? { path: event.targetPath } : {}),
    ...(event.commandPreview ? { command: event.commandPreview } : {}),
    ...(event.cwd ? { cwd: event.cwd } : {}),
  };
}

function mapAgentEventToPhase(event: AgentLoopEvent): {
  phase: BuilderActivityPhase;
  tool?: string;
} {
  switch (event.type) {
    case "turn_start":
    case "assistant":
    case "compaction":
      return { phase: "thinking" };
    case "tool_start":
    case "tool_result":
      if (
        event.toolName === "write_file" ||
        event.toolName === "edit_file" ||
        event.toolName === "host_write_file" ||
        event.toolName === "host_replace_string"
      ) {
        return { phase: "editing", tool: event.toolName };
      }
      if (event.toolName === "run_command" || event.toolName === "host_run_powershell") {
        return { phase: "testing", tool: event.toolName };
      }
      return { phase: "thinking", tool: event.toolName };
    case "verify":
    case "finished":
      return { phase: "testing", tool: "verifier" };
    case "blocked":
    case "budget_exhausted":
      return { phase: "blocked" };
  }
}

function firstLineSummary(message: string): string {
  return (message || "").split(/\r?\n/)[0].trim().slice(0, 200);
}

/**
 * Bridges AgentLoopEvent callbacks onto the unified thread stream as a single
 * assistant ChatMessage alongside the builderActivity heartbeat and
 * touchActiveTurn liveness.
 */
export function createAgentStreamEmitter(
  options: AgentStreamEmitterOptions
): (event: AgentLoopEvent) => void {
  const { task, threadsDirectory, onPersist } = options;
  const threadId = options.threadId ?? task.threadId;
  const assistantMessageId = `msg-${task.taskId}-progress`;
  const traces: AgentExecutionTraceItem[] = [];
  const runningStartMs = new Map<number, number>();
  let thoughtText = "";
  let lastPersistMs = 0;
  let content = "";
  let messageStatus: ThreadMessage["status"] = "streaming";

  const persistThreadMessage = (
    timestamp: string,
    hb?: BuilderActivityHeartbeat,
    force = false
  ) => {
    if (!threadId) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastPersistMs < 500) {
      return;
    }
    lastPersistMs = nowMs;
    try {
      const store = new ThreadStore(threadsDirectory);
      store.upsertMessage(threadId, {
        id: assistantMessageId,
        role: "assistant",
        taskId: task.taskId,
        status: messageStatus,
        traces: traces.map((t) => ({ ...t })),
        thought: thoughtText,
        content,
        timestamp,
      });
      if (hb) {
        store.upsertTaskProgress(threadId, task.taskId, {
          builderActivity: hb,
        });
      }
    } catch {
      // Best-effort unified stream persistence
    }
  };

  const startedAt = new Date().toISOString();
  if (threadId) {
    activeExecutionSet.add(threadId);
    markTurnActive(threadId, startedAt);
  }
  persistThreadMessage(startedAt, undefined, true);

  return (event: AgentLoopEvent) => {
    const { phase, tool } = mapAgentEventToPhase(event);
    const hb = recordBuilderActivity({
      taskId: task.taskId,
      threadId,
      phase,
      activity: event.message,
      targetFile: event.targetPath,
      tool,
    });
    task.builderActivity = hb;
    task.updatedAt = hb.lastActivityAt;

    if (threadId) {
      touchActiveTurn(threadId, threadsDirectory);
    }

    const updateTraceResult = (toolName: string) => {
      let matchIdx = -1;
      for (let i = traces.length - 1; i >= 0; i--) {
        if (traces[i].status === "running" && traces[i].tool === toolName) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx === -1 && toolName !== "verifier") {
        for (let i = traces.length - 1; i >= 0; i--) {
          if (traces[i].status === "running") {
            matchIdx = i;
            break;
          }
        }
      }
      const summary = firstLineSummary(event.message);
      const isErr = event.ok === false;
      if (matchIdx >= 0) {
        const started = runningStartMs.get(matchIdx);
        runningStartMs.delete(matchIdx);
        traces[matchIdx] = {
          ...traces[matchIdx],
          result: summary,
          durationMs: started !== undefined ? Math.max(0, Date.now() - started) : 0,
          status: isErr ? "error" : "completed",
          isError: isErr,
        };
      } else {
        traces.push({
          tool: toolName,
          args: buildTraceArgs(event),
          result: summary,
          durationMs: 0,
          timestamp: hb.lastActivityAt,
          round: event.turn,
          status: isErr ? "error" : "completed",
          isError: isErr,
        });
      }
    };

    switch (event.type) {
      case "tool_start": {
        const idx = traces.length;
        runningStartMs.set(idx, Date.now());
        traces.push({
          tool: event.toolName || "tool",
          args: buildTraceArgs(event),
          result: null,
          durationMs: 0,
          timestamp: hb.lastActivityAt,
          round: event.turn,
          status: "running",
        });
        break;
      }
      case "tool_result":
        updateTraceResult(event.toolName || "tool");
        break;
      case "verify":
        updateTraceResult("verifier");
        break;
      case "assistant": {
        if (event.message) {
          thoughtText += event.message;
        }
        break;
      }
      case "finished":
      case "blocked":
      case "budget_exhausted":
        messageStatus = "completed";
        content = (event.message || "").trim();
        if (threadId) {
          activeExecutionSet.delete(threadId);
          clearTurnActive(threadId);
        }
        task.journal = task.journal || [];
        task.journal.push({
          timestamp: hb.lastActivityAt,
          role: event.type === "finished" ? "builder" : "supervisor",
          action: `agent:${event.type}`,
          message: event.message,
          data: {
            turn: event.turn,
            type: event.type,
            ...(event.ok !== undefined ? { ok: event.ok } : {}),
          },
        });
        break;
      default:
        break;
    }

    const forcePersist = event.type !== "assistant";
    persistThreadMessage(hb.lastActivityAt, hb, forcePersist);

    if (
      (event.type === "tool_result" &&
        event.ok &&
        (event.toolName === "write_file" ||
          event.toolName === "edit_file" ||
          event.toolName === "host_write_file" ||
          event.toolName === "host_replace_string")) ||
      event.type === "verify" ||
      event.type === "finished" ||
      event.type === "blocked" ||
      event.type === "budget_exhausted"
    ) {
      onPersist?.();
    }
  };
}

/**
 * Determines whether host tools should be exposed for a given turn scope.
 */
export function isDirectHostToolsEnabled(options: {
  scope?: TaskScope;
  hostAccess?: boolean;
  isScheduled?: boolean;
  isSubagent?: boolean;
  hostSettingsEnabled?: boolean;
}): boolean {
  if (options.isScheduled || options.isSubagent) return false;
  if (options.scope !== "HOST") return false;
  if (options.hostAccess !== true) return false;
  const settingsEnabled =
    options.hostSettingsEnabled !== undefined
      ? options.hostSettingsEnabled
      : getHostSettings().hostAccessEnabled;
  return settingsEnabled === true;
}
