/**
 * Pure, client-safe plain-language formatters for task and stream lifecycle events:
 * write-gate verdicts, verification gates, critic outcomes, and circuit-breaker / park events.
 *
 * Design contract:
 * - Visible titles and summaries use plain, descriptive language naming what happened.
 * - Never expose internal IDs (e.g. M1, task-..., L1/L2/L3, failure_signature hashes, cap K=2)
 *   in primary copy; preserve technical output in `details` for one-tap disclosure.
 */

import type { Milestone, TaskJournalEntry, TaskManifest } from "./subagents/types";
import type { CircuitBreakerBlockerRecord } from "./subagents/circuitBreaker";
import type { FailureClass, StructuredDiagnosticVerdict } from "./subagents/diagnosticVerdict";
import type { TimelineTraceInput } from "./activityTimeline";

export type StreamEventCategory =
  "write_gate" | "verification_gate" | "critic" | "breaker" | "parked";

export type StreamEventTone = "success" | "warning" | "error" | "info";

export interface StreamEventItem {
  id: string;
  category: StreamEventCategory;
  tone: StreamEventTone;
  title: string;
  summary: string;
  details?: string;
  round: number;
  timestamp?: string;
  filePath?: string;
}

function fileBasename(rawPath: string | undefined): string {
  if (!rawPath) return "";
  const cleaned = rawPath.trim().replace(/^["'`]|["'`]$/g, "");
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cleaned;
}

function humanizeFailureClass(failureClass?: FailureClass): string {
  switch (failureClass) {
    case "syntax_error":
      return "syntax error";
    case "type_error":
      return "type check error";
    case "import_error":
      return "missing import or module";
    case "test_assertion":
      return "test assertion failure";
    case "timeout":
      return "command timeout";
    case "runtime_crash":
      return "runtime error";
    default:
      return "verification error";
  }
}

/**
 * Strips opaque internal identifiers (layer codes, milestone IDs, failure signature hashes,
 * task/thread IDs, internal cap formulas) so user-facing summaries stay plain-language.
 */
export function sanitizePlainLanguageReason(
  raw: string,
  milestoneTitles?: Map<string, string>
): string {
  let text = (raw || "").replace(/\s+/g, " ").trim();
  if (!text) return "";

  // Replace explicit "milestone M1" or "on M1" references with the milestone title if known
  if (milestoneTitles && milestoneTitles.size > 0) {
    for (const [id, title] of milestoneTitles.entries()) {
      if (!id || !title) continue;
      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      text = text.replace(new RegExp(`\\bmilestone\\s+${escaped}\\b`, "gi"), `"${title}"`);
      text = text.replace(new RegExp(`\\b(?:in|on|for)\\s+${escaped}\\b`, "gi"), `on "${title}"`);
    }
  }

  text = text
    .replace(/\[(?:builder|supervisor|critic|planner|gitops|task:[^\]]+)\]\s*/gi, "")
    .replace(/\bWrite gate L[123]\s+rejected\b/gi, "File write check rejected")
    .replace(/\bAST\s+(?:syntax gate|validation)\s+rejected\b/gi, "Syntax validation rejected")
    .replace(/\bfailure_signature\s*\([^)]+\)/gi, "repeating error")
    .replace(/\bfailure_signature\b/gi, "error")
    .replace(/\(\s*cap\s+K=\d+\s*\)/gi, "")
    .replace(/\(\s*cap\s+\d+\s*\)/gi, "")
    .replace(/\b(?:task|thread)-[a-z0-9_-]{6,}\b/gi, "this run")
    .replace(/\bmilestone\s+M\d+\b/gi, "the current step")
    .replace(/\b(?:in|on|for)\s+M\d+\b/gi, "on the current step")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();

  return text;
}

const WRITE_GATE_RE =
  /\b(?:Write gate L[123]\s+(?:rejected|readback)|AST\s+(?:syntax gate|validation)\s+rejected|Surgical patch loop exhausted|exceeds 40%|rewrite cap|write_gate_rejected)\b/i;

export function isWriteGateText(text: string): boolean {
  return WRITE_GATE_RE.test(text);
}

/**
 * Formats a write-gate rejection message (from a journal entry, tool trace result, or
 * diagnostic verdict) into a plain-language stream item.
 */
