import { cleanResidualToolTags } from "./toolParser";

export const TURN_PHASE_PREPARING = "Preparing context & tools" as const;
export const TURN_PHASE_REASONING = "Reasoning" as const;
export const TURN_PHASE_WRITING = "Writing answer" as const;
export const TURN_PHASE_QUEUED = (position: number) => `Queued (position ${position})` as const;

export interface TurnStatusInput {
  isStreaming: boolean;
  streamStatus?: string | null;
  activeTool?: string | null;
  hasThought?: boolean;
  hasContent?: boolean;
  queuePosition?: number | null;
}

/**
 * Pure phase reducer for the single turn status slot.
 * Phases:
 * - "Preparing context & tools"
 * - "Reasoning"
 * - "Running <tool>"
 * - "Writing answer"
 */
export function resolveTurnStatusPhase(input: TurnStatusInput): string | null {
  if (!input.isStreaming) return null;

  if (input.queuePosition && input.queuePosition > 0) return TURN_PHASE_QUEUED(input.queuePosition);

  if (input.activeTool && input.activeTool.trim()) {
    return `Running ${input.activeTool.trim()}`;
  }

  const raw = (input.streamStatus || "").trim();
  if (raw) {
    const runningMatch = raw.match(
      /^(?:Running|Executing|Invoking)\s+([a-zA-Z0-9_.\-]+?)(?:\.+)?$/i
    );
    if (runningMatch) {
      return `Running ${runningMatch[1].replace(/\.+$/, "")}`;
    }
    if (/preparing context/i.test(raw)) {
      return TURN_PHASE_PREPARING;
    }
    if (/synthesizing|writing answer/i.test(raw)) {
      return TURN_PHASE_WRITING;
    }
    if (/reasoning|thinking|analyzing/i.test(raw)) {
      return TURN_PHASE_REASONING;
    }
  }

  if (input.hasContent) {
    return TURN_PHASE_WRITING;
  }
  if (input.hasThought) {
    return TURN_PHASE_REASONING;
  }
  return TURN_PHASE_PREPARING;
}

export interface SynthesisFallbackTraceLike {
  tool?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
}

function summarizeTraceTarget(args?: Record<string, unknown>): string {
  if (!args || typeof args !== "object") return "";
  for (const key of ["path", "file", "filePath", "command", "query", "url", "name", "target"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      const cleaned = val.trim().replace(/\s+/g, " ");
      return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned;
    }
  }
  return "";
}

/**
 * Builds usable fallback prose when post-tool synthesis returns empty after retry.
 * Prefers the model's last substantive narration text; otherwise formats a concise
 * summary of completed tool traces. Never emits a bare `[Turn incomplete]` dead-end.
 */
export function buildSynthesisFallbackText(input: {
  lastSubstantiveText?: string;
  traces?: readonly SynthesisFallbackTraceLike[];
}): string {
  const substantive = cleanResidualToolTags(input.lastSubstantiveText || "").trim();
  if (substantive) {
    return `${substantive}\n\n*(Note: Final summary pass returned empty; showing the last substantive progress update above.)*`;
  }

  const traces = Array.isArray(input.traces) ? input.traces : [];
  if (traces.length > 0) {
    const maxItems = 8;
    const lines = traces.slice(-maxItems).map((t) => {
      const toolName = (t.tool || "tool").trim();
      const target = summarizeTraceTarget(t.args);
      const outcome = t.isError ? "error" : "ok";
      return target ? `- ${toolName} (${target}): ${outcome}` : `- ${toolName}: ${outcome}`;
    });
    const prefix =
      traces.length > maxItems
        ? `Completed ${traces.length} tool calls (final summary pass returned empty; showing latest ${maxItems}):`
        : `Completed ${traces.length} tool ${traces.length === 1 ? "call" : "calls"} (final summary pass returned empty):`;
    return `${prefix}\n${lines.join("\n")}\n\nReview the tool traces above or send a follow-up message to continue.`;
  }

  return "Tool execution finished, though the final summary pass returned empty. Review the tool traces above or send a follow-up message to continue.";
}

export interface TurnCompletionResult {
  cleanedContent: string;
  turnStatus: "completed" | "incomplete" | undefined;
  isIncomplete: boolean | undefined;
}

/**
 * Pure turn completion evaluator implementing Never-Silent Turns (CHAT-1)
 * and fallback synthesis recovery when tool traces exist.
 */
export function evaluateTurnCompletion({
  content,
  round,
  maxToolRounds,
  tracesCount,
  lastSubstantiveText,
  traces,
}: {
  content?: string;
  round: number;
  maxToolRounds: number;
  tracesCount: number;
  lastSubstantiveText?: string;
  traces?: readonly SynthesisFallbackTraceLike[];
}): TurnCompletionResult {
  let cleanedContent = cleanResidualToolTags(content || "");
  let turnStatus: "completed" | "incomplete" | undefined = undefined;

  if (!cleanedContent) {
    if (round >= maxToolRounds) {
      turnStatus = "incomplete";
      cleanedContent = `⚠️ [Turn paused: Tool execution limit reached (${round} rounds). Traces captured above; synthesis returned no text.]`;
    } else if (tracesCount > 0) {
      cleanedContent = buildSynthesisFallbackText({
        lastSubstantiveText,
        traces,
      });
      turnStatus = "completed";
    } else if (content?.trim()) {
      cleanedContent = content.trim();
      turnStatus = undefined;
    } else {
      cleanedContent = "I am ready to assist you. What would you like to build or explore?";
      turnStatus = undefined;
    }
  } else if (round >= maxToolRounds) {
    turnStatus = "incomplete";
    cleanedContent = `${cleanedContent}\n\n⚠️ [Turn paused: Tool execution limit reached (${round} rounds).]`;
  }

  return {
    cleanedContent,
    turnStatus,
    isIncomplete: turnStatus === "incomplete" ? true : undefined,
  };
}

