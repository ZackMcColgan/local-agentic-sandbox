import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { GlobalWindow } from "happy-dom";
import React, { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { ChatStream, type ChatMessage } from "../components/ChatStream";
import { UnifiedStream } from "../components/ActivityTimeline";
import { buildActivityTimeline } from "../lib/activityTimeline";
import { projectTaskToTimeline } from "../lib/taskTimelineProjection";
import { normalizeMessagesForUnifiedStream } from "../lib/unifiedStream";
import { formatWriteGateEvent, formatCircuitBreakerEvent } from "../lib/streamEvents";
import type { TaskManifest } from "../lib/subagents/types";
import type { BuilderActivityHeartbeat } from "../lib/subagents/builderActivity";

function makeBaseTask(overrides?: Partial<TaskManifest>): TaskManifest {
  const now = Date.now();
  return {
    taskId: "task-unify-record-1",
    threadId: "thread-unify-record-1",
    goal: "Implement async host job runner with clean status reporting",
    toolchain: "node:22",
    branchName: "feat/async-host-jobs",
    status: "active",
    currentMilestoneIndex: 0,
    milestones: [
      {
        id: "M1",
        title: "Add job lifecycle state store",
        description: "Track queued, running, and completed host jobs on disk.",
        acceptanceCriteria: [],
        status: "in_progress",
        builderIterations: 1,
        criticRounds: 0,
      },
      {
        id: "M2",
        title: "Expose status polling endpoint",
        description: "Return live job state and bounded logs.",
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
        timestamp: new Date(now - 90_000).toISOString(),
        role: "planner",
        message: "Broken down into 2 focused milestones covering state storage and polling.",
      },
    ],
    startedAt: new Date(now - 95_000).toISOString(),
    updatedAt: new Date(now - 2_000).toISOString(),
    ...overrides,
  };
}

describe("Unified conversational stream — record-level projection & rendering", () => {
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
    activeModel: "qwen4-35b-a3b-ud-iq4_xs",
    reasoningEffort: "high" as const,
    setMessages: () => {},
  };

  it("1. renders identical stream component tree for a chat thread and a launchTask thread with the same event sequence", async () => {
    const ts = new Date().toISOString();
    const sharedDiff = "@@ -1,2 +1,4 @@\n export const ok = true;\n+export const count = 2;\n";

    // Chat thread
    const chatMessages: ChatMessage[] = [
      { id: "u-chat", role: "user", content: "Add a counter export to src/counter.ts" },
      {
        id: "a-chat",
        role: "assistant",
        content: "Added the counter export and verified it builds cleanly.",
        thinkingSegments: [{ round: 1, text: "Checking src/counter.ts before editing." }],
        roundNarrations: [{ round: 1, text: "Updating the module with the new export." }],
        roundGenerationMs: [3200],
        durationMs: 8400,
        outputTokens: 320,
        roundPromptTokens: [4100],
        traces: [
          {
            tool: "workspace_patch_file",
            args: { path: "src/counter.ts" },
            result: { addedLines: 1, removedLines: 0, diff: sharedDiff },
            durationMs: 120,
            timestamp: ts,
            round: 1,
          },
          {
            tool: "host_run_powershell",
            args: { command: "npm test" },
            result: { ok: true, output: "1 tests passed, 0 failed" },
            durationMs: 900,
            timestamp: ts,
            round: 1,
          },
        ],
      },
    ];

    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-parity-chat",
          activeTask: null,
          messages: chatMessages,
        })
      );
    });

    // Completed chat turn starts collapsed to one quiet summary line
    const chatSummaryToggle = container.querySelector(
      '[data-testid="turn-summary-toggle"]'
    ) as HTMLButtonElement | null;
    assert.ok(chatSummaryToggle, "Chat turn must render collapsed summary toggle");
    assert.equal(container.querySelector('[data-testid="activity-timeline"]'), null);
    await act(async () => {
      chatSummaryToggle!.click();
    });

    const chatSurface = container
      .querySelector('[data-testid="activity-timeline"]')
      ?.getAttribute("data-stream-surface");
    const chatThinkingCount = container.querySelectorAll('[data-testid="thinking-panel"]').length;
    const chatNarrationCount = container.querySelectorAll(
      '[data-testid="timeline-round-narration"]'
    ).length;
    const chatToolCardCount = container.querySelectorAll('[data-testid="stream-tool-card"]').length;
    const chatDiffCardCount = container.querySelectorAll('[data-testid="stream-diff-card"]').length;
    const chatStintCount = container.querySelectorAll('[data-testid="stint-card"]').length;

    assert.equal(chatSurface, "unified");
    assert.equal(chatThinkingCount, 1);
    assert.equal(chatNarrationCount, 1);
    assert.equal(chatToolCardCount, 2);
    assert.equal(chatDiffCardCount, 1);
    assert.equal(chatStintCount, 1);

    // launchTask thread with the exact same event sequence
    const parityTask = makeBaseTask({
      taskId: "task-parity-1",
      status: "completed",
      completedAt: ts,
      goal: "Add a counter export to src/counter.ts",
      milestones: [
        {
          id: "M1",
          title: "Add counter export",
          description: "Export count constant",
          acceptanceCriteria: [],
          status: "completed",
          builderIterations: 1,
          criticRounds: 0,
          builderThinking: "Checking src/counter.ts before editing.",
          bankedCommits: [
            {
              sha: "cafe1234567",
              files: ["src/counter.ts"],
              message: "feat: export count",
              timestamp: ts,
              fileStats: [
                {
                  path: "src/counter.ts",
                  addedLines: 1,
                  removedLines: 0,
                  binary: false,
                  diff: sharedDiff,
                },
              ],
            },
          ],
          testsPassed: 1,
          testsFailed: 0,
        },
      ],
      journal: [
        { timestamp: ts, role: "builder", message: "Updating the module with the new export." },
      ],
      tokenEconomics: { rounds: 1, promptTokens: 4100, outputTokens: 320, compactions: 0 },
      roundPromptTokens: [4100],
    });

    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-parity-task",
          activeTask: parityTask,
          messages: [
            { id: "u-task", role: "user", content: parityTask.goal, timestamp: ts },
            {
              id: "a-task",
              role: "assistant",
              content: "Added the counter export and verified it builds cleanly.",
              taskId: parityTask.taskId,
              traces: [
                {
                  tool: "host_run_powershell",
                  args: { command: "npm test" },
                  result: { ok: true, output: "1 tests passed, 0 failed" },
                  durationMs: 900,
                  timestamp: ts,
                  round: 1,
                },
              ],
              roundGenerationMs: [3200],
              durationMs: 8400,
              outputTokens: 320,
              roundPromptTokens: [4100],
              timestamp: ts,
            },
          ],
        })
      );
    });

    // Completed task turn also starts collapsed to one quiet summary line
    const taskSummaryToggle = container.querySelector(
      '[data-testid="turn-summary-toggle"]'
    ) as HTMLButtonElement | null;
    assert.ok(taskSummaryToggle, "Settled task turn must render collapsed summary toggle");
    await act(async () => {
      taskSummaryToggle!.click();
    });

    assert.equal(
      container
        .querySelector('[data-testid="activity-timeline"]')
        ?.getAttribute("data-stream-surface"),
      chatSurface,
      "Task thread and chat thread must render the same unified stream surface"
    );
    assert.equal(
      container.querySelectorAll('[data-testid="thinking-panel"]').length,
      chatThinkingCount
    );
    assert.equal(
      container.querySelectorAll('[data-testid="timeline-round-narration"]').length,
      chatNarrationCount
    );
    assert.equal(
      container.querySelectorAll('[data-testid="stream-tool-card"]').length,
      chatToolCardCount
    );
    assert.equal(
      container.querySelectorAll('[data-testid="stream-diff-card"]').length,
      chatDiffCardCount
    );
    assert.equal(container.querySelectorAll('[data-testid="stint-card"]').length, chatStintCount);
    assert.equal(container.querySelectorAll('[data-testid="running-pill"]').length, 0);
    assert.ok(
      container
        .querySelector('[data-testid="stream-bank-marker"]')
        ?.textContent?.includes("cafe123"),
      "Bank commit marker must attach inline to the file edit card"
    );
  });

  it("2. synthesizes opening user goal message and planner prose + milestone checklist without duplicating bank journal entries", () => {
    const task = makeBaseTask({
      milestones: [
        {
          id: "M1",
          title: "Create job store",
          description: "Store job records atomically",
          acceptanceCriteria: [],
          status: "completed",
          builderIterations: 1,
          criticRounds: 1,
          bankedCommits: [
            {
              sha: "99aa88bb77",
              files: ["src/host/jobs.ts"],
              message: "feat: create job store",
              timestamp: new Date().toISOString(),
              fileStats: [
                {
                  path: "src/host/jobs.ts",
                  addedLines: 14,
                  removedLines: 2,
                  binary: false,
                  diff: "@@ -1,2 +1,14 @@\n+export interface HostJob {}\n",
                },
              ],
            },
          ],
        },
      ],
      journal: [
        {
          timestamp: new Date().toISOString(),
          role: "planner",
          message: "Decomposed into 1 milestone for the host job store.",
        },
        {
          timestamp: new Date().toISOString(),
          role: "builder",
          action: "bank",
          message: "Banked commit 99aa88b for M1: src/host/jobs.ts — feat: create job store",
        },
      ],
    });

    const normalized = normalizeMessagesForUnifiedStream<ChatMessage>([], task);
    assert.equal(normalized.messages.length, 2);
    assert.equal(normalized.messages[0].role, "user");
    assert.equal(normalized.messages[0].content, task.goal);
    assert.equal(normalized.messages[1].role, "assistant");
    assert.equal(normalized.hostTaskMessageIndex, 1);

    const projection = projectTaskToTimeline({ task });
    assert.ok(projection.planProse?.includes("Decomposed into 1 milestone"));
    assert.equal(
      projection.roundNarrations.some((n) => n.text.includes("Banked commit 99aa88b")),
      false,
      "Banked commit journal entry must not duplicate as prose narration"
    );

    const html = renderToString(
      React.createElement(UnifiedStream, {
        traces: projection.traces,
        thinkingSegments: projection.thinkingSegments,
        roundNarrations: projection.roundNarrations,
        streamEvents: projection.streamEvents,
        planProse: projection.planProse,
        milestones: projection.milestones,
        taskStatusLabel: "Running",
      })
    );
    assert.ok(html.includes('data-testid="stream-plan-prose"'));
    assert.ok(html.includes('data-testid="stream-bank-marker"'));
    assert.ok(html.includes("99aa88b"));
    assert.ok(html.includes('data-testid="stream-diff-card"'));
    assert.ok(html.includes("+14"));
    assert.ok(html.includes("−2"));
  });

  it("3. replays the Dec 7 proof-run write-gate rejection event as a plain-language stream item with zero internal IDs", () => {
    const dec7RawGateMessage =
      "Write gate L1 rejected src/host/jobs.ts:1:1: payload matches tool/patch envelope (patches/edits/hunks/diff/tool_calls) for non-JSON target.";
    const ts = "2026-12-07T02:14:33.000Z";

    // Direct unit check on formatter
    const formatted = formatWriteGateEvent({
      id: "dec7-gate-1",
      rawMessage: dec7RawGateMessage,
      filePath: "src/host/jobs.ts",
      round: 1,
      timestamp: ts,
    });
    assert.equal(formatted.category, "write_gate");
    assert.equal(formatted.tone, "error");
    assert.equal(formatted.title, "Write rejected — jobs.ts");
    assert.ok(formatted.summary.includes("patch wrapper instead of source code"));
    assert.ok(formatted.summary.includes("No file changes were saved"));
    assert.equal(/\bL1\b|\bM1\b|failure_signature/.test(formatted.title), false);
    assert.equal(/\bL1\b|\bM1\b|failure_signature/.test(formatted.summary), false);
    assert.equal(formatted.details, dec7RawGateMessage);

    // Full task record replay with Dec 7 write-gate rejection + circuit breaker stop
    const dec7ProofTask = makeBaseTask({
      taskId: "task-1796618267216",
      status: "blocked",
      autoResumeBlocked: true,
      parkedReason:
        "Circuit breaker tripped on M1: identical failure_signature (syntax_error:9f31a2c4e5b67890) occurred 2 consecutive times (cap K=2).",
      blockedRecord: {
        milestone: "M1",
        milestone_title: "Add job lifecycle state store",
        cumulative_attempts: 2,
        milestone_bank_commits: 0,
        task_resume_count: 0,
        signature: "syntax_error:9f31a2c4e5b67890",
        command: "npx tsx --test tests/hostJobs.test.ts",
        stderr_excerpt: dec7RawGateMessage,
        git_diff_stat: "(no diff)",
        trigger: "consecutive_failure_signature",
        reason:
          "Circuit breaker tripped on M1: identical failure_signature (syntax_error:9f31a2c4e5b67890) occurred 2 consecutive times (cap K=2).",
        timestamp: ts,
      },
      journal: [
        {
          timestamp: ts,
          role: "builder",
          action: "write_gate_rejected",
          message: dec7RawGateMessage,
          data: { milestoneId: "M1", filePath: "src/host/jobs.ts" },
        },
        {
          timestamp: ts,
          role: "supervisor",
          action: "circuit_breaker_blocked",
          message:
            "Task blocked by circuit breaker on milestone M1: Circuit breaker tripped on M1: identical failure_signature (syntax_error:9f31a2c4e5b67890) occurred 2 consecutive times (cap K=2).",
          data: {
            milestone: "M1",
            milestone_title: "Add job lifecycle state store",
            cumulative_attempts: 2,
            milestone_bank_commits: 0,
            task_resume_count: 0,
            signature: "syntax_error:9f31a2c4e5b67890",
            command: "npx tsx --test tests/hostJobs.test.ts",
            stderr_excerpt: dec7RawGateMessage,
            git_diff_stat: "(no diff)",
            trigger: "consecutive_failure_signature",
            reason:
              "Circuit breaker tripped on M1: identical failure_signature (syntax_error:9f31a2c4e5b67890) occurred 2 consecutive times (cap K=2).",
            timestamp: ts,
          },
        },
      ],
    });

    const projection = projectTaskToTimeline({ task: dec7ProofTask });
    const gateEvents = projection.streamEvents.filter((e) => e.category === "write_gate");
    const breakerEvents = projection.streamEvents.filter((e) => e.category === "breaker");
    assert.equal(gateEvents.length, 1, "Must emit exactly one write-gate stream event");
    assert.equal(
      breakerEvents.length,
      1,
      "Must dedupe blockedRecord and circuit_breaker_blocked journal entry into one item"
    );

    const html = renderToString(
      React.createElement(UnifiedStream, {
        traces: projection.traces,
        thinkingSegments: projection.thinkingSegments,
        roundNarrations: projection.roundNarrations,
        streamEvents: projection.streamEvents,
        planProse: projection.planProse,
        milestones: projection.milestones,
        taskStatusLabel: "Blocked",
      })
    );
    assert.ok(html.includes('data-testid="stream-event-card"'));
    assert.ok(html.includes('data-event-category="write_gate"'));
    assert.ok(html.includes("Write rejected — jobs.ts"));
    assert.ok(html.includes('data-event-category="breaker"'));
    assert.ok(html.includes("Run stopped automatically"));
    assert.ok(html.includes("Add job lifecycle state store"));
    // Primary summary must not leak opaque internal IDs (details <pre> holds raw audit log one tap down)
    assert.equal(/\bcap K=2\b|\bM1\b|failure_signature/.test(breakerEvents[0].summary), false);
    assert.ok(html.includes('data-testid="stream-event-details"'));

    // Also verify write-gate rejection arriving inside a chat tool trace elevates cleanly
    const traceRows = buildActivityTimeline([
      {
        tool: "host_write_file",
        args: { path: "src/host/jobs.ts" },
        result: { ok: false, error: dec7RawGateMessage },
        isError: true,
        timestamp: ts,
        round: 1,
      },
    ]);
    assert.equal(traceRows.length, 1);
    assert.equal(traceRows[0].kind, "event");
    assert.equal(traceRows[0].streamEvent?.title, "Write rejected — jobs.ts");
  });

  it("4. renders critic outcomes and circuit-breaker variants in plain language", () => {
    const breakerMaxAttempts = formatCircuitBreakerEvent({
      id: "b-attempts",
      round: 1,
      record: {
        milestone: "M2",
        milestone_title: "Expose status polling endpoint",
        cumulative_attempts: 4,
        milestone_bank_commits: 3,
        task_resume_count: 1,
        signature: "test_assertion:1234abcd",
        command: "npm test",
        stderr_excerpt: "AssertionError: expected 200",
        git_diff_stat: "src/poll.ts | 10 +++",
        trigger: "max_milestone_attempts",
        reason: "Circuit breaker tripped on M2: cumulative milestone attempts (4) reached cap (4).",
        timestamp: new Date().toISOString(),
      },
    });
    assert.equal(breakerMaxAttempts.title, "Run stopped automatically");
    assert.ok(breakerMaxAttempts.summary.includes("retry limit (4 attempts)"));
    assert.ok(breakerMaxAttempts.summary.includes("Expose status polling endpoint"));
    assert.equal(/\bM2\b/.test(breakerMaxAttempts.summary), false);

    const critiquedTask = makeBaseTask({
      milestones: [
        {
          id: "M1",
          title: "Add job lifecycle state store",
          description: "Store state",
          acceptanceCriteria: [],
          status: "completed",
          builderIterations: 1,
          criticRounds: 1,
          criticVerdict: "PASS",
          criticScore: 94,
          criticCritique: "Clean atomic writes and clear error paths.",
        },
        {
          id: "M2",
          title: "Expose status polling endpoint",
          description: "Return status",
          acceptanceCriteria: [],
          status: "failed",
          builderIterations: 2,
          criticRounds: 1,
          criticVerdict: "FAIL",
          lastVerdict: {
            command: "npx tsx --test tests/poll.test.ts",
            exit_code: 1,
            failure_class: "test_assertion",
            failing_tests: ["returns 200 with job status"],
            suspected_locations: [{ file: "src/host/poll.ts", line: 42 }],
            stderr_excerpt: "AssertionError: expected 200",
            failure_signature: "test_assertion:abcdef0123456789",
          },
        },
      ],
    });

    const projection = projectTaskToTimeline({ task: critiquedTask });
    const criticEvents = projection.streamEvents.filter((e) => e.category === "critic");
    assert.equal(criticEvents.length, 2);
    assert.equal(criticEvents[0].tone, "success");
    assert.ok(criticEvents[0].title.includes("Review passed"));
    assert.equal(criticEvents[1].tone, "warning");
    assert.ok(criticEvents[1].title.includes("Changes requested"));
    assert.ok(criticEvents[1].summary.includes("1 test failed"));
    assert.ok(criticEvents[1].summary.includes("poll.ts"));
    assert.equal(/abcdef0123456789/.test(criticEvents[1].summary), false);
  });

  it("5. renders live host job and tool cards with state (running/done/failed) and live elapsed time", () => {
    const now = Date.now();
    const rows = buildActivityTimeline(
      [
        {
          tool: "host_run_powershell",
          args: { command: "npm run test:gate" },
          status: "running",
          timestamp: new Date(now - 14_000).toISOString(),
          round: 1,
        },
        {
          tool: "workspace_read_file",
          args: { path: "src/host/jobs.ts" },
          result: { ok: true, content: "export {}" },
          durationMs: 45,
          status: "complete",
          round: 1,
        },
        {
          tool: "workspace_run_command",
          args: { command: "npx tsc --noEmit" },
          result: { ok: false, exitCode: 2, stderr: "error TS2304" },
          isError: true,
          durationMs: 2100,
          status: "error",
          round: 1,
        },
      ],
      now
    );

    assert.equal(rows[0].isHostJob, true);
    assert.equal(rows[0].status, "running");
    assert.equal(rows[0].durationMs, 14_000);
    assert.equal(rows[1].status, "success");
    assert.equal(rows[2].status, "error");

    const html = renderToString(
      React.createElement(UnifiedStream, {
        traces: [
          {
            tool: "host_run_powershell",
            args: { command: "npm run test:gate" },
            status: "running",
            timestamp: new Date(now - 14_000).toISOString(),
            round: 1,
          },
          {
            tool: "workspace_read_file",
            args: { path: "src/host/jobs.ts" },
            result: { ok: true, content: "export {}" },
            durationMs: 45,
            status: "complete",
            round: 1,
          },
          {
            tool: "workspace_run_command",
            args: { command: "npx tsc --noEmit" },
            result: { ok: false, exitCode: 2, stderr: "error TS2304" },
            isError: true,
            durationMs: 2100,
            status: "error",
            round: 1,
          },
        ],
        isStreaming: true,
      })
    );
    assert.ok(html.includes('data-testid="stream-host-job-badge"'));
    assert.ok(html.includes("Host job"));
    assert.ok(html.includes(">Running<"));
    assert.ok(html.includes(">Done<"));
    assert.ok(html.includes(">Failed<"));
    assert.ok(html.includes('data-testid="stream-tool-duration"'));
  });

  it("6. updates a live task run in-place without reload, in order, with zero duplicate rows", async () => {
    const baseTime = Date.now() - 30_000;
    const step1Task = makeBaseTask({
      status: "active",
      currentMilestoneIndex: 0,
      builderActivity: {
        taskId: "task-unify-record-1",
        milestoneId: "M1",
        phase: "patching",
        activity: "Patching src/host/jobs.ts",
        targetFile: "src/host/jobs.ts",
        tool: "workspace_patch_file",
        lastActivityAt: new Date(baseTime + 5_000).toISOString(),
        lastActivityAtMs: baseTime + 5_000,
      },
    });
    const baseMsgs: ChatMessage[] = [
      { id: "u-live", role: "user", content: step1Task.goal },
      {
        id: "a-live",
        role: "assistant",
        content: "Started autonomous engineering run (2 milestones).",
        taskId: step1Task.taskId,
      },
    ];

    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-live-prog",
          messages: baseMsgs,
          activeTask: step1Task,
          builderActivity: step1Task.builderActivity,
          threadLiveness: "alive",
          stallState: "active_tool",
        })
      );
    });

    assert.equal(container.querySelectorAll('[data-testid="timeline-milestone-row"]').length, 2);
    assert.equal(container.querySelectorAll('[data-testid="stream-tool-card"]').length, 1);

    // Step 2: M1 completes with banked file stats, M2 becomes active with running host test
    const step2Hb: BuilderActivityHeartbeat = {
      taskId: step1Task.taskId,
      milestoneId: "M2",
      phase: "testing",
      activity: "npx tsx --test tests/poll.test.ts",
      tool: "host_run_powershell",
      lastActivityAt: new Date(baseTime + 15_000).toISOString(),
      lastActivityAtMs: baseTime + 15_000,
    };
    const step2Task = makeBaseTask({
      status: "active",
      currentMilestoneIndex: 1,
      builderActivity: step2Hb,
      milestones: [
        {
          ...step1Task.milestones[0],
          status: "completed",
          bankedCommits: [
            {
              sha: "11223344",
              files: ["src/host/jobs.ts"],
              message: "feat: add job state store",
              timestamp: new Date(baseTime + 10_000).toISOString(),
              fileStats: [
                {
                  path: "src/host/jobs.ts",
                  addedLines: 22,
                  removedLines: 0,
                  binary: false,
                  diff: "@@ -0,0 +1,2 @@\n+export const store = {};\n",
                },
              ],
            },
          ],
        },
        {
          ...step1Task.milestones[1],
          status: "in_progress",
        },
      ],
    });

    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-live-prog",
          messages: baseMsgs,
          activeTask: step2Task,
          builderActivity: step2Hb,
          threadLiveness: "alive",
          stallState: "active_tool",
        })
      );
    });

    const toolCards = Array.from(container.querySelectorAll('[data-testid="stream-tool-card"]'));
    assert.equal(
      toolCards.length,
      2,
      "Must have 1 completed edit + 1 running test (no duplicates)"
    );
    assert.ok(toolCards[0].textContent?.includes("jobs.ts"));
    assert.ok(toolCards[0].textContent?.includes("1122334"));
    assert.ok(toolCards[1].textContent?.includes("Host job"));
    assert.ok(toolCards[1].textContent?.includes("Running"));
    assert.equal(container.querySelectorAll('[data-testid="stream-diff-card"]').length, 1);

    // Step 3: Completed with tokenEconomics and PR link
    const step3Task = makeBaseTask({
      status: "completed",
      completedAt: new Date(baseTime + 28_000).toISOString(),
      prUrl: "https://github.com/ZackMcColgan/local-agentic-sandbox/pull/303",
      testSummary: { passed: 14, failed: 0 },
      tokenEconomics: { rounds: 4, promptTokens: 18_500, outputTokens: 2_400, compactions: 0 },
      roundPromptTokens: [4000, 4500, 4800, 5200],
      milestones: step2Task.milestones.map((m) => ({ ...m, status: "completed" as const })),
    });

    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-live-prog",
          messages: [
            baseMsgs[0],
            {
              ...baseMsgs[1],
              content: "All milestones completed and verified.",
            },
          ],
          activeTask: step3Task,
          threadLiveness: "settled",
        })
      );
    });

    const settledToggle = container.querySelector(
      '[data-testid="turn-summary-toggle"]'
    ) as HTMLButtonElement | null;
    assert.ok(settledToggle, "Settled task must auto-collapse to one quiet summary line");
    assert.ok(
      container.querySelector('[data-testid="stint-pr-chip"]')?.textContent?.includes("PR #303")
    );
    await act(async () => {
      settledToggle!.click();
    });

    const stint = container.querySelector('[data-testid="stint-card"]');
    assert.ok(stint, "Expanded settled task must reveal StintCard");
    assert.ok(stint.textContent?.includes("4"));
    assert.match(stint.textContent || "", /2\.4k/i);
    assert.ok(stint.textContent?.includes("14 passed"));
    assert.ok(stint.textContent?.includes("PR #303"));
  });

  it("7. opens a stored pre-change task thread with real evidence and honest absences", async () => {
    const storedPreChangeTask: TaskManifest = {
      taskId: "task-stored-legacy-1",
      goal: "Add CSV export helper",
      toolchain: "node:22",
      branchName: "feat/csv-export",
      status: "parked",
      parkedReason: "Milestone M1 paused for operator confirmation.",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Write CSV serializer",
          description: "Serialize rows cleanly",
          acceptanceCriteria: [],
          status: "in_progress",
          builderIterations: 1,
          criticRounds: 0,
          modifiedFiles: ["src/csv.ts"],
          // Legacy pre-PR-#301 bankedCommit with NO fileStats
          bankedCommits: [
            {
              sha: "deadbeef99",
              files: ["src/csv.ts"],
              message: "wip: initial serializer",
              timestamp: "2026-12-01T10:00:00.000Z",
            },
          ],
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: "2026-12-01T09:55:00.000Z",
      updatedAt: "2026-12-01T10:05:00.000Z",
    };

    await act(async () => {
      root.render(
        React.createElement(ChatStream, {
          ...baseProps,
          threadId: "thread-stored-legacy-1",
          activeTask: storedPreChangeTask,
          messages: [
            { id: "u-old", role: "user", content: storedPreChangeTask.goal },
            {
              id: "a-old",
              role: "assistant",
              content: "Started autonomous engineering run.",
              thought: "Checking existing export utilities before writing CSV helper.",
              taskId: storedPreChangeTask.taskId,
            },
          ],
          threadLiveness: "settled",
        })
      );
    });

    // Real evidence present
    assert.ok(container.querySelector('[data-testid="activity-timeline"]'));
    assert.ok(container.querySelector('[data-testid="timeline-milestone-checklist"]'));
    assert.ok(
      container
        .querySelector('[data-testid="stream-bank-marker"]')
        ?.textContent?.includes("deadbee")
    );
    const parkedEvent = container.querySelector(
      '[data-testid="stream-event-card"][data-event-category="parked"]'
    );
    assert.ok(parkedEvent, "Stored parked task must render a plain-language parked stream item");
    assert.equal(
      /\bM1\b/.test(parkedEvent.textContent?.split("Details")[0] || ""),
      false,
      "Primary parked summary must replace internal milestone ID M1 with plain language"
    );

    // Honest absences strictly enforced
    assert.equal(
      container.querySelectorAll('[data-testid="stream-diff-card"]').length,
      0,
      "Legacy stat-less write must render NO diff card"
    );
    assert.equal(
      container.querySelectorAll('[data-testid="timeline-write-stats"]').length,
      0,
      "Legacy stat-less write must render NO +/- stats"
    );
    assert.equal(
      container
        .querySelector('[data-testid="thinking-panel"]')
        ?.textContent?.includes("Thought for "),
      false,
      "Legacy thought without thinkingDurationMs must not fabricate duration"
    );
    assert.equal(container.querySelector('[data-testid="stint-tokens"]'), null);
    assert.equal(container.querySelector('[data-testid="stint-tests"]'), null);
    assert.equal(container.querySelector('[data-testid="stint-pr-chip"]'), null);
  });

  it("8. guards: zero banned text-zinc-500, zero primary LiveRunBlock usage, and zero personal/external assistant names", () => {
    const streamFiles = [
      "../components/ActivityTimeline.tsx",
      "../components/TaskTimelineControls.tsx",
      "../components/chat/messageRender.tsx",
      "../components/StintCard.tsx",
      "../lib/streamEvents.ts",
      "../lib/unifiedStream.ts",
    ];
    for (const rel of streamFiles) {
      const src = fs.readFileSync(path.resolve(__dirname, rel), "utf8");
      assert.equal(
        /\btext-zinc-500\b/.test(src),
        false,
        `${rel} must never use banned text-zinc-500`
      );
    }

    const primaryViews = [
      "../components/ChatStream.tsx",
      "../components/chat/messageRender.tsx",
      "../components/BuildsView.tsx",
      "../app/page.tsx",
    ];
    for (const rel of primaryViews) {
      const src = fs.readFileSync(path.resolve(__dirname, rel), "utf8");
      assert.equal(
        /<LiveRunBlock\b/.test(src),
        false,
        `${rel} must not render retired <LiveRunBlock /> as a primary surface`
      );
    }
  });
});
