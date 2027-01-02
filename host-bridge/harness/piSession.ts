/**
 * Pi Agent Session Adapter (PR-F)
 *
 * Loads the optional `@earendil-works/pi-coding-agent` SDK dynamically so
 * host-bridge stays decoupled, drives `createAgentSession` with the Pi tool
 * registry, and normalizes SDK emissions into host-bridge harness events.
 *
 * The SDK surface is intentionally treated as optional and typed defensively:
 *  - `createAgentSession({ prompt, tools, inMemory, sessionRef, model,
 *    worktreePath, requestApproval, emit, signal })` returns a session.
 *  - The session may expose `run()`/`prompt()`, an event stream or emitter,
 *    `abort()` and `close()`. Anything missing is tolerated; a returned result
 *    object is normalized too.
 */

import type { PiToolContext, PiToolDefinition } from "./piTools";
import { createHarnessEvent, type NormalizedHarnessEvent } from "./events";

export const DEFAULT_PI_SDK_MODULE = "@earendil-works/pi-coding-agent";
export const DEFAULT_PI_CONTEXT_WINDOW_TOKENS = 131_072;
export const DEFAULT_PI_RESERVE_TOKENS = 46_000;
export const DEFAULT_PI_KEEP_RECENT_TURNS = 6;
export const DEFAULT_PI_CHARS_PER_TOKEN = 3.5;
export const DEFAULT_PI_COMMAND_ARGS_COMPACT_MIN_CHARS = 1_200;
const CONTEXT_OVERFLOW_RE =
  /exceeds the context window|context length|context size|too many tokens|maximum context/i;
const COMPACTED_STUB_RE = /^\[compacted:/;
const FILE_MUTATION_TOOL_NAMES = new Set([
  "write_file",
  "edit_file",
  "host_write",
  "host_replace",
  "host_replace_string",
]);
const COMMAND_TOOL_NAMES = new Set([
  "run_command",
  "host_run_powershell",
  "host_exec",
  "bash",
  "shell",
]);

export interface PiSessionApprovalRequest {
  approvalId: string;
  toolName: string;
  summary: string;
  category?: string;
}

export type PiApprovalResolver = (request: PiSessionApprovalRequest) => Promise<boolean>;

export type PiSessionEventSink = (event: NormalizedHarnessEvent) => void;

export interface PiChatMessageInput {
  role: string;
  content: string;
}

export interface PiAgentSessionOptions {
  runId: string;
  threadId: string;
  prompt: string;
  tools: PiToolDefinition[];
  worktreePath?: string;
  model?: string;
  /** Optional LLM endpoint URL for the built-in Pi streaming session when the external SDK is absent. */
  llmBaseUrl?: string;
  /** Optional LLM engine selector ("ollama" | "llamacpp" | "strata"). */
  llmEngine?: string;
  /** Optional system prompt prepended for the built-in Pi session. */
  systemPrompt?: string;
  /** Optional conversation history forwarded to the built-in Pi streaming session. */
  messages?: PiChatMessageInput[];
  /** When false, suppresses tool schemas and multi-round tool execution in the built-in session. */
  enableTools?: boolean;
  /** Maximum LLM tool-calling rounds for the built-in session (default 30). */
  maxRounds?: number;
  /** Native context window size (tokens) used for Pi compaction (default 131072). */
  contextWindowTokens?: number;
  /** Reserved token headroom triggering Pi compaction when used >= window - reserve (default 46000). */
  reserveTokens?: number;
  /** Tool execution context used by the built-in Pi session when invoking tools. */
  toolContext?: PiToolContext;
  inMemory?: boolean;
  sessionRef: string;
  signal?: AbortSignal;
  emit: PiSessionEventSink;
  requestApproval?: PiApprovalResolver;
}

export interface PiSessionEmitter {
  on?: (event: string, cb: (payload: Record<string, unknown>) => void) => void;
}

export interface PiAgentSession {
  run?: (prompt: string) => Promise<unknown>;
  prompt?: (text: string) => Promise<unknown>;
  events?: unknown;
  abort?: () => void;
  close?: () => void | Promise<void>;
}

export type PiSessionModule = {
  createAgentSession?: (
    options: Record<string, unknown>
  ) => PiAgentSession | Promise<PiAgentSession>;
};

let cachedModule: PiSessionModule | null = null;
let cachedModuleKey = "";

export function piSdkModuleSpecifier(): string {
  const override = process.env.PI_AGENT_SESSION_MODULE;
  if (override && override.trim().length > 0) {
    return override.trim();
  }
  return DEFAULT_PI_SDK_MODULE;
}

export async function loadPiSessionModule(): Promise<PiSessionModule> {
  const specifier = piSdkModuleSpecifier();
  if (cachedModule !== null && cachedModuleKey === specifier) {
    return cachedModule;
  }
  const mod = (await import(specifier)) as PiSessionModule;
  cachedModule = mod;
  cachedModuleKey = specifier;
  return mod;
}

export function resetPiSessionModuleCache(): void {
  cachedModule = null;
  cachedModuleKey = "";
}

export function emitThinkingEvent(
  opts: PiAgentSessionOptions,
  text: string
): NormalizedHarnessEvent {
  return createHarnessEvent({
    type: "thinking",
    runId: opts.runId,
    threadId: opts.threadId,
    text,
  });
}

export function emitDeltaEvent(opts: PiAgentSessionOptions, text: string): NormalizedHarnessEvent {
  return createHarnessEvent({
    type: "delta",
    runId: opts.runId,
    threadId: opts.threadId,
    text,
  });
}

export function emitToolEvent(
  opts: PiAgentSessionOptions,
  phase: "start" | "end" | "error",
  toolName: string,
  toolCallId: string,
  extra: Record<string, unknown>
): NormalizedHarnessEvent {
  return createHarnessEvent({
    type: "tool",
    runId: opts.runId,
    threadId: opts.threadId,
    phase,
    toolCallId,
    toolName,
    ...extra,
  } as Parameters<typeof createHarnessEvent>[0]);
}

export function emitUsageEvent(
  opts: PiAgentSessionOptions,
  usage: Record<string, unknown>
): NormalizedHarnessEvent | null {
  const inputTokens = Number(usage.inputTokens ?? usage.promptTokens ?? 0);
  const outputTokens = Number(usage.outputTokens ?? usage.completionTokens ?? 0);
  if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens)) {
    return null;
  }
  const cacheRead = usage.cacheReadTokens ?? usage.cachedTokens;
  const cacheWrite = usage.cacheWriteTokens;
  const compactions = usage.compactions;
  return createHarnessEvent({
    type: "usage",
    runId: opts.runId,
    threadId: opts.threadId,
    inputTokens,
    outputTokens,
    ...(typeof cacheRead === "number" && Number.isFinite(cacheRead)
      ? { cacheReadTokens: cacheRead }
      : {}),
    ...(typeof cacheWrite === "number" && Number.isFinite(cacheWrite)
      ? { cacheWriteTokens: cacheWrite }
      : {}),
    ...(typeof compactions === "number" && Number.isFinite(compactions) && compactions >= 0
      ? { compactions }
      : {}),
  } as Parameters<typeof createHarnessEvent>[0]);
}

