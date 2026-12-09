import {
  recordBuilderActivity,
  type BuilderActivityHeartbeat,
  type BuilderActivityPhase,
} from "../subagents/builderActivity";
import type { ExecutionTraceItem } from "../../components/ExecutionTrace";
import { CHAT_CONTEXT_BUDGET_TOKENS, estimateTokens } from "../contextBudget";
import {
  activeExecutionSet,
  clearTurnActive,
  markTurnActive,
  touchActiveTurn,
  ThreadStore,
} from "../threads/threadStore";
import type { ThreadMessage } from "../threads/types";
import type { TaskManifest } from "../subagents/types";
import {
  assistantMessageFromTurn,
  createOpenAiModelClient,
  type AgentMessage,
  type AgentModelClient,
  type AgentSamplingOptions,
  type AgentToolCall,
  type AgentUsage,
} from "./modelClient";
import { AGENT_TOOL_SCHEMAS, executeAgentTool } from "./tools";
import {
  buildAgentSystemPrompt,
  compactAgentMessages,
  COMPACTION_KEEP_RECENT_TURNS,
  COMPACTION_REARM_DELTA_CHARS,
  COMPACTION_THRESHOLD_CHARS,
} from "./context";
import {
  collectChangedFiles,
  getGitHeadSha,
  verifyAgentWork,
  type AgentVerificationResult,
  type VerifyAgentWorkInput,
} from "./verifier";

export const DEFAULT_AGENT_MAX_TURNS = 40;
export const DEFAULT_AGENT_MAX_COMPLETION_TOKENS = 32_000;
export const DEFAULT_AGENT_TURN_BUDGET_TOKENS = CHAT_CONTEXT_BUDGET_TOKENS;
export const DEFAULT_MAX_IDENTICAL_REPEATS = 3;
export const DEFAULT_MAX_VERIFY_FAILURES = 3;

export interface AgentRunUsage extends AgentUsage {
  roundPromptTokens: number[];
  model?: string;
}

export type AgentRunStatus = "finished" | "blocked" | "budget_exhausted";

export interface AgentRunResult {
  status: AgentRunStatus;
  reason?: string;
  changedFiles: string[];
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
  ok?: boolean;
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
  /** Optional per-turn usage callback for live token telemetry. */
  onUsage?: (usage: AgentUsage & { model?: string; turn: number }) => void;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Optional environment overrides for budgets/sampling. */
  env?: Record<string, string | undefined>;
  /** Budget overrides (defaults: 40 turns, 32k completion tokens, 100k per-round context tokens, 3 repeats, 3 verify failures). */
  maxTurns?: number;
  maxCompletionTokens?: number;
  turnBudgetTokens?: number;
  maxIdenticalRepeats?: number;
  maxVerifyFailures?: number;
  compactionThresholdChars?: number;
  compactionKeepRecentTurns?: number;
  compactionRearmDeltaChars?: number;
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
      if (event.toolName === "write_file" || event.toolName === "edit_file") {
        return { phase: "editing", tool: event.toolName };
      }
      if (event.toolName === "run_command") {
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

    const updateTraceResult = (toolName: string, targetPath?: string) => {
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
          args: targetPath ? { path: targetPath } : {},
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
          args: event.targetPath ? { path: event.targetPath } : {},
          result: null,
          durationMs: 0,
          timestamp: hb.lastActivityAt,
          round: event.turn,
          status: "running",
        });
        break;
      }
      case "tool_result":
        updateTraceResult(event.toolName || "tool", event.targetPath);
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
        (event.toolName === "write_file" || event.toolName === "edit_file")) ||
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
 * Executes the clean-sheet agent loop inside worktreeRoot.
 * Single while loop: budget check -> compact -> model call -> sequential tool
 * execution (or external verification on zero tool calls). Never runs git commit.
 */
