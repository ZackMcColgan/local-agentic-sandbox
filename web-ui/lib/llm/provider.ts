/**
 * LLM Provider Abstraction
 *
 * Provides a unified streaming interface for local inference engines:
 * - OllamaProvider: /api/chat NDJSON streaming
 * - LlamaCppProvider: /v1/chat/completions OpenAI-compatible SSE streaming with
 *   prompt-prefix protection (n_keep) and segmented tool call accumulation.
 */

import type { ReasoningEffort } from "../../config/models";
import { estimateTokens } from "../contextBudget";

export type LLMEngine = "ollama" | "llamacpp" | "strata";

export interface LLMToolCall {
  id?: string;
  type?: string;
  function: {
    name: string;
    arguments: string | Record<string, unknown>;
  };
}

export interface LLMChatMessage {
  role: string;
  content?: string | unknown[] | null;
  contentParts?: unknown[];
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id?: string;
    type?: string;
    name?: string;
    arguments?: unknown;
    function?: {
      name?: string;
      arguments?: string | Record<string, unknown>;
    };
  }>;
  images?: string[];
  [key: string]: unknown;
}

export interface LLMStreamChunk {
  message?: {
    role?: string;
    content?: string;
    thinking?: string;
    tool_calls?: LLMToolCall[];
  };
  done?: boolean;
  model?: string;
  finish_reason?: string;
  outputTokens?: number;
  /** TOKEN ECONOMICS (a): prompt tokens from usage.prompt_tokens on the finish chunk. */
  promptTokens?: number;
  /** KV prefix-cache hit tokens from prompt_tokens_details.cached_tokens or timings.cache_n. */
  cachedTokens?: number;
  /** Reasoning tokens from completion_tokens_details.reasoning_tokens. */
  reasoningTokens?: number;
  eval_count?: number;
  prompt_eval_count?: number;
  /** Progress heartbeat yielded while streaming delta.tool_calls fragments before EOF. */
  toolCallProgress?: {
    name?: string;
    argumentChars: number;
  };
  [key: string]: unknown;
}

export interface LLMChatRequest {
  model?: string;
  messages: LLMChatMessage[];
  tools?: unknown[];
  tool_choice?: "auto" | "none" | "required" | Record<string, unknown>;
  keep_alive?: string | number;
  reasoning_effort?: ReasoningEffort;
  signal?: AbortSignal;
  options?: {
    temperature?: number;
    num_predict?: number;
    num_ctx?: number;
    reasoning_effort?: ReasoningEffort;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface LLMGenerateRequest {
  model: string;
  prompt: string;
  format?: "json";
  options?: Record<string, unknown>;
  keepAlive?: string | number;
  signal?: AbortSignal;
  onThinkingChunk?: (chunk: string, totalThinking: string) => void;
  scope?: string;
  reasoningEffort?: string;
}

export interface LLMGenerateResult {
  text: string;
  thinking?: string;
  model: string;
  loadDurationMs?: number;
  totalDurationMs?: number;
  promptTokens?: number;
  outputTokens?: number;
  [key: string]: unknown;
}

export interface LLMProviderOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  scope?: string;
}

export interface LLMProvider {
  engine: LLMEngine;
  streamChat(baseUrl: string, payload: LLMChatRequest): AsyncGenerator<LLMStreamChunk>;
  chat(baseUrl: string, payload: LLMChatRequest): Promise<LLMStreamChunk>;
  generate(
    req: LLMGenerateRequest,
    baseUrl?: string,
    options?: LLMProviderOptions
  ): Promise<LLMGenerateResult>;
  listModels(baseUrl?: string, options?: LLMProviderOptions): Promise<string[]>;
  healthCheck(baseUrl?: string, options?: LLMProviderOptions): Promise<boolean>;
  ensureResident(model: string, baseUrl?: string, options?: LLMProviderOptions): Promise<boolean>;
}

export function resolveLLMEngine(envEngine?: string): LLMEngine {
  const raw = (envEngine ?? process.env.LLM_ENGINE ?? "").trim().toLowerCase();
  if (raw === "strata") {
    return "strata";
  }
  if (raw === "llamacpp") {
    return "llamacpp";
  }
  return "ollama";
}

export class OllamaProvider implements LLMProvider {
  engine: LLMEngine = "ollama";

