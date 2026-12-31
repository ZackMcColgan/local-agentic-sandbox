import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { GlobalWindow } from "happy-dom";
import { ChatMessageItem } from "../components/chat/messageRender";
import { HostApprovalsPanel } from "../components/chat/approvals";
import { StreamingMarkdownLeaf } from "../components/chat/StreamingMarkdownLeaf";
import {
  resolveExclusiveStatusTone,
  EXCLUSIVE_STATUS_BADGE_CLASSES,
  EXCLUSIVE_STATUS_DOT_CLASSES,
} from "../lib/chatStatus";
import type { ChatMessage, UiHostApproval } from "../components/ChatStream";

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

describe("PR3: Exclusive status tones", () => {
  it("resolves exactly one exclusive tone by safety-first precedence", () => {
    assert.equal(
      resolveExclusiveStatusTone({
        hardBlocked: true,
        isPendingApproval: true,
        isStreaming: true,
      }),
      "coral"
    );
    assert.equal(resolveExclusiveStatusTone({ isError: true, isApproved: true }), "coral");
    assert.equal(resolveExclusiveStatusTone({ isPendingApproval: true, isRunning: true }), "amber");
    assert.equal(resolveExclusiveStatusTone({ isDisconnected: true, isStreaming: true }), "amber");
    assert.equal(resolveExclusiveStatusTone({ isStreaming: true }), "emerald");
    assert.equal(resolveExclusiveStatusTone({ isApproved: true }), "emerald");
    assert.equal(resolveExclusiveStatusTone({}), "neutral");

    // Verify each tone maps to distinct, non-overlapping classes
    const tones = ["emerald", "amber", "coral", "neutral"] as const;
    for (const tone of tones) {
      assert.ok(EXCLUSIVE_STATUS_BADGE_CLASSES[tone].length > 0);
      assert.ok(EXCLUSIVE_STATUS_DOT_CLASSES[tone].length > 0);
    }
    assert.ok(!EXCLUSIVE_STATUS_BADGE_CLASSES.amber.includes("emerald"));
    assert.ok(!EXCLUSIVE_STATUS_BADGE_CLASSES.amber.includes("red"));
    assert.ok(!EXCLUSIVE_STATUS_BADGE_CLASSES.coral.includes("amber"));
    assert.ok(!EXCLUSIVE_STATUS_BADGE_CLASSES.coral.includes("emerald"));
  });
});

