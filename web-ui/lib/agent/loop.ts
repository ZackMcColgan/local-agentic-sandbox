import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  recordBuilderActivity,
  type BuilderActivityHeartbeat,
  type BuilderActivityPhase,
} from "../subagents/builderActivity";
import type { ExecutionTraceItem } from "../../components/ExecutionTrace";
import type { ReasoningEffort } from "../../config/models";
import { CHAT_CONTEXT_BUDGET_TOKENS, estimateTokens } from "../contextBudget";
import { executeHostTool } from "../hostMode";
import {
  activeExecutionSet,
  clearTurnActive,
  markTurnActive,
  touchActiveTurn,
  ThreadStore,
} from "../threads/threadStore";
import type { ThreadMessage } from "../threads/types";
import type { EvidenceArtifacts } from "../evidenceCompletion";
import { getHostSettings } from "../hostSettings";
import type { TaskManifest, TaskScope } from "../subagents/types";
import {
  assistantMessageFromTurn,
  createOpenAiModelClient,
  type AgentMessage,
  type AgentModelClient,
  type AgentSamplingOptions,
  type AgentToolCall,
  type AgentUsage,
} from "./modelClient";
import {
  executeAgentHostTool,
  executeAgentToolAsync,
  executeAgentWebResearchTool,
  getAgentToolSchemas,
  isHostAgentToolName,
  isWebResearchAgentToolName,
  type HostToolExecutor,
  type WebResearchToolExecutor,
} from "./tools";
import {
  buildAgentSystemPrompt,
  compactAgentMessages,
  COMPACTION_KEEP_RECENT_TURNS,
  COMPACTION_REARM_DELTA_CHARS,
  DEFAULT_IMAGE_STRIP_TRIGGER,
  DEFAULT_MAX_RECENT_FULL_IMAGES,
  emergencyCompactAgentMessages,
  measureMessagesChars,
  resolveCompactionThresholdChars,
  stripOldImagePayloads,
} from "./context";
import { isProgressBookkeepingPath, resolveVisualVerificationRequirement } from "./visualGate";
import {
  extractEvidencePathCandidates,
  extractHostWorkspaceRoots,
  mergeHostWorkspaceRoots,
  probeHostWorkspaceState,
  verifyHostEvidencePaths,
  type HostWorkspaceSnapshot,
} from "./hostProgress";
import {
  buildColdRecoveryCapsule,
  repairCrashedMessageTail,
  saveAgentRecoveryState,
  type AgentRecoveryAction,
  type AgentRecoveryState,
} from "./recoveryState";
import {
  collectChangedFiles,
  collectHostEvidenceItems,
  computeWorktreeSnapshotHash,
  getGitHeadSha,
  verifyAgentWork,
  type AgentVerificationResult,
  type VerifyAgentWorkInput,
} from "./verifier";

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

function isTransientModelError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /\bHTTP\s+4(?:00|01|03|04|22)\b/i.test(msg) ||
    /\bstatus[:\s]+4(?:00|01|03|04|22)\b/i.test(msg)
  ) {
    return false;
  }
  if (/invalid\s+schema|json\s+schema|bad\s+request/i.test(msg)) {
    return false;
  }
  return (
    /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_SOCKET|fetch failed|network error|socket hang up|aborted due to timeout|restarting|loading model/i.test(
      msg
    ) || /\bHTTP\s+5(?:00|02|03|04)\b/i.test(msg)
  );
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (typeof t.unref === "function") t.unref();
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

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
  /** Optional base commit SHA for verifier diff detection (defaults to HEAD at loop start). */
  baseSha?: string;
  /** Task execution scope (e.g. "PROJECT", "HOST"). HOST scope does not require git worktree changes. */
  scope?: TaskScope;
  /** Whether host access is enabled for this task. */
  hostAccess?: boolean;
  /** Scheduled tasks are always denied host tools regardless of scope/hostAccess. */
  isScheduled?: boolean;
  /** Subagent tasks are always denied host tools regardless of scope/hostAccess. */
  isSubagent?: boolean;
  /** Optional host bridge executor override for tests/DI (defaults to hostMode.executeHostTool). */
  hostToolExecutor?: HostToolExecutor;
  /** Optional browser-mcp Layer 1-2 executor override for tests/DI (defaults to connectMcpClient(getBrowserMcpUrl())). */
  webResearchExecutor?: WebResearchToolExecutor;
  /** Optional browser-mcp URL override for background agent Layer 1-2 calls. */
  browserMcpUrl?: string;
  /** Optional explicit Windows host workspace root for read-only progress probing. */
  hostWorkspaceRoot?: string;
  /** When true on HOST scope, finish requires verified evidence (in-loop retry feedback before blocking). */
  evidenceRequired?: boolean;
  /** When true on HOST scope, finish requires a host_read_image inspection after the last host file edit. */
  visualVerificationRequired?: boolean;
  /** Optional explicit visual criteria declared for HOST tasks (enables visual finish gate). */
  visualCriteria?: readonly string[];
  /** Maximum recent full-fidelity screenshots retained after an image-strip sweep (default 2). */
  maxRecentImages?: number;
  /** High-water count of screenshots before batch-stripping old ones (default 6, preserves KV cache). */
  imageStripTriggerCount?: number;
  /** Structured evidence artifacts recorded on the task (counts as progress/completion evidence for HOST scope). */
  evidenceArtifacts?: EvidenceArtifacts | null;
  /** Optional dynamic host progress/evidence collector (e.g. host file diffs or evidence artifacts outside the worktree). */
  collectHostEvidence?: () => readonly string[] | EvidenceArtifacts | null | undefined;
  /** Optional JSONL path for per-turn durable token telemetry. */
  tokenLogPath?: string;
  /** Optional physical context window tokens for scaling KV-aware compaction threshold. */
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
  /** Optional callback fired whenever forward progress advances (resets recovery cap). */
  onProgress?: () => void;
  /** Model client override (defaults to OpenAI-compatible POST /v1/chat/completions client). */
  modelClient?: AgentModelClient;
  /** Model name override. */
  model?: string;
  /** Optional sampling overrides. */
  sampling?: Partial<AgentSamplingOptions>;
  /** Optional static repo instructions overriding AGENTS.md discovery. */
  repoInstructions?: string;
  /** Optional verifier override (defaults to verifyAgentWork). */
  verifier?: (
    input: VerifyAgentWorkInput
  ) => AgentVerificationResult | Promise<AgentVerificationResult>;
  /** Optional stream event callback (e.g. from createAgentStreamEmitter). */
  onEvent?: (event: AgentLoopEvent) => void;
  /** Optional heartbeat callback fired during long-running tool calls. */
  onHeartbeat?: (toolName: string, elapsedMs: number) => void;
  /** Optional per-turn usage callback for live token telemetry. */
  onUsage?: (usage: AgentUsage & { model?: string; turn: number; compactions?: number }) => void;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Optional environment overrides for budgets/sampling. */
  env?: Record<string, string | undefined>;
  /** Required progress file path passed into the system prompt (default: progress.md). */
  progressFile?: string;
  /** Optional explicit turn cap (no blunt default cap). */
  maxTurns?: number;
  /** Optional opt-in wall-clock time ceiling in ms (no default kill). */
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

const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;

function extractSnapshotEntryPath(entry: string): string {
  const afterPipe = entry.includes("|") ? entry.split("|").slice(1).join("|") : entry;
  // Entries look like "rel/path.ts:1234:5678" or "C:\dir\file.html:1234:5678".
  // Strip trailing ":size:mtime" numeric metadata while preserving Windows drive colon.
  return afterPipe.replace(/(?::\d+){1,2}$/, "").trim();
}