export function formatWriteGateEvent(params: {
  id: string;
  rawMessage: string;
  filePath?: string;
  round: number;
  timestamp?: string;
}): StreamEventItem {
  const raw = (params.rawMessage || "").trim();
  const pathMatch = raw.match(
    /(?:rejected|mismatch for|failed for|attempts for|validation failed for|Syntax error in)\s+([^\s:()]+?\.[A-Za-z0-9]+)(?::(\d+)(?::(\d+))?)?/i
  );
  const extractedPath = params.filePath || pathMatch?.[1];
  const lineNum = pathMatch?.[2];
  const baseName = fileBasename(extractedPath);
  const titleTarget = baseName ? ` — ${baseName}` : "";

  let title = `Write rejected${titleTarget}`;
  let summary = "Blocked an invalid file write before saving. No file changes were saved.";

  if (/tool\/patch envelope|patches\/edits\/hunks|envelope-only top-level keys/i.test(raw)) {
    summary =
      "Blocked a malformed file write before saving: the output was a patch wrapper instead of source code. No file changes were saved.";
  } else if (/markdown code fence wrapper/i.test(raw)) {
    summary =
      "Blocked a file write wrapped in a markdown code fence instead of raw source code. No file changes were saved.";
  } else if (/escaped \\n literals|single-line code payload/i.test(raw)) {
    summary =
      "Blocked a serialized single-line file write containing escaped newlines. No file changes were saved.";
  } else if (/readback mismatch|readback validation failed/i.test(raw)) {
    summary =
      "Blocked a file write because the saved file did not match the validated content. Changes were rolled back.";
  } else if (/Surgical patch loop exhausted/i.test(raw)) {
    title = `Patch rejected${titleTarget}`;
    summary =
      "Could not match the target edit cleanly after retrying. No file changes were written.";
  } else if (/exceeds 40%|rewrite cap/i.test(raw)) {
    title = `Edit rejected${titleTarget}`;
    summary =
      "Blocked an overly broad rewrite during a targeted repair turn; only a focused edit is permitted.";
  } else if (/syntax|parse|Unexpected token|TS1\d{3}|Write gate L2/i.test(raw)) {
    summary = lineNum
      ? `Blocked a file write that failed syntax validation near line ${lineNum}. No file changes were saved.`
      : "Blocked a file write that failed syntax validation. No file changes were saved.";
  }

  return {
    id: params.id,
    category: "write_gate",
    tone: "error",
    title,
    summary,
    details: raw,
    round: params.round,
    ...(params.timestamp ? { timestamp: params.timestamp } : {}),
    ...(extractedPath ? { filePath: extractedPath } : {}),
  };
}

/**
 * Formats a verification / pre-merge / finish / pre-PR gate journal entry into a
 * plain-language stream item, or returns null if the entry is not a gate event.
 */
export function formatGateJournalEvent(params: {
  id: string;
  entry: TaskJournalEntry;
  round: number;
  milestoneTitles?: Map<string, string>;
}): StreamEventItem | null {
  const msg = (params.entry.message || "").trim();
  const action = (params.entry.action || "").trim().toLowerCase();
  const dataObj =
    params.entry.data && typeof params.entry.data === "object"
      ? (params.entry.data as Record<string, unknown>)
      : undefined;
  const dataPath =
    typeof dataObj?.filePath === "string"
      ? dataObj.filePath
      : typeof dataObj?.path === "string"
        ? dataObj.path
        : typeof dataObj?.file === "string"
          ? dataObj.file
          : undefined;

  if (
    action === "write_gate_rejected" ||
    action === "write-gate" ||
    action === "write_gate" ||
    isWriteGateText(msg)
  ) {
    return formatWriteGateEvent({
      id: params.id,
      rawMessage: msg,
      filePath: dataPath,
      round: params.round,
      timestamp: params.entry.timestamp,
    });
  }

  if (/^Pre-merge gate\b.*failed/i.test(msg)) {
    return {
      id: params.id,
      category: "verification_gate",
      tone: "error",
      title: "Verification gate failed",
      summary: "Pre-merge tests failed, so the run was not marked complete.",
      details: msg,
      round: params.round,
      timestamp: params.entry.timestamp,
    };
  }

  if (/^Pre-merge gate\b.*passed/i.test(msg)) {
    return {
      id: params.id,
      category: "verification_gate",
      tone: "success",
      title: "Verification gate passed",
      summary: "All pre-merge checks passed.",
      details: msg,
      round: params.round,
      timestamp: params.entry.timestamp,
    };
  }

  if (/^Finish verification gate blocked completion/i.test(msg)) {
    const detailPart = msg.replace(/^Finish verification gate blocked completion:\s*/i, "").trim();
    return {
      id: params.id,
      category: "verification_gate",
      tone: "error",
      title: "Completion check blocked",
      summary: detailPart
        ? sanitizePlainLanguageReason(detailPart, params.milestoneTitles)
        : "Required completion checks did not pass.",
      details: msg,
      round: params.round,
      timestamp: params.entry.timestamp,
    };
  }

  if (/^Pre-PR gate blocked push/i.test(msg)) {
    const detailPart = msg.replace(/^Pre-PR gate blocked push:\s*/i, "").trim();
    return {
      id: params.id,
      category: "verification_gate",
      tone: "warning",
      title: "Branch push held back",
      summary: detailPart
        ? sanitizePlainLanguageReason(detailPart, params.milestoneTitles)
        : "Pre-pull-request checks did not pass before pushing.",
      details: msg,
      round: params.round,
      timestamp: params.entry.timestamp,
    };
  }

  return null;
}

