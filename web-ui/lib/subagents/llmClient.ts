/**
 * Shared model client for worker roles (planner / builder / critic).
 *
 * Contract: a call either returns real model text or throws ModelUnavailableError.
 * There is no silent fallback here — callers decide how to fail (critic abstains,
 * builder/planner fail loudly). See docs/MODEL_RESIDENCY.md for keep_alive policy.
 */

export interface GenerateRequest {
  model: string;
  prompt: string;
  format?: "json";
  options?: Record<string, unknown>;
  /** Ollama keep_alive value (e.g. "30m", 0, -1). Supplied by the residency policy. */
  keepAlive?: string | number;
  signal?: AbortSignal;
  onThinkingChunk?: (chunk: string, totalThinking: string) => void;
  /** Task scope driving per-request context window (e.g. SNIPPET, SCRIPT, PROJECT). */
  scope?: string;
  reasoningEffort?: string;
}

export interface GenerateResult {
  text: string;
  thinking?: string;
  model: string;
  /** Time Ollama spent loading weights for this call (ms). >~1000ms means a cold load. */
  loadDurationMs?: number;
  totalDurationMs?: number;
  promptTokens?: number;
  outputTokens?: number;
  [key: string]: unknown;
}

export type GenerateFn = (req: GenerateRequest) => Promise<GenerateResult>;

export class ModelUnavailableError extends Error {
  readonly model: string;
  readonly endpoint: string;
  constructor(model: string, endpoint: string, reason: string) {
    super(`Model "${model}" unavailable at ${endpoint}: ${reason}`);
    this.name = "ModelUnavailableError";
    this.model = model;
    this.endpoint = endpoint;
  }
}

export function resolveLlmBaseUrl(explicit?: string): string {
  let url =
    explicit ||
    process.env.LLM_BASE_URL ||
    process.env.LLM_HOST ||
    process.env.OLLAMA_BASE_URL ||
    process.env.OLLAMA_HOST ||
    "http://127.0.0.1:11434";
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    url = `http://${url}`;
  }
  return url;
}

export const resolveOllamaBaseUrl = resolveLlmBaseUrl;