describe("PR3: 3-slot assistant turn + #101f17 user bubble", () => {
  it("renders assistant turn with collapsed trace row, rich body, and quiet footer (stats + copy + time)", () => {
    const traces = Array.from({ length: 4 }, (_, i) => ({
      tool: "host_run_powershell",
      args: { command: `cmd-${i + 1}` },
      result: { ok: true },
      durationMs: 150,
      timestamp: "2026-12-31T12:00:00.000Z",
    }));
    const msg: ChatMessage = {
      id: "a-pr3-1",
      role: "assistant",
      content:
        "Summary with [link](https://example.com) and `code`.\n\n| A | B |\n| - | - |\n| 1 | 2 |",
      durationMs: 12_000,
      outputTokens: 600,
      roundPromptTokens: [2000],
      roundGenerationMs: [3000],
      traces,
      timestamp: "2026-12-31T12:00:12.000Z",
    };
    const html = renderToStaticMarkup(React.createElement(ChatMessageItem, baseProps(msg)));

    // Slot 1: collapsed trace row
    assert.ok(html.includes('data-testid="turn-summary-toggle"'));
    // Slot 2: rich body (table with sticky header + safe link)
    assert.ok(html.includes('data-testid="assistant-summary-content"'));
    assert.ok(html.includes('data-testid="markdown-table-wrapper"'));
    assert.ok(html.includes('rel="noopener noreferrer"'));
    // Slot 3: quiet footer with copy + stats + timestamp
    assert.ok(html.includes('data-testid="assistant-footer"'));
    assert.ok(html.includes('data-testid="copy-response-btn"'));
    assert.ok(html.includes('data-testid="assistant-footer-stats"'));
    assert.ok(html.includes("12s"));
    assert.ok(html.includes("600 tok"));
    assert.ok(html.includes('data-testid="assistant-footer-time"'));
  });

  it("renders user bubble with #101f17 dark background and accessible copy button", () => {
    const msg: ChatMessage = {
      id: "u-pr3-1",
      role: "user",
      content: "Hello sandbox",
      timestamp: "2026-12-31T12:00:00.000Z",
    };
    const html = renderToStaticMarkup(React.createElement(ChatMessageItem, baseProps(msg)));
    assert.ok(html.includes('data-testid="user-message-bubble"'));
    assert.ok(html.includes("dark:bg-[#101f17]"));
    assert.ok(html.includes('data-testid="copy-user-message-btn"'));
  });

  it("supports long-press-to-copy on user bubble and cancels on scroll move", async () => {
    const win = new GlobalWindow();
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    globalThis.window = win as unknown as Window & typeof globalThis;
    globalThis.document = win.document as unknown as Document;
    const container = win.document.createElement("div") as unknown as HTMLDivElement;
    win.document.body.appendChild(
      container as unknown as Parameters<typeof win.document.body.appendChild>[0]
    );
    const root = createRoot(container);

    const copied: Array<{ text: string; id: string }> = [];
    const msg: ChatMessage = {
      id: "u-lp-1",
      role: "user",
      content: "Long press me to copy",
      timestamp: "2026-12-31T12:00:00.000Z",
    };

    try {
      await act(async () => {
        root.render(
          React.createElement(ChatMessageItem, {
            ...baseProps(msg),
            onCopyToClipboard: (text, id) => copied.push({ text, id }),
          })
        );
      });

      const bubble = container.querySelector(
        '[data-testid="user-message-bubble"]'
      ) as HTMLElement | null;
      assert.ok(bubble, "User message bubble must exist");

      const propsKey = Object.keys(bubble!).find((k) => k.startsWith("__reactProps"));
      assert.ok(propsKey);
      const handlers = (
        bubble as unknown as Record<
          string,
          {
            onPointerDown?: (e: {
              pointerType: string;
              button: number;
              clientX: number;
              clientY: number;
            }) => void;
            onPointerMove?: (e: { clientX: number; clientY: number }) => void;
            onPointerUp?: () => void;
          }
        >
      )[propsKey!];

      // 1) Move > 10px cancels long press
      await act(async () => {
        handlers.onPointerDown?.({ pointerType: "touch", button: 0, clientX: 100, clientY: 100 });
        handlers.onPointerMove?.({ clientX: 100, clientY: 125 });
        await new Promise((r) => setTimeout(r, 500));
      });
      assert.equal(copied.length, 0, "Scroll movement must cancel long-press copy");

      // 2) Hold still >= 450ms triggers copy
      await act(async () => {
        handlers.onPointerDown?.({ pointerType: "touch", button: 0, clientX: 100, clientY: 100 });
        await new Promise((r) => setTimeout(r, 520));
      });
      assert.equal(copied.length, 1, "Long-press hold must copy user prompt");
      assert.equal(copied[0].text, "Long press me to copy");
      assert.equal(copied[0].id, "u-lp-1");
      handlers.onPointerUp?.();
    } finally {
      act(() => {
        root.unmount();
      });
      const g = globalThis as unknown as Partial<Record<"window" | "document", unknown>>;
      delete g.window;
      delete g.document;
    }
  });
});

