import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { GlobalWindow } from "happy-dom";
import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { ChatStream, type ChatMessage } from "../components/ChatStream";
import { SupervisorStatusBadge } from "../components/SupervisorStatusBadge";
import { deriveSupervisorBadgeState } from "../components/supervisorBadgeState";
import {
  formatBuilderActivityAction,
  normalizeStallState,
  resolveServerStallPresentation,
} from "../lib/stallState";
import {
  isTaskThreadPlaceholderContent,
  projectTaskToTimeline,
} from "../lib/taskTimelineProjection";
import type { TaskManifest } from "../lib/subagents/types";
import type { BuilderActivityHeartbeat } from "../lib/subagents/builderActivity";

function makeSampleTask(overrides?: Partial<TaskManifest>): TaskManifest {
  const now = Date.now();
  return {
    taskId: "task-unified-1",
    goal: "Migrate task threads onto the unified activity timeline",
    toolchain: "node:22",
    branchName: "feat/unified-task-timeline",
    status: "active",
    currentMilestoneIndex: 1,
    milestones: [
      {
        id: "M1",
        title: "Wire server stall state contract",
        description: "Remove client stall math",
        acceptanceCriteria: [],
        status: "completed",
        builderIterations: 1,
        criticRounds: 1,
        criticScore: 95,
        criticVerdict: "PASS",
        criticCritique: "Clean pure rendering binding.",
        modifiedFiles: ["lib/stallState.ts"],
        bankedCommits: [
          {
            sha: "abc1234",
            files: ["lib/stallState.ts"],
            message: "wip(M1): bank stallState.ts",
            timestamp: new Date(now - 120_000).toISOString(),
          },
        ],
        diffSummary: "@@ -0,0 +1,2 @@\n+export type StallState = 'active_thinking';\n",
        testsPassed: 12,
        testsFailed: 0,
      },
      {
        id: "M2",
        title: "Render task threads with ActivityTimeline",
        description: "Reuse existing timeline components",
        acceptanceCriteria: [],
        status: "in_progress",
        builderIterations: 1,
        criticRounds: 0,
        builderThinking: "Inspecting ChatStream and messageRender to reuse ActivityTimeline.",
      },
      {
        id: "M3",
        title: "Verify mobile e2e acceptance",
        description: "Run Playwright on mobile viewport",
        acceptanceCriteria: [],
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
      },
    ],
    checkpoints: [],
    ambiguityFlags: [],
    journal: [
      {
        timestamp: new Date(now - 180_000).toISOString(),
        role: "planner",
        message: "Decomposed goal into 3 milestones.",
      },
      {
        timestamp: new Date(now - 5_000).toISOString(),
        role: "builder",
        message: "Analyzing: integrating milestone checklist onto timeline rail",
      },
    ],
    startedAt: new Date(now - 292_000).toISOString(),
    updatedAt: new Date(now - 5_000).toISOString(),
    ...overrides,
  };
}