/**
 * Extracts turn status from SSE done event fields or content markers.
 */
export function extractDoneTurnStatus(event: {
  status?: "completed" | "incomplete" | "error";
  isIncomplete?: boolean;
  content?: string;
}): "completed" | "incomplete" | "error" | undefined {
  return (
    event.status ||
    (event.isIncomplete ? "incomplete" : undefined) ||
    (event.content?.includes("⚠️ [Turn paused:") || event.content?.includes("⚠️ [Turn incomplete:")
      ? "incomplete"
      : undefined)
  );
}

/**
 * Merges accumulated streamed tokens with server final event content,
 * ensuring tokens streamed during prior rounds are never discarded (CHAT-5).
 */
export function mergeStreamedTokens(accumulatedRaw: string, eventContent?: string): string {
  const acc = (accumulatedRaw || "").trim();
  const evt = (eventContent || "").trim();

  if (!evt) return acc;
  if (!acc) return evt;
  if (acc === evt) return evt;

  // If one is already a complete superset of the other, return the superset
  if (evt.includes(acc)) return evt;
  if (acc.includes(evt)) return acc;

  // If eventContent is an incomplete/pause banner, append it
  if (evt.startsWith("⚠️ [Turn")) {
    return `${acc}\n\n${evt}`;
  }

  // Check if evt overlaps with the end of acc (bounded to a 4 KB window)
  const maxOverlap = Math.min(acc.length, evt.length, 4096);
  const evtStartCode = evt.charCodeAt(0);
  const accEndCode = acc.charCodeAt(acc.length - 1);
  for (let len = maxOverlap; len > 0; len--) {
    if (
      acc.charCodeAt(acc.length - len) === evtStartCode &&
      evt.charCodeAt(len - 1) === accEndCode &&
      acc.endsWith(evt.slice(0, len))
    ) {
      return acc + evt.slice(len);
    }
  }

  // Otherwise, join them cleanly with a double newline
  return `${acc}\n\n${evt}`;
}

/**
 * Mutually exclusive status tones for chat feed items, approval cards, and banners.
 * A single surface must render at most ONE status tone — never stack emerald/amber/coral.
 */
export type ExclusiveStatusTone = "emerald" | "amber" | "coral" | "neutral";

export interface ExclusiveStatusInput {
  hardBlocked?: boolean;
  isError?: boolean;
  isFailed?: boolean;
  isPaused?: boolean;
  isPendingApproval?: boolean;
  isDisconnected?: boolean;
  isStreaming?: boolean;
  isRunning?: boolean;
  isRecovered?: boolean;
  isApproved?: boolean;
}

/**
 * Resolves exactly one exclusive status tone by safety-first precedence:
 * coral (hard-blocked / error) > amber (paused / approval / disconnected) >
 * emerald (live / running / recovered / approved) > neutral.
 */
export function resolveExclusiveStatusTone(input: ExclusiveStatusInput): ExclusiveStatusTone {
  if (input.hardBlocked || input.isError || input.isFailed) {
    return "coral";
  }
  if (input.isPaused || input.isPendingApproval || input.isDisconnected) {
    return "amber";
  }
  if (input.isStreaming || input.isRunning || input.isRecovered || input.isApproved) {
    return "emerald";
  }
  return "neutral";
}

export const EXCLUSIVE_STATUS_BADGE_CLASSES: Record<ExclusiveStatusTone, string> = {
  emerald:
    "bg-emerald-50 dark:bg-emerald-950/60 border-emerald-300 dark:border-emerald-500/40 text-emerald-800 dark:text-emerald-300",
  amber:
    "bg-amber-50 dark:bg-amber-950/50 border-amber-400 dark:border-amber-500/45 text-amber-900 dark:text-amber-300",
  coral:
    "bg-red-50 dark:bg-red-950/50 border-red-300 dark:border-[#f87171]/45 text-red-800 dark:text-[#fca5a5]",
  neutral:
    "bg-zinc-50 dark:bg-zinc-900/60 border-zinc-300 dark:border-zinc-700 text-zinc-800 dark:text-zinc-300",
};

export const EXCLUSIVE_STATUS_DOT_CLASSES: Record<ExclusiveStatusTone, string> = {
  emerald: "bg-[#10b981]",
  amber: "bg-[#f59e0b]",
  coral: "bg-[#f87171]",
  neutral: "bg-zinc-500 dark:bg-zinc-400",
};
