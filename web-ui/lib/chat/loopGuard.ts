export const DEFAULT_CHAT_REPEAT_NUDGE_THRESHOLD = 4;
export const DEFAULT_CHAT_REPEAT_THRESHOLD = 8;
/** Interactive chat turns have no default hard round cap (null = unlimited). */
export const DEFAULT_CHAT_HARD_ROUND_CAP: number | null = null;

export type ChatLoopGuardReason = "repetition" | "hard-round-cap";
export type ChatLoopGuardAction = "none" | "nudge" | "pause" | "block";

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
  action: ChatLoopGuardAction;
  reason?: ChatLoopGuardReason;
  marker?: string;
  nudgeMessage?: string;
  repeats?: number;
  rounds?: number;
}

export interface ChatLoopGuardOptions {
  repeatNudgeThreshold?: number;
  repeatThreshold?: number;
  /** Explicit round cap override; null/undefined disables hard round capping. */
  hardRoundCap?: number | null;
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

function parseOptionalPositiveInt(raw: string | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

export function resolveChatRepeatNudgeThreshold(
  env: Record<string, string | undefined> = process.env
): number {
  return parsePositiveInt(env.CHAT_REPEAT_NUDGE_THRESHOLD, DEFAULT_CHAT_REPEAT_NUDGE_THRESHOLD);
}

export function resolveChatRepeatThreshold(
  env: Record<string, string | undefined> = process.env
): number {
  return parsePositiveInt(env.CHAT_REPEAT_THRESHOLD, DEFAULT_CHAT_REPEAT_THRESHOLD);
}

export function resolveChatHardRoundCap(
  env: Record<string, string | undefined> = process.env
): number | null {
  return parseOptionalPositiveInt(env.CHAT_HARD_ROUND_CAP);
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
  readonly repeatNudgeThreshold: number;
  readonly repeatThreshold: number;
  readonly hardRoundCap: number | null;
  checkHardRoundCap(round: number): ChatLoopGuardDecision;
  recordRound(input: {
    text?: string;
    toolCalls?: readonly ChatLoopGuardToolCallLike[];
  }): ChatLoopGuardDecision;
  /** Reverts the most recently recorded round (e.g. when pausing for owner approval). */
  undoLastRound(): void;
  /** Resets the streak (e.g. when tool outputs change and confirm forward progress). */
  reset(): void;
}

interface GuardSnapshot {
  lastCombinedSignature: string | null;
  consecutiveSignatureRepeats: number;
  nudgeSentForStreak: boolean;
  roundsRecorded: number;
}

/**
 * Creates a strictly turn-scoped loop guard. Never stores state across turns
 * or approval continuations.
 *
 * - Interactive chat turns have no default hard round cap (`hardRoundCap: null`).
 * - Repetition detection matches the combined (normalizedText + toolCalls)
 *   signature only, so brief repeated narration alongside distinct tool calls
 *   is never misclassified as a loop.
 * - First response is a nudge to change approach (`repeatNudgeThreshold`, default 4).
 * - Terminal block fires only after sustained zero-progress repetition within
 *   the current turn (`repeatThreshold`, default 8).
 */
export function createChatLoopGuard(options: ChatLoopGuardOptions = {}): ChatLoopGuard {
  const env = options.env ?? process.env;
  const rawRepeatThreshold = options.repeatThreshold ?? resolveChatRepeatThreshold(env);
  const repeatThreshold = Math.max(2, rawRepeatThreshold);
  const rawNudgeThreshold =
    options.repeatNudgeThreshold ??
    (options.repeatThreshold !== undefined
      ? Math.max(2, Math.ceil(repeatThreshold / 2))
      : resolveChatRepeatNudgeThreshold(env));
  const repeatNudgeThreshold = Math.min(Math.max(2, rawNudgeThreshold), repeatThreshold);
  const rawHardRoundCap =
    options.hardRoundCap !== undefined ? options.hardRoundCap : resolveChatHardRoundCap(env);
  const hardRoundCap =
    typeof rawHardRoundCap === "number" && Number.isFinite(rawHardRoundCap) && rawHardRoundCap > 0
      ? Math.max(1, Math.floor(rawHardRoundCap))
      : null;

  let lastCombinedSignature: string | null = null;
  let consecutiveSignatureRepeats = 0;
  let nudgeSentForStreak = false;
  let roundsRecorded = 0;
  let previousSnapshot: GuardSnapshot | null = null;

  const captureSnapshot = (): GuardSnapshot => ({
    lastCombinedSignature,
    consecutiveSignatureRepeats,
    nudgeSentForStreak,
    roundsRecorded,
  });

  const resetState = (): void => {
    lastCombinedSignature = null;
    consecutiveSignatureRepeats = 0;
    nudgeSentForStreak = false;
    previousSnapshot = null;
  };

  return {
    repeatNudgeThreshold,
    repeatThreshold,
    hardRoundCap,

    checkHardRoundCap(round: number): ChatLoopGuardDecision {
      if (hardRoundCap !== null && round >= hardRoundCap) {
        return {
          blocked: false,
          action: "pause",
          reason: "hard-round-cap",
          rounds: round,
          marker: `⚠️ [Turn paused: Explicit round limit reached (${hardRoundCap} rounds). Progress is saved above; send a message to continue.]`,
        };
      }
      return { blocked: false, action: "none" };
    },

    recordRound(input): ChatLoopGuardDecision {
      previousSnapshot = captureSnapshot();
      roundsRecorded += 1;

      const { combinedSignature } = canonicalizeChatRoundSignature(input);

      if (combinedSignature) {
        if (combinedSignature === lastCombinedSignature) {
          consecutiveSignatureRepeats += 1;
        } else {
          lastCombinedSignature = combinedSignature;
          consecutiveSignatureRepeats = 1;
          nudgeSentForStreak = false;
        }
      } else {
        lastCombinedSignature = null;
        consecutiveSignatureRepeats = 0;
        nudgeSentForStreak = false;
      }

      // A single-round turn can never trigger repetition blocking or nudging.
      if (roundsRecorded < 2) {
        return { blocked: false, action: "none" };
      }

      if (consecutiveSignatureRepeats >= repeatThreshold && roundsRecorded >= repeatThreshold) {
        return {
          blocked: true,
          action: "block",
          reason: "repetition",
          repeats: consecutiveSignatureRepeats,
          marker: `⚠️ [Turn blocked: Repetition loop detected — identical assistant text/tool-call signature repeated ${consecutiveSignatureRepeats} consecutive rounds with no progress.]`,
        };
      }

      if (consecutiveSignatureRepeats >= repeatNudgeThreshold && !nudgeSentForStreak) {
        nudgeSentForStreak = true;
        return {
          blocked: false,
          action: "nudge",
          reason: "repetition",
          repeats: consecutiveSignatureRepeats,
          nudgeMessage: `[LOOP CHECK]: You have produced the exact same response and tool calls for ${consecutiveSignatureRepeats} consecutive rounds without new progress. Stop repeating that step and try a different approach, tool, or arguments, or summarize what is blocking you.`,
        };
      }

      return { blocked: false, action: "none" };
    },

    undoLastRound(): void {
      if (!previousSnapshot) return;
      lastCombinedSignature = previousSnapshot.lastCombinedSignature;
      consecutiveSignatureRepeats = previousSnapshot.consecutiveSignatureRepeats;
      nudgeSentForStreak = previousSnapshot.nudgeSentForStreak;
      roundsRecorded = previousSnapshot.roundsRecorded;
      previousSnapshot = null;
    },

    reset(): void {
      resetState();
    },
  };
}