function buildDiagnosticDetailsText(verdict: StructuredDiagnosticVerdict): string {
  const lines: string[] = [];
  if (verdict.command) lines.push(`Command: ${verdict.command}`);
  lines.push(`Exit code: ${verdict.exit_code}`);
  lines.push(`Category: ${humanizeFailureClass(verdict.failure_class)}`);
  if (verdict.failing_tests.length > 0) {
    lines.push(`Failing tests: ${verdict.failing_tests.join(", ")}`);
  }
  if (verdict.suspected_locations.length > 0) {
    const locs = verdict.suspected_locations
      .map((l) => `${l.file}${l.line ? `:${l.line}` : ""}`)
      .join(", ");
    lines.push(`Locations: ${locs}`);
  }
  if (verdict.stderr_excerpt) {
    lines.push("", verdict.stderr_excerpt);
  }
  return lines.join("\n").trim();
}

/**
 * Formats a milestone's recorded critic outcome or structured diagnostic verdict
 * into a plain-language stream item.
 */
export function formatMilestoneCriticEvent(
  milestone: Milestone,
  round: number,
  milestoneTitles?: Map<string, string>
): StreamEventItem | null {
  const hasCriticOutcome = Boolean(
    milestone.criticVerdict ||
    milestone.criticScore !== undefined ||
    milestone.criticCritique ||
    milestone.lastVerdict
  );
  if (!hasCriticOutcome) return null;

  const isPass =
    milestone.criticVerdict === "PASS" ||
    (milestone.criticVerdict === undefined &&
      !milestone.lastVerdict &&
      (milestone.criticScore ?? 0) >= 80);

  const label = milestone.title || "Current step";
  const scoreNote =
    typeof milestone.criticScore === "number" && Number.isFinite(milestone.criticScore)
      ? ` (${milestone.criticScore}/100)`
      : "";

  if (isPass) {
    const critique = milestone.criticCritique
      ? sanitizePlainLanguageReason(milestone.criticCritique, milestoneTitles)
      : "";
    return {
      id: `event-critic-${milestone.id || round}`,
      category: "critic",
      tone: "success",
      title: `Review passed — ${label}`,
      summary: critique || `Verification passed${scoreNote}.`,
      ...(critique && scoreNote ? { details: `Score: ${milestone.criticScore}/100` } : {}),
      round,
      ...(milestone.completedAt ? { timestamp: milestone.completedAt } : {}),
    };
  }

  // Needs fix / critic failed
  const verdict = milestone.lastVerdict;
  if (verdict && isWriteGateText(verdict.stderr_excerpt)) {
    return formatWriteGateEvent({
      id: `event-write-gate-verdict-${milestone.id || round}`,
      rawMessage: verdict.stderr_excerpt,
      filePath: verdict.suspected_locations[0]?.file,
      round,
      timestamp: milestone.completedAt || milestone.startedAt,
    });
  }

  const parts: string[] = [];
  if (verdict) {
    const classLabel = humanizeFailureClass(verdict.failure_class);
    const primaryFile = fileBasename(verdict.suspected_locations[0]?.file);
    if (verdict.failing_tests.length > 0) {
      const count = verdict.failing_tests.length;
      parts.push(
        `${count} ${count === 1 ? "test" : "tests"} failed (${classLabel})${primaryFile ? ` in ${primaryFile}` : ""}.`
      );
    } else {
      parts.push(
        `Verification hit a ${classLabel}${primaryFile ? ` in ${primaryFile}` : ""} and requested a targeted fix.`
      );
    }
  } else if (milestone.criticCritique) {
    parts.push(sanitizePlainLanguageReason(milestone.criticCritique, milestoneTitles));
  } else {
    parts.push(`Review requested changes before completing this step${scoreNote}.`);
  }

  const detailBlocks: string[] = [];
  if (milestone.criticCritique) {
    detailBlocks.push(milestone.criticCritique.trim());
  }
  if (verdict) {
    detailBlocks.push(buildDiagnosticDetailsText(verdict));
  }

  return {
    id: `event-critic-${milestone.id || round}`,
    category: "critic",
    tone: "warning",
    title: `Changes requested — ${label}`,
    summary: parts.join(" "),
    ...(detailBlocks.length > 0 ? { details: detailBlocks.join("\n\n") } : {}),
    round,
    ...(milestone.completedAt || milestone.startedAt
      ? { timestamp: milestone.completedAt || milestone.startedAt }
      : {}),
  };
}

