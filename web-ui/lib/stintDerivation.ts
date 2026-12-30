/**
 * Pure stint-card derivation from a completed assistant turn's record and traces.
 * Every metric is derived from recorded data; anything not derivable is omitted.
 */

import {
  extractTraceError,
  extractWriteDiffFromTrace,
  hasWriteDiffStats,
  type TimelineTraceInput,
} from "./activityTimeline";
import { computeAverageTokPerSec, sumRoundGenerationMs } from "./turnSpeed";

export interface StintRecordInput {
  durationMs?: number;
  outputTokens?: number;
  rounds?: number;
  roundPromptTokens?: number[];
  roundGenerationMs?: number[];
  traces?: TimelineTraceInput[];
  testSummary?: StintTestsSummary;
  prUrl?: string;
}

export interface StintFilesSummary {
  count: number;
  addedLines?: number;
  removedLines?: number;
}

export interface StintTestsSummary {
  passed: number;
  failed: number;
}

export interface StintPrLink {
  number: number;
  url: string;
}

export interface StintMetrics {
  rounds?: number;
  durationMs?: number;
  outputTokens?: number;
  avgTokPerSec?: number;
  files?: StintFilesSummary;
  tests?: StintTestsSummary;
  pr?: StintPrLink;
}

function stringifyTraceResult(result: unknown): string {
  if (typeof result === "string") return result;
  if (result && typeof result === "object") {
    const obj = result as Record<string, unknown>;
    const parts = [
      obj.stdout,
      obj.stderr,
      obj.output,
      obj.message,
      obj.text,
      obj.url,
      obj.prUrl,
      obj.html_url,
      obj.error,
      obj.summary,
    ].filter((v): v is string => typeof v === "string");
    if (parts.length > 0) return parts.join("\n");
  }
  return "";
}