/** Normalizes one SDK-emitted payload into zero or more harness events. */
export function normalizeSdkEvent(
  opts: PiAgentSessionOptions,
  raw: Record<string, unknown>
): NormalizedHarnessEvent[] {
  const kind = String(raw.kind ?? raw.type ?? "").toLowerCase();

  if (kind.includes("think") || kind.includes("reason")) {
    const text = String(raw.text ?? raw.delta ?? raw.thinking ?? raw.content ?? "");
    if (!text) {
      return [];
    }
    return [emitThinkingEvent(opts, text)];
  }

  if (kind.includes("delta") || kind.includes("token") || kind.includes("text")) {
    const text = String(raw.text ?? raw.delta ?? raw.content ?? "");
    if (!text) {
      return [];
    }
    return [emitDeltaEvent(opts, text)];
  }

  if (kind.includes("tool")) {
    const phaseRaw = String(raw.phase ?? raw.status ?? "end").toLowerCase();
    const phase: "start" | "end" | "error" =
      phaseRaw === "start" ? "start" : phaseRaw === "error" ? "error" : "end";
    return [
      emitToolEvent(
        opts,
        phase,
        String(raw.toolName ?? raw.name ?? "unknown"),
        String(raw.toolCallId ?? raw.id ?? `tc_${opts.runId}`),
        {
          ...(raw.args !== undefined ? { args: raw.args } : {}),
          ...(raw.result !== undefined ? { result: raw.result } : {}),
        }
      ),
    ];
  }

  if (kind.includes("usage")) {
    const usage =
      raw.usage && typeof raw.usage === "object" ? (raw.usage as Record<string, unknown>) : raw;
    const event = emitUsageEvent(opts, usage);
    return event ? [event] : [];
  }

  if (kind.includes("approval")) {
    const statusRaw = String(raw.status ?? "requested").toLowerCase();
    const status = statusRaw === "approved" || statusRaw === "denied" ? statusRaw : "requested";
    return [
      createHarnessEvent({
        type: "approval",
        runId: opts.runId,
        threadId: opts.threadId,
        approvalId: String(raw.approvalId ?? `apr_${opts.runId}`),
        status: status as "requested" | "approved" | "denied",
        ...(raw.summary !== undefined ? { summary: String(raw.summary) } : {}),
      } as Parameters<typeof createHarnessEvent>[0]),
    ];
  }

  return [];
}

/** Normalizes a completed session result object into harness events. */
export function normalizeSessionResult(
  opts: PiAgentSessionOptions,
  result: unknown
): NormalizedHarnessEvent[] {
  if (!result || typeof result !== "object") {
    return [];
  }
  const res = result as Record<string, unknown>;
  const out: NormalizedHarnessEvent[] = [];

  const thinking =
    typeof res.thinking === "string"
      ? res.thinking
      : typeof res.reasoning === "string"
        ? res.reasoning
        : "";
  if (thinking) {
    out.push(emitThinkingEvent(opts, thinking));
  }

  const text =
    typeof res.text === "string" ? res.text : typeof res.content === "string" ? res.content : "";
  if (text) {
    out.push(emitDeltaEvent(opts, text));
  }

  const toolCalls = Array.isArray(res.toolCalls)
    ? (res.toolCalls as Record<string, unknown>[])
    : [];
  for (const call of toolCalls) {
    out.push(
      emitToolEvent(
        opts,
        "end",
        String(call.name ?? call.toolName ?? "unknown"),
        String(call.id ?? call.toolCallId ?? `tc_${opts.runId}`),
        {
          ...(call.arguments !== undefined ? { args: call.arguments } : {}),
          ...(call.result !== undefined ? { result: call.result } : {}),
        }
      )
    );
  }

  const usage = res.usage;
  if (usage && typeof usage === "object") {
    const event = emitUsageEvent(opts, usage as Record<string, unknown>);
    if (event) {
      out.push(event);
    }
  }
  return out;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Record<string, unknown>> {
  if (!value || typeof value !== "object") {
    return false;
  }
  const iterator = (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator];
  return typeof iterator === "function";
}

function attachEventStream(opts: PiAgentSessionOptions, session: PiAgentSession): void {
  const stream = session.events;
  if (isAsyncIterable(stream)) {
    void (async () => {
      try {
        for await (const raw of stream) {
          for (const event of normalizeSdkEvent(opts, raw ?? {})) {
            opts.emit(event);
          }
        }
      } catch {
        // best-effort stream drain
      }
    })();
    return;
  }
  if (stream && typeof stream === "object") {
    const emitter = stream as PiSessionEmitter;
    if (typeof emitter.on === "function") {
      emitter.on("event", (raw) => {
        for (const event of normalizeSdkEvent(opts, raw ?? {})) {
          opts.emit(event);
        }
      });
    }
  }
}

function isMissingPiSdkError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    const msg = String(err ?? "");
    return (
      msg.includes("Cannot find module") ||
      msg.includes("ERR_MODULE_NOT_FOUND") ||
      msg.includes("pi_sdk_missing_createAgentSession")
    );
  }
  const e = err as { code?: string; message?: string };
  const msg = String(e.message ?? "");
  return (
    e.code === "MODULE_NOT_FOUND" ||
    e.code === "ERR_MODULE_NOT_FOUND" ||
    msg.includes("Cannot find module") ||
    msg.includes("ERR_MODULE_NOT_FOUND") ||
    msg.includes("pi_sdk_missing_createAgentSession")
  );
}

