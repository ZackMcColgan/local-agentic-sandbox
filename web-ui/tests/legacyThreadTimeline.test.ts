import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatMessageItem } from "../components/chat/messageRender";
import { resolveTurnTimelinePresentation } from "../lib/activityTimeline";
import type { ChatMessage } from "../components/ChatStream";

function noop() {}

function makeProps(message: ChatMessage) {
  return {
    message,
    idx: 1,
    copiedMessageId: null,
    lastLinkedTaskMsgIndex: -1,
    lastAssistantIndex: 1,
    activeTask: null,
    liveTraces: [],
    liveTurnTraces: [],
    isLoading: false,
    isStoppingTask: false,
    activeAssistantMsgId: null,
    completedTurnMsgId: null,
    streamStatus: null,
    turnStartedAtMs: null,
    lastActivityAtMs: 0,
    expandedTraces: {},
    expandedProofs: {},
    hasResolvedDetachedTurn: false,
    activeModel: "qwen4-35b-a3b-ud-iq3_xxs",
    onPreviewImage: noop,
    onCopyToClipboard: noop,
    onRetry: noop,
    onToggleProof: noop,
    onToggleTraces: noop,
    onRunControlAction: noop,
  };
}

describe("Legacy stored threads render in the current ActivityTimeline presentation", () => {
  it("projects a legacy thought-only stored message (no thinkingSegments, no traces) into ActivityTimeline without mutating it", () => {
    const legacyMessage: ChatMessage = Object.freeze({
      id: "assistant-legacy-1",
      role: "assistant" as const,
      content: "Here is the requested weather summary.",
      status: "completed" as const,
      thought: "Fetching current conditions and formatting the summary.",
      thinkingDurationMs: 9000,
      timestamp: "2026-11-18T11:01:13.679Z",
    });

    const resolved = resolveTurnTimelinePresentation({
      thought: legacyMessage.thought,
      thinkingSegments: legacyMessage.thinkingSegments,
      roundNarrations: legacyMessage.roundNarrations,
      roundGenerationMs: legacyMessage.roundGenerationMs,
      thinkingDurationMs: legacyMessage.thinkingDurationMs,
      traces: legacyMessage.traces ?? [],
      isStreaming: false,
    });

    assert.equal(resolved.useTimeline, true);
    assert.equal(resolved.showStreamingThinkingPlaceholder, false);
    assert.deepEqual(resolved.thinkingSegments, [
      { round: 1, text: "Fetching current conditions and formatting the summary." },
    ]);
    assert.deepEqual(resolved.roundGenerationMs, [9000]);
    assert.equal(legacyMessage.thinkingSegments, undefined, "stored record must not be mutated");
    assert.equal(legacyMessage.roundGenerationMs, undefined, "stored record must not be mutated");

    const html = renderToStaticMarkup(
      React.createElement(ChatMessageItem, makeProps(legacyMessage))
    );
    const timelineIdx = html.indexOf('data-testid="activity-timeline"');
    const panelIdx = html.indexOf('data-testid="thinking-panel"');
    const summaryIdx = html.indexOf('data-testid="assistant-summary-content"');

    assert.ok(timelineIdx >= 0, "legacy stored turn must render inside ActivityTimeline");
    assert.ok(panelIdx > timelineIdx, "thinking row must render inline inside ActivityTimeline");
    assert.ok(summaryIdx > timelineIdx, "ActivityTimeline must precede assistant summary content");
    assert.ok(html.includes("Thought for 9s"));
  });

  it("projects a legacy stored message with traces and flat thought into a single ActivityTimeline rail", () => {
    const legacyWithTraces: ChatMessage = Object.freeze({
      id: "assistant-legacy-2",
      role: "assistant" as const,
      content: "Verified the workspace files.",
      status: "completed" as const,
      thought: "Inspecting repository configuration first.",
      thinkingDurationMs: 4200,
      traces: Object.freeze([
        Object.freeze({
          tool: "workspace_read_file",
          args: { path: "web-ui/package.json" },
          durationMs: 25,
          status: "success" as const,
        }),
      ]) as unknown as ChatMessage["traces"],
    });

    const html = renderToStaticMarkup(
      React.createElement(ChatMessageItem, makeProps(legacyWithTraces))
    );
    const timelineMatches = html.match(/data-testid="activity-timeline"/g) || [];
    const panelMatches = html.match(/data-testid="thinking-panel"/g) || [];
    assert.equal(timelineMatches.length, 1, "must render exactly one ActivityTimeline");
    assert.equal(panelMatches.length, 1, "must not duplicate thinking panel outside timeline");
    assert.ok(
      html.indexOf('data-testid="thinking-panel"') >
        html.indexOf('data-testid="activity-timeline"'),
      "thinking panel must sit inside ActivityTimeline, not detached above it"
    );
    assert.ok(html.includes("Read package.json"));
  });

  it("does not fabricate thinking duration from wall-clock durationMs on legacy messages without thinkingDurationMs", () => {
    const legacyNoTiming: ChatMessage = Object.freeze({
      id: "assistant-legacy-3",
      role: "assistant" as const,
      content: "Done.",
      status: "completed" as const,
      thought: "Quick check without recorded generation timing.",
      durationMs: 45000,
    });

    const resolved = resolveTurnTimelinePresentation({
      thought: legacyNoTiming.thought,
      thinkingDurationMs: legacyNoTiming.thinkingDurationMs,
      roundGenerationMs: legacyNoTiming.roundGenerationMs,
      traces: [],
      isStreaming: false,
    });

    assert.equal(resolved.useTimeline, true);
    assert.equal(resolved.roundGenerationMs, undefined);

    const html = renderToStaticMarkup(
      React.createElement(ChatMessageItem, makeProps(legacyNoTiming))
    );
    assert.ok(html.includes('data-testid="activity-timeline"'));
    assert.ok(!html.includes("Thought for "), "must not fabricate duration from durationMs");
  });
});
