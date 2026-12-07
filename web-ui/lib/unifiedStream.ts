/**
 * Single pure unification layer for rendering every thread — chat or task,
 * live or stored, launched from UI, API, board drain, or resumed — through
 * the exact same conversational stream component tree.
 */

import type { TaskManifest } from "./subagents/types";
import type { BuilderActivityHeartbeat } from "./subagents/builderActivity";
import type { TurnFileDiff } from "./chatDiffs";
import {
  mergeLiveAndSettledTraces,
  resolveTurnTimelinePresentation,
  type RoundNarrationSegment,
  type ThinkingSegment,
  type TimelineTraceInput,
} from "./activityTimeline";
import {
  isTaskThreadPlaceholderContent,
  projectTaskToTimeline,
  type TimelineMilestoneItem,
} from "./taskTimelineProjection";
import type { StreamEventItem } from "./streamEvents";
import type { StintRecordInput } from "./stintDerivation";
import type { RunCardStatusInfo } from "../components/LiveRunBlock";

export interface StreamMessageInput {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  thought?: string;
  traces?: TimelineTraceInput[];
  diffs?: TurnFileDiff[];
  durationMs?: number;
  thinkingDurationMs?: number;
  outputTokens?: number;
  roundPromptTokens?: number[];
  roundGenerationMs?: number[];
  thinkingSegments?: ThinkingSegment[];
  roundNarrations?: RoundNarrationSegment[];
  taskId?: string;
  status?: "completed" | "incomplete" | "error" | "streaming";
  timestamp?: string;
}

export interface NormalizedStreamMessages<T extends StreamMessageInput> {
  messages: T[];
  hostTaskMessageIndex: number;
}

/**
 * Normalizes a thread's message list with an optional active/stored TaskManifest so
 * every thread renders through the exact same message stream pipeline:
 * - Guarantees the user's goal/prompt appears as the opening message when absent.
 * - Attaches an unlinked task (e.g. API-launched or stored record with no assistant
 *   row yet) as a regular assistant turn in the same array instead of a forked JSX tree.
 */
export function normalizeMessagesForUnifiedStream<T extends StreamMessageInput>(
  messages: T[],
  activeTask?: TaskManifest | null
): NormalizedStreamMessages<T> {
  if (!activeTask) {
    return { messages, hostTaskMessageIndex: -1 };
  }

  const out: T[] = [...messages];

  const hasUserMessage = out.some((m) => m.role === "user" && m.content.trim().length > 0);
  if (!hasUserMessage && activeTask.goal && activeTask.goal.trim().length > 0) {
    out.unshift({
      id: `task-goal-${activeTask.taskId}`,
      role: "user",
      content: activeTask.goal.trim(),
      timestamp: activeTask.startedAt,
    } as T);
  }

  let hostIdx = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (m.role === "assistant" && m.taskId && m.taskId === activeTask.taskId) {
      hostIdx = i;
      break;
    }
  }
  if (hostIdx === -1) {
    for (let i = out.length - 1; i >= 0; i--) {
      const m = out[i];
      if (m.role === "assistant" && m.taskId) {
        hostIdx = i;
        break;
      }
    }
  }

  if (hostIdx === -1) {
    hostIdx = out.length;
    out.push({
      id: `task-stream-${activeTask.taskId}`,
      role: "assistant",
      content: "",
      taskId: activeTask.taskId,
      timestamp: activeTask.startedAt,
    } as T);
  }

  return { messages: out, hostTaskMessageIndex: hostIdx };
}

export function formatTaskStatusLabel(statusInfo: RunCardStatusInfo): string | undefined {
  if (statusInfo.isPlanning) return "Planning";
  if (statusInfo.isRunning) return "Running";
  if (statusInfo.isCompleted) return "Completed";
  if (statusInfo.isBlocked) return "Blocked";
  if (statusInfo.isParked) return "Parked";
  if (statusInfo.isPaused) return "Paused";
  if (statusInfo.isCrashed) return "Crashed";
  if (statusInfo.isFailed) return "Failed";
  if (statusInfo.isStopped) return "Stopped";
  return undefined;
}

export interface UnifiedTurnStreamInput {
  message: StreamMessageInput;
  attachedTask?: TaskManifest | null;
  builderActivity?: BuilderActivityHeartbeat | null;
  liveTraces?: TimelineTraceInput[];
  liveTurnTraces?: TimelineTraceInput[];
  isStreamingThis: boolean;
  isLoading: boolean;
  activeAssistantMsgId: string | null;
}

