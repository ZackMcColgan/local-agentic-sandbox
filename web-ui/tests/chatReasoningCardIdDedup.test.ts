import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { GlobalWindow } from "happy-dom";
import { ChatStream, type ChatMessage } from "../components/ChatStream";

/**
 * REASONING cards render one ThinkingPreviewBlock per message row, and rows are
 * keyed by `m.id`. A replayed/duplicated row id must not produce a second card.
 */
describe("ChatStream REASONING card dedupe by id", () => {
  let win: GlobalWindow;
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    win = new GlobalWindow({ url: "http://localhost:3000" });
    globalThis.window = win as unknown as Window & typeof globalThis;
    globalThis.document = win.document as unknown as Document;
    globalThis.localStorage = win.localStorage as unknown as Storage;

    const div = win.document.createElement("div");
    win.document.body.appendChild(div);
    container = div as unknown as HTMLDivElement;
  });

  afterEach(() => {
    if (root) {
      try {
        root.unmount();
      } catch {}
      root = null;
    }
    if (container && container.parentNode) {
      container.parentNode.removeChild(container);
    }
  });

  const render = async (messages: ChatMessage[]) => {
    root = createRoot(container);
    await act(async () => {
      root!.render(
        React.createElement(ChatStream, {
          onTracesUpdate: () => {},
          activeModel: "swift-15-27b-mtp",
          reasoningEffort: "medium",
          threadId: "test-thread-1",
          messages,
        })
      );
    });
  };

  it("collapses repeated message ids to one REASONING card", async () => {
    const row: ChatMessage = {
      id: "assistant-1",
      role: "assistant",
      content: "Checking the existing export utilities before writing the CSV helper.",
      thought: "Planning the CSV helper export path.",
      status: "completed",
    };

    await render([row, { ...row }]);

    const panels = container.querySelectorAll('[data-testid="thinking-panel"]');
    assert.equal(panels.length, 1, `Expected exactly 1 REASONING card, found ${panels.length}`);
  });

  it("keeps distinct message ids as separate REASONING cards", async () => {
    // 2 traces each keeps combined traces > 3 so content-level merge is skipped
    // and the only remaining dedupe rule is the id rule under test.
    const traces = [
      { id: 1, tool: "shell_exec" },
      { id: 2, tool: "shell_exec" },
    ] as unknown as ChatMessage["traces"];
    const a: ChatMessage = {
      id: "assistant-1",
      role: "assistant",
      content: "First turn answer.",
      thought: "Planning turn one.",
      traces,
      status: "completed",
    };
    const b: ChatMessage = {
      id: "assistant-2",
      role: "assistant",
      content: "Second turn answer.",
      thought: "Planning turn two.",
      traces,
      status: "completed",
    };

    await render([a, b]);

    const panels = container.querySelectorAll('[data-testid="thinking-panel"]');
    assert.equal(
      panels.length,
      2,
      `Expected 2 REASONING cards for 2 distinct ids, found ${panels.length}`
    );
  });

  it("still drops consecutive duplicate content across distinct ids", async () => {
    const a: ChatMessage = {
      id: "assistant-1",
      role: "assistant",
      content: "identical answer",
      thought: "same thought",
      status: "completed",
    };

    await render([a, { ...a, id: "assistant-2" }]);

    const panels = container.querySelectorAll('[data-testid="thinking-panel"]');
    assert.equal(panels.length, 1, "Content-level dedupe must still apply after id dedupe");
  });
});
