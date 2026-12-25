export const DEFAULT_CHAT_REPEAT_THRESHOLD = 3;
export const DEFAULT_CHAT_HARD_ROUND_CAP = 40;

export type ChatLoopGuardReason = "repetition" | "hard-round-cap";

export interface ChatLoopGuardToolCallLike {
  name?: string;
  arguments?: unknown;
  function?: {
    name?: string;
    arguments?: string | Record<string, unknown>;
  };
}

export interface ChatLoopGuardDecision {
  blocked: boolean;
  reason?: ChatLoopGuardReason;
  marker?: string;
  repeats?: number;
  rounds?: number;
}

export interface ChatLoopGuardOptions {
  repeatThreshold?: number;
  hardRoundCap?: number;
  env?: Record<string, string | undefined>;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return parsed;
}

export function resolveChatRepeatThreshold(
  env: Record<string, string | undefined> = process.env
): number {
  return parsePositiveInt(env.CHAT_REPEAT_THRESHOLD, DEFAULT_CHAT_REPEAT_THRESHOLD);
}

export function resolveChatHardRoundCap(
  env: Record<string, string | undefined> = process.env
): number {
  return parsePositiveInt(env.CHAT_HARD_ROUND_CAP, DEFAULT_CHAT_HARD_ROUND_CAP);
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

function canonicalizeToolArgs(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return "";
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return JSON.stringify(canonicalizeJsonValue(parsed));
    } catch {
      return trimmed;
    }
  }
  if (typeof raw === "object") {
    return JSON.stringify(canonicalizeJsonValue(raw));
  }
  return String(raw);
}

export function canonicalizeChatRoundSignature(input: {
  text?: string;
  toolCalls?: readonly ChatLoopGuardToolCallLike[];
}): {
  normalizedText: string;
  toolSignature: string;
  combinedSignature: string;
} {
  const normalizedText =
    typeof input.text === "string" ? input.text.trim().replace(/\s+/g, " ") : "";
  const toolEntries = (input.toolCalls || []).map((tc) => {
    const name = tc.function?.name || tc.name || "";
    const args = tc.function?.arguments !== undefined ? tc.function.arguments : tc.arguments;
    return [name, canonicalizeToolArgs(args)] as const;
  });
  const toolSignature = toolEntries.length > 0 ? JSON.stringify(toolEntries) : "";
  const combinedSignature =
    normalizedText || toolSignature
      ? JSON.stringify({ text: normalizedText, tools: toolEntries })
      : "";
  return { normalizedText, toolSignature, combinedSignature };
}

export interface ChatLoopGuard {
  readonly repeatThreshold: number;
  readonly hardRoundCap: number;
  checkHardRoundCap(round: number): ChatLoopGuardDecision;
  recordRound(input: {
    text?: string;
    toolCalls?: readonly ChatLoopGuardToolCallLike[];
  }): ChatLoopGuardDecision;
}

export function createChatLoopGuard(options: ChatLoopGuardOptions = {}): ChatLoopGuard {
  const env = options.env ?? process.env;
  const repeatThreshold = Math.max(2, options.repeatThreshold ?? resolveChatRepeatThreshold(env));
  const hardRoundCap = Math.max(1, options.hardRoundCap ?? resolveChatHardRoundCap(env));

  let lastCombinedSignature: string | null = null;
  let consecutiveSignatureRepeats = 0;
  let lastNormalizedText: string | null = null;
  let consecutiveTextRepeats = 0;

  return {
    repeatThreshold,
    hardRoundCap,

    checkHardRoundCap(round: number): ChatLoopGuardDecision {
      if (round >= hardRoundCap) {
        return {
          blocked: true,
          reason: "hard-round-cap",
          rounds: round,
          marker: `⚠️ [Turn blocked: Hard round cap reached (${hardRoundCap} rounds).]`,
        };
      }
      return { blocked: false };
    },

    recordRound(input): ChatLoopGuardDecision {
      const { normalizedText, combinedSignature } = canonicalizeChatRoundSignature(input);

      if (combinedSignature) {
        if (combinedSignature === lastCombinedSignature) {
          consecutiveSignatureRepeats += 1;
        } else {
          lastCombinedSignature = combinedSignature;
          consecutiveSignatureRepeats = 1;
        }
      } else {
        lastCombinedSignature = null;
        consecutiveSignatureRepeats = 0;
      }

      if (normalizedText) {
        if (normalizedText === lastNormalizedText) {
          consecutiveTextRepeats += 1;
        } else {
          lastNormalizedText = normalizedText;
          consecutiveTextRepeats = 1;
        }
      } else {
        lastNormalizedText = null;
        consecutiveTextRepeats = 0;
      }

      const maxRepeats = Math.max(consecutiveSignatureRepeats, consecutiveTextRepeats);
      if (maxRepeats >= repeatThreshold) {
        return {
          blocked: true,
          reason: "repetition",
          repeats: maxRepeats,
          marker: `⚠️ [Turn blocked: Repetition loop detected — identical assistant text/tool-call signature repeated ${maxRepeats} consecutive rounds.]`,
        };
      }

      return { blocked: false };
    },
  };
}