describe("Pure server stall-state contract (zero UI-side stall math)", () => {
  it("normalizes canonical server stall_state values and rejects unknown tokens", () => {
    assert.equal(normalizeStallState("active_thinking"), "active_thinking");
    assert.equal(normalizeStallState("active_tool"), "active_tool");
    assert.equal(normalizeStallState("no_edit_warning"), "no_edit_warning");
    assert.equal(normalizeStallState("stalled_dead"), "stalled_dead");
    assert.equal(normalizeStallState("unknown_state"), null);
    assert.equal(normalizeStallState(undefined), null);
  });

  it("maps canonical stall_state and liveness directly without any client timeout math", () => {
    const thinkingHb: BuilderActivityHeartbeat = {
      phase: "thinking",
      activity: "Analyzing: building timeline rows",
      lastActivityAt: new Date().toISOString(),
      lastActivityAtMs: Date.now(),
    };

    const activeThinking = resolveServerStallPresentation({
      isRunning: true,
      stallState: "active_thinking",
      builderActivity: thinkingHb,
    });
    assert.equal(activeThinking.isStalled, false);
    assert.equal(activeThinking.stallLabel, null);
    assert.equal(activeThinking.warningLabel, null);
    assert.ok(activeThinking.activityLabel?.includes("Analyzing:"));

    const activeTool = resolveServerStallPresentation({
      isRunning: true,
      stallState: "active_tool",
      builderActivity: {
        phase: "patching",
        activity: "Patching components/ChatStream.tsx",
        targetFile: "components/ChatStream.tsx",
        lastActivityAt: new Date().toISOString(),
        lastActivityAtMs: Date.now(),
      },
    });
    assert.equal(activeTool.isStalled, false);
    assert.equal(activeTool.stallLabel, null);
    assert.ok(activeTool.activityLabel?.includes("Patching components/ChatStream.tsx"));

    const noEdit = resolveServerStallPresentation({
      isRunning: true,
      stallState: "no_edit_warning",
    });
    assert.equal(noEdit.isStalled, false);
    assert.equal(noEdit.stallLabel, null);
    assert.equal(noEdit.warningLabel, "No edits yet");

    const dead = resolveServerStallPresentation({
      isRunning: true,
      stallState: "stalled_dead",
    });
    assert.equal(dead.isStalled, true);
    assert.equal(dead.stallLabel, "Stalled · no heartbeat");

    const byLivenessStalled = resolveServerStallPresentation({
      isRunning: true,
      liveness: "stalled",
    });
    assert.equal(byLivenessStalled.isStalled, true);
    assert.equal(byLivenessStalled.stallLabel, "Stalled · no heartbeat");

    const byLivenessAlive = resolveServerStallPresentation({
      isRunning: true,
      liveness: "alive",
      builderActivity: thinkingHb,
    });
    assert.equal(byLivenessAlive.isStalled, false);
    assert.equal(byLivenessAlive.stallLabel, null);
  });

  it("formatBuilderActivityAction derives readable labels from phase + targetFile", () => {
    const label = formatBuilderActivityAction({
      phase: "patching",
      activity: "",
      targetFile: "web-ui/components/ActivityTimeline.tsx",
      lastActivityAt: new Date().toISOString(),
      lastActivityAtMs: Date.now(),
    });
    assert.equal(label, "Patching ActivityTimeline.tsx…");
  });

  it("SupervisorStatusBadge suppresses stale stalledReason when server reports active, and renders no_edit_warning / stalled_dead", () => {
    const activeState = deriveSupervisorBadgeState({
      stalledReason: "Old reason",
      stallState: "active_thinking",
    });
    assert.equal(activeState, null);

    const aliveState = deriveSupervisorBadgeState({
      stalledReason: "Old reason",
      liveness: "alive",
    });
    assert.equal(aliveState, null);

    const warnState = deriveSupervisorBadgeState({ stallState: "no_edit_warning" });
    assert.equal(warnState?.kind, "no_edit_warning");

    const warnHtml = renderToString(
      React.createElement(SupervisorStatusBadge, {
        thread: { stallState: "no_edit_warning" },
      })
    );
    assert.ok(warnHtml.includes('data-testid="supervisor-no-edit-warning"'));
    assert.ok(warnHtml.includes("No edits yet"));

    const deadState = deriveSupervisorBadgeState({ stallState: "stalled_dead" });
    assert.equal(deadState?.kind, "stalled");
  });
});

describe("TaskManifest -> ActivityTimeline projection & Owner's Rule parity", () => {
  it("projects milestones, live thinking, write diffs, and stint metrics accurately", () => {
    const task = makeSampleTask();
    const hb: BuilderActivityHeartbeat = {
      taskId: task.taskId,
      milestoneId: "M2",
      phase: "patching",
      activity: "Patching components/ChatStream.tsx",
      targetFile: "components/ChatStream.tsx",
      tool: "workspace_patch_file",
      lastActivityAt: new Date().toISOString(),
      lastActivityAtMs: Date.now(),
    };
    const projection = projectTaskToTimeline({ task, builderActivity: hb });

    assert.equal(projection.isRunning, true);
    assert.equal(projection.milestones.length, 3);
    assert.equal(projection.milestones[0].status, "completed");
    assert.equal(projection.milestones[0].bankedCommitCount, 1);
    assert.equal(projection.milestones[1].status, "in_progress");
    assert.equal(projection.milestones[1].isActive, true);
    assert.ok(projection.milestones[1].activityNote?.includes("Patching"));
    assert.equal(projection.milestones[2].status, "pending");

    assert.ok(
      projection.thinkingSegments.some((s) => s.text.includes("Inspecting ChatStream")),
      "Live milestone thinking must attach to thinkingSegments"
    );
    assert.ok(
      projection.traces.some((t) => t.args?.path === "lib/stallState.ts"),
      "Banked milestone write must project into timeline traces"
    );
    assert.ok(
      projection.traces.some(
        (t) => t.args?.path === "components/ChatStream.tsx" && t.status === "running"
      ),
      "Live builderActivity patching must project into a running timeline trace"
    );
    assert.equal(projection.stintInput.testSummary?.passed, 12);
    assert.equal(projection.stintInput.rounds, 2);
  });

  it("identifies boilerplate task launch placeholders cleanly", () => {
    assert.equal(isTaskThreadPlaceholderContent("Started autonomous engineering run."), true);
    assert.equal(
      isTaskThreadPlaceholderContent("Started autonomous engineering run (3 milestones)."),
      true
    );
    assert.equal(isTaskThreadPlaceholderContent("Task in progress."), true);
    assert.equal(
      isTaskThreadPlaceholderContent("Task completed successfully! Here is the deliverable."),
      false
    );
  });

  it("guard: ChatStream.tsx and messageRender.tsx do not import or render LiveRunBlock", () => {
    const chatStreamSrc = fs.readFileSync(
      path.resolve(__dirname, "../components/ChatStream.tsx"),
      "utf8"
    );
    const msgRenderSrc = fs.readFileSync(
      path.resolve(__dirname, "../components/chat/messageRender.tsx"),
      "utf8"
    );
    const liveRunImportOrJsx = /from\s+["'][^"']*LiveRunBlock["']|<LiveRunBlock\b/;
    assert.equal(liveRunImportOrJsx.test(chatStreamSrc), false);
    assert.equal(liveRunImportOrJsx.test(msgRenderSrc), false);
  });
});