export function resolveWorkerTimeoutMs(explicit?: number): number {
  if (explicit && explicit > 0) return explicit;
  const fromEnv = Number(process.env.WORKER_MODEL_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : 900_000;
}

/**
 * Maps task scope to Ollama context size (num_ctx).
 * - PROJECT: 8192 tokens (headroom for multi-file architecture/context)
 * - SCRIPT / SNIPPET / default: 4096 tokens (fits in 16GB VRAM alongside 14GB weights, 100% GPU)
 */
export function getContextSizeForScope(scope?: string): number {
  switch (scope?.toUpperCase()) {
    case "PROJECT":
      return 8192; // More room for complex tasks, accept potential VRAM spillover
    case "SCRIPT":
    case "SNIPPET":
    default:
      return 4096; // Fits in VRAM on 16GB cards, maximum speed
  }
}

/**
 * Maps reasoning effort to thinking token budget.
 * - fast / low: 1024 tokens
 * - balanced / medium / default: 4096 tokens
 * - deep / xhigh: 8192 tokens
 */
export function getThinkingBudget(effort?: string): number {
  switch (effort?.toLowerCase()) {
    case "fast":
    case "low":
      return 1024;
    case "deep":
    case "xhigh":
      return 8192;
    case "balanced":
    case "medium":
    default:
      return 4096;
  }
}

import { getLLMProvider, resolveLLMEngine } from "../llm/provider";

/**
 * Creates a GenerateFn bound to an LLM endpoint.
 * Network errors, non-2xx responses, timeouts and empty responses all throw ModelUnavailableError.
 */
export function createLlmGenerate(options?: {
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  scope?: string;
}): GenerateFn {
  const engine = resolveLLMEngine();
  if (engine === "llamacpp" || engine === "strata") {
    const provider = getLLMProvider(engine);
    return async (req: GenerateRequest): Promise<GenerateResult> => {
      try {
        return await provider.generate(req, options?.baseUrl, {
          timeoutMs: options?.timeoutMs,
          fetchImpl: options?.fetchImpl,
          scope: options?.scope || req.scope,
        });
      } catch (err: unknown) {
        throw new ModelUnavailableError(
          req.model,
          options?.baseUrl || process.env.LLAMACPP_BASE_URL || "http://127.0.0.1:8080",
          err instanceof Error ? err.message : String(err)
        );
      }
    };
  }

  const baseUrl = resolveOllamaBaseUrl(options?.baseUrl);
  const timeoutMs = resolveWorkerTimeoutMs(options?.timeoutMs);
  const fetchImpl = options?.fetchImpl || fetch;

  return async (req: GenerateRequest): Promise<GenerateResult> => {
    const startTime = Date.now();
    const endpoint = `${baseUrl}/api/generate`;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;

    const taskScope = req.scope || options?.scope;
    const numCtx = getContextSizeForScope(taskScope);

    // Decouple <think> reasoning budget from code output budget:
    // Add thinking token budget (fast=1024, balanced=4096, deep=8192) ON TOP of requested num_predict
    const requestedPredict =
      typeof req.options?.num_predict === "number" ? req.options.num_predict : 2048;
    const effort = (req.reasoningEffort ||
      (req.options as { reasoningEffort?: string } | undefined)?.reasoningEffort ||
      "fast") as string;
    const thinkingBudget = getThinkingBudget(effort);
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
      const e = err as { name?: string; message?: string };
      throw new ModelUnavailableError(
        req.model,
        endpoint,
        e?.name === "TimeoutError" ? `timed out after ${timeoutMs}ms` : e?.message || String(err)
      );
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new ModelUnavailableError(
        req.model,
        endpoint,
        `HTTP ${res.status} ${body.slice(0, 200)}`
      );
    }

    let accumulatedText = "";
    let thinkingText = "";
    // Only enter thinking mode when an explicit <think> tag is seen.
    let insideThinking = false;
    let loadDurationMs = 0;
    let totalDurationMs = 0;
    let promptTokens: number | undefined;
    let outputTokens: number | undefined;
    let lastLogTime = Date.now();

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

    try {
      if (res.body && typeof (res.body as ReadableStream<Uint8Array>).getReader === "function") {
        const reader = res.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";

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

              // Track thinking state (swift-15-27b-mtp starts streaming thinking immediately before closing with </think>)
              if (part.includes("<think>")) insideThinking = true;
              if (insideThinking && !part.includes("</think>")) {
                thinkingText += part;
                if (req.onThinkingChunk) {
                  try {
                    req.onThinkingChunk(part, thinkingText);
                  } catch (_) {}
                }
              } else if (insideThinking && part.includes("</think>")) {
                const [beforeClosing] = part.split("</think>");
                thinkingText += beforeClosing || "";
                insideThinking = false;
                if (req.onThinkingChunk && beforeClosing) {
                  try {
                    req.onThinkingChunk(beforeClosing, thinkingText);
                  } catch (_) {}
                }
                console.log(`[llm] thinking finished (${thinkingText.length} chars)`);
              }

              const now = Date.now();
              if (now - lastLogTime >= 15000) {
                lastLogTime = now;
                const elapsedSec = Math.round((now - startTime) / 1000);
                if (
                  insideThinking ||
                  (!accumulatedText.includes("</think>") &&
                    accumulatedText.length > 0 &&
                    !accumulatedText.includes("```"))
                ) {
                  const sample = (thinkingText || accumulatedText)
                    .replace(/\r?\n/g, " ")
                    .trim()
                    .slice(-120);
                  console.log(`[llm] stream thinking [${elapsedSec}s elapsed]: ...${sample}`);
                } else {
                  console.log(
                    `[llm] stream generating [${elapsedSec}s elapsed, ${accumulatedText.length} chars accumulated]`
                  );
                }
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
            if (insideThinking && !part.includes("</think>")) {
              thinkingText += part;
            } else if (insideThinking && part.includes("</think>")) {
              const [beforeClosing] = part.split("</think>");
              thinkingText += beforeClosing || "";
              insideThinking = false;
            }
          } catch (_) {
            accumulatedText += buffer;
          }
        }
      } else {
        // Fallback for non-stream or custom mock fetchImpl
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
    } catch (err: unknown) {
      throw new ModelUnavailableError(
        req.model,
        endpoint,
        `stream read error: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const text = accumulatedText.trim();
    if (!text) {
      throw new ModelUnavailableError(req.model, endpoint, "empty response");
    }

    const elapsed = Date.now() - startTime;
    console.log(
      `[llm] generate completed in ${elapsed}ms for model ${req.model} (${text.length} chars)`
    );

    return {
      text,
      thinking: thinkingText.trim() || undefined,
      model: req.model,
      loadDurationMs,
      totalDurationMs: totalDurationMs || elapsed,
      ...(promptTokens !== undefined ? { promptTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
    };
  };
}

export const createOllamaGenerate = createLlmGenerate;

/** True only when the test-only deterministic graph mode is explicitly enabled. */
export function isFastGraphTestMode(): boolean {
  return process.env.FAST_GRAPH_TEST === "1" || process.env.FAST_GRAPH_TEST === "true";
}

/** Strips markdown code fence and thinking blocks, extracting inner code block if present. */
export function stripCodeFence(raw: string): string {
  let cleaned = raw.trim();

  // 1. Strip completed <think>...</think> blocks
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

  // 2. Strip orphan leading reasoning up to </think>
  if (cleaned.includes("</think>")) {
    cleaned = cleaned.substring(cleaned.indexOf("</think>") + 8).trim();
  }

  // 3. If surrounded or containing a code block, extract the content of the block
  const match = cleaned.match(/```[a-zA-Z0-9_.+-]*[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*/);
  if (match) {
    return match[1].trim();
  }

  // 4. Fallback for unclosed code fence
  const openMatch = cleaned.match(/```[a-zA-Z0-9_.+-]*[ \t]*\r?\n([\s\S]*)$/);
  if (openMatch) {
    return openMatch[1].trim();
  }

  return cleaned;
}
