/**
 * PR-F — Pi turn runner (full switch, no flag).
 *
 * The web-ui supervisor drives every HOST task turn through the host-bridge
 * Pi worker (`PiWorkerSupervisor` -> `createAgentSession` with `piTools`):
 *  - normalized harness events are forwarded to the shell stream
 *    (via `toShellStreamEvent`) and to the legacy `AgentLoopEvent` channel
 *    so existing UI persistence keeps working unchanged;
 *  - amber approvals pause the run (shell `approval` event) and resume it
 *    with an `approval_response` command;
 *  - sessions are temporary in-memory (`inMemory: true`, temp session ref);
 *  - the legacy in-process host tool loop path for HOST tasks is deleted:
 *    HOST scope now resolves here instead of `executeHostTool` in loop.ts.
 */

import {
  InProcessPiWorker,
  PiWorkerSupervisor,
  type PiWorkerCommand,
  type PiWorkerSupervisorOptions,
} from "../../../host-bridge/harness/piWorker";
import {
  toShellStreamEvent,
  type ShellStreamEvent,
} from "../../../host-bridge/harness/eventBridge";
import type { NormalizedHarnessEvent } from "../../../host-bridge/harness/events";
import type {
  AgentLoopEvent,
  AgentRunResult,
  AgentRunStatus,
  AgentRunUsage,
} from "./streamEmitter";

export type PiApprovalPolicy = "auto-approve" | "auto-deny" | "manual";

export interface PiHostTurnOptions {
  runId: string;
  threadId: string;
  prompt: string;
  worktreePath?: string;
  model?: string;
  /** Optional LLM endpoint URL forwarded to the Pi session. */
  llmBaseUrl?: string;
  /** Optional LLM engine selector ("ollama" | "llamacpp" | "strata"). */
  llmEngine?: string;
  /** Optional system prompt forwarded to the Pi worker. */
  systemPrompt?: string;
  /** Optional conversation history forwarded to the Pi session. */
  messages?: Array<{ role: string; content: string }>;
  /** When false, suppresses tool schemas and multi-round tool calls in the Pi worker. */
  enableTools?: boolean;
  /** Maximum LLM tool-calling rounds for the Pi worker. */
  maxRounds?: number;
  /** Native context window size (tokens) forwarded to Pi compaction. */
  contextWindowTokens?: number;
  /** Reserved token headroom triggering Pi compaction (default 46000). */
  reserveTokens?: number;
  /** Optional host-runner URL forwarded to the Pi worker for HOST tool calls. */
  hostRunnerUrl?: string;
  /** Optional browser-mcp URL forwarded to the Pi worker for search_web / fetch_webpage_markdown. */
  browserMcpUrl?: string;
  /** Optional allowlist of Pi tool names to advertise for this turn. */
  allowedTools?: string[];
  /** Explicit opt-in for unit tests only. Production always spawns isolated child worker. */
  inProcess?: boolean;
  /** Default true: temporary in-memory sessions, no durable state. */
  inMemory?: boolean;
  harnessSessionRef?: string;
  signal?: AbortSignal;
  approvalPolicy?: PiApprovalPolicy;
  /** Called for every normalized harness event mapped to the shell stream. */
  onShellEvent?: (event: ShellStreamEvent) => void;
  /** Called with the legacy AgentLoopEvent shape for UI persistence. */
  onEvent?: (event: AgentLoopEvent) => void;
  onUsage?: (usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
    compactions?: number;
    model?: string;
    turn: number;
  }) => void;
  /** Wall-clock ceiling for the worker child process. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Injectable worker for behavioral tests (defaults to a spawned Pi worker). */
  worker?: PiHostTurnWorker;
}

/** Minimal worker contract so tests can inject a fake child process. */
export interface PiHostTurnWorker {
  start(): Promise<number>;
  send(cmd: PiWorkerCommand): boolean;
  stop(timeoutMs?: number): Promise<void>;
  isRunning(): boolean;
  /** Register the normalized-event listener (workers push events here). */
  onEvent(listener: (event: NormalizedHarnessEvent) => void): void;
}

