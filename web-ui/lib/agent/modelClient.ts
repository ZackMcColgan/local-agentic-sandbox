import { DEFAULT_PRIMARY_MODEL, type ReasoningEffort } from "../../config/models";
import { isLegacyGyroModelId, resolveServableModelId } from "../chatUtils";
import { LlamaCppProvider, resolveLLMEngine, type LLMChatMessage } from "../llm/provider";
import { resolveLlmBaseUrl, resolveWorkerTimeoutMs } from "../subagents/llmClient";
import { sanitizeUtf8Text } from "./tools";

export interface AgentSamplingOptions {
  temperature: number;
  top_p: number;
  top_k: number;
  min_p: number;
  presence_penalty: number;
  repetition_penalty: number;
}

export const DEFAULT_AGENT_SAMPLING_OPTIONS: Readonly<AgentSamplingOptions> = {
  temperature: 1.0,
  top_p: 0.95,
  top_k: 20,
  min_p: 0.0,
  presence_penalty: 0,
  repetition_penalty: 1.0,
};

export const DEFAULT_AGENT_MAX_OUTPUT_TOKENS = 16_384;

function parseSamplingNumber(
  raw: string | undefined,
  fallback: number,
  bounds?: { integer?: boolean; min?: number; max?: number }
): number {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  if (bounds?.integer && !Number.isInteger(parsed)) return fallback;
  if (bounds?.min !== undefined && parsed < bounds.min) return fallback;
  if (bounds?.max !== undefined && parsed > bounds.max) return fallback;
  return parsed;
}

/**
 * Resolves per-request sampling options for the agent loop.
 * Retains the DIRECT_SAMPLING_* environment overrides applied over
 * DEFAULT_AGENT_SAMPLING_OPTIONS.
 */
export function resolveAgentSamplingOptions(
  env: Record<string, string | undefined> = process.env
): AgentSamplingOptions {
  return {
    temperature: parseSamplingNumber(
      env.DIRECT_SAMPLING_TEMPERATURE,
      DEFAULT_AGENT_SAMPLING_OPTIONS.temperature,
      { min: 0 }
    ),
    top_p: parseSamplingNumber(env.DIRECT_SAMPLING_TOP_P, DEFAULT_AGENT_SAMPLING_OPTIONS.top_p, {
      min: 0,
      max: 1,
    }),
    top_k: parseSamplingNumber(env.DIRECT_SAMPLING_TOP_K, DEFAULT_AGENT_SAMPLING_OPTIONS.top_k, {
      integer: true,
      min: 0,
    }),
    min_p: parseSamplingNumber(env.DIRECT_SAMPLING_MIN_P, DEFAULT_AGENT_SAMPLING_OPTIONS.min_p, {
      min: 0,
      max: 1,
    }),
    presence_penalty: parseSamplingNumber(
      env.DIRECT_SAMPLING_PRESENCE_PENALTY,
      DEFAULT_AGENT_SAMPLING_OPTIONS.presence_penalty,
      { min: -2, max: 2 }
    ),
    repetition_penalty: parseSamplingNumber(
      env.DIRECT_SAMPLING_REPETITION_PENALTY,
      DEFAULT_AGENT_SAMPLING_OPTIONS.repetition_penalty,
      { min: 0 }
    ),
  };
}

/**
 * Resolves per-request max_tokens for /v1/chat/completions (default 16,384,
 * env-overridable via AGENT_MAX_OUTPUT_TOKENS or DIRECT_SAMPLING_MAX_TOKENS).
 */
export function resolveAgentMaxOutputTokens(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = env.AGENT_MAX_OUTPUT_TOKENS ?? env.DIRECT_SAMPLING_MAX_TOKENS;
  return parseSamplingNumber(raw, DEFAULT_AGENT_MAX_OUTPUT_TOKENS, {
    integer: true,
    min: 1,
  });
}

export interface AgentToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface AgentAssistantToolCallPayload {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export type AgentMessageContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export type AgentMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string; contentParts?: AgentMessageContentPart[] }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: AgentAssistantToolCallPayload[];
    }
  | {
      role: "tool";
      tool_call_id: string;
      name?: string;
      content: string;
      contentParts?: AgentMessageContentPart[];
    };

export interface AgentToolCall {
  id: string;
  name: string;
  rawArguments: string;
  arguments?: Record<string, unknown>;
  parseError?: string;
}

export interface AgentUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  durationMs?: number;
}

export interface AgentModelTurn {
  content: string;
  toolCalls: AgentToolCall[];
  usage: AgentUsage;
  model?: string;
  finishReason?: string;
}