describe("PR3: rAF StreamingMarkdownLeaf", () => {
  it("coalesces rapid streaming token bursts into one requestAnimationFrame flush and flushes immediately on done", async () => {
    const win = new GlobalWindow();
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    const rafQueue: Array<() => void> = [];
    let rafId = 1;
    (win as unknown as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
      rafQueue.push(cb);
      return rafId++;
    };
    (win as unknown as Record<string, unknown>).cancelAnimationFrame = () => {};
    globalThis.window = win as unknown as Window & typeof globalThis;
    globalThis.document = win.document as unknown as Document;

    const container = win.document.createElement("div") as unknown as HTMLDivElement;
    win.document.body.appendChild(
      container as unknown as Parameters<typeof win.document.body.appendChild>[0]
    );
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          React.createElement(StreamingMarkdownLeaf, { content: "A", isStreaming: true })
        );
      });
      // Drain the initial mount rAF so the next burst starts from an idle frame state
      await act(async () => {
        while (rafQueue.length > 0) rafQueue.shift()?.();
      });
      assert.ok(container.textContent?.includes("A"));

      // Burst of 3 updates before the frame fires -> only 1 pending rAF scheduled
      const beforeCount = rafQueue.length;
      await act(async () => {
        root.render(
          React.createElement(StreamingMarkdownLeaf, { content: "AB", isStreaming: true })
        );
        root.render(
          React.createElement(StreamingMarkdownLeaf, { content: "ABC", isStreaming: true })
        );
        root.render(
          React.createElement(StreamingMarkdownLeaf, { content: "ABCD", isStreaming: true })
        );
      });
      assert.equal(
        rafQueue.length - beforeCount,
        1,
        "Multiple rapid token updates must coalesce into a single rAF callback"
      );

      // Flush the animation frame -> shows latest coalesced content
      await act(async () => {
        const fn = rafQueue.pop();
        fn?.();
      });
      assert.ok(container.textContent?.includes("ABCD"));

      // When streaming ends, content updates synchronously without waiting for rAF
      await act(async () => {
        root.render(
          React.createElement(StreamingMarkdownLeaf, { content: "FINAL", isStreaming: false })
        );
      });
      assert.ok(container.textContent?.includes("FINAL"));
      assert.equal(container.querySelector('[data-testid="stream-cursor"]'), null);
    } finally {
      act(() => {
        root.unmount();
      });
      const g = globalThis as unknown as Partial<Record<"window" | "document", unknown>>;
      delete g.window;
      delete g.document;
    }
  });
});

describe("PR3: ApprovalCard amber + timer paused free; hard-block coral + no approve", () => {
  it("renders pending approval card in exclusive amber with Approve once / Not now and calm paused timer", () => {
    const approvals: UiHostApproval[] = [
      {
        id: "app-amber-1",
        tool: "host_exec",
        args: { command: "Restart-Service DemoService" },
        riskReason: "Restarts a local service.",
        status: "pending",
        timerPaused: true,
        expiresAt: Date.now() + 10_000, // Even if <= 60s, must never turn red/coral!
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(HostApprovalsPanel, { approvals, onDecision: () => {} })
    );
    assert.ok(html.includes('data-testid="host-approval-card"'));
    assert.ok(html.includes('data-status-tone="amber"'));
    assert.ok(html.includes("Paused for approval"));
    assert.ok(html.includes("Approve once"));
    assert.ok(html.includes("Timer paused"));
    assert.ok(!html.includes("bg-emerald-"), "Amber approval card must not stack emerald");
    assert.ok(!html.includes("text-rose-"), "Amber approval timer must not stack coral/rose");
    assert.ok(!html.includes("#f87171"), "Amber approval card must not stack coral hex");
  });

  it("renders hard-block card in exclusive coral with zero Approve button", () => {
    const approvals: UiHostApproval[] = [
      {
        id: "hb-1",
        tool: "browser_act",
        args: { url: "https://bank.example/login" },
        riskReason: "Credential field blocked by policy.",
        hardBlocked: true,
        blockCode: "CREDENTIAL_FIELD_BLOCKED",
        status: "blocked",
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(HostApprovalsPanel, {
        approvals,
        onDecision: () => {},
        onDismiss: () => {},
      })
    );
    assert.ok(html.includes('data-testid="host-hard-block-card"'));
    assert.ok(html.includes('data-status-tone="coral"'));
    assert.ok(html.includes("Hard-blocked"));
    assert.ok(html.includes("CREDENTIAL_FIELD_BLOCKED"));
    assert.ok(html.includes('data-testid="host-dismiss-btn"'));
    assert.ok(
      !html.includes('data-testid="host-approve-btn"'),
      "Hard-block must NEVER show Approve"
    );
    assert.ok(
      !html.includes('data-testid="host-allow-domain-btn"'),
      "Hard-block must NEVER show Allow domain"
    );
    assert.ok(!html.includes("amber-"), "Hard-block card must not stack amber");
    assert.ok(!html.includes("emerald-"), "Hard-block card must not stack emerald");
  });
});