export interface UnifiedTurnStreamModel {
  isStreaming: boolean;
  hasSummaryContent: boolean;
  traces: TimelineTraceInput[];
  thinkingSegments?: ThinkingSegment[];
  roundNarrations?: RoundNarrationSegment[];
  roundGenerationMs?: number[];
  streamEvents: StreamEventItem[];
  planProse?: string;
  milestones?: TimelineMilestoneItem[];
  taskStatusLabel?: string;
  showStream: boolean;
  showThinkingPlaceholder: boolean;
  stintInput: StintRecordInput | null;
}

/**
 * Resolves any assistant turn — chat or task — into a single unified stream
 * presentation model so the renderer has zero task-vs-chat surface branching.
 */
export function buildUnifiedTurnStreamModel(input: UnifiedTurnStreamInput): UnifiedTurnStreamModel {
  const { message: m, attachedTask, isStreamingThis, isLoading, activeAssistantMsgId } = input;
  const turnTraces = mergeLiveAndSettledTraces(
    m.traces,
    isStreamingThis ? input.liveTurnTraces : undefined
  );

  if (attachedTask) {
    const projection = projectTaskToTimeline({
      task: attachedTask,
      builderActivity: input.builderActivity,
      liveTraces: input.liveTraces,
      messageTraces: turnTraces,
      messageThought: m.thought,
      messageThinkingSegments: m.thinkingSegments,
      messageRoundNarrations: m.roundNarrations,
      messageDurationMs: m.durationMs,
      messageOutputTokens: m.outputTokens,
      messageRoundPromptTokens: m.roundPromptTokens,
      messageRoundGenerationMs: m.roundGenerationMs,
    });

    const hasSummaryContent = Boolean(m.content && !isTaskThreadPlaceholderContent(m.content));
    const hasStreamItems = Boolean(
      projection.traces.length > 0 ||
      projection.thinkingSegments.length > 0 ||
      projection.roundNarrations.length > 0 ||
      projection.streamEvents.length > 0 ||
      projection.milestones.length > 0 ||
      projection.planProse
    );
    const showThinkingPlaceholder = Boolean(
      projection.isRunning &&
      projection.thinkingSegments.length === 0 &&
      projection.traces.length === 0 &&
      projection.streamEvents.length === 0
    );

    return {
      isStreaming: projection.isRunning,
      hasSummaryContent,
      traces: projection.traces,
      thinkingSegments: projection.thinkingSegments,
      roundNarrations: projection.roundNarrations,
      roundGenerationMs: m.roundGenerationMs,
      streamEvents: projection.streamEvents,
      planProse: projection.planProse,
      milestones: projection.milestones,
      taskStatusLabel: formatTaskStatusLabel(projection.statusInfo),
      showStream: hasStreamItems,
      showThinkingPlaceholder,
      stintInput: projection.isRunning ? null : projection.stintInput,
    };
  }

  const presentation = resolveTurnTimelinePresentation({
    thought: m.thought,
    thinkingSegments: m.thinkingSegments,
    roundNarrations: m.roundNarrations,
    roundGenerationMs: m.roundGenerationMs,
    thinkingDurationMs: m.thinkingDurationMs,
    traces: turnTraces,
    isStreaming: isStreamingThis,
  });

  const hasSummaryContent = Boolean(m.content && m.content.trim().length > 0);
  const isWelcome = m.id === "initial-welcome" || m.id === "welcome";
  const isSettled = !isWelcome && !isStreamingThis && !(isLoading && m.id === activeAssistantMsgId);

  return {
    isStreaming: isStreamingThis,
    hasSummaryContent,
    traces: turnTraces,
    thinkingSegments: presentation.thinkingSegments,
    roundNarrations: m.roundNarrations,
    roundGenerationMs: presentation.roundGenerationMs,
    streamEvents: [],
    showStream: presentation.useTimeline,
    showThinkingPlaceholder: presentation.showStreamingThinkingPlaceholder,
    stintInput: isSettled
      ? {
          durationMs: m.durationMs,
          outputTokens: m.outputTokens,
          roundPromptTokens: m.roundPromptTokens,
          roundGenerationMs: m.roundGenerationMs,
          traces: m.traces,
        }
      : null,
  };
}