function computeNonImageWorkspaceSignature(
  snap: HostWorkspaceSnapshot | null,
  progressFile: string
): string {
  if (!snap) return "";
  const filterEntries = (entries: readonly string[] | undefined): string[] => {
    if (!Array.isArray(entries)) return [];
    const kept: string[] = [];
    for (const entry of entries) {
      const cleanPath = extractSnapshotEntryPath(entry);
      if (!cleanPath) continue;
      if (IMAGE_FILE_EXT_RE.test(cleanPath)) continue;
      if (isProgressBookkeepingPath(cleanPath, progressFile)) continue;
      kept.push(entry);
    }
    return kept.sort();
  };

  const gitFiltered = filterEntries(snap.gitChangedFiles);
  const nonGitFiltered = filterEntries(snap.nonGitFiles);
  const hash = crypto.createHash("sha256");
  hash.update(snap.gitHead || "", "utf8");
  hash.update("\0GIT\0");
  for (const item of gitFiltered) {
    hash.update(item, "utf8");
    hash.update("\0");
  }
  hash.update("\0NONGIT\0");
  for (const item of nonGitFiltered) {
    hash.update(item, "utf8");
    hash.update("\0");
  }
  return hash.digest("hex");
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return parsed;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalizeJsonValue(record[key]);
    }
    return sorted;
  }
  return value;
}

function normalizedCallArgsSignature(call: AgentToolCall): string {
  if (call.arguments !== undefined && !call.parseError) {
    return JSON.stringify(canonicalizeJsonValue(call.arguments));
  }
  const trimmed = (call.rawArguments ?? "").trim();
  if (!call.parseError && trimmed) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return JSON.stringify(canonicalizeJsonValue(parsed));
      }
    } catch {
      // Fall back to trimmed rawArguments below
    }
  }
  return trimmed;
}

function toolCallSetSignature(calls: readonly AgentToolCall[]): string {
  return JSON.stringify(calls.map((c) => [c.name, normalizedCallArgsSignature(c)]));
}

function extractTargetPath(call: AgentToolCall): string | undefined {
  const candidate = call.arguments?.path;
  return typeof candidate === "string" && candidate.trim().length > 0
    ? candidate.trim()
    : undefined;
}

function extractCommandPreview(call: AgentToolCall): string | undefined {
  if (call.name !== "host_run_powershell" && call.name !== "run_command") return undefined;
  const cmd = call.arguments?.command;
  if (typeof cmd !== "string") return undefined;
  const collapsed = cmd.replace(/\s+/g, " ").trim();
  return collapsed ? collapsed.slice(0, 240) : undefined;
}

function extractCwd(call: AgentToolCall): string | undefined {
  const candidate = call.arguments?.cwd;
  return typeof candidate === "string" && candidate.trim().length > 0
    ? candidate.trim()
    : undefined;
}

function formatToolResultSummary(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  if (/^exit=\d+$/.test(lines[0]) && lines.length > 1) {
    return `${lines[0]} ${lines[1]}`.slice(0, 200);
  }
  if (lines[0].startsWith("TIMEOUT after ") && lines.length > 1) {
    const body = lines.find(
      (line) => !line.startsWith("TIMEOUT after ") && !/^exit=-?\d+$/.test(line)
    );
    return body ? `${lines[0]} ${body}`.slice(0, 200) : lines[0].slice(0, 200);
  }
  return lines[0].slice(0, 200);
}

function buildTraceArgs(event: AgentLoopEvent): Record<string, unknown> {
  return {
    ...(event.targetPath ? { path: event.targetPath } : {}),
    ...(event.commandPreview ? { command: event.commandPreview } : {}),
    ...(event.cwd ? { cwd: event.cwd } : {}),
  };
}

