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
  TimelineTraceInput,
} from "./activityTimeline";
import { mergeLiveAndSettledTraces } from "./activityTimeline";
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
  status: Milestone["status"] | "active";
  isActive: boolean;
  builderIterations: number;
  criticVerdict?: "PASS" | "FAIL";
  criticScore?: number;
  criticCritique?: string;
  bankedCommitCount: number;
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
  traces: TimelineTraceInput[];
  thinkingSegments: ThinkingSegment[];
  roundNarrations: RoundNarrationSegment[];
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

    return {
      id: m.id || `m-${idx + 1}`,
      index: idx,
      title: m.title,
      status: isMilestoneActive && m.status === "pending" ? "in_progress" : m.status,
      isActive: isMilestoneActive,
      builderIterations: m.builderIterations ?? 0,
      ...(m.criticVerdict ? { criticVerdict: m.criticVerdict } : {}),
      ...(m.criticScore !== undefined && m.criticScore !== null
        ? { criticScore: m.criticScore }
        : {}),
      ...(m.criticCritique ? { criticCritique: m.criticCritique } : {}),
      bankedCommitCount: Array.isArray(m.bankedCommits) ? m.bankedCommits.length : 0,
      modifiedFilesCount: Array.isArray(m.modifiedFiles) ? m.modifiedFiles.length : 0,
      ...(m.lastError ? { lastError: m.lastError } : {}),
      ...(activityNote ? { activityNote } : {}),
    };
  });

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

  // 2. Round narrations from non-thinking journal entries (planner / critic / supervisor milestones)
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
    if (/^Analyzing:/i.test(msg)) continue;
    if (/^Builder reasoning:/i.test(msg)) continue;
    if (seenNarrationTexts.has(msg)) continue;
    seenNarrationTexts.add(msg);
    const round = entry.role === "planner" ? 1 : activeRound;
    roundNarrations.push({ round, text: msg });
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
      : totalCompletionTokens > 0
        ? totalCompletionTokens
        : undefined;

  const stintInput: StintRecordInput = {
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(input.messageRoundPromptTokens
      ? { roundPromptTokens: input.messageRoundPromptTokens }
      : {}),
    ...(input.messageRoundGenerationMs
      ? { roundGenerationMs: input.messageRoundGenerationMs }
      : {}),
    ...(totalBuilderIterations > 0 && !input.messageRoundPromptTokens
      ? { rounds: totalBuilderIterations }
      : {}),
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
    traces,
    thinkingSegments,
    roundNarrations,
    milestones,
    stintInput,
    deliverableFile: statusInfo.isCompleted ? resolveDeliverableFile(task) : undefined,
    activeActivityLabel,
  };
}