export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentRunResult> {
  const env = options.env ?? process.env;
  const maxTurns =
    options.maxTurns ?? parsePositiveIntEnv(env.AGENT_MAX_TURNS, DEFAULT_AGENT_MAX_TURNS);
  const maxCompletionTokens =
    options.maxCompletionTokens ??
    parsePositiveIntEnv(env.AGENT_MAX_COMPLETION_TOKENS, DEFAULT_AGENT_MAX_COMPLETION_TOKENS);
  const turnBudgetTokens =
    options.turnBudgetTokens ??
    parsePositiveIntEnv(
      env.AGENT_TURN_BUDGET_TOKENS ?? env.AGENT_CONTEXT_BUDGET_TOKENS,
      DEFAULT_AGENT_TURN_BUDGET_TOKENS
    );
  const maxIdenticalRepeats = options.maxIdenticalRepeats ?? DEFAULT_MAX_IDENTICAL_REPEATS;
  const maxVerifyFailures = options.maxVerifyFailures ?? DEFAULT_MAX_VERIFY_FAILURES;
  const compactionThresholdChars = options.compactionThresholdChars ?? COMPACTION_THRESHOLD_CHARS;
  const compactionKeepRecentTurns =
    options.compactionKeepRecentTurns ?? COMPACTION_KEEP_RECENT_TURNS;
  const compactionRearmDeltaChars =
    options.compactionRearmDeltaChars ?? COMPACTION_REARM_DELTA_CHARS;

  const modelClient =
    options.modelClient ??
    createOpenAiModelClient({
      model: options.model,
      env,
    });
  const verify = options.verifier ?? verifyAgentWork;
  const baseSha = options.baseSha ?? getGitHeadSha(options.worktreeRoot);

  const systemPrompt = buildAgentSystemPrompt(options.worktreeRoot, {
    repoInstructions: options.repoInstructions,
  });

  let messages: AgentMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: options.taskGoal },
  ];

  const usage: AgentRunUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    roundPromptTokens: [],
    model: options.model,
  };

  let turns = 0;
  let verifyFailures = 0;
  let lastCallSignature: string | null = null;
  let identicalRepeatCount = 0;
  let lastMeasuredPromptTokens: number | undefined;
  let compactionRearmFloorChars = 0;

  while (true) {
    if (options.signal?.aborted) {
      const reason = "Agent loop aborted by caller signal.";
      options.onEvent?.({ type: "blocked", turn: turns, message: reason, ok: false });
      return {
        status: "blocked",
        reason,
        changedFiles: collectChangedFiles(options.worktreeRoot, baseSha),
        turns,
        usage,
      };
    }

    if (turns >= maxTurns) {
      const reason = `Exceeded maxTurns budget (${maxTurns}).`;
      options.onEvent?.({ type: "budget_exhausted", turn: turns, message: reason, ok: false });
      return {
        status: "budget_exhausted",
        reason,
        changedFiles: collectChangedFiles(options.worktreeRoot, baseSha),
        turns,
        usage,
      };
    }

    if (usage.completionTokens >= maxCompletionTokens) {
      const reason = `Exceeded maxCompletionTokens budget (${usage.completionTokens}/${maxCompletionTokens}).`;
      options.onEvent?.({ type: "budget_exhausted", turn: turns, message: reason, ok: false });
      return {
        status: "budget_exhausted",
        reason,
        changedFiles: collectChangedFiles(options.worktreeRoot, baseSha),
        turns,
        usage,
      };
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
      if (compacted.nextRearmFloorChars !== undefined) {
        compactionRearmFloorChars = compacted.nextRearmFloorChars;
      }
      options.onEvent?.({
        type: "compaction",
        turn: turns + 1,
        message: `Compacted ${compacted.compactedCount} older message/argument payload(s) (context now ${compacted.totalChars} chars).`,
      });
    }

    const estimatedPromptTokens = estimateTokens(messages);
    const currentRoundPromptTokens = Math.max(estimatedPromptTokens, lastMeasuredPromptTokens ?? 0);
    if (currentRoundPromptTokens > turnBudgetTokens) {
      const reason = `Exceeded per-round context budget (${currentRoundPromptTokens}/${turnBudgetTokens} tokens).`;
      options.onEvent?.({ type: "budget_exhausted", turn: turns, message: reason, ok: false });
      return {
        status: "budget_exhausted",
        reason,
        changedFiles: collectChangedFiles(options.worktreeRoot, baseSha),
        turns,
        usage,
      };
    }

    const nextTurn = turns + 1;
    options.onEvent?.({
      type: "turn_start",
      turn: nextTurn,
      message: `Turn ${nextTurn}/${maxTurns}: calling model`,
    });

    const turnResult = await modelClient({
      messages,
      tools: AGENT_TOOL_SCHEMAS,
      sampling: options.sampling,
      model: options.model,
      signal: options.signal,
    });

    turns = nextTurn;
    const turnPrompt = Math.max(0, turnResult.usage?.promptTokens ?? 0);
    const turnCompletion = Math.max(0, turnResult.usage?.completionTokens ?? 0);
    const turnTotal = Math.max(turnPrompt + turnCompletion, turnResult.usage?.totalTokens ?? 0);

    usage.promptTokens += turnPrompt;
    usage.completionTokens += turnCompletion;
    usage.totalTokens += turnTotal;
    if (turnPrompt > 0) {
      lastMeasuredPromptTokens = turnPrompt;
      usage.roundPromptTokens.push(turnPrompt);
    }
    if (turnResult.model) {
      usage.model = turnResult.model;
    }

    if (turnPrompt > 0 || turnCompletion > 0 || turnTotal > 0) {
      options.onUsage?.({
        promptTokens: turnPrompt,
        completionTokens: turnCompletion,
        totalTokens: turnTotal,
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

      const signature = toolCallSetSignature(turnResult.toolCalls);
      if (signature === lastCallSignature) {
        identicalRepeatCount += 1;
      } else {
        lastCallSignature = signature;
        identicalRepeatCount = 1;
      }

      if (identicalRepeatCount >= maxIdenticalRepeats) {
        const reason = `Identical tool-call set repeated ${maxIdenticalRepeats} consecutive turns.`;
        options.onEvent?.({ type: "blocked", turn: turns, message: reason, ok: false });
        return {
          status: "blocked",
          reason,
          changedFiles: collectChangedFiles(options.worktreeRoot, baseSha),
          turns,
          usage,
        };
      }

      for (const call of turnResult.toolCalls) {
        const targetPath = extractTargetPath(call);
        options.onEvent?.({
          type: "tool_start",
          turn: turns,
          toolName: call.name,
          targetPath,
          message: `Running ${call.name}${targetPath ? ` (${targetPath})` : ""}`,
        });

        const toolRes = executeAgentTool(options.worktreeRoot, call);
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: call.name,
          content: toolRes.output,
        });

        options.onEvent?.({
          type: "tool_result",
          turn: turns,
          toolName: call.name,
          targetPath,
          ok: toolRes.ok,
          message: toolRes.output.split(/\r?\n/)[0].slice(0, 200),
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

    const verification = await verify({
      repoRoot: options.worktreeRoot,
      baseSha,
      finalMessage: turnResult.content,
    });

    options.onEvent?.({
      type: "verify",
      turn: turns,
      ok: verification.ok,
      message: verification.summary,
    });

    if (verification.ok) {
      options.onEvent?.({
        type: "finished",
        turn: turns,
        ok: true,
        message: finalProse || verification.summary,
      });
      const verifierTestGatePassed =
        verification.testGatePassed ??
        (!verification.noChangesNeeded && verification.changedFiles.length > 0);
      return {
        status: "finished",
        changedFiles: verification.changedFiles,
        turns,
        usage,
        finalMessage: turnResult.content,
        verifierTestGatePassed,
        verifierSummary: verification.summary,
        ...(verification.noChangesNeeded ? { noChangesNeeded: true } : {}),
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
        status: "blocked",
        reason,
        changedFiles: verification.changedFiles,
        turns,
        usage,
      };
    }

    messages.push({
      role: "user",
      content: `VERIFICATION FAILED (attempt ${verifyFailures}/${maxVerifyFailures}):\n${verification.output}\nFix the issues above and finish again.`,
    });
  }
}
