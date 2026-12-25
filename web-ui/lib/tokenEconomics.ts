/**
 * TOKEN ECONOMICS — per-round prompt-token recording + per-job rollup.
 *
 * Leaf module by design (imports nothing from the chat route or threadStore),
 * so threadStore and route.ts can both consume it without an import cycle.
 *
 * The provider usage plumbing (PR #63, lib/llm/provider.ts) exposes per-round
 * usage on stream chunks; the chat route records prompt tokens per round in
 * the thread record (ThreadMessage.roundPromptTokens) and rolls up per job:
 * rounds, prompt-token integral, output tokens, compaction count. The rollup
 * rides on the thread record (Thread.tokenEconomics, aggregated across turns)
 * so the board item can surface it without a new UI surface.
 */

/** Per-job rollup: the core numbers a job's token economics reduce to. */
export interface JobTokenRollup {
  /** Model rounds dispatched in the turn. */
  rounds: number;
  /** Integral of per-round prompt tokens over the turn. */
  promptTokens: number;
  /** Output tokens for the turn (provider usage when available). */
  outputTokens: number;
  /** Compactions applied during the turn (turn-start + mid-turn fits). */
  compactions: number;
  /** KV prefix-cache hit tokens accumulated across rounds (when reported). */
  cachedTokens?: number;
  /** Reasoning tokens accumulated across rounds (when reported). */
  reasoningTokens?: number;
}

/** Per-round prompt-token record persisted on an assistant thread message. */
export interface RoundPromptRecord {
  round: number;
  promptTokens: number;
}

/**
 * Builds the per-job rollup from the turn's accumulators. Pure and total-safe:
 * missing/undefined inputs contribute zero.
 */
export function buildJobTokenRollup(input: {
  rounds: number;
  promptTokens: number;
  outputTokens: number;
  compactions: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}): JobTokenRollup {
  return {
    rounds: input.rounds || 0,
    promptTokens: input.promptTokens || 0,
    outputTokens: input.outputTokens || 0,
    compactions: input.compactions || 0,
    ...(typeof input.cachedTokens === "number" && input.cachedTokens > 0
      ? { cachedTokens: input.cachedTokens }
      : {}),
    ...(typeof input.reasoningTokens === "number" && input.reasoningTokens > 0
      ? { reasoningTokens: input.reasoningTokens }
      : {}),
  };
}

/** Sum of a per-round prompt-token array (integral over the turn). */
export function sumRoundPromptTokens(rounds: number[] | undefined): number {
  if (!Array.isArray(rounds)) return 0;
  let total = 0;
  for (const t of rounds) {
    if (typeof t === "number" && Number.isFinite(t) && t > 0) total += t;
  }
  return total;
}

/**
 * The live context size for the header meter (qa-7 / UI-013): the LAST round's
 * actual prompt tokens, read from the per-round records persisted on the
 * thread's assistant messages. Scans from the newest message backwards and
 * returns the last valid entry of the first non-empty round array; 0 when the
 * record holds no round data yet. Pure — safe for render paths.
 */
export function latestRoundPromptTokens(
  messages: Array<{ roundPromptTokens?: number[] }> | undefined
): number {
  if (!Array.isArray(messages)) return 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const rounds = messages[i]?.roundPromptTokens;
    if (!Array.isArray(rounds)) continue;
    for (let j = rounds.length - 1; j >= 0; j--) {
      const v = rounds[j];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
    }
  }
  return 0;
}

/**
 * Board format for the header context meter (FINAL-DESIGN): one decimal
 * place, e.g. 72400 -> "72.4K", 3000 -> "3.0K". The budget side of the
 * meter stays whole-K ("100K"). Pure — safe for render paths.
 */
export function formatContextK(tokens: number): string {
  return `${(tokens / 1000).toFixed(1)}K`;
}

/**
 * Aggregates the per-turn rollups recorded on a thread's assistant messages
 * into the thread-level economics (the board-item read path).
 */