  async *streamChat(baseUrl: string, payload: LLMChatRequest): AsyncGenerator<LLMStreamChunk> {
    const { signal, ...bodyPayload } = payload;
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...bodyPayload, stream: true }),
      signal,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Ollama engine returned ${res.status}: ${errText}`);
    }

    if (!res.body) {
      throw new Error("Ollama returned empty response body");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let streamDone = false;
    let abortListener: (() => void) | undefined;
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          if (signal.aborted) {
            reject(new DOMException("The operation was aborted", "AbortError"));
            return;
          }
          abortListener = () => reject(new DOMException("The operation was aborted", "AbortError"));
          signal.addEventListener("abort", abortListener, { once: true });
        })
      : null;
    abortPromise?.catch(() => {});

    try {
      while (true) {
        if (signal?.aborted) {
          throw new DOMException("The operation was aborted", "AbortError");
        }
        const { done, value } = await (abortPromise
          ? Promise.race([reader.read(), abortPromise])
          : reader.read());
        if (done) {
          streamDone = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const json = JSON.parse(trimmed);
            yield json;
          } catch {
            console.warn("[Ollama Stream] JSON parse error on chunk:", trimmed);
          }
        }
      }

      if (buffer.trim()) {
        try {
          yield JSON.parse(buffer.trim());
        } catch {}
      }
    } finally {
      if (signal && abortListener) {
        signal.removeEventListener("abort", abortListener);
      }
      if (!streamDone) {
        try {
          await reader.cancel();
        } catch {}
      }
      reader.releaseLock();
    }
  }

  async chat(baseUrl: string, payload: LLMChatRequest): Promise<LLMStreamChunk> {
    let accumulatedContent = "";
    let accumulatedThinking = "";
    const toolCalls: LLMToolCall[] = [];
    let lastChunk: LLMStreamChunk | undefined;

    for await (const chunk of this.streamChat(baseUrl, payload)) {
      lastChunk = chunk;
      if (chunk.message?.content) accumulatedContent += chunk.message.content;
      if (chunk.message?.thinking) accumulatedThinking += chunk.message.thinking;
      if (Array.isArray(chunk.message?.tool_calls)) toolCalls.push(...chunk.message.tool_calls);
    }

    return {
      ...lastChunk,
      message: {
        role: "assistant",
        content: accumulatedContent,
        ...(accumulatedThinking ? { thinking: accumulatedThinking } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      done: true,
    };
  }

  async generate(
    req: LLMGenerateRequest,
    baseUrl?: string,
    options?: LLMProviderOptions
  ): Promise<LLMGenerateResult> {
    const fetchImpl = options?.fetchImpl || globalThis.fetch;
    const effectiveBase = (
      baseUrl ||
      process.env.LLM_BASE_URL ||
      process.env.OLLAMA_BASE_URL ||
      "http://127.0.0.1:11434"
    ).replace(/\/$/, "");
    const timeoutMs = options?.timeoutMs || 900_000;
    const endpoint = `${effectiveBase}/api/generate`;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;

    const taskScope = req.scope || options?.scope;
    const numCtx = taskScope?.toUpperCase() === "PROJECT" ? 8192 : 4096;
    const requestedPredict =
      typeof req.options?.num_predict === "number" ? req.options.num_predict : 2048;
    const effort = (req.reasoningEffort ||
      (req.options as { reasoningEffort?: string } | undefined)?.reasoningEffort ||
      "balanced") as string;
    let thinkingBudget = 4096;
    if (effort === "fast" || effort === "low") thinkingBudget = 1024;
    else if (effort === "deep" || effort === "xhigh") thinkingBudget = 8192;
    const effectiveNumPredict = requestedPredict + thinkingBudget;

    const requestOptions = {
      num_ctx: numCtx,
      ...(req.options || {}),
      num_predict: effectiveNumPredict,
    };

    let res: Response;
    try {
      res = await fetchImpl(endpoint, {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: req.model,
          prompt: req.prompt,
          stream: true,
          ...(req.format ? { format: req.format } : {}),
          ...(req.keepAlive !== undefined ? { keep_alive: req.keepAlive } : {}),
          options: requestOptions,
        }),
      });
    } catch (err: unknown) {
      throw new Error(
        `Model "${req.model}" unavailable at ${endpoint}: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `Model "${req.model}" unavailable at ${endpoint}: HTTP ${res.status} ${errText.slice(0, 200)}`
      );
    }

    let accumulatedText = "";
    let thinkingText = "";
    let insideThinking = false;
    let loadDurationMs = 0;
    let totalDurationMs = 0;
    let promptTokens: number | undefined;
    let outputTokens: number | undefined;

    const captureOllamaUsage = (chunk: { prompt_eval_count?: unknown; eval_count?: unknown }) => {
      if (
        typeof chunk.prompt_eval_count === "number" &&
        Number.isFinite(chunk.prompt_eval_count) &&
        chunk.prompt_eval_count >= 0
      ) {
        promptTokens = chunk.prompt_eval_count;
      }
      if (
        typeof chunk.eval_count === "number" &&
        Number.isFinite(chunk.eval_count) &&
        chunk.eval_count >= 0
      ) {
        outputTokens = chunk.eval_count;
      }
    };

    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const chunk = JSON.parse(line);
              if (chunk.load_duration) loadDurationMs = Math.round(chunk.load_duration / 1e6);
              if (chunk.total_duration) totalDurationMs = Math.round(chunk.total_duration / 1e6);
              captureOllamaUsage(chunk);
              const part = chunk.response || "";
              accumulatedText += part;

              if (part.includes("<think>")) insideThinking = true;
              if (insideThinking && !part.includes("</think>")) {
                thinkingText += part;
                req.onThinkingChunk?.(part, thinkingText);
              } else if (insideThinking && part.includes("</think>")) {
                const [beforeClosing] = part.split("</think>");
                thinkingText += beforeClosing || "";
                insideThinking = false;
                if (beforeClosing) req.onThinkingChunk?.(beforeClosing, thinkingText);
              }
            } catch (_) {}
          }
        }

        if (buffer.trim()) {
          try {
            const chunk = JSON.parse(buffer);
            if (chunk.load_duration) loadDurationMs = Math.round(chunk.load_duration / 1e6);
            if (chunk.total_duration) totalDurationMs = Math.round(chunk.total_duration / 1e6);
            captureOllamaUsage(chunk);
            const part = chunk.response || "";
            accumulatedText += part;
          } catch (_) {
            accumulatedText += buffer;
          }
        }
      } finally {
        reader.releaseLock?.();
      }
    } else {
      const rawText = await res.text();
      const lines = rawText.split("\n").filter((l) => l.trim().length > 0);
      for (const line of lines) {
        try {
          const chunk = JSON.parse(line);
          accumulatedText += chunk.response || "";
          if (chunk.load_duration) loadDurationMs = Math.round(chunk.load_duration / 1e6);
          if (chunk.total_duration) totalDurationMs = Math.round(chunk.total_duration / 1e6);
          captureOllamaUsage(chunk);
        } catch {
          accumulatedText += line;
        }
      }
    }

    const text = accumulatedText.trim();
    if (!text) {
      throw new Error(`Model "${req.model}" unavailable at ${endpoint}: empty response`);
    }

    return {
      text,
      thinking: thinkingText.trim() || undefined,
      model: req.model,
      loadDurationMs,
      totalDurationMs,
      ...(promptTokens !== undefined ? { promptTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    };
  }

  async listModels(baseUrl?: string, options?: LLMProviderOptions): Promise<string[]> {
    const fetchImpl = options?.fetchImpl || globalThis.fetch;
    const effectiveBase = (
      baseUrl ||
      process.env.LLM_BASE_URL ||
      process.env.OLLAMA_BASE_URL ||
      "http://127.0.0.1:11434"
    ).replace(/\/$/, "");
    const timeoutMs = options?.timeoutMs || 5000;
    const res = await fetchImpl(`${effectiveBase}/api/tags`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Ollama listModels failed: HTTP ${res.status}`);
    }
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    return (data.models || []).map((m) => m.name || "").filter(Boolean);
  }

  async healthCheck(baseUrl?: string, options?: LLMProviderOptions): Promise<boolean> {
    const fetchImpl = options?.fetchImpl || globalThis.fetch;
    const effectiveBase = (
      baseUrl ||
      process.env.LLM_BASE_URL ||
      process.env.OLLAMA_BASE_URL ||
      "http://127.0.0.1:11434"
    ).replace(/\/$/, "");
    const timeoutMs = options?.timeoutMs || 5000;
    try {
      const res = await fetchImpl(`${effectiveBase}/api/version`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async ensureResident(
    model: string,
    baseUrl?: string,
    options?: LLMProviderOptions
  ): Promise<boolean> {
    const fetchImpl = options?.fetchImpl || globalThis.fetch;
    const effectiveBase = (
      baseUrl ||
      process.env.LLM_BASE_URL ||
      process.env.OLLAMA_BASE_URL ||
      "http://127.0.0.1:11434"
    ).replace(/\/$/, "");
    const timeoutMs = options?.timeoutMs || 30_000;
    try {
      const res = await fetchImpl(`${effectiveBase}/api/generate`, {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, keep_alive: -1 }),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

/**
 * Normalizes conversation messages for OpenAI-compatible engines (/v1/chat/completions):
 * 1. Consolidates any stray role === "system" at index > 0 into index 0.
 * 2. Normalizes assistant tool_calls: ensures id, type: "function", and arguments as JSON string.
 * 3. Assigns matching tool_call_id to subsequent role === "tool" messages.
 */
export function normalizeOpenAIMessages(messages: LLMChatMessage[]): LLMChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  // 1. Consolidate stray system messages into index 0
  let consolidatedSystem = "";
  const hasLeadingSystem = messages[0]?.role === "system";
  if (hasLeadingSystem) {
    consolidatedSystem =
      typeof messages[0].content === "string"
        ? messages[0].content
        : JSON.stringify(messages[0].content || "");
  }

  const nonSystem: LLMChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (i === 0 && hasLeadingSystem) continue;
    if (m?.role === "system") {
      const extra = typeof m.content === "string" ? m.content : JSON.stringify(m.content || "");
      if (extra.trim() && !consolidatedSystem.includes(extra.trim())) {
        consolidatedSystem = consolidatedSystem
          ? `${consolidatedSystem}\n\n${extra.trim()}`
          : extra.trim();
      }
    } else {
      nonSystem.push(m);
    }
  }

  const reordered: LLMChatMessage[] = [];
  if (hasLeadingSystem || consolidatedSystem) {
    reordered.push({ role: "system", content: consolidatedSystem });
  }
  reordered.push(...nonSystem);

  // Guarantee at least one role === "user" message exists so strict Jinja templates
  // (e.g. Qwen/Swift multi-step tools) never throw "No user query found in messages"
  const hasUserMessage = reordered.some(
    (m) =>
      m?.role === "user" &&
      ((typeof m?.content === "string" && m.content.trim().length > 0) ||
        (Array.isArray(m?.content) && m.content.length > 0) ||
        (Array.isArray(m?.contentParts) && m.contentParts.length > 0) ||
        (Array.isArray(m?.images) && m.images.length > 0))
  );
  if (!hasUserMessage) {
    const insertIdx = reordered.length > 0 && reordered[0]?.role === "system" ? 1 : 0;
    reordered.splice(insertIdx, 0, { role: "user", content: "Proceed with the request." });
  }

  // 2. Track tool calls, convert multimodal images, and assign IDs
  const pendingToolCallIds: string[] = [];
  return reordered.map((msg, msgIdx) => {
    let currentMsg = msg;

    if ("isDirective" in currentMsg) {
      const { isDirective: _omitDirective, ...rest } = currentMsg;
      currentMsg = rest;
    }

    // Convert Ollama-format images array into OpenAI multimodal content parts
    if (Array.isArray(currentMsg?.images) && currentMsg.images.length > 0) {
      const parts: unknown[] = [];
      if (typeof currentMsg.content === "string" && currentMsg.content.length > 0) {
        parts.push({ type: "text", text: currentMsg.content });
      } else if (Array.isArray(currentMsg.content)) {
        parts.push(...currentMsg.content);
      } else {
        parts.push({ type: "text", text: "" });
      }

      for (const img of currentMsg.images) {
        if (!img || typeof img !== "string") continue;
        const url = img.startsWith("data:") ? img : `data:image/jpeg;base64,${img}`;
        parts.push({
          type: "image_url",
          image_url: { url },
        });
      }

      const { images, ...rest } = currentMsg;
      currentMsg = {
        ...rest,
        content: parts,
      };
    }

    if (
      currentMsg?.role === "assistant" &&
      Array.isArray(currentMsg.tool_calls) &&
      currentMsg.tool_calls.length > 0
    ) {
      pendingToolCallIds.length = 0; // reset for this assistant turn
      const normalizedCalls = currentMsg.tool_calls.map((tc, tcIdx: number) => {
        const id = tc.id || `call_${msgIdx}_${tcIdx}`;
        pendingToolCallIds.push(id);
        const rawArgs = tc.function?.arguments;
        const argsStr = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs ?? {});
        return {
          id,
          type: "function",
          function: {
            name: tc.function?.name || "unknown",
            arguments: argsStr,
          },
        };
      });
      return {
        ...currentMsg,
        content: currentMsg.content ?? "",
        tool_calls: normalizedCalls,
      };
    }

    if (currentMsg?.role === "user" && isMultimodalContentParts(currentMsg.contentParts)) {
      const { contentParts, ...rest } = currentMsg;
      currentMsg = {
        ...rest,
        content: contentParts,
      };
    }

    if (currentMsg?.role === "tool") {
      const matchedId = currentMsg.tool_call_id || pendingToolCallIds.shift() || `call_${msgIdx}_0`;
      const { contentParts, ...rest } = currentMsg;
      const content = isMultimodalContentParts(contentParts)
        ? contentParts
        : typeof rest.content === "string"
          ? rest.content
          : isMultimodalContentParts(rest.content)
            ? rest.content
            : JSON.stringify(rest.content ?? "");
      return {
        ...rest,
        tool_call_id: matchedId,
        content,
      };
    }

    return currentMsg;
  });
}

export function isMultimodalContentParts(value: unknown): value is Array<Record<string, unknown>> {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((part) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) return false;
    const rec = part as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") return true;
    if (
      rec.type === "image_url" &&
      rec.image_url &&
      typeof rec.image_url === "object" &&
      !Array.isArray(rec.image_url) &&
      typeof (rec.image_url as Record<string, unknown>).url === "string"
    ) {
      return true;
    }
    return false;
  });
}

export class LlamaCppProvider implements LLMProvider {
  engine: LLMEngine = "llamacpp";
  private fetchImpl?: typeof fetch;
  private useExplicitBaseUrl: boolean;

  constructor(
    engine: LLMEngine = "llamacpp",
    options?: { fetchImpl?: typeof fetch; useExplicitBaseUrl?: boolean }
  ) {
    this.engine = engine;
    this.fetchImpl = options?.fetchImpl;
    this.useExplicitBaseUrl = Boolean(options?.useExplicitBaseUrl);
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.engine === "strata" || process.env.LLM_ENGINE === "strata") {
      headers["Host"] = "127.0.0.1:8080";
    }
    return headers;
  }

  async *streamChat(baseUrl: string, payload: LLMChatRequest): AsyncGenerator<LLMStreamChunk> {
    const signal = payload.signal;
    const fetchFn = this.fetchImpl ?? globalThis.fetch;
    const effectiveBase = (
      this.useExplicitBaseUrl ? baseUrl : process.env.LLAMACPP_BASE_URL || baseUrl
    ).replace(/\/$/, "");
    const targetUrl = `${effectiveBase}/v1/chat/completions`;

    // Prompt-prefix protection: compute n_keep so llama-server never evicts system prompt
    let nKeep: number | undefined;
    if (payload.messages?.[0]?.role === "system") {
      const systemContent = payload.messages[0].content || "";
      const tokens = estimateTokens(systemContent);
      nKeep = Math.min(2048, Math.max(64, tokens));
    }

    const requestBody: Record<string, unknown> = {
      stream: true,
      messages: normalizeOpenAIMessages(payload.messages || []),
    };

    if (payload.model) {
      requestBody.model = payload.model;
    }
    if (nKeep !== undefined) {
      requestBody.n_keep = nKeep;
    }
    if (payload.tools && payload.tools.length > 0) {
      requestBody.tools = payload.tools;
      // Board #125 (Perf P2): allow the model to emit multiple tool calls per round so
      // read-only fanout batches land in one round instead of paying the per-round engine
      // floor once per file. Runaway protection lives in the fanout partition machinery
      // (lib/chat/toolFanout.ts: TOOL_FANOUT_CAP, read-only allowlist, writes as barriers).
      requestBody.parallel_tool_calls = true;
    }
    if (payload.tool_choice !== undefined) {
      requestBody.tool_choice = payload.tool_choice;
    }
    if (payload.options?.temperature !== undefined) {
      requestBody.temperature = payload.options.temperature;
    }
    if (payload.options?.top_p !== undefined) {
      requestBody.top_p = payload.options.top_p;
    }
    if (payload.options?.top_k !== undefined) {
      requestBody.top_k = payload.options.top_k;
    }
    if (payload.options?.min_p !== undefined) {
      requestBody.min_p = payload.options.min_p;
    }
    if (payload.options?.presence_penalty !== undefined) {
      requestBody.presence_penalty = payload.options.presence_penalty;
    }
    if (payload.options?.repetition_penalty !== undefined) {
      requestBody.repetition_penalty = payload.options.repetition_penalty;
    }
    if (payload.options?.num_predict !== undefined) {
      requestBody.max_tokens = payload.options.num_predict;
    }
    if (payload.stream_options !== undefined) {
      requestBody.stream_options = payload.stream_options;
    }
    const effort = payload.reasoning_effort || payload.options?.reasoning_effort;
    if (effort) {
      requestBody.reasoning_effort = effort;
    }

    const engineLabel =
      this.engine === "strata" || process.env.LLM_ENGINE === "strata" ? "Strata" : "llama.cpp";

    let res: Response;
    try {
      res = await fetchFn(targetUrl, {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(requestBody),
        signal: payload.signal,
      });
    } catch (err: unknown) {
      const e = err as { name?: string; message?: string };
      if (payload.signal?.aborted || e?.name === "AbortError") {
        throw err;
      }
      const cleanBase = (baseUrl || "").replace(/\/$/, "");
      if (effectiveBase !== cleanBase && cleanBase) {
        const fallbackUrl = `${cleanBase}/v1/chat/completions`;
        try {
          res = await fetchFn(fallbackUrl, {
            method: "POST",
            headers: this.getHeaders(),
            body: JSON.stringify(requestBody),
            signal: payload.signal,
          });
        } catch {
          throw new Error(
            `${engineLabel} engine returned network error at ${targetUrl}: ${e?.message || String(err)}`
          );
        }
      } else {
        throw new Error(
          `${engineLabel} engine returned network error at ${targetUrl}: ${e?.message || String(err)}`
        );
      }
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`${engineLabel} engine returned ${res.status}: ${errText}`);
    }

    if (!res.body) {
      throw new Error(`${engineLabel} returned empty response body`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const toolCallsAccumulator: Map<
      number,
      { id?: string; type?: string; function: { name: string; arguments: string } }
    > = new Map();

    let insideThinking = false;
    let streamDone = false;
    let abortListener: (() => void) | undefined;
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          if (signal.aborted) {
            reject(new DOMException("The operation was aborted", "AbortError"));
            return;
          }
          abortListener = () => reject(new DOMException("The operation was aborted", "AbortError"));
          signal.addEventListener("abort", abortListener, { once: true });
        })
      : null;
    abortPromise?.catch(() => {});

    try {
      while (true) {
        if (signal?.aborted) {
          throw new DOMException("The operation was aborted", "AbortError");
        }
        const { done, value } = await (abortPromise
          ? Promise.race([reader.read(), abortPromise])
          : reader.read());
        if (done) {
          streamDone = true;
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith("data:")) continue;

          const dataStr = trimmed.replace(/^data:\s*/, "");
          if (dataStr === "[DONE]") {
            break;
          }

          let parsed: {
            model?: string;
            finish_reason?: string;
            usage?: {
              completion_tokens?: number;
              prompt_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
              completion_tokens_details?: { reasoning_tokens?: number };
            };
            timings?: { prompt_n?: number; predicted_n?: number; cache_n?: number };
            choices?: Array<{
              finish_reason?: string;
              delta?: {
                reasoning_content?: string;
                reasoning?: string;
                content?: string;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  type?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
              message?: {
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  type?: string;
                  function?: { name?: string; arguments?: string | Record<string, unknown> };
                }>;
              };
            }>;
          };
          try {
            parsed = JSON.parse(dataStr);
          } catch {
            continue;
          }

          const choice = parsed.choices?.[0];
          const parsedModel =
            typeof parsed.model === "string" && parsed.model.trim().length > 0
              ? parsed.model.trim()
              : undefined;
          const usageOutputTokens =
            typeof parsed.usage?.completion_tokens === "number"
              ? parsed.usage.completion_tokens
              : typeof parsed.timings?.predicted_n === "number"
                ? parsed.timings.predicted_n
                : undefined;
          // TOKEN ECONOMICS (a): same PR #63 usage extraction site now also carries
          // prompt_tokens so per-round prompt cost rides the existing plumbing.
          const usagePromptTokens =
            typeof parsed.usage?.prompt_tokens === "number"
              ? parsed.usage.prompt_tokens
              : typeof parsed.timings?.prompt_n === "number"
                ? parsed.timings.prompt_n
                : undefined;
          const usageCachedTokens =
            typeof parsed.usage?.prompt_tokens_details?.cached_tokens === "number"
              ? parsed.usage.prompt_tokens_details.cached_tokens
              : typeof parsed.timings?.cache_n === "number"
                ? parsed.timings.cache_n
                : undefined;
          const usageReasoningTokens =
            typeof parsed.usage?.completion_tokens_details?.reasoning_tokens === "number"
              ? parsed.usage.completion_tokens_details.reasoning_tokens
              : undefined;
          const usageFields = {
            outputTokens: usageOutputTokens,
            promptTokens: usagePromptTokens,
            ...(typeof usageCachedTokens === "number" ? { cachedTokens: usageCachedTokens } : {}),
            ...(typeof usageReasoningTokens === "number"
              ? { reasoningTokens: usageReasoningTokens }
              : {}),
          };

          if (!choice) {
            // Standalone pre-EOF usage chunk (choices: [], usage: { prompt_tokens, completion_tokens })
            if (
              typeof usageOutputTokens === "number" ||
              typeof usagePromptTokens === "number" ||
              typeof usageCachedTokens === "number" ||
              typeof usageReasoningTokens === "number"
            ) {
              yield {
                ...(parsedModel ? { model: parsedModel } : {}),
                finish_reason: parsed.finish_reason || undefined,
                ...usageFields,
              };
            }
            continue;
          }

          const finishReason = choice.finish_reason || parsed.finish_reason;

          // Handle streaming delta reasoning
          const reasoning = choice.delta?.reasoning_content ?? choice.delta?.reasoning;
          if (reasoning) {
            yield {
              ...(parsedModel ? { model: parsedModel } : {}),
              message: { thinking: reasoning },
              finish_reason: finishReason || undefined,
              ...usageFields,
            };
          }

          // Handle streaming delta content with inline <think> tags separation
          let content = choice.delta?.content;
          if (content) {
            if (!insideThinking && content.includes("<think>")) {
              const parts = content.split("<think>");
              if (parts[0]) {
                yield {
                  ...(parsedModel ? { model: parsedModel } : {}),
                  message: { content: parts[0] },
                };
              }
              insideThinking = true;
              content = parts.slice(1).join("<think>");
            }

            if (insideThinking) {
              if (content.includes("</think>")) {
                const parts = content.split("</think>");
                const after = parts.slice(1).join("</think>");
                if (parts[0]) {
                  yield {
                    ...(parsedModel ? { model: parsedModel } : {}),
                    message: { thinking: parts[0] },
                    ...(after
                      ? {}
                      : {
                          finish_reason: finishReason || undefined,
                          ...usageFields,
                        }),
                  };
                }
                insideThinking = false;
                if (after) {
                  yield {
                    ...(parsedModel ? { model: parsedModel } : {}),
                    message: { content: after },
                    finish_reason: finishReason || undefined,
                    ...usageFields,
                  };
                }
              } else if (content) {
                yield {
                  ...(parsedModel ? { model: parsedModel } : {}),
                  message: { thinking: content },
                  finish_reason: finishReason || undefined,
                  ...usageFields,
                };
              }
            } else if (content) {
              yield {
                ...(parsedModel ? { model: parsedModel } : {}),
                message: { content },
                finish_reason: finishReason || undefined,
                ...usageFields,
              };
            }
          } else if (
            finishReason ||
            (!reasoning &&
              (typeof usageOutputTokens === "number" ||
                typeof usagePromptTokens === "number" ||
                typeof usageCachedTokens === "number" ||
                typeof usageReasoningTokens === "number"))
          ) {
            yield {
              ...(parsedModel ? { model: parsedModel } : {}),
              finish_reason: finishReason || undefined,
              ...usageFields,
            };
          }

          // Handle streaming delta tool calls
          if (Array.isArray(choice.delta?.tool_calls)) {
            let sawToolCallDelta = false;
            let primaryAcc:
              | { id?: string; type?: string; function: { name: string; arguments: string } }
              | undefined;
            for (const tc of choice.delta.tool_calls) {
              const idx = tc.index ?? 0;
              // Board #125 (Perf P2): multi-index deltas are legitimate parallel tool
              // calls (parallel_tool_calls: true). Runaway protection lives in the
              // fanout partition (cap + read-only allowlist), not in dropping indices.
              if (!toolCallsAccumulator.has(idx)) {
                toolCallsAccumulator.set(idx, {
                  id: tc.id || "",
                  type: tc.type || "function",
                  function: { name: "", arguments: "" },
                });
              }
              const acc = toolCallsAccumulator.get(idx)!;
              if (tc.id) acc.id = tc.id;
              if (tc.type) acc.type = tc.type;
              if (tc.function?.name) acc.function.name += tc.function.name;
              if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
              sawToolCallDelta = true;
              primaryAcc = acc;
            }
            // Yield a lightweight progress chunk so callers (e.g. round inactivity
            // deadlines) see life during long tool-call generations rather than
            // buffering silently until EOF.
            if (sawToolCallDelta) {
              yield {
                toolCallProgress: {
                  name: primaryAcc?.function.name || undefined,
                  argumentChars: primaryAcc?.function.arguments.length ?? 0,
                },
              };
            }
          }

          // Handle non-delta message tool calls: accumulate into toolCallsAccumulator, emit progress only
          if (Array.isArray(choice.message?.tool_calls)) {
            let sawMessageToolCall = false;
            let primaryAcc:
              | { id?: string; type?: string; function: { name: string; arguments: string } }
              | undefined;
            for (let i = 0; i < choice.message.tool_calls.length; i++) {
              const tc = choice.message.tool_calls[i];
              const idx = tc.index ?? i;
              if (!toolCallsAccumulator.has(idx)) {
                toolCallsAccumulator.set(idx, {
                  id: tc.id || "",
                  type: tc.type || "function",
                  function: { name: "", arguments: "" },
                });
              }
              const acc = toolCallsAccumulator.get(idx)!;
              if (tc.id) acc.id = tc.id;
              if (tc.type) acc.type = tc.type;
              if (tc.function?.name) acc.function.name = tc.function.name;
              const rawArgs = tc.function?.arguments;
              if (typeof rawArgs === "string" && rawArgs.length > acc.function.arguments.length) {
                acc.function.arguments = rawArgs;
              } else if (rawArgs && typeof rawArgs === "object") {
                acc.function.arguments = JSON.stringify(rawArgs);
              }
              sawMessageToolCall = true;
              if (idx === 0) primaryAcc = acc;
            }
            if (sawMessageToolCall) {
              yield {
                toolCallProgress: {
                  name: primaryAcc?.function.name || undefined,
                  argumentChars: primaryAcc?.function.arguments.length ?? 0,
                },
              };
            }
          }
        }
      }

      // End of stream: emit accumulated streaming tool calls if any
      if (toolCallsAccumulator.size > 0) {
        const finalizedToolCalls = Array.from(toolCallsAccumulator.entries())
          .sort((a, b) => a[0] - b[0])
          .map(([, tc]) => {
            let args: string | Record<string, unknown> = tc.function.arguments;
            if (typeof args === "string") {
              try {
                args = JSON.parse(args);
              } catch {}
            }
            return {
              id: tc.id || undefined,
              type: tc.type || "function",
              function: {
                name: tc.function.name,
                arguments: args,
              },
            };
          });

        yield {
          message: {
            role: "assistant",
            tool_calls: finalizedToolCalls,
          },
          done: true,
        };
      } else {
        yield { done: true };
      }
    } finally {
      if (signal && abortListener) {
        signal.removeEventListener("abort", abortListener);
      }
      if (!streamDone) {
        try {
          await reader.cancel();
        } catch {}
      }
      reader.releaseLock();
    }
  }

  async chat(baseUrl: string, payload: LLMChatRequest): Promise<LLMStreamChunk> {
    let accumulatedContent = "";
    let accumulatedThinking = "";
    const toolCalls: LLMToolCall[] = [];
    let lastChunk: LLMStreamChunk | undefined;

    for await (const chunk of this.streamChat(baseUrl, payload)) {
      lastChunk = chunk;
      if (chunk.message?.content) accumulatedContent += chunk.message.content;
      if (chunk.message?.thinking) accumulatedThinking += chunk.message.thinking;
      if (Array.isArray(chunk.message?.tool_calls)) toolCalls.push(...chunk.message.tool_calls);
    }

    return {
      ...lastChunk,
      message: {
        role: "assistant",
        content: accumulatedContent,
        ...(accumulatedThinking ? { thinking: accumulatedThinking } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      done: true,
    };
  }

  async generate(
    req: LLMGenerateRequest,
    baseUrl?: string,
    options?: LLMProviderOptions
  ): Promise<LLMGenerateResult> {
    const fetchImpl = options?.fetchImpl || globalThis.fetch;
    const effectiveBase = (
      process.env.LLAMACPP_BASE_URL ||
      baseUrl ||
      "http://127.0.0.1:8080"
    ).replace(/\/$/, "");
    const targetUrl = `${effectiveBase}/v1/chat/completions`;
    const timeoutMs = options?.timeoutMs || 900_000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;

    // Prompt-prefix protection: compute n_keep so llama-server never evicts prompt context
    let nKeep: number | undefined =
      typeof req.options?.n_keep === "number" ? req.options.n_keep : undefined;
    if (nKeep === undefined && req.prompt) {
      const tokens = estimateTokens(req.prompt.slice(0, 500));
      nKeep = Math.min(2048, Math.max(64, tokens));
    }

    // Decouple reasoning token budget from generated output budget:
    // When using models with thinking tokens, max_tokens in llama-server limits BOTH reasoning and content.
    // Allocate requested output tokens PLUS reasoning headroom so thinking never starves completion.
    const rawEffort =
      req.reasoningEffort ||
      (req.options as { reasoningEffort?: string; reasoning_effort?: string } | undefined)
        ?.reasoningEffort ||
      (req.options as { reasoningEffort?: string; reasoning_effort?: string } | undefined)
        ?.reasoning_effort;
    const effort =
      rawEffort === "fast"
        ? "low"
        : rawEffort === "balanced"
          ? "medium"
          : rawEffort === "deep"
            ? "xhigh"
            : rawEffort;
    let maxTokens: number;
    if (typeof req.options?.max_tokens === "number") {
      maxTokens = req.options.max_tokens;
    } else if (effort) {
      const requestedPredict =
        typeof req.options?.num_predict === "number" ? req.options.num_predict : 2048;
      let thinkingBudget = 4096;
      if (effort === "low") thinkingBudget = 1024;
      else if (effort === "high") thinkingBudget = 6144;
      else if (effort === "xhigh") thinkingBudget = 8192;
      maxTokens = requestedPredict + thinkingBudget;
    } else if (typeof req.options?.num_predict === "number") {
      maxTokens = req.options.num_predict;
    } else {
      maxTokens = 6144;
    }

    const requestBody: Record<string, unknown> = {
      model: req.model,
      messages: normalizeOpenAIMessages([{ role: "user", content: req.prompt }]),
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: maxTokens,
    };

    if (nKeep !== undefined) {
      requestBody.n_keep = nKeep;
    }
    if (req.options?.temperature !== undefined) {
      requestBody.temperature = req.options.temperature;
    }
    if (req.options?.top_p !== undefined) {
      requestBody.top_p = req.options.top_p;
    }
    if (req.options?.top_k !== undefined) {
      requestBody.top_k = req.options.top_k;
    }
    if (req.options?.min_p !== undefined) {
      requestBody.min_p = req.options.min_p;
    }
    if (req.options?.presence_penalty !== undefined) {
      requestBody.presence_penalty = req.options.presence_penalty;
    }
    if (req.options?.repetition_penalty !== undefined) {
      requestBody.repetition_penalty = req.options.repetition_penalty;
    }
    if (effort) {
      requestBody.reasoning_effort = effort;
    }

    const startTime = Date.now();
    let res: Response;
    try {
      res = await fetchImpl(targetUrl, {
        method: "POST",
        signal,
        headers: this.getHeaders(),
        body: JSON.stringify(requestBody),
      });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const cleanBase = (baseUrl || "").replace(/\/$/, "");
      if (effectiveBase !== cleanBase && cleanBase) {
        const fallbackUrl = `${cleanBase}/v1/chat/completions`;
        try {
          res = await fetchImpl(fallbackUrl, {
            method: "POST",
            signal,
            headers: this.getHeaders(),
            body: JSON.stringify(requestBody),
          });
        } catch {
          throw new Error(`Model "${req.model}" unavailable at ${targetUrl}: ${errMsg}`);
        }
      } else {
        throw new Error(`Model "${req.model}" unavailable at ${targetUrl}: ${errMsg}`);
      }
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `Model "${req.model}" unavailable at ${targetUrl}: HTTP ${res.status} ${errText.slice(0, 200)}`
      );
    }

    let accumulatedText = "";
    let thinkingText = "";
    let insideThinking = false;
    let promptTokens: number | undefined;
    let outputTokens: number | undefined;
    let timingsPromptTokens: number | undefined;
    let timingsOutputTokens: number | undefined;

    const captureLlamaUsage = (parsed: {
      usage?: { completion_tokens?: unknown; prompt_tokens?: unknown };
      timings?: { prompt_n?: unknown; predicted_n?: unknown };
    }) => {
      if (
        typeof parsed.usage?.prompt_tokens === "number" &&
        Number.isFinite(parsed.usage.prompt_tokens) &&
        parsed.usage.prompt_tokens >= 0
      ) {
        promptTokens = parsed.usage.prompt_tokens;
      }
      if (
        typeof parsed.usage?.completion_tokens === "number" &&
        Number.isFinite(parsed.usage.completion_tokens) &&
        parsed.usage.completion_tokens >= 0
      ) {
        outputTokens = parsed.usage.completion_tokens;
      }
      if (
        typeof parsed.timings?.prompt_n === "number" &&
        Number.isFinite(parsed.timings.prompt_n) &&
        parsed.timings.prompt_n >= 0
      ) {
        timingsPromptTokens = parsed.timings.prompt_n;
      }
      if (
        typeof parsed.timings?.predicted_n === "number" &&
        Number.isFinite(parsed.timings.predicted_n) &&
        parsed.timings.predicted_n >= 0
      ) {
        timingsOutputTokens = parsed.timings.predicted_n;
      }
    };

    const processLlamaSseLine = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("data:")) return false;
      const dataStr = trimmed.replace(/^data:\s*/, "");
      if (dataStr === "[DONE]") return true;

      let parsed: {
        finish_reason?: string;
        usage?: { completion_tokens?: number; prompt_tokens?: number };
        timings?: { prompt_n?: number; predicted_n?: number };
        choices?: Array<{
          finish_reason?: string;
          delta?: {
            reasoning_content?: string;
            reasoning?: string;
            content?: string;
            tool_calls?: Array<{
              index?: number;
              id?: string;
              type?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
      };
      try {
        parsed = JSON.parse(dataStr);
      } catch {
        return false;
      }

      captureLlamaUsage(parsed);

      const choice = parsed.choices?.[0];
      if (!choice) return false;

      const reasoning = choice.delta?.reasoning_content ?? choice.delta?.reasoning;
      if (reasoning) {
        thinkingText += reasoning;
        req.onThinkingChunk?.(reasoning, thinkingText);
      }

      const content = choice.delta?.content;
      if (content) {
        let remaining = content;
        while (remaining.length > 0) {
          if (!insideThinking) {
            const openIdx = remaining.indexOf("<think>");
            if (openIdx === -1) {
              accumulatedText += remaining;
              remaining = "";
            } else {
              if (openIdx > 0) {
                accumulatedText += remaining.slice(0, openIdx);
              }
              insideThinking = true;
              remaining = remaining.slice(openIdx + "<think>".length);
            }
          } else {
            const closeIdx = remaining.indexOf("</think>");
            if (closeIdx === -1) {
              thinkingText += remaining;
              req.onThinkingChunk?.(remaining, thinkingText);
              remaining = "";
            } else {
              const beforeClose = remaining.slice(0, closeIdx);
              if (beforeClose) {
                thinkingText += beforeClose;
                req.onThinkingChunk?.(beforeClose, thinkingText);
              }
              insideThinking = false;
              remaining = remaining.slice(closeIdx + "</think>".length);
            }
          }
        }
      }
      return false;
    };

    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            if (processLlamaSseLine(line)) break;
          }
        }

        if (buffer.trim()) {
          processLlamaSseLine(buffer);
        }
      } finally {
        reader.releaseLock?.();
      }
    } else {
      const rawText = await res.text();
      const lines = rawText.split("\n").filter((l) => l.trim().startsWith("data:"));
      for (const line of lines) {
        if (processLlamaSseLine(line)) break;
      }
    }

    let text = accumulatedText.trim();
    if (!text && thinkingText.trim()) {
      // If the model produced reasoning but content is empty, check if it placed code or JSON within the reasoning stream
      const rawThinking = thinkingText.trim();
      const codeBlockMatch = rawThinking.match(
        /```(?:json|xml|svg|typescript|javascript|ts|js)?\s*([\s\S]*?)```/
      );
      const jsonObjectMatch = rawThinking.match(
        /(\{(?:[\s\S]*"milestones"[\s\S]*|"approved"[\s\S]*)\})/
      );
      if (codeBlockMatch && codeBlockMatch[1]?.trim()) {
        text = codeBlockMatch[1].trim();
      } else if (jsonObjectMatch && jsonObjectMatch[1]?.trim()) {
        text = jsonObjectMatch[1].trim();
      } else {
        text = rawThinking;
      }
    }

    if (!text) {
      throw new Error(`Model "${req.model}" unavailable at ${targetUrl}: empty response`);
    }

    const finalPromptTokens = promptTokens ?? timingsPromptTokens;
    const finalOutputTokens = outputTokens ?? timingsOutputTokens;

    return {
      text,
      thinking: thinkingText.trim() || undefined,
      model: req.model,
      totalDurationMs: Date.now() - startTime,
      ...(finalPromptTokens !== undefined ? { promptTokens: finalPromptTokens } : {}),
      ...(finalOutputTokens !== undefined ? { outputTokens: finalOutputTokens } : {}),
    };
  }

  async listModels(baseUrl?: string, options?: LLMProviderOptions): Promise<string[]> {
    const fetchImpl = options?.fetchImpl || globalThis.fetch;
    const effectiveBase = (
      process.env.LLAMACPP_BASE_URL ||
      baseUrl ||
      "http://127.0.0.1:8080"
    ).replace(/\/$/, "");
    const timeoutMs = options?.timeoutMs || 5000;
    const res = await fetchImpl(`${effectiveBase}/v1/models`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`llama.cpp listModels failed: HTTP ${res.status}`);
    }
    const data = (await res.json()) as { data?: Array<{ id?: string; name?: string }> };
    return (data.data || []).map((m) => m.id || m.name || "").filter(Boolean);
  }

  async healthCheck(baseUrl?: string, options?: LLMProviderOptions): Promise<boolean> {
    const fetchImpl = options?.fetchImpl || globalThis.fetch;
    const effectiveBase = (
      process.env.LLAMACPP_BASE_URL ||
      baseUrl ||
      "http://127.0.0.1:8080"
    ).replace(/\/$/, "");
    const timeoutMs = options?.timeoutMs || 5000;
    try {
      const res = await fetchImpl(`${effectiveBase}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async ensureResident(
    model: string,
    baseUrl?: string,
    options?: LLMProviderOptions
  ): Promise<boolean> {
    const fetchImpl = options?.fetchImpl || globalThis.fetch;
    const effectiveBase = (
      process.env.LLAMACPP_BASE_URL ||
      baseUrl ||
      "http://127.0.0.1:8080"
    ).replace(/\/$/, "");
    const timeoutMs = options?.timeoutMs || 15000;
    try {
      const res = await fetchImpl(`${effectiveBase}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

export function getLLMProvider(engine?: string): LLMProvider {
  const resolved = resolveLLMEngine(engine);
  if (resolved === "strata") {
    return new LlamaCppProvider("strata");
  }
  if (resolved === "llamacpp") {
    return new LlamaCppProvider("llamacpp");
  }
  return new OllamaProvider();
}