export interface PiHostTurnApprovalRequest {
  approvalId: string;
  summary?: string;
}

export interface PiHostTurnResult extends AgentRunResult {
  runId: string;
  status: AgentRunStatus;
  approvalDecisions: Array<{ approvalId: string; approved: boolean }>;
  shellEvents: ShellStreamEvent[];
  thinkingText?: string;
}

function emptyUsage(model?: string): AgentRunUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    durationMs: 0,
    roundPromptTokens: [],
    compactions: 0,
    ...(model ? { model } : {}),
  };
}

function toolCommandPreview(event: NormalizedHarnessEvent): string {
  if (event.type !== "tool") return "";
  const args = event.args ?? {};
  for (const key of ["command", "path", "pattern", "query"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.split(/\r?\n/)[0].slice(0, 200);
    }
  }
  return event.toolName;
}

/** Maps one normalized harness event to the legacy AgentLoopEvent channel. */
export function harnessEventToAgentLoopEvent(
  event: NormalizedHarnessEvent,
  turn: number
): AgentLoopEvent | null {
  switch (event.type) {
    case "run.started":
      return { type: "turn_start", turn, message: `Pi session started (engine=${event.engine})` };
    case "thinking":
      return { type: "assistant", turn, message: event.text };
    case "delta":
      return { type: "assistant", turn, message: event.text };
    case "tool": {
      const preview = toolCommandPreview(event);
      return {
        type: event.phase === "start" ? "tool_start" : "tool_result",
        turn,
        message: `${event.toolName} ${event.phase}`,
        toolName: event.toolName,
        commandPreview: preview || undefined,
        ok: event.phase === "end",
      };
    }
    case "approval":
      return {
        type: "assistant",
        turn,
        message: `approval ${event.status}: ${event.summary ?? event.approvalId}`,
      };
    case "usage":
      return null;
    case "run.settled":
      return {
        type: event.status === "completed" ? "finished" : "blocked",
        turn,
        message: event.error ?? `run settled (${event.status})`,
      };
    default:
      return null;
  }
}

/** Accumulates usage events into an AgentRunUsage-shaped total. */
export function accumulateUsage(
  base: AgentRunUsage,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens?: number
): AgentRunUsage {
  const promptTokens = base.promptTokens + (Number.isFinite(inputTokens) ? inputTokens : 0);
  const completionTokens =
    base.completionTokens + (Number.isFinite(outputTokens) ? outputTokens : 0);
  return {
    ...base,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cachedTokens: (base.cachedTokens ?? 0) + (cacheReadTokens ?? 0),
    roundPromptTokens: [...base.roundPromptTokens, promptTokens],
  };
}

function resolveApprovalDecision(
  policy: PiApprovalPolicy,
  _requested: PiHostTurnApprovalRequest
): { approved: boolean; reason: string } {
  if (policy === "auto-approve") {
    return { approved: true, reason: "policy:auto-approve" };
  }
  if (policy === "auto-deny") {
    return { approved: false, reason: "policy:auto-deny" };
  }
  return { approved: true, reason: "manual:approved-by-supervisor" };
}

/**
 * Drives one HOST turn through the host-bridge Pi worker and returns an
 * AgentRunResult. Approvals pause the run (shell event) and resume with an
 * approval_response command; the worker settles with run.settled.
 */