function buildOpenAiToolSchemas(tools: PiToolDefinition[]): Array<{
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, Record<string, unknown>>;
      required: string[];
    };
  };
}> {
  return tools.map((tool) => {
    const properties: Record<string, Record<string, unknown>> = {};
    const required: string[] = [];
    for (const [key, rawType] of Object.entries(tool.parameters ?? {})) {
      if (typeof rawType !== "string") {
        properties[key] = { type: "string" };
        continue;
      }
      const optional = rawType.endsWith("?");
      const baseType = optional ? rawType.slice(0, -1) : rawType;
      if (baseType === "string[]") {
        properties[key] = { type: "array", items: { type: "string" } };
      } else if (baseType === "number" || baseType === "boolean" || baseType === "string") {
        properties[key] = { type: baseType };
      } else {
        properties[key] = { type: "string" };
      }
      if (!optional) {
        required.push(key);
      }
    }
    return {
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: {
          type: "object",
          properties,
          required,
        },
      },
    };
  });
}

function defaultBuiltinSystemPrompt(opts: PiAgentSessionOptions): string {
  const cwdHint = opts.worktreePath
    ? `Target working directory: ${opts.worktreePath}.`
    : "Target working directory is the configured host workspace.";
  const toolNames = opts.tools.map((t) => t.name).join(", ");
  return [
    "You are an autonomous coding agent running inside the Local Agentic Sandbox on the Pi harness.",
    cwdHint,
    `Available tools: ${toolNames}.`,
    "Inspect the actual repository files and run commands via tools before making claims or edits.",
    "Make minimal, correct changes, verify them with targeted tests/checks, and report real results clearly.",
    "Never invent file contents, paths, test outputs, or commit SHAs.",
  ].join("\n");
}

function truncateToolOutput(value: unknown, maxChars = 12_000): string {
  let serialized: string;
  try {
    serialized = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  if (serialized.length <= maxChars) {
    return serialized;
  }
  const head = serialized.slice(0, Math.floor(maxChars * 0.6));
  const tail = serialized.slice(-Math.floor(maxChars * 0.35));
  return `${head}\n... [truncated ${serialized.length - maxChars} chars] ...\n${tail}`;
}

export interface BuiltinWireMessage {
  role: string;
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface PiLastPromptUsage {
  promptTokens: number;
  chars: number;
}

export interface PiCompactionOptions {
  contextWindowTokens?: number;
  reserveTokens?: number;
  keepRecentTurns?: number;
  force?: boolean;
}

export interface PiCompactionResult {
  messages: BuiltinWireMessage[];
  compactedCount: number;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  thresholdTokens: number;
  tier: 0 | 1 | 2;
}

function parsePositiveInt(raw: unknown): number | undefined {
  const n = typeof raw === "string" && raw.trim() ? Number(raw.trim()) : Number(raw);
  if (Number.isFinite(n) && n > 0) {
    return Math.floor(n);
  }
  return undefined;
}

function parseNonNegativeInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return undefined;
  }
  const n = typeof raw === "string" ? Number(raw.trim()) : Number(raw);
  if (Number.isFinite(n) && n >= 0) {
    return Math.floor(n);
  }
  return undefined;
}

export function resolvePiCompactionThresholdTokens(
  contextWindowTokens?: number,
  reserveTokens?: number
): number {
  const effectiveContext =
    parsePositiveInt(contextWindowTokens) ?? DEFAULT_PI_CONTEXT_WINDOW_TOKENS;
  const effectiveReserve = parseNonNegativeInt(reserveTokens) ?? DEFAULT_PI_RESERVE_TOKENS;
  const cappedReserve =
    effectiveReserve < effectiveContext ? effectiveReserve : Math.floor(effectiveContext * 0.75);
  return Math.max(1, effectiveContext - cappedReserve);
}

export function measureBuiltinConversationChars(
  messages: readonly BuiltinWireMessage[],
  toolsChars = 0
): number {
  let total = Math.max(0, toolsChars);
  for (const msg of messages) {
    total += 16; // role + JSON framing overhead
    if (typeof msg.content === "string") {
      total += msg.content.length;
    }
    if (typeof msg.tool_call_id === "string") {
      total += msg.tool_call_id.length;
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        total += 24 + (tc.id?.length ?? 0) + (tc.function?.name?.length ?? 0);
        total += tc.function?.arguments?.length ?? 0;
      }
    }
  }
  return total;
}

