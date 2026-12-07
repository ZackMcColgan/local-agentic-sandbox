/**
 * Pure projection from a TaskManifest (+ optional live BuilderActivityHeartbeat
 * and traces) onto the unified ActivityTimeline, ThinkingPreviewBlock, and
 * StintCard data model.
 *
 * Owner's rule: every task thread renders the exact same timeline components as
 * chat threads — regardless of whether the task was launched in the app, via
 * the API, by a board drain, or resumed.
 */

import type { TaskManifest, Milestone } from "./subagents/types";
import type { BankCommitFileStat, BuilderActivityHeartbeat } from "./subagents/builderActivity";
import type {
  RoundNarrationSegment,
  ThinkingSegment,
  TimelineBankCommit,
  TimelineTraceInput,
} from "./activityTimeline";
import { mergeLiveAndSettledTraces } from "./activityTimeline";
import {
  formatCircuitBreakerEvent,
  formatGateJournalEvent,
  formatMilestoneCriticEvent,
  formatTaskLifecycleEvent,
  formatWriteGateEvent,
  isPromotedJournalEntry,
  isWriteGateText,
  sanitizePlainLanguageReason,
  type StreamEventItem,
} from "./streamEvents";
import type { CircuitBreakerBlockerRecord } from "./subagents/circuitBreaker";
import type { StintRecordInput } from "./stintDerivation";
import { formatBuilderActivityAction } from "./stallState";
import {
  computeRunElapsedSeconds,
  deriveRunCardStatus,
  resolveDeliverableFile,
  type RunCardStatusInfo,
} from "../components/LiveRunBlock";

export interface TimelineMilestoneItem {
  id: string;
  index: number;
  title: string;
  description?: string;
  status: Milestone["status"] | "active";
  isActive: boolean;
  builderIterations: number;
  criticVerdict?: "PASS" | "FAIL";
  criticScore?: number;
  criticCritique?: string;
  bankedCommitCount: number;
  bankedCommits?: TimelineBankCommit[];
  modifiedFilesCount: number;
  lastError?: string;
  activityNote?: string;
}

export interface TaskTimelineProjectionInput {
  task: TaskManifest;
  builderActivity?: BuilderActivityHeartbeat | null;
  liveTraces?: TimelineTraceInput[];
  messageTraces?: TimelineTraceInput[];
  messageThought?: string;
  messageThinkingSegments?: ThinkingSegment[];
  messageRoundNarrations?: RoundNarrationSegment[];
  messageDurationMs?: number;
  messageOutputTokens?: number;
  messageRoundPromptTokens?: number[];
  messageRoundGenerationMs?: number[];
  nowMs?: number;
}

export interface TaskTimelineProjection {
  statusInfo: RunCardStatusInfo;
  isRunning: boolean;
  elapsedSeconds: number;
  planProse?: string;
  traces: TimelineTraceInput[];
  thinkingSegments: ThinkingSegment[];
  roundNarrations: RoundNarrationSegment[];
  streamEvents: StreamEventItem[];
  milestones: TimelineMilestoneItem[];
  stintInput: StintRecordInput;
  deliverableFile?: string;
  activeActivityLabel: string | null;
}

const PLACEHOLDER_TASK_CONTENT_RE =
  /^(?:Started autonomous engineering run(?:\s*\(\d+\s+milestones?\))?\.?|Task in progress\.?)$/i;

/**
 * Returns true when an assistant message's text is purely the initial launch
 * placeholder that should not clutter the thread beneath the live timeline.
 */
export function isTaskThreadPlaceholderContent(content?: string | null): boolean {
  if (!content || typeof content !== "string") return true;
  return PLACEHOLDER_TASK_CONTENT_RE.test(content.trim());
}

function extractAnalyzingText(message: string): string {
  return message.replace(/^Analyzing:\s*/i, "").trim();
}