export function computeThreadTokenEconomics(thread: {
  messages?: Array<{ role: string; tokenEconomics?: JobTokenRollup }>;
}): JobTokenRollup {
  const agg: JobTokenRollup = { rounds: 0, promptTokens: 0, outputTokens: 0, compactions: 0 };
  let cachedTotal = 0;
  let reasoningTotal = 0;
  for (const m of thread.messages || []) {
    if (m.role !== "assistant" || !m.tokenEconomics) continue;
    agg.rounds += m.tokenEconomics.rounds || 0;
    agg.promptTokens += m.tokenEconomics.promptTokens || 0;
    agg.outputTokens += m.tokenEconomics.outputTokens || 0;
    agg.compactions += m.tokenEconomics.compactions || 0;
    cachedTotal += m.tokenEconomics.cachedTokens || 0;
    reasoningTotal += m.tokenEconomics.reasoningTokens || 0;
  }
  if (cachedTotal > 0) agg.cachedTokens = cachedTotal;
  if (reasoningTotal > 0) agg.reasoningTokens = reasoningTotal;
  return agg;
}

/** Source of the meter's usedTokens value. */
export type ContextMeterSource = "chat-round" | "task-round" | "estimate" | "empty";

/**
 * Server-owned context meter contract. Header meter and ContextSheet bind
 * directly to these precomputed values so fill, label, and compaction tick
 * agree by construction across both chat and task threads.
 */
export interface ContextMeterState {
  usedTokens: number;
  windowTokens: number;
  triggerTokens: number | null;
  fillPercent: number;
  tickPercent: number | null;
  usedLabel: string;
  windowLabel: string;
  source: ContextMeterSource;
}

export interface BuildContextMeterInput {
  kind: "chat" | "task";
  /** Latest round's prompt tokens (from thread messages / task manifest). */
  latestRoundPromptTokens?: number;
  /** Optional fallback estimate for chat turns before the first round persists. */
  estimatedTokens?: number;
  /** Physical engine context window tokens (e.g. 131072). */
  windowTokens: number;
  /** Compaction trigger tokens (chat threads); forced null on task threads. */
  triggerTokens?: number | null;
}

/**
 * Reads the latest positive finite prompt-token entry from a task's per-round array.
 */
export function latestRoundPromptTokensFromArray(rounds: number[] | undefined): number {
  if (!Array.isArray(rounds)) return 0;
  for (let i = rounds.length - 1; i >= 0; i--) {
    const v = rounds[i];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  }
  return 0;
}

/**
 * Pure builder for the ContextMeterState contract.
 * Invariants:
 * - usedTokens === 0 => fillPercent === 0
 * - task threads always have triggerTokens === null and tickPercent === null
 * - chat threads compute tickPercent = Math.round((triggerTokens / windowTokens) * 100)
 */
export function buildContextMeterState(input: BuildContextMeterInput): ContextMeterState {
  const windowTokens =
    typeof input.windowTokens === "number" &&
    Number.isFinite(input.windowTokens) &&
    input.windowTokens > 0
      ? Math.floor(input.windowTokens)
      : 131072;

  const latestRound =
    typeof input.latestRoundPromptTokens === "number" &&
    Number.isFinite(input.latestRoundPromptTokens) &&
    input.latestRoundPromptTokens > 0
      ? Math.floor(input.latestRoundPromptTokens)
      : 0;

  const estimate =
    typeof input.estimatedTokens === "number" &&
    Number.isFinite(input.estimatedTokens) &&
    input.estimatedTokens > 0
      ? Math.floor(input.estimatedTokens)
      : 0;

  let usedTokens = 0;
  let source: ContextMeterSource = "empty";
  if (input.kind === "task") {
    if (latestRound > 0) {
      usedTokens = latestRound;
      source = "task-round";
    }
  } else {
    if (latestRound > 0) {
      usedTokens = latestRound;
      source = "chat-round";
    } else if (estimate > 0) {
      usedTokens = estimate;
      source = "estimate";
    }
  }

  const triggerTokens =
    input.kind === "task"
      ? null
      : typeof input.triggerTokens === "number" &&
          Number.isFinite(input.triggerTokens) &&
          input.triggerTokens > 0
        ? Math.floor(input.triggerTokens)
        : null;

  const fillPercent =
    usedTokens <= 0 ? 0 : Math.min(100, Math.max(0, Math.round((usedTokens / windowTokens) * 100)));

  const tickPercent =
    triggerTokens === null
      ? null
      : Math.min(100, Math.max(0, Math.round((triggerTokens / windowTokens) * 100)));

  return {
    usedTokens,
    windowTokens,
    triggerTokens,
    fillPercent,
    tickPercent,
    usedLabel: formatContextK(usedTokens),
    windowLabel: `${Math.round(windowTokens / 1000)}K`,
    source,
  };
}