export function estimateBuiltinConversationTokens(
  messages: readonly BuiltinWireMessage[],
  toolsChars = 0,
  lastUsage?: PiLastPromptUsage | null
): number {
  const totalChars = measureBuiltinConversationChars(messages, toolsChars);
  const charsEstimate = Math.ceil(totalChars / DEFAULT_PI_CHARS_PER_TOKEN);
  if (
    lastUsage &&
    Number.isFinite(lastUsage.promptTokens) &&
    lastUsage.promptTokens > 0 &&
    Number.isFinite(lastUsage.chars) &&
    lastUsage.chars >= 0
  ) {
    const deltaChars = Math.max(0, totalChars - lastUsage.chars);
    const calibrated = lastUsage.promptTokens + Math.ceil(deltaChars / 3.0);
    return Math.max(charsEstimate, calibrated);
  }
  return charsEstimate;
}

function buildToolNameByCallId(messages: readonly BuiltinWireMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.tool_calls)) continue;
    for (const tc of msg.tool_calls) {
      if (tc.id && tc.function?.name) {
        map.set(tc.id, tc.function.name);
      }
    }
  }
  return map;
}

function inferToolResultStatus(content: string): string {
  if (/"ok"\s*:\s*false|"success"\s*:\s*false|"error"\s*:/i.test(content)) {
    return "error";
  }
  return "ok";
}

function normalizeMutationPath(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, "/").toLowerCase();
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed args
  }
  return null;
}

function isPairedToolResultError(
  messages: readonly BuiltinWireMessage[],
  assistantIdx: number,
  toolCallId: string
): boolean {
  for (let i = assistantIdx + 1; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "assistant") break;
    if (msg.role === "tool" && msg.tool_call_id === toolCallId) {
      return inferToolResultStatus(msg.content ?? "") === "error";
    }
  }
  return false;
}

function applyTier1Compaction(
  messages: readonly BuiltinWireMessage[],
  pinnedHead: number,
  keepRecentTurns: number
): { messages: BuiltinWireMessage[]; compactedCount: number } {
  const assistantIndices: number[] = [];
  for (let i = pinnedHead; i < messages.length; i++) {
    if (messages[i].role === "assistant") {
      assistantIndices.push(i);
    }
  }
  const cutoffIndex =
    assistantIndices.length > keepRecentTurns
      ? assistantIndices[assistantIndices.length - keepRecentTurns]
      : -1;

  // Identify superseded file-mutation tool calls targeting the same path.
  const mutationsByPath = new Map<string, Array<{ msgIdx: number; callIdx: number }>>();
  for (let i = pinnedHead; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "assistant" || !Array.isArray(msg.tool_calls)) continue;
    for (let c = 0; c < msg.tool_calls.length; c++) {
      const tc = msg.tool_calls[c];
      const name = tc.function?.name ?? "";
      if (!FILE_MUTATION_TOOL_NAMES.has(name)) continue;
      if (isPairedToolResultError(messages, i, tc.id)) continue;
      const parsed = parseJsonObject(tc.function?.arguments ?? "");
      const targetPath = typeof parsed?.path === "string" ? parsed.path : "";
      if (!targetPath) continue;
      const key = normalizeMutationPath(targetPath);
      const list = mutationsByPath.get(key) ?? [];
      list.push({ msgIdx: i, callIdx: c });
      mutationsByPath.set(key, list);
    }
  }
  const superseded = new Set<string>();
  for (const refs of mutationsByPath.values()) {
    for (let k = 0; k < refs.length - 1; k++) {
      superseded.add(`${refs[k].msgIdx}:${refs[k].callIdx}`);
    }
  }

  const toolNameByCallId = buildToolNameByCallId(messages);
  const next: BuiltinWireMessage[] = messages.map((m) => ({ ...m }));
  let compactedCount = 0;

  for (let i = pinnedHead; i < next.length; i++) {
    const msg = next[i];
    const isOlder = cutoffIndex !== -1 && i < cutoffIndex;

    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      let updatedCalls: BuiltinWireMessage["tool_calls"] | null = null;
      for (let c = 0; c < msg.tool_calls.length; c++) {
        const tc = msg.tool_calls[c];
        const name = tc.function?.name ?? "";
        const rawArgs = tc.function?.arguments ?? "";

        if (
          COMMAND_TOOL_NAMES.has(name) &&
          isOlder &&
          rawArgs.length > DEFAULT_PI_COMMAND_ARGS_COMPACT_MIN_CHARS
        ) {
          const parsed = parseJsonObject(rawArgs);
          const cmd = typeof parsed?.command === "string" ? parsed.command : "";
          if (
            cmd.length > DEFAULT_PI_COMMAND_ARGS_COMPACT_MIN_CHARS &&
            !COMPACTED_STUB_RE.test(cmd)
          ) {
            if (!updatedCalls) updatedCalls = msg.tool_calls.slice();
            updatedCalls[c] = {
              ...tc,
              function: {
                ...tc.function,
                arguments: JSON.stringify({
                  ...parsed,
                  command: `[compacted: ${name}, ${cmd.length} chars]`,
                }),
              },
            };
            compactedCount += 1;
          }
          continue;
        }

        if (!FILE_MUTATION_TOOL_NAMES.has(name)) continue;
        if (!isOlder && !superseded.has(`${i}:${c}`)) continue;
        const parsed = parseJsonObject(rawArgs);
        if (!parsed) continue;
        const targetPath = typeof parsed.path === "string" ? parsed.path : "<unknown>";
        let changed = false;
        const stubbed: Record<string, unknown> = { ...parsed };
        for (const field of [
          "content",
          "edit",
          "old_string",
          "new_string",
          "replacement",
          "target",
        ]) {
          const val = stubbed[field];
          if (typeof val === "string" && val.length > 160 && !COMPACTED_STUB_RE.test(val)) {
            const lines = val.split(/\r?\n/).length;
            stubbed[field] =
              `[compacted: ${name} ${targetPath}, ${val.length} chars, ${lines} lines]`;
            changed = true;
          }
        }
        if (changed) {
          if (!updatedCalls) updatedCalls = msg.tool_calls.slice();
          updatedCalls[c] = {
            ...tc,
            function: { ...tc.function, arguments: JSON.stringify(stubbed) },
          };
          compactedCount += 1;
        }
      }
      if (updatedCalls) {
        next[i] = { ...msg, tool_calls: updatedCalls };
      }
      continue;
    }

    if (msg.role === "tool" && isOlder) {
      const content = typeof msg.content === "string" ? msg.content : "";
      if (COMPACTED_STUB_RE.test(content)) continue;
      const toolName =
        (msg.tool_call_id ? toolNameByCallId.get(msg.tool_call_id) : undefined) ?? "tool";
      const status = inferToolResultStatus(content);
      next[i] = {
        ...msg,
        content: `[compacted: ${toolName} -> ${status}, ${content.length} chars]`,
      };
      compactedCount += 1;
    }
  }

  return { messages: next, compactedCount };
}