export interface AgentModelRequest {
  messages: AgentMessage[];
  tools: AgentToolSchema[];
  sampling?: Partial<AgentSamplingOptions>;
  reasoningEffort?: ReasoningEffort;
  maxTokens?: number;
  model?: string;
  signal?: AbortSignal;
}

export type AgentModelClient = (request: AgentModelRequest) => Promise<AgentModelTurn>;

export interface OpenAiModelClientOptions {
  baseUrl?: string;
  model?: string;
  maxTokens?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}

interface RawOpenAiToolCall {
  id?: unknown;
  type?: unknown;
  function?: {
    name?: unknown;
    arguments?: unknown;
  };
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

export function normalizeToolCall(raw: RawOpenAiToolCall, index: number): AgentToolCall {
  const id =
    typeof raw.id === "string" && raw.id.trim().length > 0 ? raw.id.trim() : `call_${index + 1}`;
  const name = typeof raw.function?.name === "string" ? raw.function.name.trim() : "";
  const rawArgsField = raw.function?.arguments;

  if (rawArgsField && typeof rawArgsField === "object" && !Array.isArray(rawArgsField)) {
    const argsObj = rawArgsField as Record<string, unknown>;
    return {
      id,
      name,
      rawArguments: JSON.stringify(argsObj),
      arguments: argsObj,
    };
  }

  const rawArguments =
    typeof rawArgsField === "string"
      ? rawArgsField
      : rawArgsField === undefined || rawArgsField === null
        ? "{}"
        : JSON.stringify(rawArgsField);

  if (!rawArguments.trim()) {
    return {
      id,
      name,
      rawArguments: "{}",
      arguments: {},
    };
  }

  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const kind = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
      return {
        id,
        name,
        rawArguments,
        parseError: `tool arguments must be a JSON object, got ${kind}`,
      };
    }
    return {
      id,
      name,
      rawArguments,
      arguments: parsed as Record<string, unknown>,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id,
      name,
      rawArguments,
      parseError: `unparseable JSON arguments: ${message}`,
    };
  }
}

export function assistantMessageFromTurn(turn: AgentModelTurn): AgentMessage {
  if (turn.toolCalls.length === 0) {
    return {
      role: "assistant",
      content: turn.content,
    };
  }
  return {
    role: "assistant",
    content: turn.content || null,
    tool_calls: turn.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: {
        name: call.name,
        arguments: call.rawArguments,
      },
    })),
  };
}

function sanitizeContentPartsForWire(
  parts: readonly AgentMessageContentPart[]
): AgentMessageContentPart[] {
  return parts.map((part) => {
    if (part.type === "text") {
      return {
        type: "text",
        text: sanitizeUtf8Text(part.text),
      };
    }
    return {
      type: "image_url",
      image_url: {
        url: part.image_url.url,
        ...(part.image_url.detail ? { detail: part.image_url.detail } : {}),
      },
    };
  });
}

export function serializeMessageForWire(msg: AgentMessage): Record<string, unknown> {
  if (msg.role === "tool") {
    const content =
      Array.isArray(msg.contentParts) && msg.contentParts.length > 0
        ? sanitizeContentPartsForWire(msg.contentParts)
        : sanitizeUtf8Text(msg.content);
    return {
      role: "tool",
      tool_call_id: msg.tool_call_id,
      content,
    };
  }
  if (msg.role === "assistant") {
    return {
      role: "assistant",
      content: typeof msg.content === "string" ? sanitizeUtf8Text(msg.content) : msg.content,
      ...(msg.tool_calls && msg.tool_calls.length > 0
        ? {
            tool_calls: msg.tool_calls.map((tc) => ({
              ...tc,
              function: {
                ...tc.function,
                arguments: sanitizeUtf8Text(tc.function.arguments),
              },
            })),
          }
        : {}),
    };
  }
  if (msg.role === "user" && Array.isArray(msg.contentParts) && msg.contentParts.length > 0) {
    return {
      role: "user",
      content: sanitizeContentPartsForWire(msg.contentParts),
    };
  }
  return {
    role: msg.role,
    content: sanitizeUtf8Text(msg.content),
  };
}

/**
 * Creates a model client routed through LlamaCppProvider.streamChat so the task
 * executor gets streaming, prompt-prefix pinning (n_keep), parallel_tool_calls,
 * settled sampling defaults (with DIRECT_SAMPLING_* overrides), and split
 * prompt/completion token usage.
 */
