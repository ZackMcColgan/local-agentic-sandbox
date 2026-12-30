import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { GlobalWindow } from "happy-dom";
import { ChatStream, type ChatMessage } from "../components/ChatStream";

describe("Smart Streaming Scroll Follow & Sticky Pill", () => {
  const chatStreamPath = path.resolve(__dirname, "../components/ChatStream.tsx");
  const content = fs.readFileSync(chatStreamPath, "utf-8");

  it("checks distanceFromBottom threshold of 90-100px to avoid jumpy disengagement", () => {
    assert.ok(
      content.includes("distanceFromBottom > 90") || content.includes("distanceFromBottom > 100"),
      "ChatStream must check distanceFromBottom before disengaging auto-follow"
    );
  });

  it("sets scrollTop directly to scrollHeight during streaming without smooth scroll queue fighting", () => {
    assert.ok(
      content.includes("el.scrollTop = el.scrollHeight"),
      "ChatStream must set el.scrollTop = el.scrollHeight directly for instant lock during token streaming"
    );
  });

  it("provides a 'Jump to bottom' sticky button with touch-friendly dimensions when user scrolls up", () => {
    assert.ok(
      content.includes("Jump to bottom"),
      "ChatStream must provide 'Jump to bottom' pill when scrolled up"
    );
    assert.ok(
      content.includes("min-h-[44px]") || content.includes("h-11") || content.includes("py-2.5"),
      "Jump to bottom button must be touch friendly (>= 44px hit target)"
    );
  });

  it("restores auto-follow mode when user clicks Jump to bottom", () => {
    assert.ok(content.includes("scrollToBottom"), "ChatStream must implement scrollToBottom");
    assert.ok(
      content.includes("setIsUserScrolledUp(false)"),
      "scrollToBottom must reset isUserScrolledUp to false"
    );
  });

  it("simulates scroll distance threshold logic", () => {
    function computeIsUserScrolledUp(
      scrollHeight: number,
      scrollTop: number,
      clientHeight: number
    ): boolean {
      const distanceFromBottom = scrollHeight - scrollTop - clientHeight;
      return distanceFromBottom > 90;
    }

    // At the bottom: distance is 0 -> follow mode
    assert.equal(computeIsUserScrolledUp(1000, 600, 400), false);
    // Slight drift of 50px (e.g. fast token render) -> still follow mode
    assert.equal(computeIsUserScrolledUp(1000, 550, 400), false);
    // Boundary 90px -> still follow mode
    assert.equal(computeIsUserScrolledUp(1000, 510, 400), false);
    // User intentionally scrolls up > 90px -> breaks follow mode
    assert.equal(computeIsUserScrolledUp(1000, 490, 400), true);
    assert.equal(computeIsUserScrolledUp(1000, 100, 400), true);
  });

  describe("Item 1: Synchronous follow ref and programmatic scroll guard", () => {
    it("tracks follow state synchronously via isFollowPinnedRef and checks before streaming auto-scroll", () => {
      assert.ok(
        content.includes("isFollowPinnedRef = useRef"),
        "ChatStream must define isFollowPinnedRef to track pinned follow state synchronously"
      );
      assert.ok(
        content.includes("isFollowPinnedRef.current"),
        "Streaming scroll effect must consult isFollowPinnedRef.current synchronously before moving viewport"
      );
    });

    it("wraps direct scrollTop streaming assignments with programmatic scroll guard to prevent feedback loops", () => {
      assert.ok(
        content.includes("isProgrammaticScrollRef.current = true") &&
          content.includes("el.scrollTop = el.scrollHeight"),
        "ChatStream must guard direct el.scrollTop assignments with isProgrammaticScrollRef"
      );
    });

    it("re-pins follow state synchronously on handleSend and scrollToBottom", () => {
      assert.ok(
        content.includes("isFollowPinnedRef.current = true"),
        "ChatStream must re-pin isFollowPinnedRef.current = true on user send or jump to bottom"
      );
    });

    it("unpins synchronously on user upward wheel or touch gestures", () => {
      assert.ok(
        content.includes("isFollowPinnedRef.current = false"),
        "ChatStream must synchronously unpin on user upward scroll or gesture intent"
      );
    });
  });

  describe("Behavioral scroll freedom during active streaming", () => {
    it("allows upward scroll via wheel, touch drag, and upward scrollTop even while streaming updates arrive continuously", async () => {
      const win = new GlobalWindow({ url: "http://localhost:3000" });
      (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
        true;
      globalThis.window = win as unknown as Window & typeof globalThis;
      globalThis.document = win.document as unknown as Document;
      globalThis.localStorage = win.localStorage as unknown as Storage;
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({}), { status: 200 })) as typeof fetch;

      const container = win.document.createElement("div") as unknown as HTMLDivElement;
      win.document.body.appendChild(
        container as unknown as Parameters<typeof win.document.body.appendChild>[0]
      );
      const root = createRoot(container);

      try {
        let messages: ChatMessage[] = [
          { id: "u1", role: "user", content: "Inspect hardware transcoding" },
          {
            id: "a1",
            role: "assistant",
            content: "Streaming response token 1",
            status: "streaming",
          },
        ];

        const renderStream = async (msgs: ChatMessage[]) => {
          await act(async () => {
            root.render(
              React.createElement(ChatStream, {
                onTracesUpdate: () => {},
                activeModel: "swift-27b-mtp",
                reasoningEffort: "medium",
                threadId: "scroll-freedom-thread",
                messages: msgs,
                setMessages: () => {},
              })
            );
          });
        };

        await renderStream(messages);
        const scrollEl = container.querySelector(
          '[data-scroll-container="true"]'
        ) as HTMLDivElement;
        assert.ok(scrollEl);

        let scrollHeight = 1400;
        let scrollTop = 900; // pinned at bottom (1400 - 500 = 900)
        Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => 500 });
        Object.defineProperty(scrollEl, "scrollHeight", {
          configurable: true,
          get: () => scrollHeight,
        });
        Object.defineProperty(scrollEl, "scrollTop", {
          configurable: true,
          get: () => scrollTop,
          set: (v: number) => {
            scrollTop = v;
          },
        });

        // Streaming token grows height while pinned -> follows to bottom
        scrollHeight = 1600;
        messages = [messages[0], { ...messages[1], content: "Streaming response token 1 2 3" }];
        await renderStream(messages);
        assert.equal(scrollTop, 1600);

        // IMMEDIATELY (no waiting for timer expiry!), user scrolls UP via scrollbar/scroll event
        scrollTop = 400;
        const propsKey = Object.keys(scrollEl).find((k) => k.startsWith("__reactProps"));
        assert.ok(propsKey);
        const scrollProps = (
          scrollEl as unknown as Record<
            string,
            {
              onScroll?: () => void;
              onTouchStart?: (e: { touches: Array<{ clientY: number }> }) => void;
              onTouchMove?: (e: { touches: Array<{ clientY: number }> }) => void;
              onTouchEnd?: () => void;
            }
          >
        )[propsKey!];

        await act(async () => {
          scrollProps.onScroll?.();
        });

        const pill = container.querySelector(
          '[data-testid="live-follow-pill"]'
        ) as HTMLButtonElement | null;
        assert.ok(pill, "Latest pill must appear immediately after upward scroll during streaming");
        assert.ok(pill!.textContent?.includes("Latest"));

        // More streaming tokens + new trace rows arrive -> scrollTop MUST stay at 400!
        scrollHeight = 2200;
        messages = [
          messages[0],
          {
            ...messages[1],
            content: "Streaming response token 1 2 3 4 5 6",
            traces: [
              {
                tool: "host_run_powershell",
                args: { command: "Get-Date" },
                result: "ok",
                durationMs: 12,
                timestamp: new Date().toISOString(),
              },
            ],
          },
        ];
        await renderStream(messages);
        assert.equal(
          scrollTop,
          400,
          "Streaming tokens and traces must never yank scroll position back down"
        );

        // Clicking Latest pill re-pins and returns to bottom
        await act(async () => {
          pill!.click();
        });
        assert.equal(scrollTop, 2200);
        assert.equal(container.querySelector('[data-testid="live-follow-pill"]'), null);

        // Immediately test mobile touch drag DOWN (browsing UP into history) during streaming
        await act(async () => {
          scrollProps.onTouchStart?.({ touches: [{ clientY: 200 }] });
          scrollProps.onTouchMove?.({ touches: [{ clientY: 240 }] }); // 40px drag down -> up history
          scrollProps.onTouchEnd?.();
        });

        assert.ok(
          container.querySelector('[data-testid="live-follow-pill"]'),
          "Upward touch drag must disengage auto-follow immediately even before 90px distance"
        );
        scrollTop = 1800;
        scrollHeight = 2600;
        messages = [
          messages[0],
          { ...messages[1], content: "Streaming continues after touch drag" },
        ];
        await renderStream(messages);
        assert.equal(scrollTop, 1800, "After touch drag up, streaming must never yank back down");
      } finally {
        act(() => {
          root.unmount();
        });
        globalThis.fetch = origFetch;
        const g = globalThis as unknown as Partial<
          Record<"window" | "document" | "localStorage", unknown>
        >;
        delete g.window;
        delete g.document;
        delete g.localStorage;
      }
    });
  });
});