/**
 * Two-tier Pi conversation compaction keyed on `reserveTokens` headroom:
 * triggers when estimated prompt tokens >= `contextWindowTokens - reserveTokens`
 * (default: 131072 - 46000 = 85072 tokens), preserving the KV prefix cache
 * between sweeps.
 * - Tier 1: Stubs superseded/aged file-mutation args, aged oversized command
 *   args, and aged tool outputs older than `keepRecentTurns`.
 * - Tier 2: Re-compacts with a shorter tail (2 turns, or 1 on forced overflow
 *   retry) and folds older middle turns into a deterministic
 *   `[COMPACTED HISTORY DIGEST]` message.
 */
export function compactBuiltinConversation(
  messages: readonly BuiltinWireMessage[],
  options: PiCompactionOptions = {},
  toolsChars = 0,
  lastUsage?: PiLastPromptUsage | null
): PiCompactionResult {
  const thresholdTokens = resolvePiCompactionThresholdTokens(
    options.contextWindowTokens,
    options.reserveTokens
  );
  const estimatedTokensBefore = estimateBuiltinConversationTokens(messages, toolsChars, lastUsage);

  if (!options.force && estimatedTokensBefore < thresholdTokens) {
    return {
      messages: [...messages],
      compactedCount: 0,
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
      thresholdTokens,
      tier: 0,
    };
  }

  const hasSystem = messages[0]?.role === "system";
  const pinnedHead = Math.min(messages.length, hasSystem ? 2 : 1);
  const keepRecentTurns = options.keepRecentTurns ?? DEFAULT_PI_KEEP_RECENT_TURNS;

  const tier1 = applyTier1Compaction(messages, pinnedHead, keepRecentTurns);
  const charsBefore = measureBuiltinConversationChars(messages, toolsChars);
  const charsAfterTier1 = measureBuiltinConversationChars(tier1.messages, toolsChars);
  const tier1CharsEstimate = estimateBuiltinConversationTokens(tier1.messages, toolsChars, null);
  const afterTier1Tokens =
    tier1.compactedCount > 0
      ? Math.max(
          tier1CharsEstimate,
          estimatedTokensBefore - Math.floor(Math.max(0, charsBefore - charsAfterTier1) / 3.5)
        )
      : estimatedTokensBefore;
  if (!options.force && tier1.compactedCount > 0 && afterTier1Tokens < thresholdTokens) {
    return {
      messages: tier1.messages,
      compactedCount: tier1.compactedCount,
      estimatedTokensBefore,
      estimatedTokensAfter: afterTier1Tokens,
      thresholdTokens,
      tier: 1,
    };
  }

  // Tier 2 emergency rolling compaction + digest folding.
  const allAssistantIndices: number[] = [];
  for (let i = pinnedHead; i < tier1.messages.length; i++) {
    if (tier1.messages[i].role === "assistant") {
      allAssistantIndices.push(i);
    }
  }
  const keepTailTurns = options.force ? 1 : allAssistantIndices.length > 2 ? 2 : 1;
  const step1 = applyTier1Compaction(tier1.messages, pinnedHead, keepTailTurns);
  let base = step1.messages;
  let compactedCount = tier1.compactedCount + step1.compactedCount;
  let estimatedTokensAfter = estimateBuiltinConversationTokens(base, toolsChars, null);

  if (options.force || estimatedTokensAfter >= thresholdTokens) {
    const assistantIndices: number[] = [];
    for (let i = pinnedHead; i < base.length; i++) {
      if (base[i].role === "assistant") {
        assistantIndices.push(i);
      }
    }
    if (assistantIndices.length > keepTailTurns) {
      const keepFromIdx = assistantIndices[assistantIndices.length - keepTailTurns];
      const folded = base.slice(pinnedHead, keepFromIdx);
      if (folded.length > 0) {
        const mutatedPaths = new Set<string>();
        const toolSummaries: string[] = [];
        const toolNameByCallId = buildToolNameByCallId(folded);
        for (const msg of folded) {
          if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
            for (const tc of msg.tool_calls) {
              const name = tc.function?.name ?? "";
              if (!FILE_MUTATION_TOOL_NAMES.has(name)) continue;
              const parsed = parseJsonObject(tc.function?.arguments ?? "");
              if (typeof parsed?.path === "string" && parsed.path.trim()) {
                mutatedPaths.add(parsed.path.trim());
              }
            }
          } else if (msg.role === "tool") {
            const name =
              (msg.tool_call_id ? toolNameByCallId.get(msg.tool_call_id) : undefined) ?? "tool";
            const content = typeof msg.content === "string" ? msg.content : "";
            const status = inferToolResultStatus(content);
            const firstLine = content.split(/\r?\n/)[0]?.slice(0, 120) || status;
            toolSummaries.push(`- ${name} [${status}]: ${firstLine}`);
          }
        }
        const mutatedList = Array.from(mutatedPaths).slice(-30);
        const recentSummaries = toolSummaries.slice(-12);
        const digestLines = [
          "[COMPACTED HISTORY DIGEST]",
          `Folded ${folded.length} earlier messages to stay inside context budget (reserveTokens headroom).`,
          ...(mutatedList.length > 0
            ? [`Mutated files (${mutatedList.length}): ${mutatedList.join(", ")}`]
            : []),
          ...(recentSummaries.length > 0 ? ["Recent tool outcomes:", ...recentSummaries] : []),
        ];
        base = [
          ...base.slice(0, pinnedHead),
          { role: "user", content: digestLines.join("\n") },
          ...base.slice(keepFromIdx),
        ];
        compactedCount += folded.length;
        estimatedTokensAfter = estimateBuiltinConversationTokens(base, toolsChars, null);
      }
    }
  }

  // Last-resort truncation on forced HTTP 400 retry when even the kept tail exceeds budget.
  if (options.force && estimatedTokensAfter >= thresholdTokens) {
    base = base.map((msg, idx) => {
      if (idx < pinnedHead) return msg;
      if (msg.role === "tool" && typeof msg.content === "string" && msg.content.length > 3_000) {
        compactedCount += 1;
        return {
          ...msg,
          content: `${msg.content.slice(0, 1_800)}\n... [compacted overflow tail: ${msg.content.length - 2_600} chars omitted] ...\n${msg.content.slice(-800)}`,
        };
      }
      return msg;
    });
    estimatedTokensAfter = estimateBuiltinConversationTokens(base, toolsChars, null);
  }

  return {
    messages: base,
    compactedCount,
    estimatedTokensBefore,
    estimatedTokensAfter,
    thresholdTokens,
    tier: compactedCount > tier1.compactedCount ? 2 : compactedCount > 0 ? 1 : 0,
  };
}