export async function runPiHostTurn(options: PiHostTurnOptions): Promise<PiHostTurnResult> {
  const inMemory = options.inMemory !== false;
  const approvalPolicy: PiApprovalPolicy = options.approvalPolicy ?? "manual";
  const startedAt = Date.now();

  const worker: PiHostTurnWorker =
    options.worker ??
    (options.inProcess === true
      ? new InProcessPiWorker()
      : new PiWorkerSupervisor({
          ...(options.env ? { env: options.env } : {}),
        }));

  const shellEvents: ShellStreamEvent[] = [];
  const approvalDecisions: Array<{ approvalId: string; approved: boolean }> = [];
  let usage = emptyUsage(options.model);
  const turn = 0;
  let finalMessage = "";
  let thinkingText = "";
  let settledStatus: "completed" | "failed" | "aborted" | "crashed" | null = null;
  let settleError: string | undefined;
  let queuedEvents: NormalizedHarnessEvent[] = [];

  const emitShell = (event: NormalizedHarnessEvent): void => {
    const shell = toShellStreamEvent(event);
    shellEvents.push(shell);
    options.onShellEvent?.(shell);
  };

  const forward = (event: NormalizedHarnessEvent): void => {
    emitShell(event);
    if (event.type === "usage") {
      usage = accumulateUsage(usage, event.inputTokens, event.outputTokens, event.cacheReadTokens);
      if (
        typeof event.compactions === "number" &&
        Number.isFinite(event.compactions) &&
        event.compactions >= 0
      ) {
        usage = {
          ...usage,
          compactions: Math.max(usage.compactions, event.compactions),
        };
      }
      options.onUsage?.({
        promptTokens: event.inputTokens,
        completionTokens: event.outputTokens,
        cachedTokens: event.cacheReadTokens,
        compactions: usage.compactions,
        model: options.model,
        turn: turn + 1,
      });
      return;
    }
    if (event.type === "thinking" && event.text.length > 0) {
      thinkingText += event.text;
    }
    if (event.type === "delta" && event.text.length > 0) {
      finalMessage += event.text;
    }
    if (event.type === "run.settled") {
      settledStatus = event.status;
      settleError = event.error;
      const loopEvent = harnessEventToAgentLoopEvent(event, turn + 1);
      if (loopEvent) {
        options.onEvent?.(
          event.status === "completed" && finalMessage.trim().length > 0
            ? { ...loopEvent, message: finalMessage.trim() }
            : loopEvent
        );
      }
      return;
    }
    const loopEvent = harnessEventToAgentLoopEvent(event, turn + 1);
    if (loopEvent) {
      options.onEvent?.(loopEvent);
    }
  };

  const abortSignal = options.signal;
  const onAbort = (): void => {
    worker.send({ kind: "abort", runId: options.runId });
  };
  abortSignal?.addEventListener("abort", onAbort, { once: true });

  const timeoutMs = options.timeoutMs ?? 0;
  let timeout: NodeJS.Timeout | undefined;
  if (timeoutMs > 0) {
    timeout = setTimeout(() => {
      worker.send({ kind: "abort", runId: options.runId });
    }, timeoutMs);
    timeout.unref?.();
  }

  try {
    worker.onEvent((event) => {
      queuedEvents.push(event);
    });
    await worker.start();

    const effectiveLlmBaseUrl =
      options.llmBaseUrl ?? options.env?.LLM_BASE_URL ?? options.env?.OLLAMA_BASE_URL;
    const effectiveLlmEngine = options.llmEngine ?? options.env?.LLM_ENGINE;
    const effectiveHostRunnerUrl = options.hostRunnerUrl ?? options.env?.HOST_RUNNER_URL;
    const effectiveBrowserMcpUrl = options.browserMcpUrl ?? options.env?.BROWSER_MCP_URL;
    const startCmd: PiWorkerCommand = {
      kind: "start",
      runId: options.runId,
      threadId: options.threadId,
      prompt: options.prompt,
      inMemory,
      ...(options.worktreePath ? { worktreePath: options.worktreePath } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(effectiveLlmBaseUrl ? { llmBaseUrl: effectiveLlmBaseUrl } : {}),
      ...(effectiveLlmEngine ? { llmEngine: effectiveLlmEngine } : {}),
      ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.messages ? { messages: options.messages } : {}),
      ...(options.enableTools !== undefined ? { enableTools: options.enableTools } : {}),
      ...(options.maxRounds !== undefined ? { maxRounds: options.maxRounds } : {}),
      ...(options.contextWindowTokens !== undefined
        ? { contextWindowTokens: options.contextWindowTokens }
        : {}),
      ...(options.reserveTokens !== undefined ? { reserveTokens: options.reserveTokens } : {}),
      ...(effectiveHostRunnerUrl ? { hostRunnerUrl: effectiveHostRunnerUrl } : {}),
      ...(effectiveBrowserMcpUrl ? { browserMcpUrl: effectiveBrowserMcpUrl } : {}),
      ...(Array.isArray(options.allowedTools) && options.allowedTools.length > 0
        ? { allowedTools: options.allowedTools }
        : {}),
      ...(options.harnessSessionRef ? { harnessSessionRef: options.harnessSessionRef } : {}),
    };

    if (!worker.send(startCmd)) {
      return {
        runId: options.runId,
        status: "blocked",
        reason: "pi worker rejected the start command",
        changedFiles: [],
        turns: 0,
        usage,
        approvalDecisions,
        shellEvents,
      };
    }

    // Amber approval pause/resume: every requested approval pauses the run on
    // the shell channel and resumes it with an approval_response command.
    for (;;) {
      for (const event of queuedEvents) {
        forward(event);
      }
      queuedEvents = [];
      const pendingApproval = shellEvents.find(
        (shell) =>
          shell.type === "approval" &&
          !approvalDecisions.some((d) => d.approvalId === String(shell.payload.approvalId))
      );
      if (pendingApproval) {
        const approvalId = String(pendingApproval.payload.approvalId);
        const decision = resolveApprovalDecision(approvalPolicy, {
          approvalId,
          summary:
            typeof pendingApproval.payload.summary === "string"
              ? pendingApproval.payload.summary
              : undefined,
        });
        approvalDecisions.push({ approvalId, approved: decision.approved });
        worker.send({ kind: "approval_response", approvalId, approved: decision.approved });
        continue;
      }
      if (settledStatus !== null) {
        break;
      }
      if (settledStatus === "completed" && abortSignal?.aborted) {
        break;
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 10);
        t.unref?.();
      });
    }
  } finally {
    abortSignal?.removeEventListener("abort", onAbort);
    if (timeout) clearTimeout(timeout);
    await worker.stop(2_000).catch(() => undefined);
  }

  const aborted = settledStatus === "aborted" || abortSignal?.aborted === true;
  const crashed = settledStatus === "crashed";
  const failed = settledStatus === "failed";

  const status: AgentRunStatus = aborted ? "blocked" : crashed || failed ? "blocked" : "finished";

  const usageWithDuration: AgentRunUsage = { ...usage, durationMs: Date.now() - startedAt };

  return {
    runId: options.runId,
    status,
    ...(aborted
      ? { reason: settleError ?? "aborted before the Pi session settled" }
      : failed
        ? { reason: settleError ?? "Pi session failed" }
        : crashed
          ? { reason: settleError ?? "Pi worker crashed" }
          : {}),
    changedFiles: [],
    turns:
      Math.max(
        shellEvents.filter((shell) => shell.type === "usage").length,
        shellEvents.filter((shell) => shell.type === "tool_end").length
      ) || 1,
    usage: usageWithDuration,
    ...(finalMessage.trim().length > 0 ? { finalMessage } : {}),
    ...(thinkingText.length > 0 ? { thinkingText } : {}),
    approvalDecisions,
    shellEvents,
  };
}

export type PiTurnKind = "chat" | "host" | "browser" | "board" | "subagent" | "worktree";

/**
 * Full Pi cutover: EVERY route (chat, host, browser, board, worktree, subagent)
 * runs through the host-bridge Pi worker. No legacy loop, no feature flag.
 */
export function isPiHostTurnRoute(_options?: {
  kind?: PiTurnKind;
  scope?: string;
  hostAccess?: boolean;
  isScheduled?: boolean;
  isSubagent?: boolean;
}): boolean {
  return true;
}

/** Alias for full-cutover routing checks. */
export const isPiRoute = isPiHostTurnRoute;

/** Drives one turn of any kind through the Pi worker. */
export function runPiTurn(
  options: PiHostTurnOptions & { kind?: PiTurnKind }
): Promise<PiHostTurnResult> {
  return runPiHostTurn(options);
}

export type { NormalizedHarnessEvent, ShellStreamEvent };
export type { PiWorkerSupervisorOptions };
