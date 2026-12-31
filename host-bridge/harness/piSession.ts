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

import type { PiToolDefinition } from "./piTools";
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

export interface PiAgentSessionOptions {
  runId: string;
  threadId: string;
  prompt: string;
  tools: PiToolDefinition[];
  worktreePath?: string;
  model?: string;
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

/** Drives one createAgentSession and normalizes everything it emits. */
export async function drivePiAgentSession(opts: PiAgentSessionOptions): Promise<void> {
  const mod = await loadPiSessionModule();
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