/**
 * Built-in Pi streaming session used when the optional external
 * `@earendil-works/pi-coding-agent` package is not installed. Streams directly
 * from the configured local LLM endpoint (Ollama NDJSON `/api/chat` or
 * OpenAI-compatible SSE `/v1/chat/completions`), emits normalized Pi
 * `thinking`, `delta`, `tool`, and `usage` harness events, and executes
 * multi-round tool calls when enabled.
 */
async function runBuiltinPiLlmSession(opts: PiAgentSessionOptions): Promise<void> {
  const baseUrl = (
    opts.llmBaseUrl ??
    process.env.LLM_BASE_URL ??
    process.env.OLLAMA_BASE_URL ??
    "http://127.0.0.1:11434"
  ).replace(/\/+$/, "");

  const engine = (opts.llmEngine ?? process.env.LLM_ENGINE ?? "").trim().toLowerCase();
  const useOpenAiSse = engine === "llamacpp" || engine === "strata";
  const endpoint = useOpenAiSse ? `${baseUrl}/v1/chat/completions` : `${baseUrl}/api/chat`;
  const toolsEnabled = opts.enableTools !== false && opts.tools.length > 0;
  const maxRounds = Math.max(
    1,
    Math.min(120, Number.isFinite(opts.maxRounds) ? Number(opts.maxRounds) : toolsEnabled ? 30 : 1)
  );
  const openAiTools = toolsEnabled ? buildOpenAiToolSchemas(opts.tools) : undefined;
  const toolByName = new Map<string, PiToolDefinition>(opts.tools.map((t) => [t.name, t]));
  const toolContext: PiToolContext = opts.toolContext ?? {
    runId: opts.runId,
    threadId: opts.threadId,
    ...(opts.worktreePath !== undefined ? { worktreePath: opts.worktreePath } : {}),
    inMemory: Boolean(opts.inMemory),
    harnessSessionRef: opts.sessionRef,
    emit: opts.emit,
    requestApproval: opts.requestApproval,
  };

  const initialMessages: BuiltinWireMessage[] =
    Array.isArray(opts.messages) && opts.messages.length > 0
      ? opts.messages.map((m) => ({ role: m.role, content: m.content }))
      : [{ role: "user", content: opts.prompt }];

  if (toolsEnabled && !initialMessages.some((m) => m.role === "system")) {
    initialMessages.unshift({
      role: "system",
      content: opts.systemPrompt?.trim() || defaultBuiltinSystemPrompt(opts),
    });
  } else if (!toolsEnabled && opts.systemPrompt?.trim()) {
    if (!initialMessages.some((m) => m.role === "system")) {
      initialMessages.unshift({ role: "system", content: opts.systemPrompt.trim() });
    }
  }

  let conversation: BuiltinWireMessage[] = [...initialMessages];
  const toolsChars = openAiTools ? JSON.stringify(openAiTools).length : 0;
  const contextWindowTokens =
    parsePositiveInt(opts.contextWindowTokens) ??
    parsePositiveInt(process.env.PI_CONTEXT_WINDOW_TOKENS) ??
    parsePositiveInt(process.env.LLM_CONTEXT_WINDOW_TOKENS) ??
    DEFAULT_PI_CONTEXT_WINDOW_TOKENS;
  const reserveTokens =
    parseNonNegativeInt(opts.reserveTokens) ??
    parseNonNegativeInt(process.env.PI_COMPACTION_RESERVE_TOKENS) ??
    DEFAULT_PI_RESERVE_TOKENS;
  let totalCompactions = 0;
  let lastUsage: PiLastPromptUsage | null = null;
  let overflowRetries = 0;

  for (let round = 1; round <= maxRounds; round++) {
    if (opts.signal?.aborted) {
      throw new Error("aborted");
    }

    const preCompaction = compactBuiltinConversation(
      conversation,
      { contextWindowTokens, reserveTokens, keepRecentTurns: DEFAULT_PI_KEEP_RECENT_TURNS },
      toolsChars,
      lastUsage
    );
    if (preCompaction.compactedCount > 0) {
      conversation = preCompaction.messages;
      totalCompactions += 1;
      lastUsage = null;
      process.stderr.write(
        `[pi-compaction] round=${round} tier=${preCompaction.tier} compacted=${preCompaction.compactedCount} estTokens=${preCompaction.estimatedTokensBefore}->${preCompaction.estimatedTokensAfter} threshold=${preCompaction.thresholdTokens} reserve=${reserveTokens}\n`
      );
    }

    const conversationCharsBeforeRequest = measureBuiltinConversationChars(
      conversation,
      toolsChars
    );

    const body: Record<string, unknown> = useOpenAiSse
      ? {
          ...(opts.model ? { model: opts.model } : {}),
          messages: conversation,
          stream: true,
          stream_options: { include_usage: true },
          ...(openAiTools ? { tools: openAiTools, tool_choice: "auto" } : {}),
        }
      : {
          ...(opts.model ? { model: opts.model } : {}),
          messages: conversation,
          stream: true,
          ...(openAiTools ? { tools: openAiTools } : {}),
        };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      if (res.status === 400 && CONTEXT_OVERFLOW_RE.test(errText) && overflowRetries < 2) {
        overflowRetries += 1;
        const forced = compactBuiltinConversation(
          conversation,
          { contextWindowTokens, reserveTokens, force: true },
          toolsChars,
          lastUsage
        );
        if (forced.compactedCount > 0) {
          conversation = forced.messages;
          totalCompactions += 1;
          lastUsage = null;
          process.stderr.write(
            `[pi-compaction] overflow-retry=${overflowRetries} round=${round} tier=${forced.tier} compacted=${forced.compactedCount} estTokens=${forced.estimatedTokensBefore}->${forced.estimatedTokensAfter} threshold=${forced.thresholdTokens} reserve=${reserveTokens}\n`
          );
          round -= 1;
          continue;
        }
      }
      throw new Error(`pi_llm_http_${res.status}${errText ? `: ${errText.slice(0, 200)}` : ""}`);
    }
    if (!res.body) {
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let inThinkTag = false;
    let roundText = "";
    let roundUsage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number } | null =
      null;
    const toolCallAccum = new Map<number, { id: string; name: string; arguments: string }>();

    const emitTextWithThinkTags = (raw: string): void => {
      let remaining = raw;
      while (remaining.length > 0) {
        if (inThinkTag) {
          const endIdx = remaining.indexOf("</think>");
          if (endIdx === -1) {
            opts.emit(emitThinkingEvent(opts, remaining));
            return;
          }
          if (endIdx > 0) {
            opts.emit(emitThinkingEvent(opts, remaining.slice(0, endIdx)));
          }
          inThinkTag = false;
          remaining = remaining.slice(endIdx + "</think>".length);
        } else {
          const startIdx = remaining.indexOf("<think>");
          if (startIdx === -1) {
            roundText += remaining;
            opts.emit(emitDeltaEvent(opts, remaining));
            return;
          }
          if (startIdx > 0) {
            const part = remaining.slice(0, startIdx);
            roundText += part;
            opts.emit(emitDeltaEvent(opts, part));
          }
          inThinkTag = true;
          remaining = remaining.slice(startIdx + "<think>".length);
        }
      }
    };

    const handleLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let jsonStr = trimmed;
      if (trimmed.startsWith("data:")) {
        jsonStr = trimmed.slice(5).trim();
        if (!jsonStr || jsonStr === "[DONE]") return;
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(jsonStr) as Record<string, unknown>;
      } catch {
        return;
      }

      if (useOpenAiSse) {
        const choices = Array.isArray(parsed.choices)
          ? (parsed.choices as Array<Record<string, unknown>>)
          : [];
        const delta = (choices[0]?.delta ?? {}) as Record<string, unknown>;
        if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
          opts.emit(emitThinkingEvent(opts, delta.reasoning_content));
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          emitTextWithThinkTags(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const rawCall of delta.tool_calls) {
            if (!rawCall || typeof rawCall !== "object") continue;
            const tc = rawCall as Record<string, unknown>;
            const idx = typeof tc.index === "number" ? tc.index : 0;
            const existing = toolCallAccum.get(idx) ?? {
              id: `tc_${opts.runId}_r${round}_${idx}`,
              name: "",
              arguments: "",
            };
            if (typeof tc.id === "string" && tc.id.length > 0) {
              existing.id = tc.id;
            }
            const fn = tc.function as Record<string, unknown> | undefined;
            if (fn) {
              if (typeof fn.name === "string" && fn.name.length > 0) {
                existing.name += fn.name;
              }
              if (typeof fn.arguments === "string" && fn.arguments.length > 0) {
                existing.arguments += fn.arguments;
              } else if (fn.arguments && typeof fn.arguments === "object") {
                existing.arguments = JSON.stringify(fn.arguments);
              }
            }
            toolCallAccum.set(idx, existing);
          }
        }
        if (parsed.usage && typeof parsed.usage === "object") {
          const u = parsed.usage as Record<string, unknown>;
          const promptTokens = Number(u.prompt_tokens ?? u.inputTokens ?? u.promptTokens ?? 0);
          const completionTokens = Number(
            u.completion_tokens ?? u.outputTokens ?? u.completionTokens ?? 0
          );
          const details = u.prompt_tokens_details as Record<string, unknown> | undefined;
          const cached = Number(details?.cached_tokens ?? u.cacheReadTokens ?? u.cachedTokens ?? 0);
          if (Number.isFinite(promptTokens) && Number.isFinite(completionTokens)) {
            roundUsage = {
              inputTokens: promptTokens,
              outputTokens: completionTokens,
              ...(Number.isFinite(cached) && cached > 0 ? { cacheReadTokens: cached } : {}),
            };
          }
        }
        return;
      }

      const message = (parsed.message ?? {}) as Record<string, unknown>;
      if (typeof message.thinking === "string" && message.thinking.length > 0) {
        opts.emit(emitThinkingEvent(opts, message.thinking));
      }
      if (typeof message.content === "string" && message.content.length > 0) {
        emitTextWithThinkTags(message.content);
      }
      if (Array.isArray(message.tool_calls)) {
        for (let i = 0; i < message.tool_calls.length; i++) {
          const rawCall = message.tool_calls[i];
          if (!rawCall || typeof rawCall !== "object") continue;
          const tc = rawCall as Record<string, unknown>;
          const fn = tc.function as Record<string, unknown> | undefined;
          if (!fn || typeof fn.name !== "string" || !fn.name.trim()) continue;
          const idx = toolCallAccum.size;
          const rawArgs =
            typeof fn.arguments === "string"
              ? fn.arguments
              : fn.arguments && typeof fn.arguments === "object"
                ? JSON.stringify(fn.arguments)
                : "{}";
          toolCallAccum.set(idx, {
            id:
              typeof tc.id === "string" && tc.id.length > 0
                ? tc.id
                : `tc_${opts.runId}_r${round}_${idx}`,
            name: fn.name.trim(),
            arguments: rawArgs,
          });
        }
      }
      if (typeof parsed.prompt_eval_count === "number" || typeof parsed.eval_count === "number") {
        roundUsage = {
          inputTokens: Number(parsed.prompt_eval_count ?? 0),
          outputTokens: Number(parsed.eval_count ?? 0),
        };
      }
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          handleLine(line);
        }
      }
      if (buffer.trim()) {
        handleLine(buffer);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    if (roundUsage) {
      const resolvedUsage = roundUsage as {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
      };
      if (resolvedUsage.inputTokens > 0) {
        lastUsage = {
          promptTokens: resolvedUsage.inputTokens,
          chars: conversationCharsBeforeRequest,
        };
      }
      const usageEv = emitUsageEvent(opts, {
        ...resolvedUsage,
        ...(totalCompactions > 0 ? { compactions: totalCompactions } : {}),
      });
      if (usageEv) opts.emit(usageEv);
    }

    const toolCalls = Array.from(toolCallAccum.entries())
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => tc)
      .filter((tc) => tc.name.trim().length > 0);

    if (!toolsEnabled || toolCalls.length === 0) {
      return;
    }

    conversation.push({
      role: "assistant",
      content: roundText.length > 0 ? roundText : null,
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: { name: tc.name, arguments: tc.arguments || "{}" },
      })),
    });

    for (const tc of toolCalls) {
      if (opts.signal?.aborted) {
        throw new Error("aborted");
      }
      const toolDef = toolByName.get(tc.name);
      let toolResultPayload: unknown;
      if (!toolDef) {
        toolResultPayload = { ok: false, error: `Unknown tool: ${tc.name}` };
      } else {
        let parsedArgs: Record<string, unknown> = {};
        try {
          const parsed = tc.arguments.trim() ? JSON.parse(tc.arguments) : {};
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedArgs = parsed as Record<string, unknown>;
          }
        } catch (err) {
          toolResultPayload = {
            ok: false,
            error: `Invalid JSON arguments for ${tc.name}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (toolResultPayload === undefined) {
          toolResultPayload = await toolDef.execute(parsedArgs, toolContext);
        }
      }
      conversation.push({
        role: "tool",
        tool_call_id: tc.id,
        content: truncateToolOutput(toolResultPayload),
      });
    }
  }
}

/** Drives one createAgentSession and normalizes everything it emits. */
export async function drivePiAgentSession(opts: PiAgentSessionOptions): Promise<void> {
  let mod: PiSessionModule;
  try {
    mod = await loadPiSessionModule();
  } catch (err) {
    if (isMissingPiSdkError(err) && !process.env.PI_AGENT_SESSION_MODULE) {
      await runBuiltinPiLlmSession(opts);
      return;
    }
    throw err;
  }
  if (typeof mod.createAgentSession !== "function") {
    throw new Error("pi_sdk_missing_createAgentSession");
  }

  const session = await mod.createAgentSession({
    prompt: opts.prompt,
    tools: opts.tools,
    inMemory: Boolean(opts.inMemory),
    sessionRef: opts.sessionRef,
    ...(opts.model ? { model: opts.model } : {}),
    ...(opts.worktreePath ? { worktreePath: opts.worktreePath } : {}),
    requestApproval: opts.requestApproval,
    emit: opts.emit,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });

  attachEventStream(opts, session ?? {});

  const runner = session && typeof session.run === "function" ? session.run : session?.prompt;
  const result = runner ? await runner.call(session, opts.prompt) : undefined;
  for (const event of normalizeSessionResult(opts, result)) {
    opts.emit(event);
  }
  if (session && typeof session.close === "function") {
    await session.close();
  }
}

/** Optional abort hook used by worker `abort` commands. */
export function abortPiAgentSession(session: PiAgentSession | null | undefined): void {
  if (session && typeof session.abort === "function") {
    try {
      session.abort();
    } catch {
      // best-effort
    }
  }
}