/**
 * Formats a circuit-breaker blocker record into a plain-language stream item
 * with technical evidence tucked one tap down in `details`.
 */
export function formatCircuitBreakerEvent(params: {
  id: string;
  record: CircuitBreakerBlockerRecord;
  round: number;
  milestoneTitles?: Map<string, string>;
}): StreamEventItem {
  const { record } = params;
  const stepLabel =
    record.milestone_title ||
    (record.milestone ? params.milestoneTitles?.get(record.milestone) : undefined) ||
    "the current step";

  let summary: string;
  switch (record.trigger) {
    case "consecutive_failure_signature":
      summary = `Stopped automatically after the same error repeated on "${stepLabel}" across consecutive attempts. Waiting for your review before resuming.`;
      break;
    case "total_failure_signature":
      summary = `Stopped automatically after the same error recurred repeatedly on "${stepLabel}". Waiting for your review before resuming.`;
      break;
    case "max_bank_commits":
      summary = `Stopped automatically after reaching the save limit (${record.milestone_bank_commits} commits) on "${stepLabel}" without passing verification. Waiting for your review.`;
      break;
    case "max_milestone_attempts":
    default:
      summary = `Stopped automatically after reaching the retry limit (${record.cumulative_attempts} attempts) on "${stepLabel}". Waiting for your review.`;
      break;
  }

  const detailLines: string[] = [
    `Step: ${stepLabel}`,
    `Attempts: ${record.cumulative_attempts} · Saved commits: ${record.milestone_bank_commits}`,
  ];
  if (record.command && record.command !== "unknown") {
    detailLines.push(`Command: ${record.command}`);
  }
  if (record.git_diff_stat && !record.git_diff_stat.startsWith("(git diff")) {
    detailLines.push("", "Changed files:", record.git_diff_stat);
  }
  if (record.stderr_excerpt && record.stderr_excerpt !== "(no stderr captured)") {
    detailLines.push("", "Error output:", record.stderr_excerpt);
  }

  return {
    id: params.id,
    category: "breaker",
    tone: "error",
    title: "Run stopped automatically",
    summary,
    details: detailLines.join("\n").trim(),
    round: params.round,
    timestamp: record.timestamp,
  };
}

/**
 * Formats a task-level parked, crashed, blocked (without structured record), or failed
 * terminal state into a plain-language stream item.
 */
