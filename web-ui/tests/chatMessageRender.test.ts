import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UserMessageContent, ChatMessageItem } from "../components/chat/messageRender";
import type { ChatMessage } from "../components/ChatStream";

function noop() {}

function baseProps(message: ChatMessage) {
  return {
    message,
    idx: 0,
    copiedMessageId: null,
    lastLinkedTaskMsgIndex: -1,
    lastAssistantIndex: 0,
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
    activeModel: "test-model",
    onPreviewImage: noop,
    onCopyToClipboard: noop,
    onRetry: noop,
    onToggleProof: noop,
    onToggleTraces: noop,
    onRunControlAction: noop,
  };
}

describe("chat/messageRender presentational components", () => {
  it("UserMessageContent renders short prompt without collapse toggle", () => {
    const html = renderToStaticMarkup(
      React.createElement(UserMessageContent, { content: "Short prompt" })
    );
    assert.ok(html.includes("Short prompt"));
    assert.ok(!html.includes("brief-collapse-toggle"));
  });

  it("UserMessageContent fenced code blocks carry a copy button and language label", () => {
    const html = renderToStaticMarkup(
      React.createElement(UserMessageContent, {
        content: "Fix this:\n```ts\nconst answer = 42;\nconsole.log(answer);\n```\nThanks",
      })
    );
    assert.ok(html.includes('data-testid="user-code-block"'));
    assert.ok(html.includes('data-testid="user-code-copy-btn"'));
    assert.ok(html.includes('aria-label="Copy ts code"'));
    assert.ok(html.includes("ts"), "language label is shown");
    assert.ok(
      !html.includes('data-testid="code-block"'),
      "user bubble stays compact, no full CodeBlock card"
    );
    assert.ok(!/<pre[^>]*>\s*<div/.test(html), "no CodeBlock div nested inside <pre>");
  });

  it("UserMessageContent untagged multiline blocks also get the copy button", () => {
    const html = renderToStaticMarkup(
      React.createElement(UserMessageContent, { content: "Output:\n```\nplain line\n```\n" })
    );
    assert.ok(html.includes('data-testid="user-code-copy-btn"'));
    assert.ok(html.includes('aria-label="Copy code"'));
  });

  it("UserMessageContent collapses long prompts behind Show full brief toggle", () => {
    const longText = "a".repeat(400);
    const html = renderToStaticMarkup(
      React.createElement(UserMessageContent, { content: longText })
    );
    assert.ok(html.includes('data-testid="brief-collapse-toggle"'));
    assert.ok(html.includes("Show full brief"));
  });

  it("ChatMessageItem renders user bubble with copy button", () => {
    const msg: ChatMessage = { id: "u1", role: "user", content: "Hello world" };
    const html = renderToStaticMarkup(React.createElement(ChatMessageItem, baseProps(msg)));
    assert.ok(html.includes("Hello world"));
    assert.ok(html.includes('data-testid="copy-user-message-btn"'));
  });

  it("ChatMessageItem renders assistant bubble with copy response button and stopped pill", () => {
    const msg: ChatMessage = {
      id: "a1",
      role: "assistant",
      content: "Done.",
      isStopped: true,
    };
    const html = renderToStaticMarkup(React.createElement(ChatMessageItem, baseProps(msg)));
    assert.ok(html.includes("Done."));
    assert.ok(html.includes('data-testid="copy-response-btn"'));
    assert.ok(html.includes("• Stopped"));
  });

  it("ChatMessageItem collapses 11 traces into one quiet summary line while keeping failed actions visible with reason", () => {
    const traces = Array.from({ length: 11 }, (_, i) => ({
      tool: "host_run_powershell",
      args: { command: `step-${i + 1}` },
      result: i === 2 ? { ok: false, error: "Exit code 1: encoder busy" } : { ok: true },
      isError: i === 2,
      durationMs: 120,
      timestamp: new Date().toISOString(),
    }));
    const msg: ChatMessage = {
      id: "a-hybrid-1",
      role: "assistant",
      content: "Plex is running and claimed.",
      durationMs: 42_000,
      outputTokens: 1204,
      roundPromptTokens: [4000],
      roundGenerationMs: [5800],
      traces,
    };
    const html = renderToStaticMarkup(React.createElement(ChatMessageItem, baseProps(msg)));
    assert.ok(html.includes('data-testid="turn-summary-toggle"'));
    assert.ok(html.includes("11 actions · 1 failed"));
    assert.ok(html.includes("1 round"));
    assert.ok(html.includes("42s"));
    assert.ok(html.includes("1.2k tok"));
    assert.ok(!html.includes('data-testid="activity-timeline"'));
    assert.ok(!html.includes('data-testid="stint-card"'));
    assert.ok(html.includes('data-testid="turn-failed-actions"'));
    assert.ok(html.includes("Exit code 1: encoder busy"));
    assert.ok(html.includes("Plex is running and claimed."));
  });
});