function extractTestSummary(traces: TimelineTraceInput[]): StintTestsSummary | undefined {
  let latest: StintTestsSummary | undefined;
  for (const trace of traces) {
    const text = stringifyTraceResult(trace.result);
    if (!text) continue;

    // Match test:gate format: "14 tests passed, 0 failed"
    const gateMatch = text.match(/(\d+)\s+tests?\s+passed,\s+(\d+)\s+failed/i);
    if (gateMatch) {
      latest = { passed: parseInt(gateMatch[1], 10), failed: parseInt(gateMatch[2], 10) };
      continue;
    }

    // Match node:test TAP summary: "# pass N" and "# fail M"
    const tapPass = text.match(/^#\s*pass\s+(\d+)/im);
    const tapFail = text.match(/^#\s*fail\s+(\d+)/im);
    if (tapPass) {
      latest = {
        passed: parseInt(tapPass[1], 10),
        failed: tapFail ? parseInt(tapFail[1], 10) : 0,
      };
    }
  }
  return latest;
}

function extractPrLink(
  traces: TimelineTraceInput[],
  explicitUrl?: string
): StintPrLink | undefined {
  const candidates: string[] = [];
  if (explicitUrl) candidates.push(explicitUrl);
  for (const trace of traces) {
    const text = stringifyTraceResult(trace.result);
    if (text) candidates.push(text);
  }
  for (const text of candidates) {
    const match = text.match(/https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/i);
    if (match) {
      return { number: parseInt(match[1], 10), url: match[0] };
    }
  }
  return undefined;
}

/**
 * Formats stint total duration like the approved mock (e.g. "45s", "4m 03s", "1h 01m 05s").
 */
export function formatStintDuration(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  if (h > 0) {
    return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
  }
  if (m > 0) {
    return `${m}m ${String(s).padStart(2, "0")}s`;
  }
  return `${s}s`;
}

function deriveDurationFromTraces(traces: TimelineTraceInput[], genMs: number): number | undefined {
  let earliest: number | null = null;
  let latest: number | null = null;
  let latestTraceDuration = 0;
  let sumTraceMs = 0;

  for (const t of traces) {
    if (typeof t.durationMs === "number" && Number.isFinite(t.durationMs) && t.durationMs > 0) {
      sumTraceMs += t.durationMs;
    }
    if (!t.timestamp) continue;
    const ms = Date.parse(t.timestamp);
    if (!Number.isFinite(ms)) continue;
    if (earliest === null || ms < earliest) earliest = ms;
    if (latest === null || ms >= latest) {
      latest = ms;
      latestTraceDuration =
        typeof t.durationMs === "number" && Number.isFinite(t.durationMs) && t.durationMs > 0
          ? t.durationMs
          : 0;
    }
  }

  if (earliest !== null && latest !== null && latest > earliest) {
    return latest - earliest + latestTraceDuration;
  }
  const combined = genMs + sumTraceMs;
  return combined > 0 ? combined : undefined;
}

/**
 * Derives stint card metrics purely from a completed turn's record and traces.
 * Returns null if no metrics can be derived.
 */
export function deriveStintMetrics(input: StintRecordInput): StintMetrics | null {
  const traces = Array.isArray(input.traces) ? input.traces : [];

  const rounds =
    Array.isArray(input.roundPromptTokens) && input.roundPromptTokens.length > 0
      ? input.roundPromptTokens.length
      : typeof input.rounds === "number" && Number.isFinite(input.rounds) && input.rounds > 0
        ? Math.round(input.rounds)
        : undefined;

  const genMs = sumRoundGenerationMs(input.roundGenerationMs);

  const durationMs =
    typeof input.durationMs === "number" &&
    Number.isFinite(input.durationMs) &&
    input.durationMs > 0
      ? input.durationMs
      : deriveDurationFromTraces(traces, genMs);

  const outputTokens =
    typeof input.outputTokens === "number" &&
    Number.isFinite(input.outputTokens) &&
    input.outputTokens > 0
      ? input.outputTokens
      : undefined;

  const avgTokPerSec =
    genMs > 0 ? (computeAverageTokPerSec(outputTokens, genMs) ?? undefined) : undefined;

  // Files summary from write traces (normalized path dedup so mixed slashes count once)
  const fileSet = new Set<string>();
  let addedLines = 0;
  let removedLines = 0;
  let hasAnyFileStats = false;
  for (const trace of traces) {
    const diff = extractWriteDiffFromTrace(trace);
    if (!diff) continue;
    const norm = diff.filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    const key = /^[A-Za-z]:\//.test(norm) ? norm[0].toLowerCase() + norm.slice(1) : norm;
    fileSet.add(key);
    if (hasWriteDiffStats(diff)) {
      hasAnyFileStats = true;
      addedLines += diff.addedLines!;
      removedLines += diff.removedLines!;
    }
  }
  const files: StintFilesSummary | undefined =
    fileSet.size > 0
      ? hasAnyFileStats
        ? { count: fileSet.size, addedLines, removedLines }
        : { count: fileSet.size }
      : undefined;

  const tests =
    input.testSummary && (input.testSummary.passed > 0 || input.testSummary.failed > 0)
      ? input.testSummary
      : extractTestSummary(traces);
  const pr = extractPrLink(traces, input.prUrl);

  if (
    rounds === undefined &&
    durationMs === undefined &&
    outputTokens === undefined &&
    avgTokPerSec === undefined &&
    files === undefined &&
    tests === undefined &&
    pr === undefined
  ) {
    return null;
  }

  return {
    ...(rounds !== undefined ? { rounds } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(avgTokPerSec !== undefined ? { avgTokPerSec } : {}),
    ...(files ? { files } : {}),
    ...(tests ? { tests } : {}),
    ...(pr ? { pr } : {}),
  };
}

export interface CompactTurnSummaryInput {
  traces?: TimelineTraceInput[];
  metrics: StintMetrics | null;
  isStreaming?: boolean;
  hasThought?: boolean;
  thinkingDurationMs?: number;
}

export interface CompactTurnSummary {
  label: string;
  actionCount: number;
  failedCount: number;
  isExpandable: boolean;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1)}k tok`;
  }
  return `${Math.round(tokens)} tok`;
}

/**
 * Formats the single quiet collapsed summary line for a turn (hybrid A Minimal + C Cards):
 * e.g. "11 actions · 1 round · 42s · 1.2k tok · 207 tok/s"
 * or   "11 actions · 2 failed · 42s"
 * Never fabricates missing timings, tokens, or speed.
 */
export function formatCompactTurnSummary(input: CompactTurnSummaryInput): CompactTurnSummary {
  const traces = Array.isArray(input.traces) ? input.traces : [];
  const actionCount = traces.length;
  let failedCount = 0;
  for (const t of traces) {
    if (t.status === "running") continue;
    if (t.isError === true || t.status === "error" || extractTraceError(t.result, t.isError)) {
      failedCount += 1;
    }
  }

  const parts: string[] = [];
  if (actionCount > 0) {
    parts.push(`${actionCount} ${actionCount === 1 ? "action" : "actions"}`);
    if (failedCount > 0) {
      parts.push(`${failedCount} failed`);
    }
  } else if (input.hasThought) {
    if (input.isStreaming) {
      parts.push("Thinking…");
    } else if (typeof input.thinkingDurationMs === "number" && input.thinkingDurationMs > 0) {
      parts.push(`Thought for ${formatStintDuration(input.thinkingDurationMs)}`);
    } else {
      parts.push("Thought");
    }
  }

  const m = input.metrics;
  if (m) {
    if (m.rounds !== undefined) {
      parts.push(`${m.rounds} ${m.rounds === 1 ? "round" : "rounds"}`);
    }
    if (m.durationMs !== undefined) {
      parts.push(formatStintDuration(m.durationMs));
    }
    if (m.outputTokens !== undefined) {
      parts.push(formatCompactTokens(m.outputTokens));
    }
    if (m.avgTokPerSec !== undefined) {
      parts.push(`${Math.round(m.avgTokPerSec)} tok/s`);
    }
  }

  const isExpandable = Boolean(
    actionCount > 0 || input.hasThought || (m && (m.files || m.tests || m.pr))
  );

  return {
    label: parts.join(" · "),
    actionCount,
    failedCount,
    isExpandable,
  };
}
