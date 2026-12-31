import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { GlobalWindow } from "happy-dom";
import { PhasedBuildView } from "../components/PhasedBuildView";
import { ActivityTimeline } from "../components/ActivityTimeline";
import { TaskTimelineControls } from "../components/TaskTimelineControls";
import type { TimelineTraceInput } from "../lib/activityTimeline";
import type { TaskManifest } from "../lib/subagents/types";

const FAKE_PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("PhasedBuildView — DOM & interaction verification", () => {
  let win: GlobalWindow;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    win = new GlobalWindow();
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    globalThis.window = win as unknown as Window & typeof globalThis;
    globalThis.document = win.document as unknown as Document;
    container = win.document.createElement("div") as unknown as HTMLDivElement;
    win.document.body.appendChild(
      container as unknown as Parameters<typeof win.document.body.appendChild>[0]
    );
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    const g = globalThis as unknown as Partial<Record<"window" | "document", unknown>>;
    delete g.window;
    delete g.document;
  });

  it("guard: PhasedBuildView.tsx never uses banned text-zinc-500", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../components/PhasedBuildView.tsx"),
      "utf8"
    );
    assert.equal(/\btext-zinc-500\b/.test(src), false);
  });

  it("collapses 250 calls into <= 5 phase cards with 44px collapsed headers", async () => {
    const traces: TimelineTraceInput[] = [];
    for (let i = 0; i < 250; i++) {
      const m = i % 3;
      if (m === 0) {
        traces.push({
          tool: "workspace_read_file",
          args: { path: `web-ui/lib/file-${i % 15}.ts` },
          durationMs: 10,
        });
      } else if (m === 1) {
        traces.push({
          tool: "workspace_patch_file",
          args: { path: `web-ui/lib/file-${i % 10}.ts`, oldString: "a", newString: "b" },
          durationMs: 20,
        });
      } else {
        traces.push({
          tool: "host_run_powershell",
          args: { command: `Set-Location 'C:\\repo'; npm test -- mod-${i % 5}` },
          result: { exitCode: 0, output: "10 tests passed, 0 failed" },
          durationMs: 100,
        });
      }
    }

    await act(async () => {
      root.render(React.createElement(ActivityTimeline, { traces, isStreaming: false }));
    });

    const timeline = container.querySelector('[data-testid="activity-timeline"]');
    assert.equal(timeline?.getAttribute("data-view-mode"), "phased");

    const phaseCards = container.querySelectorAll('[data-testid="phase-card"]');
    assert.ok(
      phaseCards.length >= 1 && phaseCards.length <= 5,
      `Expected <= 5 phase cards, got ${phaseCards.length}`
    );

    phaseCards.forEach((card) => {
      assert.equal(card.getAttribute("data-collapsed"), "true");
      const header = card.querySelector('[data-testid="phase-header"]') as HTMLButtonElement;
      assert.ok(header.className.includes("h-[44px]"));
      assert.equal(header.getAttribute("aria-expanded"), "false");
    });
  });

  it("auto-collapses done phases, expands active phase, and renders Pause/Stop ONCE", async () => {
    const traces: TimelineTraceInput[] = [
      { tool: "workspace_read_file", args: { path: "a.ts" }, durationMs: 10 },
      { tool: "workspace_read_file", args: { path: "b.ts" }, durationMs: 12 },
      {
        tool: "workspace_patch_file",
        args: { path: "a.ts", oldString: "1", newString: "2" },
        durationMs: 25,
      },
      {
        tool: "host_run_powershell",
        args: { command: "npx playwright test" },
        status: "running",
        timestamp: new Date().toISOString(),
      },
    ];

    const task: TaskManifest = {
      taskId: "t-1",
      goal: "Ship phased build view",
      toolchain: "node:22",
      branchName: "feat/ui-phased-feed",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    let pauseClicks = 0;
    let stopClicks = 0;

    await act(async () => {
      root.render(
        React.createElement(
          "div",
          null,
          React.createElement(PhasedBuildView, {
            traces,
            isStreaming: true,
            onPauseRun: () => {
              pauseClicks += 1;
            },
            onStopRun: () => {
              stopClicks += 1;
            },
          }),
          React.createElement(TaskTimelineControls, {
            task,
            onPauseRun: () => {
              pauseClicks += 1;
            },
            onStopRun: () => {
              stopClicks += 1;
            },
            hidePauseStop: true,
          })
        )
      );
    });

    const cards = Array.from(container.querySelectorAll('[data-testid="phase-card"]'));
    assert.equal(cards.length, 3);
    assert.equal(cards[0].getAttribute("data-collapsed"), "true");
    assert.equal(cards[1].getAttribute("data-collapsed"), "true");
    assert.equal(cards[2].getAttribute("data-collapsed"), "false");
    assert.equal(cards[2].getAttribute("data-phase-status"), "active");

    const pauseButtons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.textContent?.trim() === "Pause"
    );
    const stopButtons = Array.from(container.querySelectorAll("button")).filter(
      (b) => b.textContent?.trim() === "Stop run"
    );
    assert.equal(pauseButtons.length, 1, "Pause must render exactly ONCE inside active phase");
    assert.equal(stopButtons.length, 1, "Stop run must render exactly ONCE inside active phase");

    await act(async () => {
      pauseButtons[0].click();
      stopButtons[0].click();
    });
    assert.equal(pauseClicks, 1);
    assert.equal(stopClicks, 1);
  });

  it("opens CMD/OUT drawer and toggles RAW to expose stripped PowerShell boilerplate", async () => {
    const rawCmd =
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; Set-Location 'C:\\repo'; npm test 2>&1";
    const traces: TimelineTraceInput[] = [
      {
        tool: "host_run_powershell",
        args: { command: rawCmd },
        result: { exitCode: 0, output: "14 tests passed, 0 failed" },
        durationMs: 250,
      },
    ];

    await act(async () => {
      root.render(React.createElement(PhasedBuildView, { traces, isStreaming: false }));
    });

    // Expand done Verify phase card
    const phaseHeader = container.querySelector(
      '[data-testid="phase-header"]'
    ) as HTMLButtonElement;
    await act(async () => {
      phaseHeader.click();
    });

    // Open CMD/OUT drawer
    const entryBtn = container.querySelector(
      '[data-testid="phase-entry-row"] button'
    ) as HTMLButtonElement;
    await act(async () => {
      entryBtn.click();
    });

    const cmdPre = container.querySelector('[data-testid="cmd-out-cmd"]') as HTMLPreElement;
    assert.equal(cmdPre.textContent, "npm test");

    const rawToggle = container.querySelector(
      '[data-testid="cmd-out-raw-toggle"]'
    ) as HTMLButtonElement;
    assert.equal(rawToggle.getAttribute("aria-pressed"), "false");

    await act(async () => {
      rawToggle.click();
    });

    assert.equal(rawToggle.getAttribute("aria-pressed"), "true");
    assert.equal(cmdPre.textContent, rawCmd);
  });

  it("renders inline visual gate screenshot thumbnail and opens lightbox on click", async () => {
    const traces: TimelineTraceInput[] = [
      {
        tool: "browser_screenshot",
        args: { label: "Desktop dark gate" },
        result: { dataUrl: FAKE_PNG_DATA_URI, passed: true },
        durationMs: 90,
      },
    ];

    await act(async () => {
      root.render(
        React.createElement(PhasedBuildView, {
          traces,
          isStreaming: false,
          prUrl: "https://github.com/ZackMcColgan/local-agentic-sandbox/pull/404",
        })
      );
    });

    // Shots & PR chips visible even when phase is collapsed
    const shotsChip = container.querySelector(
      '[data-testid="artifact-chip-shots"]'
    ) as HTMLButtonElement;
    assert.ok(shotsChip?.textContent?.includes("Shots · 1"));
    assert.ok(
      container.querySelector('[data-testid="artifact-chip-pr"]')?.textContent?.includes("PR #404")
    );

    // Clicking Shots chip expands phase and reveals inline thumbnail
    await act(async () => {
      shotsChip.click();
    });

    const thumbBtn = container.querySelector(
      '[data-testid="visual-gate-thumb"]'
    ) as HTMLButtonElement;
    assert.ok(thumbBtn, "Inline visual gate thumbnail must render inside expanded phase");

    await act(async () => {
      thumbBtn.click();
    });
    assert.ok(
      container.querySelector('[data-testid="visual-gate-lightbox"]'),
      "Clicking thumbnail must open screenshot lightbox"
    );
  });
});