export function formatTaskLifecycleEvent(params: {
  task: TaskManifest;
  round: number;
  milestoneTitles?: Map<string, string>;
}): StreamEventItem | null {
  const { task, round, milestoneTitles } = params;
  const status = task.status;

  if (status === "blocked") {
    if (task.blockedRecord) {
      return formatCircuitBreakerEvent({
        id: `event-breaker-${task.blockedRecord.milestone || round}`,
        record: task.blockedRecord,
        round,
        milestoneTitles,
      });
    }
    const rawReason = task.parkedReason || task.errorSummary || "";
    return {
      id: `event-blocked-${round}`,
      category: "breaker",
      tone: "error",
      title: "Run stopped automatically",
      summary: rawReason
        ? sanitizePlainLanguageReason(rawReason, milestoneTitles)
        : "Stopped automatically after hitting a safety limit. Waiting for your review.",
      ...(rawReason ? { details: rawReason } : {}),
      round,
      timestamp: task.completedAt || task.updatedAt,
    };
  }

  if (status === "parked" || (status === "paused" && Boolean(task.parkedReason))) {
    const rawReason = task.parkedReason || "";
    const isChunkPause = /chunk(?:-|\s)complete|chunk boundary/i.test(rawReason);
    return {
      id: `event-parked-${round}`,
      category: "parked",
      tone: isChunkPause ? "info" : "warning",
      title: isChunkPause ? "Run paused at checkpoint" : "Run paused for review",
      summary: isChunkPause
        ? "Paused cleanly at a work checkpoint with progress saved."
        : rawReason
          ? sanitizePlainLanguageReason(rawReason, milestoneTitles)
          : "Run paused awaiting your review.",
      ...(rawReason ? { details: rawReason } : {}),
      round,
      timestamp: task.updatedAt,
    };
  }

  if (status === "crashed") {
    return {
      id: `event-crashed-${round}`,
      category: "parked",
      tone: "error",
      title: "Run interrupted unexpectedly",
      summary:
        "The background worker stopped unexpectedly. Completed checkpoints are preserved and ready to resume.",
      round,
      timestamp: task.updatedAt,
    };
  }

  if (status === "failed") {
    const rawReason = task.parkedReason || task.errorSummary || "";
    if (isWriteGateText(rawReason)) {
      return formatWriteGateEvent({
        id: `event-failed-gate-${round}`,
        rawMessage: rawReason,
        round,
        timestamp: task.completedAt || task.updatedAt,
      });
    }
    return {
      id: `event-failed-${round}`,
      category: "parked",
      tone: "error",
      title: "Run could not complete",
      summary: rawReason
        ? sanitizePlainLanguageReason(rawReason, milestoneTitles)
        : "The run stopped because verification or execution failed.",
      ...(rawReason ? { details: rawReason } : {}),
      round,
      timestamp: task.completedAt || task.updatedAt,
    };
  }

  return null;
}

/**
 * Extracts a plain-language write-gate stream event from a failing tool trace result
 * (e.g. a chat or builder tool call rejected by the write-time gate).
 */
export function extractWriteGateEventFromTrace(
  trace: TimelineTraceInput,
  index: number
): StreamEventItem | null {
  const result = trace.result;
  let text = "";
  if (typeof result === "string") {
    text = result;
  } else if (result && typeof result === "object") {
    const obj = result as Record<string, unknown>;
    const candidates = [obj.error, obj.message, obj.stderr, obj.output];
    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) {
        text = c;
        break;
      }
    }
    if (!text && Array.isArray(obj.content)) {
      for (const item of obj.content) {
        if (
          item &&
          typeof item === "object" &&
          typeof (item as { text?: unknown }).text === "string"
        ) {
          const candidate = (item as { text: string }).text;
          if (isWriteGateText(candidate)) {
            text = candidate;
            break;
          }
        }
      }
    }
  }
  if (!text || !isWriteGateText(text)) return null;

  const argPath =
    trace.args && typeof trace.args.path === "string"
      ? trace.args.path
      : trace.args && typeof trace.args.filePath === "string"
        ? trace.args.filePath
        : undefined;

  return formatWriteGateEvent({
    id: `event-trace-gate-${index}`,
    rawMessage: text,
    filePath: argPath,
    round: typeof trace.round === "number" ? trace.round : 1,
    timestamp: trace.timestamp,
  });
}

/**
 * Returns true if a journal entry is already promoted to a structured stream item
 * (bank commit marker, write-gate event, breaker event, thinking entry, or raw blocker),
 * so it should not also be duplicated as a bare prose narration line.
 */
export function isPromotedJournalEntry(entry: TaskJournalEntry): boolean {
  const action = (entry.action || "").trim().toLowerCase();
  const msg = (entry.message || "").trim();
  if (!msg) return true;
  if (/^Analyzing:/i.test(msg)) return true;
  if (/^Builder reasoning:/i.test(msg)) return true;
  if (action === "bank" || /^Banked commit [0-9a-f]{7,}/i.test(msg)) return true;
  if (
    action === "circuit_breaker_blocked" ||
    action === "write_gate_rejected" ||
    action === "write-gate" ||
    action === "write_gate" ||
    action === "blocker" ||
    action === "chunk-complete" ||
    action === "no-bank"
  ) {
    return true;
  }
  if (isWriteGateText(msg)) return true;
  if (/^(?:Pre-merge gate|Finish verification gate|Pre-PR gate)\b/i.test(msg)) return true;
  if (/^Task blocked by circuit breaker\b/i.test(msg)) return true;
  return false;
}