function normalizeStatPathKey(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function findCommitFileStat(
  fileStats: BankCommitFileStat[] | undefined,
  filePath: string
): BankCommitFileStat | undefined {
  if (!Array.isArray(fileStats) || fileStats.length === 0) return undefined;
  const targetKey = normalizeStatPathKey(filePath);
  const exact = fileStats.find((s) => normalizeStatPathKey(s.path) === targetKey);
  if (exact) return exact;
  return fileStats.find((s) => {
    const k = normalizeStatPathKey(s.path);
    return targetKey.endsWith(`/${k}`) || k.endsWith(`/${targetKey}`);
  });
}

function buildMilestoneWriteTraces(m: Milestone, round: number): TimelineTraceInput[] {
  const traces: TimelineTraceInput[] = [];
  const bankedFiles = new Set<string>();

  if (Array.isArray(m.bankedCommits) && m.bankedCommits.length > 0) {
    for (const commit of m.bankedCommits) {
      const files = Array.isArray(commit.files) ? commit.files : [];
      for (const filePath of files) {
        if (!filePath) continue;
        bankedFiles.add(normalizeStatPathKey(filePath));
        const stat = findCommitFileStat(commit.fileStats, filePath);
        const result: Record<string, unknown> = {
          message: commit.message || "Banked commit",
          ...(commit.sha ? { commitSha: commit.sha } : {}),
        };
        if (stat) {
          if (stat.binary) {
            result.binary = true;
          } else {
            result.addedLines = stat.addedLines;
            result.removedLines = stat.removedLines;
            if (stat.diff) {
              result.diff = stat.diff;
            }
          }
        }
        traces.push({
          tool: "workspace_patch_file",
          args: { path: filePath },
          result,
          timestamp: commit.timestamp || m.completedAt || m.startedAt,
          status: "complete",
          round,
        });
      }
    }
  }

  const candidateFiles = [
    ...(Array.isArray(m.modifiedFiles) ? m.modifiedFiles : []),
    ...(m.status === "completed" && Array.isArray(m.plannedFiles) ? m.plannedFiles : []),
  ];
  const seenFallback = new Set<string>();
  for (const filePath of candidateFiles) {
    if (!filePath) continue;
    const key = normalizeStatPathKey(filePath);
    if (bankedFiles.has(key) || seenFallback.has(key)) continue;
    seenFallback.add(key);
    traces.push({
      tool: "workspace_patch_file",
      args: { path: filePath },
      result: { ok: true },
      timestamp: m.completedAt || m.startedAt,
      status: m.status === "completed" ? "complete" : "running",
      round,
    });
  }

  return traces;
}

function buildLiveBuilderTrace(
  hb: BuilderActivityHeartbeat | null | undefined,
  round: number
): TimelineTraceInput | null {
  if (!hb) return null;
  if (hb.phase === "thinking" || hb.phase === "idle" || hb.phase === "blocked") {
    return null;
  }
  const tool =
    hb.tool ||
    (hb.phase === "patching" || hb.phase === "editing"
      ? "workspace_patch_file"
      : hb.phase === "testing"
        ? "workspace_run_command"
        : hb.phase === "banking"
          ? "git_commit"
          : hb.phase === "planning"
            ? "planner"
            : "builder_step");

  const args: Record<string, unknown> = {};
  if (hb.targetFile) {
    args.path = hb.targetFile;
  } else if (hb.phase === "testing") {
    args.command = hb.activity || "test";
  } else if (hb.activity) {
    args.command = hb.activity;
  }

  return {
    tool,
    args,
    timestamp: hb.lastActivityAt,
    status: "running",
    round,
  };
}

/**
 * Projects a TaskManifest onto unified timeline rows, live thinking segments,
 * integrated milestone checklist items, and stint card metrics.
 */
export function projectTaskToTimeline(input: TaskTimelineProjectionInput): TaskTimelineProjection {
  const { task } = input;
  const effectiveHb = input.builderActivity ?? task.builderActivity ?? null;
  const statusInfo = deriveRunCardStatus(task);
  const { isRunning } = statusInfo;
  const elapsedSeconds = computeRunElapsedSeconds(task, input.nowMs);
  const rawMilestones = Array.isArray(task.milestones) ? task.milestones : [];
  const completedCount = rawMilestones.filter((m) => m.status === "completed").length;
  const activeIndex =
    rawMilestones.length > 0
      ? Math.min(
          Math.max(0, task.currentMilestoneIndex ?? completedCount),
          rawMilestones.length - 1
        )
      : 0;
  const activeActivityLabel = isRunning ? formatBuilderActivityAction(effectiveHb) : null;

  const milestoneTitles = new Map<string, string>();
  const milestoneRoundById = new Map<string, number>();
  rawMilestones.forEach((m, idx) => {
    if (m.id) {
      milestoneTitles.set(m.id, m.title);
      milestoneRoundById.set(m.id, idx + 1);
    }
  });

  const milestones: TimelineMilestoneItem[] = rawMilestones.map((m, idx) => {
    const isMilestoneCompleted = m.status === "completed";
    const isMilestoneActive =
      isRunning &&
      !isMilestoneCompleted &&
      (m.status === "in_progress" || (m.status as string) === "active" || idx === activeIndex);
    const matchesHb =
      isMilestoneActive &&
      Boolean(effectiveHb) &&
      (!effectiveHb?.milestoneId || effectiveHb.milestoneId === m.id);
    const activityNote = matchesHb ? (activeActivityLabel ?? undefined) : undefined;
    const bankedCommits: TimelineBankCommit[] = Array.isArray(m.bankedCommits)
      ? m.bankedCommits
          .filter((c) => c && typeof c.sha === "string" && c.sha.trim().length > 0)
          .map((c) => ({
            sha: c.sha.trim(),
            shortSha: c.sha.trim().slice(0, 7),
            ...(c.message ? { message: c.message } : {}),
          }))
      : [];

    return {
      id: m.id || `m-${idx + 1}`,
      index: idx,
      title: m.title,
      ...(m.description && m.description.trim() ? { description: m.description.trim() } : {}),
      status: isMilestoneActive && m.status === "pending" ? "in_progress" : m.status,
      isActive: isMilestoneActive,
      builderIterations: m.builderIterations ?? 0,
      ...(m.criticVerdict ? { criticVerdict: m.criticVerdict } : {}),
      ...(m.criticScore !== undefined && m.criticScore !== null
        ? { criticScore: m.criticScore }
        : {}),
      ...(m.criticCritique ? { criticCritique: m.criticCritique } : {}),
      bankedCommitCount: Array.isArray(m.bankedCommits) ? m.bankedCommits.length : 0,
      ...(bankedCommits.length > 0 ? { bankedCommits } : {}),
      modifiedFilesCount: Array.isArray(m.modifiedFiles) ? m.modifiedFiles.length : 0,
      ...(m.lastError ? { lastError: m.lastError } : {}),
      ...(activityNote ? { activityNote } : {}),
    };
  });

  // 0. Planner prose introduction (for the opening plan message + checklist card)
  const plannerEntries = (task.journal || []).filter(
    (j) => j && j.role === "planner" && typeof j.message === "string" && j.message.trim().length > 0
  );
  const plannerProseTexts = new Set(plannerEntries.map((j) => j.message.trim()));
  const planProse =
    plannerEntries.length > 0
      ? plannerEntries
          .map((j) => sanitizePlainLanguageReason(j.message.trim(), milestoneTitles))
          .filter(Boolean)
          .join(" ")
      : rawMilestones.length > 0
        ? `Planned ${rawMilestones.length} ${rawMilestones.length === 1 ? "step" : "steps"} to complete this request.`
        : undefined;

  // 1. Thinking segments attached to each milestone round
  const thinkingSegments: ThinkingSegment[] = [];
  if (Array.isArray(input.messageThinkingSegments)) {
    for (const seg of input.messageThinkingSegments) {
      if (seg?.text?.trim()) {
        thinkingSegments.push({ round: seg.round, text: seg.text });
      }
    }
  }

  rawMilestones.forEach((m, idx) => {
    const round = idx + 1;
    if (m.builderThinking && m.builderThinking.trim()) {
      const alreadyPresent = thinkingSegments.some(
        (s) => s.round === round && s.text.trim() === m.builderThinking!.trim()
      );
      if (!alreadyPresent) {
        thinkingSegments.push({ round, text: m.builderThinking.trim() });
      }
    }
  });

  // Attach live task-level thinking or journal Analyzing entries to the active round
  const activeRound = activeIndex + 1;
  const journalAnalyzing = (task.journal || [])
    .filter((j) => typeof j?.message === "string" && /^Analyzing:/i.test(j.message.trim()))
    .map((j) => extractAnalyzingText(j.message))
    .filter(Boolean);

  const liveThinkingCandidate =
    (task.builderThinking && task.builderThinking.trim()) ||
    (journalAnalyzing.length > 0 ? journalAnalyzing.join("\n") : "") ||
    (isRunning && effectiveHb?.phase === "thinking" && effectiveHb.activity
      ? extractAnalyzingText(effectiveHb.activity)
      : "") ||
    (input.messageThought && input.messageThought.trim()) ||
    "";

  if (liveThinkingCandidate) {
    const alreadyPresent = thinkingSegments.some(
      (s) => s.text.trim() === liveThinkingCandidate.trim()
    );
    if (!alreadyPresent) {
      thinkingSegments.push({ round: activeRound, text: liveThinkingCandidate });
    }
  }

  // 2. Plain-language stream events (write-gate verdicts, critic outcomes, breaker/park events)
  const streamEvents: StreamEventItem[] = [];
  const seenEventKeys = new Set<string>();
  const pushStreamEvent = (ev: StreamEventItem | null) => {
    if (!ev) return;
    const key = `${ev.category}|${ev.title.toLowerCase()}|${ev.summary.toLowerCase()}`;
    if (seenEventKeys.has(key)) return;
    seenEventKeys.add(key);
    streamEvents.push(ev);
  };

  const resolveJournalRound = (entry: (typeof task.journal)[number]): number => {
    const dataObj =
      entry?.data && typeof entry.data === "object"
        ? (entry.data as Record<string, unknown>)
        : undefined;
    const mId =
      typeof dataObj?.milestoneId === "string"
        ? dataObj.milestoneId
        : typeof dataObj?.milestone === "string"
          ? dataObj.milestone
          : undefined;
    if (mId && milestoneRoundById.has(mId)) {
      return milestoneRoundById.get(mId)!;
    }
    const msgMatch = typeof entry?.message === "string" ? entry.message.match(/\b(M\d+)\b/) : null;
    if (msgMatch && milestoneRoundById.has(msgMatch[1])) {
      return milestoneRoundById.get(msgMatch[1])!;
    }
    return entry?.role === "planner" ? 1 : activeRound;
  };

  let hasBreakerEventFromJournal = false;
  (task.journal || []).forEach((entry, idx) => {
    if (!entry) return;
    const round = resolveJournalRound(entry);
    const action = (entry.action || "").trim().toLowerCase();
    const msg = typeof entry.message === "string" ? entry.message.trim() : "";

    if (action === "circuit_breaker_blocked") {
      const record =
        entry.data && typeof entry.data === "object"
          ? (entry.data as CircuitBreakerBlockerRecord)
          : task.blockedRecord;
      if (record) {
        hasBreakerEventFromJournal = true;
        pushStreamEvent(
          formatCircuitBreakerEvent({
            id: `event-journal-breaker-${idx}`,
            record,
            round,
            milestoneTitles,
          })
        );
        return;
      }
    }

    const gateEvent = formatGateJournalEvent({
      id: `event-journal-gate-${idx}`,
      entry,
      round,
      milestoneTitles,
    });
    if (gateEvent) {
      pushStreamEvent(gateEvent);
      return;
    }

    if (action === "blocker" && msg) {
      const rawReason =
        typeof (entry.data as { reason?: unknown } | undefined)?.reason === "string"
          ? (entry.data as { reason: string }).reason
          : msg.replace(/^Blocker in [^:]+:\s*/i, "");
      if (isWriteGateText(rawReason)) {
        pushStreamEvent(
          formatWriteGateEvent({
            id: `event-journal-blocker-gate-${idx}`,
            rawMessage: rawReason,
            round,
            timestamp: entry.timestamp,
          })
        );
      } else {
        pushStreamEvent({
          id: `event-journal-blocker-${idx}`,
          category: "parked",
          tone: "warning",
          title: "Blocker reported",
          summary: sanitizePlainLanguageReason(rawReason, milestoneTitles),
          details: msg,
          round,
          timestamp: entry.timestamp,
        });
      }
      return;
    }

    if (action === "chunk-complete") {
      pushStreamEvent({
        id: `event-journal-chunk-${idx}`,
        category: "parked",
        tone: "info",
        title: "Run paused at checkpoint",
        summary: "Paused cleanly at a work checkpoint with progress saved.",
        details: msg,
        round,
        timestamp: entry.timestamp,
      });
    }
  });

  // Milestone critic outcomes and write-gate / blocker records stored on milestones
  rawMilestones.forEach((m, idx) => {
    const round = idx + 1;
    pushStreamEvent(formatMilestoneCriticEvent(m, round, milestoneTitles));
    if (Array.isArray(m.blockers)) {
      m.blockers.forEach((b, bIdx) => {
        if (!b?.reason) return;
        if (isWriteGateText(b.reason)) {
          pushStreamEvent(
            formatWriteGateEvent({
              id: `event-milestone-gate-${m.id || round}-${bIdx}`,
              rawMessage: b.reason,
              round,
              timestamp: b.timestamp,
            })
          );
        }
      });
    }
  });

  // Terminal task lifecycle event (blocked / parked / crashed / failed)
  if (!hasBreakerEventFromJournal || task.status !== "blocked") {
    const terminalRound =
      rawMilestones.length > 0 ? Math.max(activeRound, rawMilestones.length) : 1;
    pushStreamEvent(
      formatTaskLifecycleEvent({
        task,
        round: terminalRound,
        milestoneTitles,
      })
    );
  }

  // 2b. Round narrations from non-thinking, non-promoted journal entries
  const roundNarrations: RoundNarrationSegment[] = [];
  if (Array.isArray(input.messageRoundNarrations)) {
    for (const n of input.messageRoundNarrations) {
      if (n?.text?.trim()) {
        roundNarrations.push({ round: n.round, text: n.text });
      }
    }
  }

  const seenNarrationTexts = new Set(roundNarrations.map((n) => n.text.trim()));
  for (const entry of task.journal || []) {
    const msg = typeof entry?.message === "string" ? entry.message.trim() : "";
    if (!msg) continue;
    if (plannerProseTexts.has(msg)) continue;
    if (isPromotedJournalEntry(entry)) continue;
    const cleaned = sanitizePlainLanguageReason(msg, milestoneTitles);
    if (!cleaned || seenNarrationTexts.has(cleaned)) continue;
    seenNarrationTexts.add(cleaned);
    roundNarrations.push({ round: resolveJournalRound(entry), text: cleaned });
  }

  // 3. Traces: milestone writes + live builder activity + message/live traces
  const derivedTraces: TimelineTraceInput[] = [];
  rawMilestones.forEach((m, idx) => {
    derivedTraces.push(...buildMilestoneWriteTraces(m, idx + 1));
  });

  if (isRunning) {
    const liveHbTrace = buildLiveBuilderTrace(effectiveHb, activeRound);
    if (liveHbTrace) {
      derivedTraces.push(liveHbTrace);
    }
  }

  const baseTraces = mergeLiveAndSettledTraces(input.messageTraces, derivedTraces);
  const traces = mergeLiveAndSettledTraces(baseTraces, isRunning ? input.liveTraces : undefined);

  // 4. Stint card metrics (strictly derived from recorded data; never fabricated)
  let totalTestsPassed = task.testSummary?.passed ?? 0;
  let totalTestsFailed = task.testSummary?.failed ?? 0;
  let hasRecordedTests = Boolean(task.testSummary);
  let totalCompletionTokens = 0;
  let totalBuilderIterations = 0;

  for (const m of rawMilestones) {
    if (
      !task.testSummary &&
      (typeof m.testsPassed === "number" || typeof m.testsFailed === "number")
    ) {
      totalTestsPassed += m.testsPassed ?? 0;
      totalTestsFailed += m.testsFailed ?? 0;
      hasRecordedTests = true;
    }
    if (
      typeof m.tokenThroughput?.completionTokens === "number" &&
      Number.isFinite(m.tokenThroughput.completionTokens) &&
      m.tokenThroughput.completionTokens > 0
    ) {
      totalCompletionTokens += m.tokenThroughput.completionTokens;
    }
    if (typeof m.builderIterations === "number" && m.builderIterations > 0) {
      totalBuilderIterations += m.builderIterations;
    }
  }

  const durationMs =
    typeof input.messageDurationMs === "number" && input.messageDurationMs > 0
      ? input.messageDurationMs
      : elapsedSeconds > 0
        ? elapsedSeconds * 1000
        : undefined;

  const outputTokens =
    typeof input.messageOutputTokens === "number" && input.messageOutputTokens > 0
      ? input.messageOutputTokens
      : typeof task.tokenEconomics?.outputTokens === "number" &&
          task.tokenEconomics.outputTokens > 0
        ? task.tokenEconomics.outputTokens
        : totalCompletionTokens > 0
          ? totalCompletionTokens
          : undefined;

  const effectiveRoundPromptTokens =
    Array.isArray(input.messageRoundPromptTokens) && input.messageRoundPromptTokens.length > 0
      ? input.messageRoundPromptTokens
      : Array.isArray(task.roundPromptTokens) && task.roundPromptTokens.length > 0
        ? task.roundPromptTokens
        : undefined;

  const effectiveRounds = effectiveRoundPromptTokens
    ? undefined
    : typeof task.tokenEconomics?.rounds === "number" && task.tokenEconomics.rounds > 0
      ? task.tokenEconomics.rounds
      : totalBuilderIterations > 0
        ? totalBuilderIterations
        : undefined;

  const stintInput: StintRecordInput = {
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(effectiveRoundPromptTokens ? { roundPromptTokens: effectiveRoundPromptTokens } : {}),
    ...(input.messageRoundGenerationMs
      ? { roundGenerationMs: input.messageRoundGenerationMs }
      : {}),
    ...(effectiveRounds !== undefined ? { rounds: effectiveRounds } : {}),
    ...(hasRecordedTests
      ? { testSummary: { passed: totalTestsPassed, failed: totalTestsFailed } }
      : {}),
    traces,
    ...(task.prUrl ? { prUrl: task.prUrl } : {}),
  };

  return {
    statusInfo,
    isRunning,
    elapsedSeconds,
    ...(planProse ? { planProse } : {}),
    traces,
    thinkingSegments,
    roundNarrations,
    streamEvents,
    milestones,
    stintInput,
    deliverableFile: statusInfo.isCompleted ? resolveDeliverableFile(task) : undefined,
    activeActivityLabel,
  };
}
