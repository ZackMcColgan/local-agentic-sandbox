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

interface BuiltinWireMessage {
  role: string;
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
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
  const toolsEnabled = useOpenAiSse && opts.enableTools !== false && opts.tools.length > 0;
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

  const conversation: BuiltinWireMessage[] = [...initialMessages];

  for (let round = 1; round <= maxRounds; round++) {
    if (opts.signal?.aborted) {
      throw new Error("aborted");
    }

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
        };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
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
      const usageEv = emitUsageEvent(opts, roundUsage);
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