describe("Owner's rule DOM verification — every task thread renders ActivityTimeline + NowLineBar + StintCard", () => {
  let win: GlobalWindow;
  let container: HTMLDivElement;
  let root: Root;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    win = new GlobalWindow();
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.window = win as unknown as Window & typeof globalThis;
    globalThis.document = win.document as unknown as Document;
    globalThis.localStorage = win.localStorage as unknown as Storage;
    container = win.document.createElement("div") as unknown as HTMLDivElement;
    win.document.body.appendChild(
      container as unknown as Parameters<typeof win.document.body.appendChild>[0]
    );
    root = createRoot(container);
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({}), { status: 200 })) as typeof fetch;
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    globalThis.fetch = originalFetch;
    delete (globalThis as Record<string, unknown>).window;
    delete (globalThis as Record<string, unknown>).document;
    delete (globalThis as Record<string, unknown>).localStorage;
  });

  const baseProps = {
    onTracesUpdate: () => {},
    activeModel: "test-model",
    reasoningEffort: "high" as const,
    setMessages: () => {},
  };

  it("renders unified ActivityTimeline, integrated milestone checklist, live thinking, and non-stalled NowLine for an active UI-launched task thread (at 292s)", async () => {
    const task = makeSampleTask();
    const hb: BuilderActivityHeartbeat = {
      taskId: task.taskId,
      threadId: "thread-ui-task",
      milestoneId: "M2",
      phase: "thinking",
      activity: "Analyzing: wiring task timeline in messageRender",
      lastActivityAt: new Date().toISOString(),
      lastActivityAtMs: Date.now(),
    };
    const messages: ChatMessage[] = [
      { id: "u1", role: "user", content: task.goal, timestamp: task.startedAt },
      {
        id: "a1",
        role: "assistant",
        content: "Started autonomous engineering run (3 milestones).",
        taskId: task.taskId,
        timestamp: task.startedAt,
      },
    ];

    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-ui-task",
          messages,
          activeTask: task,
          builderActivity: hb,
          threadLiveness: "alive",
          stallState: "active_thinking",
        })
      );
    });

    assert.ok(
      container.querySelector('[data-testid="activity-timeline"]'),
      "Task thread must render ActivityTimeline"
    );
    assert.ok(
      container.querySelector('[data-testid="timeline-milestone-checklist"]'),
      "Task thread must integrate the milestone checklist inside ActivityTimeline"
    );
    assert.equal(
      container.querySelectorAll('[data-testid="timeline-milestone-row"]').length,
      3,
      "All 3 milestones must render on the timeline"
    );
    assert.ok(
      container.querySelector('[data-testid="thinking-panel"]'),
      "Live-preview thinking must attach inside ActivityTimeline"
    );
    assert.ok(
      container.querySelector('[data-testid="header-now-line"]'),
      "Header now-line must render for active task threads"
    );
    assert.equal(
      container.querySelector('[data-testid="now-line-stalled"]'),
      null,
      "Active thinking at 292s must NEVER show Stalled"
    );
    assert.equal(
      container.querySelector('[data-testid="running-pill"]'),
      null,
      "Legacy LiveRunBlock running-pill must not render in task threads"
    );
  });

  it("renders the exact same ActivityTimeline UI for an API-launched/unlinked task thread and a resumed task thread", async () => {
    const apiTask = makeSampleTask({ taskId: "task-api-1" });
    // API-launched task with no assistant taskId message yet (lastLinkedTaskMsgIndex === -1)
    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-task-api-1",
          messages: [
            { id: "u1", role: "user", content: apiTask.goal, timestamp: apiTask.startedAt },
          ],
          activeTask: apiTask,
          threadLiveness: "alive",
        })
      );
    });

    assert.ok(container.querySelector('[data-testid="activity-timeline"]'));
    assert.ok(container.querySelector('[data-testid="timeline-milestone-checklist"]'));
    assert.ok(container.querySelector('[data-testid="header-now-line"]'));
    assert.equal(container.querySelector('[data-testid="now-line-stalled"]'), null);

    // Resumed task thread (completed M1 preserved, M2 active, server reports stalled_dead when genuinely inactive)
    const stalledResumedTask = makeSampleTask({
      taskId: "task-resumed-1",
      status: "active",
    });
    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-resumed-1",
          messages: [
            { id: "u1", role: "user", content: stalledResumedTask.goal },
            {
              id: "a1",
              role: "assistant",
              content: "Started autonomous engineering run.",
              taskId: stalledResumedTask.taskId,
            },
          ],
          activeTask: stalledResumedTask,
          threadLiveness: "stalled",
          stallState: "stalled_dead",
        })
      );
    });

    assert.ok(container.querySelector('[data-testid="activity-timeline"]'));
    assert.ok(container.querySelector('[data-testid="timeline-milestone-checklist"]'));
    assert.ok(
      container.querySelector('[data-testid="now-line-stalled"]'),
      "Genuinely inactive run flagged by server must display Stalled"
    );
  });

  it("renders StintCard and final summary markdown when a task thread completes", async () => {
    const now = Date.now();
    const completedTask = makeSampleTask({
      status: "completed",
      completedAt: new Date(now).toISOString(),
      prUrl: "https://github.com/ZackMcColgan/local-agentic-sandbox/pull/300",
      milestones: makeSampleTask().milestones.map((m) => ({ ...m, status: "completed" as const })),
    });

    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-completed-task",
          messages: [
            { id: "u1", role: "user", content: completedTask.goal },
            {
              id: "a1",
              role: "assistant",
              content: "Task completed successfully! All milestones verified.",
              taskId: completedTask.taskId,
            },
          ],
          activeTask: completedTask,
          threadLiveness: "settled",
        })
      );
    });

    assert.ok(
      container.querySelector('[data-testid="turn-summary-toggle"]'),
      "Completed task thread must collapse to one quiet summary line"
    );
    assert.ok(
      container.querySelector('[data-testid="stint-pr-chip"]'),
      "Completed task thread with prUrl must render PR chip inline beside summary line"
    );
    assert.equal(
      Boolean(container.querySelector('[data-testid="timeline-milestone-checklist"]')),
      true,
      "Completed task milestone checklist stays visible per owner intent (#352)"
    );
    assert.equal(
      Boolean(container.querySelector('[data-testid="stint-card"]')),
      false,
      "Boxed StintCard starts tucked inside collapsed summary line"
    );
    await act(async () => {
      (container.querySelector('[data-testid="turn-summary-toggle"]') as HTMLButtonElement).click();
    });
    assert.ok(container.querySelector('[data-testid="activity-timeline"]'));
    assert.ok(
      container.querySelector('[data-testid="stint-card"]'),
      "Expanding completed task summary must render StintCard"
    );
    assert.ok(
      container
        .querySelector('[data-testid="assistant-summary-content"]')
        ?.textContent?.includes("Task completed successfully!"),
      "Completed task thread must render final assistant summary"
    );
  });

  it("keeps standard chat threads unchanged with zero milestone checklist", async () => {
    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-chat-only",
          activeTask: null,
          messages: [
            { id: "u1", role: "user", content: "Explain the architecture" },
            {
              id: "a1",
              role: "assistant",
              content: "The architecture uses an activity timeline.",
              thought: "Checking docs",
              durationMs: 4000,
              outputTokens: 120,
              roundGenerationMs: [2000],
              traces: [
                {
                  tool: "workspace_read_file",
                  args: { path: "ARCHITECTURE.md" },
                  result: "ok",
                  durationMs: 40,
                  timestamp: new Date().toISOString(),
                },
              ],
            },
          ],
        })
      );
    });

    const toggle = container.querySelector(
      '[data-testid="turn-summary-toggle"]'
    ) as HTMLButtonElement | null;
    assert.ok(toggle, "Completed chat turn must render collapsed quiet summary toggle");
    assert.ok(toggle!.textContent?.includes("1 action"));
    assert.ok(toggle!.textContent?.includes("4s"));
    assert.ok(toggle!.textContent?.includes("120 tok"));
    assert.equal(
      container.querySelector('[data-testid="stint-card"]'),
      null,
      "Boxed StintCard must stay tucked inside collapsed summary line"
    );
    await act(async () => {
      toggle!.click();
    });
    assert.ok(container.querySelector('[data-testid="activity-timeline"]'));
    assert.equal(
      container.querySelector('[data-testid="timeline-milestone-checklist"]'),
      null,
      "Chat threads must not render milestone checklist"
    );
    assert.ok(container.querySelector('[data-testid="stint-card"]'));
  });
});