export function createOpenAiModelClient(options: OpenAiModelClientOptions = {}): AgentModelClient {
  const baseUrl = resolveLlmBaseUrl(options.baseUrl).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? resolveWorkerTimeoutMs();
  const env = options.env ?? process.env;
  const resolvedEngine = resolveLLMEngine(env.LLM_ENGINE);
  const providerEngine = resolvedEngine === "strata" ? "strata" : "llamacpp";
  const provider = new LlamaCppProvider(providerEngine, {
    fetchImpl: options.fetchImpl,
    useExplicitBaseUrl: Boolean(options.baseUrl),
  });

  return async (request: AgentModelRequest): Promise<AgentModelTurn> => {
    const rawModel =
      request.model ||
      options.model ||
      env.BUILDER_MODEL ||
      env.MODEL_NAME ||
      DEFAULT_PRIMARY_MODEL;
    const model = isLegacyGyroModelId(rawModel) ? resolveServableModelId(env.MODEL_NAME) : rawModel;

    const resolvedSampling: AgentSamplingOptions = {
      ...resolveAgentSamplingOptions(env),
      ...(request.sampling || {}),
    };

    const maxTokens = request.maxTokens ?? options.maxTokens ?? resolveAgentMaxOutputTokens(env);

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (request.signal) {
      if (request.signal.aborted) {
        controller.abort();
      } else {
        request.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    const startedAtMs = Date.now();
    let content = "";
    let finishReason: string | undefined;
    let responseModel: string | undefined;
    let promptTokens = 0;
    let completionTokens = 0;
    let cachedTokens = 0;
    let reasoningTokens = 0;
    const rawToolCalls: RawOpenAiToolCall[] = [];

    try {
      for await (const chunk of provider.streamChat(baseUrl, {
        model,
        messages: request.messages.map(serializeMessageForWire) as LLMChatMessage[],
        tools: request.tools,
        tool_choice: "auto",
        stream_options: { include_usage: true },
        ...(request.reasoningEffort ? { reasoning_effort: request.reasoningEffort } : {}),
        signal: controller.signal,
        options: {
          temperature: resolvedSampling.temperature,
          top_p: resolvedSampling.top_p,
          top_k: resolvedSampling.top_k,
          min_p: resolvedSampling.min_p,
          presence_penalty: resolvedSampling.presence_penalty,
          repetition_penalty: resolvedSampling.repetition_penalty,
          num_predict: maxTokens,
        },
      })) {
        if (typeof chunk.model === "string" && chunk.model.trim().length > 0) {
          responseModel = chunk.model.trim();
        }
        if (typeof chunk.finish_reason === "string" && chunk.finish_reason.trim().length > 0) {
          finishReason = chunk.finish_reason.trim();
        }
        if (typeof chunk.message?.content === "string") {
          content += chunk.message.content;
        }
        if (Array.isArray(chunk.message?.tool_calls)) {
          rawToolCalls.push(...chunk.message.tool_calls);
        }
        const chunkPrompt = toNonNegativeInt(chunk.promptTokens ?? chunk.prompt_eval_count);
        if (chunkPrompt > promptTokens) {
          promptTokens = chunkPrompt;
        }
        const chunkCompletion = toNonNegativeInt(chunk.outputTokens ?? chunk.eval_count);
        if (chunkCompletion > completionTokens) {
          completionTokens = chunkCompletion;
        }
        const chunkCached = toNonNegativeInt(chunk.cachedTokens);
        if (chunkCached > cachedTokens) {
          cachedTokens = chunkCached;
        }
        const chunkReasoning = toNonNegativeInt(chunk.reasoningTokens);
        if (chunkReasoning > reasoningTokens) {
          reasoningTokens = chunkReasoning;
        }
      }
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onExternalAbort);
    }

    const truncatedByLength = finishReason === "length";
    const toolCalls = rawToolCalls.map((tc, idx) => {
      const normalized = normalizeToolCall(tc, idx);
      if (!truncatedByLength) return normalized;
      if (normalized.parseError) {
        return {
          ...normalized,
          parseError: `${normalized.parseError} (truncated: finish_reason="length", max_tokens=${maxTokens})`,
        };
      }
      const rawArgsField = tc.function?.arguments;
      const isTrailingEmptyArgs =
        idx === rawToolCalls.length - 1 &&
        (rawArgsField === undefined ||
          rawArgsField === null ||
          (typeof rawArgsField === "string" && !rawArgsField.trim()));
      if (isTrailingEmptyArgs) {
        return {
          id: normalized.id,
          name: normalized.name,
          rawArguments: normalized.rawArguments,
          parseError: `tool call arguments truncated (finish_reason="length", max_tokens=${maxTokens})`,
        };
      }
      return normalized;
    });

    const totalTokens = promptTokens + completionTokens;
    const durationMs = Math.max(0, Date.now() - startedAtMs);

    return {
      content,
      toolCalls,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens,
        cachedTokens,
        reasoningTokens,
        durationMs,
      },
      model: responseModel || model,
      ...(finishReason ? { finishReason } : {}),
    };
  };
}