function appendTokenLogLine(
  tokenLogPath: string | undefined,
  record: Record<string, unknown>
): void {
  if (!tokenLogPath) return;
  try {
    fs.mkdirSync(path.dirname(tokenLogPath), { recursive: true });
    fs.appendFileSync(tokenLogPath, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // Non-fatal telemetry write failure
  }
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

type AgentExecutionTraceItem = ExecutionTraceItem & {
  status?: "running" | "completed" | "error";
};

function firstLineSummary(message: string): string {
  return (message || "").split(/\r?\n/)[0].trim().slice(0, 200);
}

/**
 * Bridges AgentLoopEvent callbacks onto the unified thread stream as a single
 * assistant ChatMessage (status, thought, traces[], content) alongside the
 * builderActivity heartbeat and touchActiveTurn liveness. Terminal milestones
 * (finished/blocked/budget_exhausted) remain in task.journal for auditability.
 */
export function createAgentStreamEmitter(
  options: AgentStreamEmitterOptions
): (event: AgentLoopEvent) => void {
  const { task, threadsDirectory, onPersist } = options;
  const threadId = options.threadId ?? task.threadId;
  const assistantMessageId = `msg-${task.taskId}-progress`;
  const traces: AgentExecutionTraceItem[] = [];
  const runningStartMs = new Map<number, number>();
  const thoughtChunks: string[] = [];
  let content = "";
  let messageStatus: ThreadMessage["status"] = "streaming";

  const persistThreadMessage = (timestamp: string, hb?: BuilderActivityHeartbeat) => {
    if (!threadId) return;
    try {
      const store = new ThreadStore(threadsDirectory);
      store.upsertMessage(threadId, {
        id: assistantMessageId,
        role: "assistant",
        taskId: task.taskId,
        status: messageStatus,
        traces: traces.map((t) => ({ ...t })),
        thought: thoughtChunks.join("\n\n"),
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

  // Seed one streaming assistant message at run start and mark the thread live
  // so ThreadStore.getThread() keeps status "streaming" while the loop runs.
  const startedAt = new Date().toISOString();
  if (threadId) {
    activeExecutionSet.add(threadId);
    markTurnActive(threadId, startedAt);
  }
  persistThreadMessage(startedAt);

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
        const prose = (event.message || "").trim();
        if (prose) {
          thoughtChunks.push(prose);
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

    persistThreadMessage(hb.lastActivityAt, hb);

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
 * Determines whether the direct executor should expose host bridge tools.
 * Requires scope === "HOST", hostAccess === true, hostAccessEnabled setting ON,
 * and neither scheduled nor subagent execution.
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

/**
 * Executes the clean-sheet agent loop inside worktreeRoot.
 * Single while loop: budget check -> compact -> model call -> sequential tool
 * execution (or external verification on zero tool calls). Never runs git commit.
 */
export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentRunResult> {
  const env = options.env ?? process.env;
  const maxTurns =
    options.maxTurns !== undefined && Number.isInteger(options.maxTurns) && options.maxTurns > 0
      ? options.maxTurns
      : undefined;
  const maxDurationMs =
    options.maxDurationMs !== undefined &&
    Number.isFinite(options.maxDurationMs) &&
    options.maxDurationMs > 0
      ? options.maxDurationMs
      : env.AGENT_MAX_DURATION_MS && env.AGENT_MAX_DURATION_MS.trim().length > 0
        ? parsePositiveIntEnv(env.AGENT_MAX_DURATION_MS, 0) || undefined
        : undefined;
  const turnBudgetTokens =
    options.turnBudgetTokens ??
    parsePositiveIntEnv(
      env.AGENT_TURN_BUDGET_TOKENS ?? env.AGENT_CONTEXT_BUDGET_TOKENS,
      DEFAULT_AGENT_TURN_BUDGET_TOKENS
    );
  const maxIdenticalRepeats = options.maxIdenticalRepeats ?? DEFAULT_MAX_IDENTICAL_REPEATS;
  const maxCycleRepeats = options.maxCycleRepeats ?? DEFAULT_MAX_CYCLE_REPEATS;
  const maxIdenticalErrorRepeats =
    options.maxIdenticalErrorRepeats ?? DEFAULT_MAX_IDENTICAL_ERROR_REPEATS;
  const maxVerifyFailures = options.maxVerifyFailures ?? DEFAULT_MAX_VERIFY_FAILURES;
  const staleTurnsThreshold =
    options.staleTurns ?? parsePositiveIntEnv(env.AGENT_STALE_TURNS, DEFAULT_AGENT_STALE_TURNS);
  const explorationNudgeTurns =
    options.explorationNudgeTurns ??
    parsePositiveIntEnv(env.AGENT_EXPLORATION_NUDGE_TURNS, DEFAULT_AGENT_EXPLORATION_NUDGE_TURNS);
  const explorationDirectiveTurns =
    options.explorationDirectiveTurns ??
    parsePositiveIntEnv(
      env.AGENT_EXPLORATION_DIRECTIVE_TURNS,
      DEFAULT_AGENT_EXPLORATION_DIRECTIVE_TURNS
    );
  const progressNudgeTurns =
    options.progressNudgeTurns ??
    parsePositiveIntEnv(env.AGENT_PROGRESS_NUDGE_TURNS, DEFAULT_AGENT_PROGRESS_NUDGE_TURNS);
  const idleBlockTurns =
    options.idleBlockTurns ??
    parsePositiveIntEnv(env.AGENT_IDLE_BLOCK_TURNS, DEFAULT_AGENT_IDLE_BLOCK_TURNS);
  const compactionThresholdChars =
    options.compactionThresholdChars ??
    (env.AGENT_COMPACTION_THRESHOLD_CHARS && env.AGENT_COMPACTION_THRESHOLD_CHARS.trim().length > 0
      ? parsePositiveIntEnv(
          env.AGENT_COMPACTION_THRESHOLD_CHARS,
          resolveCompactionThresholdChars(options.contextWindowTokens ?? turnBudgetTokens)
        )
      : resolveCompactionThresholdChars(options.contextWindowTokens ?? turnBudgetTokens));
  const compactionKeepRecentTurns =
    options.compactionKeepRecentTurns ?? COMPACTION_KEEP_RECENT_TURNS;
  const compactionRearmDeltaChars =
    options.compactionRearmDeltaChars ??
    Math.max(COMPACTION_REARM_DELTA_CHARS, Math.floor(compactionThresholdChars * 0.15));
  const progressFile = options.progressFile?.trim() || "progress.md";
  const hostProbeEnabled = env.AGENT_HOST_PROGRESS_PROBE !== "false";
  const loopStartedAt = Date.now();

  const modelClient =
    options.modelClient ??
    createOpenAiModelClient({
      model: options.model,
      env,
    });
  const verify = options.verifier ?? verifyAgentWork;
  const baseSha = options.baseSha ?? getGitHeadSha(options.worktreeRoot);

  const resumeState = options.resumeState;
  const recoveryCheckpointDir = options.checkpointDir;
  const recoveryTaskId = options.taskId ?? resumeState?.taskId;
  const fastTestMode =
    process.env.FAST_GRAPH_TEST === "1" || process.env.FAST_GRAPH_TEST === "true";
  const retryBackoffMs =
    options.retryBackoffMs ?? (fastTestMode ? [] : DEFAULT_TRANSIENT_RETRY_BACKOFF_MS);
  const hostToolsEnabled = isDirectHostToolsEnabled({
    scope: options.scope,
    hostAccess: options.hostAccess,
    isScheduled: Boolean(options.isScheduled || resumeState?.isScheduled),
    isSubagent: Boolean(options.isSubagent || resumeState?.isSubagent),
  });
  const toolSchemas = getAgentToolSchemas({ hostToolsEnabled });

  const systemPrompt = buildAgentSystemPrompt(options.worktreeRoot, {
    repoInstructions: options.repoInstructions,
    hostToolsEnabled,
    progressFile: options.progressFile,
  });

  const repairedWarmMessages = resumeState ? repairCrashedMessageTail(resumeState.messages) : null;
  let messages: AgentMessage[] = repairedWarmMessages
    ? [
        ...repairedWarmMessages,
        {
          role: "user",
          content: `[CRASH RECOVERY RESUME #${resumeState!.resumeGeneration}]: Process restarted at turn ${resumeState!.turn}.${resumeState!.lastError ? ` Last error: ${resumeState!.lastError}.` : ""} Inspect ${progressFile} and continue from current state without redoing finished work.`,
        },
      ]
    : resumeState
      ? [
          { role: "system", content: systemPrompt },
          { role: "user", content: options.taskGoal },
          { role: "user", content: buildColdRecoveryCapsule(resumeState) },
        ]
      : [
          { role: "system", content: systemPrompt },
          { role: "user", content: options.taskGoal },
        ];

  const usage: AgentRunUsage = {
    promptTokens: resumeState?.usage.promptTokens ?? 0,
    completionTokens: resumeState?.usage.completionTokens ?? 0,
    totalTokens: resumeState?.usage.totalTokens ?? 0,
    cachedTokens: resumeState?.usage.cachedTokens ?? 0,
    reasoningTokens: resumeState?.usage.reasoningTokens ?? 0,
    compactions: resumeState?.compactions ?? 0,
    roundPromptTokens: resumeState ? [...resumeState.usage.roundPromptTokens] : [],
    model: options.model ?? resumeState?.model,
  };

  const isHostScope = options.scope === "HOST";
  const visualRequirement = resolveVisualVerificationRequirement({
    scope: options.scope,
    taskGoal: options.taskGoal,
    visualVerificationRequired:
      options.visualVerificationRequired ?? resumeState?.visualVerificationRequired,
    visualCriteria: options.visualCriteria ?? resumeState?.visualCriteria,
  });
  const hostMutatedPaths = new Set<string>(resumeState?.hostMutatedPaths ?? []);
  const hostMutationDigests = new Map<string, string>(
    Object.entries(resumeState?.hostMutationDigests ?? {})
  );
  const hostEvidenceCandidates = new Set<string>(resumeState?.hostEvidence ?? []);
  const inspectedImagePaths = new Set<string>(resumeState?.inspectedImagePaths ?? []);
  let hostActionSeq = resumeState?.hostActionSeq ?? 0;
  let lastHostEditSeq = resumeState?.lastHostEditSeq ?? 0;
  let lastImageInspectSeq = resumeState?.lastImageInspectSeq ?? 0;
  let lastHostEditPath = resumeState?.lastHostEditPath;
  let lastInspectedImagePath = resumeState?.lastInspectedImagePath;
  let snapshotSigAtLastInspect: string | undefined;
  let ranPowerShellAfterLastInspect = false;
  const maxRecentImages = options.maxRecentImages ?? DEFAULT_MAX_RECENT_FULL_IMAGES;
  const imageStripTriggerCount = Math.max(
    maxRecentImages,
    options.imageStripTriggerCount ?? DEFAULT_IMAGE_STRIP_TRIGGER
  );
  const recentRecoveryActions: AgentRecoveryAction[] = resumeState
    ? [...resumeState.recentActions]
    : [];
  let consecutiveResumesWithoutProgress = resumeState?.consecutiveResumesWithoutProgress ?? 0;
  let lastProgressAt = resumeState?.lastProgressAt;
  let lastProgressTurn = resumeState?.lastProgressTurn ?? 0;
  let lastRecoveryError = resumeState?.lastError;
  const effectiveHostToolExecutor: HostToolExecutor | undefined = hostToolsEnabled
    ? (options.hostToolExecutor ??
      ((tool, toolArgs) =>
        executeHostTool(tool, toolArgs, undefined, undefined, undefined, {
          ownerKey: options.taskId,
          signal: options.signal,
        })))
    : undefined;
  let observedHostRoots = mergeHostWorkspaceRoots(
    [],
    [
      ...(options.hostWorkspaceRoot ? [options.hostWorkspaceRoot] : []),
      ...(resumeState?.hostWorkspaceRoot ? [resumeState.hostWorkspaceRoot] : []),
      ...extractHostWorkspaceRoots(options.taskGoal),
    ]
  );
  let observedHostCwd = observedHostRoots[0];
  let lastHostSnapshot: HostWorkspaceSnapshot | null = null;
  let hostBaseSha: string | undefined = resumeState?.hostBaseSha;

  const registerHostRoot = (candidate: string | undefined): void => {
    if (!candidate) return;
    const next = mergeHostWorkspaceRoots(observedHostRoots, [candidate]);
    if (next.length !== observedHostRoots.length) {
      observedHostRoots = next;
      observedHostCwd = observedHostRoots[0];
    }
  };

  const canProbeHost = (): boolean =>
    isHostScope &&
    hostToolsEnabled &&
    hostProbeEnabled &&
    Boolean(effectiveHostToolExecutor && observedHostRoots.length > 0);

  const refreshHostSnapshot = async (): Promise<HostWorkspaceSnapshot | null> => {
    if (!canProbeHost() || !effectiveHostToolExecutor || observedHostRoots.length === 0) {
      return null;
    }
    const snap = await probeHostWorkspaceState({
      hostToolsEnabled,
      hostWorkspaceRoot: observedHostCwd,
      hostWorkspaceRoots: observedHostRoots,
      progressFile,
      hostToolExecutor: effectiveHostToolExecutor,
    });
    if (snap) {
      lastHostSnapshot = snap;
      if (!hostBaseSha && snap.gitHead) {
        hostBaseSha = snap.gitHead;
      }
      if (snap.progressFileExists && snap.progressFilePath) {
        hostEvidenceCandidates.add(snap.progressFilePath);
      }
      if (snap.progressFiles) {
        for (const pf of snap.progressFiles) {
          if (pf.path) hostEvidenceCandidates.add(pf.path);
        }
      }
      for (const entry of snap.gitChangedFiles) {
        const pipeSplit = entry.includes("|") ? entry.split("|")[1] || entry : entry;
        const cleanRel = pipeSplit.split(":")[0]?.trim();
        if (cleanRel) hostEvidenceCandidates.add(cleanRel);
      }
    }
    return snap;
  };

  if (canProbeHost()) {
    await refreshHostSnapshot();
  }

  const readCurrentHostEvidence = (): string[] => {
    const mutated = Array.from(hostMutatedPaths);
    const collected = options.collectHostEvidence?.();
    if (Array.isArray(collected)) {
      return collectHostEvidenceItems({
        evidenceArtifacts: options.evidenceArtifacts,
        hostEvidence: [...collected, ...mutated],
      });
    }
    if (collected && typeof collected === "object") {
      const dynamicArtifacts = collected as EvidenceArtifacts;
      return collectHostEvidenceItems({
        evidenceArtifacts: {
          files: [...(options.evidenceArtifacts?.files || []), ...(dynamicArtifacts.files || [])],
          screenshots: [
            ...(options.evidenceArtifacts?.screenshots || []),
            ...(dynamicArtifacts.screenshots || []),
          ],
          artifacts: [
            ...(options.evidenceArtifacts?.artifacts || []),
            ...(dynamicArtifacts.artifacts || []),
          ],
        },
        hostEvidence: mutated,
      });
    }
    return collectHostEvidenceItems({
      evidenceArtifacts: options.evidenceArtifacts,
      hostEvidence: mutated,
    });
  };

  const computeProgressSnapshotHash = (
    precomputedFiles?: readonly string[],
    hostEvidence?: readonly string[]
  ): string => {
    if (!isHostScope) {
      return computeWorktreeSnapshotHash(options.worktreeRoot, baseSha, precomputedFiles);
    }
    const items = hostEvidence ? [...hostEvidence].sort() : readCurrentHostEvidence().sort();
    const digests = Array.from(hostMutationDigests.entries()).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    const snapHash = lastHostSnapshot?.snapshotHash || "";
    if (items.length === 0 && digests.length === 0 && !snapHash) {
      return "";
    }
    const hash = crypto.createHash("sha256");
    hash.update("HOST\0", "utf8");
    for (const item of items) {
      hash.update(item, "utf8");
      hash.update("\0");
    }
    hash.update("\0MUT\0");
    for (const [mutPath, mutDigest] of digests) {
      hash.update(mutPath, "utf8");
      hash.update("=");
      hash.update(mutDigest, "utf8");
      hash.update("\0");
    }
    if (snapHash) {
      hash.update("\0SNAP\0");
      hash.update(snapHash, "utf8");
    }
    return hash.digest("hex");
  };

  let turns = resumeState?.turn ?? 0;
  let verifyFailures = 0;
  let lastCallSignature: string | null = null;
  let identicalRepeatCount = 0;
  const recentCallSignatures: string[] = [];
  let lastErrorSignature: string | null = null;
  let identicalErrorCount = 0;
  let nudgeSentForIdleWindow = resumeState?.nudgeSentForCurrentIdleWindow ?? false;
  let readOnlyStreak = resumeState?.readOnlyStreak ?? 0;
  let explorationNudgeSent = resumeState?.explorationNudgeSentForWindow ?? false;
  let explorationDirectiveSent = resumeState?.explorationDirectiveSentForWindow ?? false;
  let lastMeasuredPromptTokens: number | undefined;
  let compactionRearmFloorChars = resumeState?.compactionRearmFloorChars ?? 0;
  let lastSnapshotHash = resumeState?.lastSnapshotHash || computeProgressSnapshotHash();
  let staleTurns = resumeState?.staleTurns ?? 0;

  const persistRecoveryState = (extraError?: string) => {
    if (!recoveryCheckpointDir || !recoveryTaskId) return;
    if (extraError !== undefined) {
      lastRecoveryError = extraError;
    }
    try {
      saveAgentRecoveryState(recoveryCheckpointDir, {
        schemaVersion: 1,
        taskId: recoveryTaskId,
        goal: options.taskGoal,
        scope: options.scope,
        hostAccess: options.hostAccess,
        isScheduled: Boolean(options.isScheduled || resumeState?.isScheduled) || undefined,
        isSubagent: Boolean(options.isSubagent || resumeState?.isSubagent) || undefined,
        evidenceRequired: options.evidenceRequired,
        ...(visualRequirement.required ? { visualVerificationRequired: true } : {}),
        ...(options.visualCriteria && options.visualCriteria.length > 0
          ? { visualCriteria: [...options.visualCriteria] }
          : resumeState?.visualCriteria
            ? { visualCriteria: [...resumeState.visualCriteria] }
            : {}),
        model: usage.model,
        worktreeRoot: options.worktreeRoot,
        hostWorkspaceRoot: observedHostCwd,
        baseSha,
        hostBaseSha,
        progressFile,
        turn: turns,
        resumeGeneration: resumeState?.resumeGeneration ?? 0,
        consecutiveResumesWithoutProgress,
        startedAt: resumeState?.startedAt ?? new Date(loopStartedAt).toISOString(),
        lastActivityAt: new Date().toISOString(),
        lastProgressAt,
        lastProgressTurn,
        lastSnapshotHash,
        staleTurns,
        nudgeSentForCurrentIdleWindow: nudgeSentForIdleWindow,
        readOnlyStreak,
        explorationNudgeSentForWindow: explorationNudgeSent,
        explorationDirectiveSentForWindow: explorationDirectiveSent,
        hostMutatedPaths: Array.from(hostMutatedPaths),
        hostMutationDigests: Object.fromEntries(hostMutationDigests.entries()),
        hostEvidence: Array.from(hostEvidenceCandidates).slice(-50),
        inspectedImagePaths: Array.from(inspectedImagePaths).slice(-50),
        hostActionSeq,
        lastHostEditSeq,
        lastImageInspectSeq,
        ...(lastHostEditPath ? { lastHostEditPath } : {}),
        ...(lastInspectedImagePath ? { lastInspectedImagePath } : {}),
        recentActions: recentRecoveryActions,
        lastError: lastRecoveryError,
        compactionRearmFloorChars,
        compactions: usage.compactions,
        usage: {
          promptTokens: usage.promptTokens,
          cachedTokens: usage.cachedTokens,
          completionTokens: usage.completionTokens,
          reasoningTokens: usage.reasoningTokens,
          totalTokens: usage.totalTokens,
          roundPromptTokens: usage.roundPromptTokens,
        },
        messages,
      });
    } catch {
      // Non-fatal recovery state persistence error
    }
  };

  persistRecoveryState();

  const runVerification = async (
    finalMessage: string,
    noChangesNeeded?: boolean
  ): Promise<{ done: AgentRunResult } | { verification: AgentVerificationResult }> => {
    const verifiedDiskEvidence: string[] = [];
    if (isHostScope && canProbeHost() && effectiveHostToolExecutor) {
      const snap = await refreshHostSnapshot();
      if (snap?.gitHead && hostBaseSha && snap.gitHead !== hostBaseSha) {
        verifiedDiskEvidence.push(`commit:${snap.gitHead}`);
      }
      if (snap?.progressFileExists && snap.progressFilePath) {
        verifiedDiskEvidence.push(snap.progressFilePath);
      }
      if (snap?.progressFiles) {
        for (const pf of snap.progressFiles) {
          if (pf.path) verifiedDiskEvidence.push(pf.path);
        }
      }
      if (snap) {
        for (const entry of snap.gitChangedFiles) {
          const pipeSplit = entry.includes("|") ? entry.split("|")[1] || entry : entry;
          const cleanRel = pipeSplit.split(":")[0]?.trim();
          if (cleanRel) verifiedDiskEvidence.push(cleanRel);
        }
      }
      for (const candidate of extractEvidencePathCandidates(finalMessage)) {
        hostEvidenceCandidates.add(candidate);
      }
      if (hostEvidenceCandidates.size > 0) {
        const confirmed = await verifyHostEvidencePaths({
          hostToolsEnabled,
          candidatePaths: Array.from(hostEvidenceCandidates),
          hostWorkspaceRoot: observedHostCwd,
          hostWorkspaceRoots: observedHostRoots,
          hostToolExecutor: effectiveHostToolExecutor,
        });
        verifiedDiskEvidence.push(...confirmed);
      }
      if (
        visualRequirement.required &&
        ranPowerShellAfterLastInspect &&
        lastImageInspectSeq > 0 &&
        snapshotSigAtLastInspect !== undefined
      ) {
        const currentNonImageSig = computeNonImageWorkspaceSignature(snap, progressFile);
        if (currentNonImageSig !== snapshotSigAtLastInspect) {
          hostActionSeq += 1;
          lastHostEditSeq = hostActionSeq;
          lastHostEditPath = "workspace file modified via host_run_powershell";
        }
      }
    }

    const hostEvidence = isHostScope
      ? collectHostEvidenceItems({
          hostEvidence: [...readCurrentHostEvidence(), ...verifiedDiskEvidence],
        })
      : [];
    const verification = await verify({
      repoRoot: options.worktreeRoot,
      baseSha,
      finalMessage,
      ...(options.scope ? { scope: options.scope } : {}),
      ...(options.hostAccess !== undefined ? { hostAccess: options.hostAccess } : {}),
      ...(options.evidenceRequired !== undefined
        ? { evidenceRequired: options.evidenceRequired }
        : {}),
      ...(visualRequirement.required
        ? {
            visualVerificationRequired: true,
            inspectedImagePaths: Array.from(inspectedImagePaths),
            lastHostEditSeq,
            lastImageInspectSeq,
            ...(lastHostEditPath ? { lastHostEditPath } : {}),
            ...(lastInspectedImagePath ? { lastInspectedImagePath } : {}),
          }
        : {}),
      ...(options.evidenceArtifacts !== undefined
        ? { evidenceArtifacts: options.evidenceArtifacts }
        : {}),
      ...(hostEvidence.length > 0 ? { hostEvidence } : {}),
      ...(noChangesNeeded ? { noChangesNeeded: true } : {}),
    });

    options.onEvent?.({
      type: "verify",
      turn: turns,
      ok: verification.ok,
      message: verification.summary,
    });

    if (verification.ok) {
      const summaryProse = finalMessage.trim();
      options.onEvent?.({
        type: "finished",
        turn: turns,
        ok: true,
        message: summaryProse || verification.summary,
      });
      const verifierTestGatePassed =
        verification.testGatePassed ??
        (!verification.noChangesNeeded && verification.changedFiles.length > 0);
      const resolvedHostEvidence =
        verification.hostEvidence && verification.hostEvidence.length > 0
          ? verification.hostEvidence
          : hostEvidence;
      return {
        done: {
          status: "finished",
          changedFiles: verification.changedFiles,
          ...(resolvedHostEvidence.length > 0 ? { hostEvidence: resolvedHostEvidence } : {}),
          turns,
          usage,
          finalMessage,
          verifierTestGatePassed,
          verifierSummary: verification.summary,
          ...(verification.noChangesNeeded ? { noChangesNeeded: true } : {}),
        },
      };
    }

    verifyFailures += 1;
    if (verifyFailures >= maxVerifyFailures) {
      const reason = verification.output || verification.summary;
      options.onEvent?.({
        type: "blocked",
        turn: turns,
        ok: false,
        message: `Verification failed ${verifyFailures}/${maxVerifyFailures} times: ${verification.summary}`,
      });
      return {
        done: {
          status: "blocked",
          reason,
          changedFiles: verification.changedFiles,
          turns,
          usage,
        },
      };
    }

    return { verification };
  };

  while (true) {
    if (options.signal?.aborted) {
      const reason = "Agent loop aborted by caller signal.";
      options.onEvent?.({ type: "blocked", turn: turns, message: reason, ok: false });
      return {
        status: "blocked",
        reason,
        changedFiles: isHostScope ? [] : collectChangedFiles(options.worktreeRoot, baseSha),
        turns,
        usage,
      };
    }

    if (maxDurationMs !== undefined) {
      const elapsedMs = Date.now() - loopStartedAt;
      if (elapsedMs >= maxDurationMs) {
        const reason = `Exceeded hard time ceiling (${elapsedMs}ms/${maxDurationMs}ms).`;
        options.onEvent?.({ type: "budget_exhausted", turn: turns, message: reason, ok: false });
        return {
          status: "budget_exhausted",
          reason,
          changedFiles: isHostScope ? [] : collectChangedFiles(options.worktreeRoot, baseSha),
          turns,
          usage,
        };
      }
    }

    if (maxTurns !== undefined && turns >= maxTurns) {
      const reason = `Exceeded maxTurns budget (${maxTurns}).`;
      options.onEvent?.({ type: "budget_exhausted", turn: turns, message: reason, ok: false });
      return {
        status: "budget_exhausted",
        reason,
        changedFiles: isHostScope ? [] : collectChangedFiles(options.worktreeRoot, baseSha),
        turns,
        usage,
      };
    }

    let compactedThisTurn = false;
    const strippedImages = stripOldImagePayloads(messages, maxRecentImages, {
      triggerAboveImages: imageStripTriggerCount,
    });
    if (strippedImages.strippedCount > 0) {
      messages = strippedImages.messages;
      lastMeasuredPromptTokens = undefined;
      options.onEvent?.({
        type: "compaction",
        turn: turns + 1,
        compactions: usage.compactions,
        message: `Stripped ${strippedImages.strippedCount} older screenshot payload(s) (kept ${strippedImages.keptCount} most recent full-fidelity).`,
      });
    }
    const compacted = compactAgentMessages(messages, {
      thresholdChars: compactionThresholdChars,
      keepRecentTurns: compactionKeepRecentTurns,
      rearmFloorChars: compactionRearmFloorChars,
      rearmDeltaChars: compactionRearmDeltaChars,
    });
    if (compacted.compactedCount > 0) {
      messages = compacted.messages;
      lastMeasuredPromptTokens = undefined;
      compactedThisTurn = true;
      usage.compactions += 1;
      if (compacted.nextRearmFloorChars !== undefined) {
        compactionRearmFloorChars = compacted.nextRearmFloorChars;
      }
      options.onEvent?.({
        type: "compaction",
        turn: turns + 1,
        compactions: usage.compactions,
        message: `Compacted ${compacted.compactedCount} older message/argument payload(s) (context now ${compacted.totalChars} chars).`,
      });
    }

    let estimatedPromptTokens = estimateTokens(messages);
    let currentRoundPromptTokens = Math.max(estimatedPromptTokens, lastMeasuredPromptTokens ?? 0);
    if (currentRoundPromptTokens > turnBudgetTokens) {
      const beforeChars = measureMessagesChars(messages);
      const emergency = emergencyCompactAgentMessages(messages, {
        progressFile,
        targetMaxChars: Math.max(1, Math.floor(turnBudgetTokens * 3)),
        rearmDeltaChars: compactionRearmDeltaChars,
        mutatedPaths: Array.from(hostMutatedPaths),
      });
      if (emergency.totalChars < beforeChars) {
        messages = emergency.messages;
        lastMeasuredPromptTokens = undefined;
        compactedThisTurn = true;
        usage.compactions += 1;
        if (emergency.nextRearmFloorChars !== undefined) {
          compactionRearmFloorChars = emergency.nextRearmFloorChars;
        }
        options.onEvent?.({
          type: "compaction",
          turn: turns + 1,
          compactions: usage.compactions,
          message: `Emergency rolling compaction folded ${emergency.compactedCount} item(s) (context now ${emergency.totalChars} chars).`,
        });
        estimatedPromptTokens = estimateTokens(messages);
        currentRoundPromptTokens = estimatedPromptTokens;
      }
    }
    if (currentRoundPromptTokens > turnBudgetTokens) {
      const reason = `Exceeded per-round context budget (${currentRoundPromptTokens}/${turnBudgetTokens} tokens).`;
      options.onEvent?.({ type: "budget_exhausted", turn: turns, message: reason, ok: false });
      return {
        status: "budget_exhausted",
        reason,
        changedFiles: isHostScope ? [] : collectChangedFiles(options.worktreeRoot, baseSha),
        turns,
        usage,
      };
    }

    const nextTurn = turns + 1;
    options.onEvent?.({
      type: "turn_start",
      turn: nextTurn,
      message:
        maxTurns !== undefined
          ? `Turn ${nextTurn}/${maxTurns}: calling model`
          : `Turn ${nextTurn}: calling model`,
    });

    const callStartedMs = Date.now();
    let turnResult: Awaited<ReturnType<AgentModelClient>> | undefined;
    for (let attempt = 0; attempt <= retryBackoffMs.length; attempt++) {
      try {
        turnResult = await modelClient({
          messages,
          tools: toolSchemas,
          sampling: options.sampling,
          reasoningEffort: options.reasoningEffort,
          model: options.model,
          signal: options.signal,
        });
        break;
      } catch (err: unknown) {
        if (
          options.signal?.aborted ||
          !isTransientModelError(err) ||
          attempt >= retryBackoffMs.length
        ) {
          persistRecoveryState(err instanceof Error ? err.message : String(err));
          throw err;
        }
        const waitMs = retryBackoffMs[attempt];
        options.onHeartbeat?.("model_retry", Date.now() - callStartedMs);
        options.onEvent?.({
          type: "turn_start",
          turn: nextTurn,
          message: `Transient LLM error (${err instanceof Error ? err.message.slice(0, 80) : "retry"}); retrying in ${waitMs}ms (attempt ${attempt + 1}/${retryBackoffMs.length})`,
        });
        await sleepWithAbort(waitMs, options.signal);
        if (options.signal?.aborted) {
          persistRecoveryState("Agent loop aborted during transient LLM retry.");
          throw err;
        }
      }
    }
    if (!turnResult) {
      throw new Error("Model client failed to return a turn result.");
    }
    const turnDurationMs = Math.max(0, turnResult.usage?.durationMs ?? Date.now() - callStartedMs);

    turns = nextTurn;
    const turnPrompt = Math.max(0, turnResult.usage?.promptTokens ?? 0);
    const turnCompletion = Math.max(0, turnResult.usage?.completionTokens ?? 0);
    const turnCached = Math.max(0, turnResult.usage?.cachedTokens ?? 0);
    const turnReasoning = Math.max(0, turnResult.usage?.reasoningTokens ?? 0);
    const turnTotal = Math.max(turnPrompt + turnCompletion, turnResult.usage?.totalTokens ?? 0);

    usage.promptTokens += turnPrompt;
    usage.completionTokens += turnCompletion;
    usage.cachedTokens += turnCached;
    usage.reasoningTokens += turnReasoning;
    usage.totalTokens += turnTotal;
    if (turnPrompt > 0) {
      lastMeasuredPromptTokens = turnPrompt;
      usage.roundPromptTokens.push(turnPrompt);
    }
    if (turnResult.model) {
      usage.model = turnResult.model;
    }

    const cacheHitPct = turnPrompt > 0 ? Math.round((turnCached / turnPrompt) * 1000) / 10 : 0;
    const tokPerSec =
      turnDurationMs > 0 ? Math.round((turnCompletion / (turnDurationMs / 1000)) * 10) / 10 : 0;
    if (turnPrompt > 0 || turnCompletion > 0 || turnTotal > 0 || compactedThisTurn) {
      appendTokenLogLine(options.tokenLogPath, {
        ts: new Date().toISOString(),
        turn: turns,
        model: turnResult.model || usage.model || "unknown",
        promptTokens: turnPrompt,
        cachedTokens: turnCached,
        cacheHitPct,
        completionTokens: turnCompletion,
        reasoningTokens: turnReasoning,
        totalTokens: turnTotal,
        durationMs: turnDurationMs,
        tokPerSec,
        compacted: compactedThisTurn,
        compactionsTotal: usage.compactions,
      });
      console.log(
        `[agent:usage] turn=${turns} prompt=${turnPrompt} cached=${turnCached} (${cacheHitPct}%) completion=${turnCompletion} reasoning=${turnReasoning} ms=${turnDurationMs} compactions=${usage.compactions}`
      );
      options.onUsage?.({
        promptTokens: turnPrompt,
        completionTokens: turnCompletion,
        totalTokens: turnTotal,
        cachedTokens: turnCached,
        reasoningTokens: turnReasoning,
        durationMs: turnDurationMs,
        compactions: usage.compactions,
        model: turnResult.model || usage.model,
        turn: turns,
      });
    }

    messages.push(assistantMessageFromTurn(turnResult));

    if (turnResult.toolCalls.length > 0) {
      const assistantProse = turnResult.content.trim();
      if (assistantProse) {
        options.onEvent?.({
          type: "assistant",
          turn: turns,
          message: assistantProse,
        });
      }

      const finishCalls = turnResult.toolCalls.filter((call) => call.name === "finish");
      const nonFinishCalls =
        finishCalls.length > 0
          ? turnResult.toolCalls.filter((call) => call.name !== "finish")
          : turnResult.toolCalls;

      if (finishCalls.length > 0) {
        lastCallSignature = null;
        identicalRepeatCount = 0;
        recentCallSignatures.length = 0;
      } else {
        const signature = toolCallSetSignature(turnResult.toolCalls);
        if (signature === lastCallSignature) {
          identicalRepeatCount += 1;
        } else {
          lastCallSignature = signature;
          identicalRepeatCount = 1;
        }
        recentCallSignatures.push(signature);
        const maxHistory = Math.max(12, maxCycleRepeats * 2);
        if (recentCallSignatures.length > maxHistory) {
          recentCallSignatures.shift();
        }

        if (identicalRepeatCount >= maxIdenticalRepeats) {
          const reason = `Identical tool-call set repeated ${maxIdenticalRepeats} consecutive turns.`;
          options.onEvent?.({ type: "blocked", turn: turns, message: reason, ok: false });
          return {
            status: "blocked",
            reason,
            changedFiles: isHostScope ? [] : collectChangedFiles(options.worktreeRoot, baseSha),
            turns,
            usage,
          };
        }

        // Detect 2-turn ping-pong cycle (A, B, A, B, A, B).
        const cycleLen = maxCycleRepeats * 2;
        if (recentCallSignatures.length >= cycleLen) {
          const tail = recentCallSignatures.slice(-cycleLen);
          const a = tail[0];
          const b = tail[1];
          if (a !== b) {
            let isCycle = true;
            for (let i = 0; i < cycleLen; i++) {
              if (tail[i] !== (i % 2 === 0 ? a : b)) {
                isCycle = false;
                break;
              }
            }
            if (isCycle) {
              const reason = `Alternating 2-turn tool-call cycle repeated ${maxCycleRepeats} times.`;
              options.onEvent?.({ type: "blocked", turn: turns, message: reason, ok: false });
              return {
                status: "blocked",
                reason,
                changedFiles: isHostScope ? [] : collectChangedFiles(options.worktreeRoot, baseSha),
                turns,
                usage,
              };
            }
          }
        }
      }

      let identicalErrorBlockedReason: string | undefined;
      let turnPerformedWriteOrDelete = false;
      for (const call of nonFinishCalls) {
        const targetPath = extractTargetPath(call);
        const commandPreview = extractCommandPreview(call);
        const cwd = extractCwd(call);
        if (isHostScope && cwd) {
          registerHostRoot(cwd);
        }
        if (
          isHostScope &&
          (call.name === "host_write_file" || call.name === "host_replace_string") &&
          targetPath &&
          /^[a-zA-Z]:\\/.test(targetPath)
        ) {
          registerHostRoot(path.win32.dirname(targetPath));
        }
        options.onEvent?.({
          type: "tool_start",
          turn: turns,
          toolName: call.name,
          targetPath,
          commandPreview,
          cwd,
          message: `Running ${call.name}${targetPath ? ` (${targetPath})` : commandPreview ? `: ${commandPreview.slice(0, 80)}` : ""}`,
        });

        const heartbeat = options.onHeartbeat
          ? (elapsedMs: number) => {
              options.onHeartbeat?.(call.name, elapsedMs);
            }
          : undefined;
        const toolRes = isWebResearchAgentToolName(call.name)
          ? await executeAgentWebResearchTool(call, {
              webResearchExecutor: options.webResearchExecutor,
              browserMcpUrl: options.browserMcpUrl,
            })
          : isHostAgentToolName(call.name)
            ? await executeAgentHostTool(call, {
                hostToolsEnabled,
                hostToolExecutor: options.hostToolExecutor,
                onHeartbeat: heartbeat,
                ownerKey: options.taskId,
                signal: options.signal,
              })
            : await executeAgentToolAsync(options.worktreeRoot, call, {
                onHeartbeat: heartbeat,
              });
        if (isHostScope && isHostAgentToolName(call.name)) {
          hostActionSeq += 1;
        }
        if (
          toolRes.ok &&
          (call.name === "host_write_file" ||
            call.name === "host_replace_string" ||
            call.name === "host_delete_path" ||
            call.name === "write_file" ||
            call.name === "edit_file")
        ) {
          turnPerformedWriteOrDelete = true;
        }
        if (toolRes.ok && isHostScope && call.name === "host_read_image") {
          lastImageInspectSeq = hostActionSeq;
          const imgPath = toolRes.inspectedImagePath || targetPath;
          if (imgPath) {
            inspectedImagePaths.add(imgPath);
            hostEvidenceCandidates.add(imgPath);
            lastInspectedImagePath = imgPath;
          }
          ranPowerShellAfterLastInspect = false;
          if (visualRequirement.required && canProbeHost()) {
            const snapAtInspect = await refreshHostSnapshot();
            snapshotSigAtLastInspect = computeNonImageWorkspaceSignature(
              snapAtInspect,
              progressFile
            );
          }
        } else if (
          toolRes.ok &&
          isHostScope &&
          (call.name === "host_write_file" || call.name === "host_replace_string") &&
          targetPath
        ) {
          hostMutatedPaths.add(targetPath);
          hostEvidenceCandidates.add(targetPath);
          const payloadDigest = crypto
            .createHash("sha256")
            .update(normalizedCallArgsSignature(call), "utf8")
            .digest("hex");
          hostMutationDigests.set(targetPath, payloadDigest);
          if (!isProgressBookkeepingPath(targetPath, progressFile)) {
            lastHostEditSeq = hostActionSeq;
            lastHostEditPath = targetPath;
          }
        } else if (isHostScope) {
          if (toolRes.ok && call.name === "host_run_powershell" && lastImageInspectSeq > 0) {
            ranPowerShellAfterLastInspect = true;
          }
          if (toolRes.output) {
            for (const candidate of extractEvidencePathCandidates(toolRes.output)) {
              hostEvidenceCandidates.add(candidate);
            }
          }
        }
        if (!toolRes.ok) {
          const errSig = `${call.name}:${normalizedCallArgsSignature(call)}:${toolRes.output.slice(0, 300)}`;
          if (errSig === lastErrorSignature) {
            identicalErrorCount += 1;
          } else {
            lastErrorSignature = errSig;
            identicalErrorCount = 1;
          }
          if (identicalErrorCount >= maxIdenticalErrorRepeats) {
            identicalErrorBlockedReason = `Identical failing tool call and error repeated ${maxIdenticalErrorRepeats} consecutive times (${call.name}).`;
          }
        } else {
          lastErrorSignature = null;
          identicalErrorCount = 0;
        }
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: toolRes.output,
          ...(toolRes.contentParts && toolRes.contentParts.length > 0
            ? { contentParts: toolRes.contentParts }
            : {}),
        });

        options.onEvent?.({
          type: "tool_result",
          turn: turns,
          toolName: call.name,
          targetPath,
          commandPreview,
          cwd,
          ok: toolRes.ok,
          message: formatToolResultSummary(toolRes.output),
        });
        recentRecoveryActions.push({
          turn: turns,
          tool: call.name,
          targetPath,
          commandPreview,
          ok: toolRes.ok,
          timedOut: toolRes.output.startsWith("TIMEOUT after "),
          summary: formatToolResultSummary(toolRes.output),
          at: new Date().toISOString(),
        });
        if (recentRecoveryActions.length > 20) {
          recentRecoveryActions.shift();
        }

        if (identicalErrorBlockedReason) break;
      }

      if (identicalErrorBlockedReason) {
        options.onEvent?.({
          type: "blocked",
          turn: turns,
          message: identicalErrorBlockedReason,
          ok: false,
        });
        return {
          status: "blocked",
          reason: identicalErrorBlockedReason,
          changedFiles: isHostScope ? [] : collectChangedFiles(options.worktreeRoot, baseSha),
          turns,
          usage,
        };
      }

      if (finishCalls.length > 0) {
        const primaryFinish = finishCalls[0];
        if (primaryFinish.parseError) {
          const errOut = `ERROR: invalid tool call (${primaryFinish.parseError}). Retry with valid arguments.`;
          for (const fc of finishCalls) {
            messages.push({
              role: "tool",
              tool_call_id: fc.id,
              name: fc.name,
              content: errOut,
            });
          }
          continue;
        }

        const finishArgs = primaryFinish.arguments ?? {};
        const finishSummary =
          typeof finishArgs.summary === "string" && finishArgs.summary.trim().length > 0
            ? finishArgs.summary
            : turnResult.content;
        const finishNoChangesNeeded = finishArgs.no_changes_needed === true;

        const outcome = await runVerification(finishSummary, finishNoChangesNeeded);
        if ("done" in outcome) {
          return outcome.done;
        }

        lastSnapshotHash = computeProgressSnapshotHash();
        staleTurns = 0;
        const failureMsg = `VERIFICATION FAILED (attempt ${verifyFailures}/${maxVerifyFailures}):\n${outcome.verification.output}\nFix the issues above and call finish again.`;
        messages.push({
          role: "tool",
          tool_call_id: primaryFinish.id,
          name: primaryFinish.name,
          content: failureMsg,
        });
        for (const extraFinish of finishCalls.slice(1)) {
          messages.push({
            role: "tool",
            tool_call_id: extraFinish.id,
            name: extraFinish.name,
            content: "Duplicate finish call ignored.",
          });
        }
        continue;
      }

      const currentChangedFiles = isHostScope
        ? []
        : collectChangedFiles(options.worktreeRoot, baseSha);
      let currentHostEvidence = isHostScope ? readCurrentHostEvidence() : [];
      let nextSnapshotHash = computeProgressSnapshotHash(currentChangedFiles, currentHostEvidence);
      const nextStaleCandidate = nextSnapshotHash === lastSnapshotHash ? staleTurns + 1 : 0;
      const nextReadOnlyCandidate = turnPerformedWriteOrDelete
        ? 0
        : nextSnapshotHash === lastSnapshotHash
          ? readOnlyStreak + 1
          : 0;
      const shouldProbeNow =
        isHostScope &&
        canProbeHost() &&
        (nextStaleCandidate > 0 || nextReadOnlyCandidate > 0) &&
        (nextStaleCandidate % 4 === 0 ||
          nextStaleCandidate === progressNudgeTurns ||
          nextStaleCandidate >= idleBlockTurns ||
          nextReadOnlyCandidate === explorationNudgeTurns ||
          nextReadOnlyCandidate === explorationDirectiveTurns);
      if (shouldProbeNow) {
        await refreshHostSnapshot();
        currentHostEvidence = readCurrentHostEvidence();
        nextSnapshotHash = computeProgressSnapshotHash(currentChangedFiles, currentHostEvidence);
      }

      const snapshotAdvanced = nextSnapshotHash !== lastSnapshotHash;
      if (snapshotAdvanced) {
        lastSnapshotHash = nextSnapshotHash;
        staleTurns = 0;
        nudgeSentForIdleWindow = false;
        consecutiveResumesWithoutProgress = 0;
        lastProgressAt = new Date().toISOString();
        lastProgressTurn = turns;
        options.onProgress?.();
      } else {
        staleTurns += 1;
      }
      if (turnPerformedWriteOrDelete || snapshotAdvanced) {
        readOnlyStreak = 0;
        explorationNudgeSent = false;
        explorationDirectiveSent = false;
      } else {
        readOnlyStreak += 1;
      }
      persistRecoveryState();

      if (!isHostScope && currentChangedFiles.length > 0 && staleTurns >= staleTurnsThreshold) {
        const outcome = await runVerification(turnResult.content);
        if ("done" in outcome) {
          return outcome.done;
        }
        staleTurns = 0;
        nudgeSentForIdleWindow = false;
        messages.push({
          role: "user",
          content: `AUTO-VERIFICATION FAILED (no file edits for ${staleTurnsThreshold} turns; attempt ${verifyFailures}/${maxVerifyFailures}):\n${outcome.verification.output}\nFix the failing check above or call finish.`,
        });
      } else if (staleTurns >= idleBlockTurns) {
        const reason = isHostScope
          ? `No progress or host evidence produced after ${idleBlockTurns} consecutive turns.`
          : `No worktree changes produced after ${idleBlockTurns} consecutive turns.`;
        options.onEvent?.({ type: "blocked", turn: turns, ok: false, message: reason });
        return {
          status: "blocked",
          reason,
          changedFiles: currentChangedFiles,
          ...(currentHostEvidence.length > 0 ? { hostEvidence: currentHostEvidence } : {}),
          turns,
          usage,
        };
      } else if (!explorationDirectiveSent && readOnlyStreak >= explorationDirectiveTurns) {
        explorationDirectiveSent = true;
        messages.push({
          role: "user",
          content: `[EXPLORATION BUDGET EXCEEDED]: ${readOnlyStreak} consecutive read-only turns without a file write/edit/delete or ${progressFile} update. Further read-only exploration is not allowed. Your next action MUST be a file write/edit or a finish call explaining the exact blocker.`,
        });
      } else if (!explorationNudgeSent && readOnlyStreak >= explorationNudgeTurns) {
        explorationNudgeSent = true;
        messages.push({
          role: "user",
          content: `[EXPLORATION BUDGET]: ${readOnlyStreak} consecutive read-only turns without a file write/edit/delete or ${progressFile} update. Exploration budget reached: stop reading, write the next artifact now, and record any remaining unknowns as logged assumptions in ${progressFile}.`,
        });
      } else if (!nudgeSentForIdleWindow && staleTurns === progressNudgeTurns) {
        nudgeSentForIdleWindow = true;
        messages.push({
          role: "user",
          content: `[PROGRESS CHECK]: ${staleTurns} turns elapsed without workspace or ${progressFile} changes. Update ${progressFile} with your current findings/plan and execute the next concrete edit or verification step.`,
        });
      }

      continue;
    }

    // Zero tool calls: run external verifier.
    lastCallSignature = null;
    identicalRepeatCount = 0;

    const finalProse = turnResult.content.trim();
    if (finalProse) {
      options.onEvent?.({
        type: "assistant",
        turn: turns,
        message: finalProse,
      });
    }

    const outcome = await runVerification(turnResult.content);
    if ("done" in outcome) {
      return outcome.done;
    }
    staleTurns = 0;

    messages.push({
      role: "user",
      content: `VERIFICATION FAILED (attempt ${verifyFailures}/${maxVerifyFailures}):\n${outcome.verification.output}\nFix the issues above and finish again.`,
    });
  }
}
