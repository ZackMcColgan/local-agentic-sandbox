import { test, expect } from "@playwright/test";
import { setupStubbedEngineRoutes } from "./helpers/mockEngine";

test.describe("Unified conversational stream — mobile parity, live updates, stored threads, and Dec 7 gate replay", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    hasTouch: true,
    isMobile: true,
  });

  test("1. chat thread and launchTask thread render identical unified stream components with mobile parity", async ({
    page,
  }) => {
    const ts = new Date().toISOString();
    const sharedGoal = "Add counter helper in src/counter.ts";
    const sharedDiff = "@@ -1,1 +1,3 @@\n export const ok = true;\n+export const count = 2;\n";

    const chatThread = {
      id: "thread-e2e-parity-chat",
      title: "Parity chat thread",
      status: "completed",
      liveness: "settled",
      model: "qwen4-35b-a3b-ud-iq4_xs",
      reasoningEffort: "high",
      createdAt: ts,
      updatedAt: ts,
      messages: [
        { id: "u-chat-1", role: "user", content: sharedGoal, timestamp: ts },
        {
          id: "a-chat-1",
          role: "assistant",
          content: "Added the counter helper and verified tests pass.",
          thinkingSegments: [{ round: 1, text: "Reviewing src/counter.ts before patching." }],
          roundNarrations: [{ round: 1, text: "Patching counter module and running unit tests." }],
          roundGenerationMs: [2800],
          durationMs: 7200,
          outputTokens: 280,
          roundPromptTokens: [4200],
          timestamp: ts,
          traces: [
            {
              tool: "workspace_patch_file",
              args: { path: "src/counter.ts" },
              result: { addedLines: 2, removedLines: 0, diff: sharedDiff },
              durationMs: 110,
              timestamp: ts,
              round: 1,
            },
            {
              tool: "host_run_powershell",
              args: { command: "npm test" },
              result: { ok: true, output: "2 tests passed, 0 failed" },
              durationMs: 650,
              timestamp: ts,
              round: 1,
            },
          ],
        },
      ],
    };

    const taskFixture = {
      taskId: "task-e2e-parity-1",
      threadId: "thread-e2e-parity-task",
      goal: sharedGoal,
      toolchain: "node:22",
      scope: "PROJECT",
      branchName: "feat/parity-counter",
      status: "completed",
      currentMilestoneIndex: 1,
      milestones: [
        {
          id: "M1",
          title: "Add counter helper",
          description: "Export count in src/counter.ts",
          acceptanceCriteria: [],
          status: "completed",
          builderIterations: 1,
          criticRounds: 0,
          builderThinking: "Reviewing src/counter.ts before patching.",
          bankedCommits: [
            {
              sha: "ab12cd34ef",
              files: ["src/counter.ts"],
              message: "feat: add counter export",
              timestamp: ts,
              fileStats: [
                {
                  path: "src/counter.ts",
                  addedLines: 2,
                  removedLines: 0,
                  binary: false,
                  diff: sharedDiff,
                },
              ],
            },
          ],
          testsPassed: 2,
          testsFailed: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [
        {
          timestamp: ts,
          role: "builder",
          message: "Patching counter module and running unit tests.",
        },
      ],
      tokenEconomics: { rounds: 1, promptTokens: 4200, outputTokens: 280, compactions: 0 },
      roundPromptTokens: [4200],
      startedAt: new Date(Date.now() - 7200).toISOString(),
      updatedAt: ts,
      completedAt: ts,
    };

    const taskThread = {
      id: "thread-e2e-parity-task",
      title: "Parity task thread",
      status: "completed",
      liveness: "settled",
      taskId: taskFixture.taskId,
      model: "qwen4-35b-a3b-ud-iq4_xs",
      reasoningEffort: "high",
      createdAt: taskFixture.startedAt,
      updatedAt: ts,
      messages: [
        { id: "u-task-1", role: "user", content: sharedGoal, timestamp: taskFixture.startedAt },
        {
          id: "a-task-1",
          role: "assistant",
          content: "Added the counter helper and verified tests pass.",
          taskId: taskFixture.taskId,
          roundGenerationMs: [2800],
          durationMs: 7200,
          outputTokens: 280,
          roundPromptTokens: [4200],
          timestamp: ts,
          traces: [
            {
              tool: "host_run_powershell",
              args: { command: "npm test" },
              result: { ok: true, output: "2 tests passed, 0 failed" },
              durationMs: 650,
              timestamp: ts,
              round: 1,
            },
          ],
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [chatThread, taskThread] });
    await page.route("**/api/threads/thread-e2e-parity-chat**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ thread: chatThread, task: null, activeTurn: null }),
      });
    });
    await page.route("**/api/threads/thread-e2e-parity-task**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ thread: taskThread, task: taskFixture, activeTurn: null }),
      });
    });

    // Measure chat thread stream components on 390px mobile
    await page.goto("/?thread=thread-e2e-parity-chat");
    const chatSummaryToggle = page.getByTestId("turn-summary-toggle").last();
    await expect(chatSummaryToggle).toBeVisible();
    await expect(chatSummaryToggle).toHaveAttribute("aria-expanded", "false");
    await chatSummaryToggle.click();

    const chatStream = page.getByTestId("activity-timeline");
    await expect(chatStream).toBeVisible();
    await expect(chatStream).toHaveAttribute("data-stream-surface", "unified");
    await expect(page.getByTestId("thinking-panel")).toHaveCount(1);
    await expect(page.getByTestId("timeline-round-narration")).toHaveCount(1);
    await expect(page.getByTestId("stream-tool-card")).toHaveCount(2);
    await expect(page.getByTestId("stream-diff-card")).toHaveCount(1);
    await expect(page.getByTestId("stint-card")).toHaveCount(1);

    const chatCardBox = await page.getByTestId("stream-tool-card").first().boundingBox();
    const chatDiffBox = await page.getByTestId("stream-diff-card").first().boundingBox();
    const chatOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(chatOverflow).toBeLessThanOrEqual(2);

    // Measure launchTask thread stream components on 390px mobile
    await page.goto("/?thread=thread-e2e-parity-task");
    const taskSummaryToggle = page.getByTestId("turn-summary-toggle").last();
    await expect(taskSummaryToggle).toBeVisible();
    await expect(taskSummaryToggle).toHaveAttribute("aria-expanded", "false");
    await taskSummaryToggle.click();

    const taskStream = page.getByTestId("activity-timeline");
    await expect(taskStream).toBeVisible();
    await expect(taskStream).toHaveAttribute("data-stream-surface", "unified");
    await expect(page.getByTestId("thinking-panel")).toHaveCount(1);
    await expect(page.getByTestId("timeline-round-narration")).toHaveCount(1);
    await expect(page.getByTestId("stream-tool-card")).toHaveCount(2);
    await expect(page.getByTestId("stream-diff-card")).toHaveCount(1);
    await expect(page.getByTestId("stream-bank-marker").first()).toContainText("ab12cd3");
    await expect(page.getByTestId("stint-card")).toHaveCount(1);
    await expect(page.getByTestId("running-pill")).toHaveCount(0);

    const taskCardBox = await page.getByTestId("stream-tool-card").first().boundingBox();
    const taskDiffBox = await page.getByTestId("stream-diff-card").first().boundingBox();
    expect(chatCardBox).not.toBeNull();
    expect(taskCardBox).not.toBeNull();
    expect(Math.abs(chatCardBox!.width - taskCardBox!.width)).toBeLessThanOrEqual(4);
    expect(Math.abs(chatCardBox!.x - taskCardBox!.x)).toBeLessThanOrEqual(4);
    expect(chatDiffBox).not.toBeNull();
    expect(taskDiffBox).not.toBeNull();
    expect(Math.abs(chatDiffBox!.width - taskDiffBox!.width)).toBeLessThanOrEqual(4);

    const taskOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(taskOverflow).toBeLessThanOrEqual(2);
  });

  test("2. live task run updates edits, tool cards, and milestones in order without reload or duplicates", async ({
    page,
  }) => {
    const startIso = new Date(Date.now() - 25_000).toISOString();
    const step1Iso = new Date(Date.now() - 10_000).toISOString();
    const step2Iso = new Date(Date.now() - 2_000).toISOString();

    const makeLiveSnapshot = (stage: 1 | 2) => {
      const task = {
        taskId: "task-e2e-live-1",
        threadId: "thread-e2e-live-1",
        goal: "Build async host job status endpoint",
        toolchain: "node:22",
        branchName: "feat/live-stream-test",
        status: "active",
        currentMilestoneIndex: stage === 1 ? 0 : 1,
        builderActivity:
          stage === 1
            ? {
                taskId: "task-e2e-live-1",
                threadId: "thread-e2e-live-1",
                milestoneId: "M1",
                phase: "patching",
                activity: "Patching src/host/jobs.ts",
                targetFile: "src/host/jobs.ts",
                tool: "workspace_patch_file",
                lastActivityAt: step1Iso,
                lastActivityAtMs: Date.parse(step1Iso),
              }
            : {
                taskId: "task-e2e-live-1",
                threadId: "thread-e2e-live-1",
                milestoneId: "M2",
                phase: "testing",
                activity: "npx tsx --test tests/hostJobs.test.ts",
                tool: "host_run_powershell",
                lastActivityAt: step2Iso,
                lastActivityAtMs: Date.parse(step2Iso),
              },
        milestones: [
          {
            id: "M1",
            title: "Create job store",
            description: "Persist job state",
            acceptanceCriteria: [],
            status: stage === 1 ? "in_progress" : "completed",
            builderIterations: 1,
            criticRounds: stage === 1 ? 0 : 1,
            ...(stage === 2
              ? {
                  bankedCommits: [
                    {
                      sha: "feedface99",
                      files: ["src/host/jobs.ts"],
                      message: "feat: add job store",
                      timestamp: step2Iso,
                      fileStats: [
                        {
                          path: "src/host/jobs.ts",
                          addedLines: 14,
                          removedLines: 2,
                          binary: false,
                          diff: "@@ -1,2 +1,14 @@\n+export const jobs = [];\n",
                        },
                      ],
                    },
                  ],
                }
              : {}),
          },
          {
            id: "M2",
            title: "Verify polling endpoint",
            description: "Run test suite",
            acceptanceCriteria: [],
            status: stage === 1 ? "pending" : "in_progress",
            builderIterations: stage === 1 ? 0 : 1,
            criticRounds: 0,
          },
        ],
        checkpoints: [],
        ambiguityFlags: [],
        journal: [
          {
            timestamp: startIso,
            role: "planner",
            message: "Planned 2 milestones for job storage and status polling.",
          },
        ],
        startedAt: startIso,
        updatedAt: stage === 1 ? step1Iso : step2Iso,
      };
      const thread = {
        id: "thread-e2e-live-1",
        title: "Live task progression",
        status: "running",
        liveness: "alive",
        taskId: task.taskId,
        model: "qwen4-35b-a3b-ud-iq4_xs",
        reasoningEffort: "high",
        createdAt: startIso,
        updatedAt: task.updatedAt,
        builderActivity: task.builderActivity,
        messages: [
          { id: "u-l-1", role: "user", content: task.goal, timestamp: startIso },
          {
            id: "a-l-1",
            role: "assistant",
            content: "Started autonomous engineering run (2 milestones).",
            taskId: task.taskId,
            timestamp: startIso,
          },
        ],
      };
      return { thread, task };
    };

    let pollCount = 0;
    const initial = makeLiveSnapshot(1);
    await setupStubbedEngineRoutes(page, { threads: [initial.thread] });
    await page.route("**/api/threads/thread-e2e-live-1**", async (route) => {
      pollCount += 1;
      const snap = makeLiveSnapshot(pollCount >= 2 ? 2 : 1);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          thread: snap.thread,
          task: snap.task,
          activeTurn: null,
          builderActivity: snap.task.builderActivity,
        }),
      });
    });
    await page.route("**/api/tasks**", async (route) => {
      const snap = makeLiveSnapshot(pollCount >= 2 ? 2 : 1);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          task: snap.task,
          activeTask: snap.task,
          tasks: [snap.task],
          builderActivity: snap.task.builderActivity,
        }),
      });
    });

    await page.goto("/?thread=thread-e2e-live-1");

    await expect(page.getByTestId("stream-plan-prose")).toContainText("Planned 2 milestones");
    await expect(page.getByTestId("timeline-milestone-row")).toHaveCount(2);

    // Wait for live polling update (no reload!) to surface the banked diff card & running host job
    await expect(page.getByTestId("stream-diff-card")).toHaveCount(1, { timeout: 10_000 });
    await expect(page.getByTestId("stream-bank-marker").first()).toContainText("feedfac");
    await expect(page.getByTestId("stream-host-job-badge")).toHaveCount(1);
    await expect(page.getByTestId("stream-tool-card")).toHaveCount(2);
    await expect(page.getByTestId("timeline-milestone-row").nth(0)).toHaveAttribute(
      "data-milestone-status",
      "completed"
    );
    await expect(page.getByTestId("timeline-milestone-row").nth(1)).toHaveAttribute(
      "data-milestone-status",
      "in_progress"
    );
  });

  test("3. stored pre-change task thread opens in unified surface with real evidence and honest absences", async ({
    page,
  }) => {
    const legacyTask = {
      taskId: "task-e2e-stored-legacy",
      threadId: "thread-e2e-stored-legacy",
      goal: "Add CSV exporter module",
      toolchain: "node:22",
      branchName: "feat/csv-exporter",
      status: "parked",
      parkedReason: "Milestone M1 paused for review.",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Write CSV exporter",
          description: "Serialize rows into RFC4180 CSV",
          acceptanceCriteria: [],
          status: "in_progress",
          builderIterations: 1,
          criticRounds: 0,
          modifiedFiles: ["src/csv.ts"],
          bankedCommits: [
            {
              sha: "deadbeef123",
              files: ["src/csv.ts"],
              message: "wip: initial csv writer",
              timestamp: "2026-12-01T10:00:00.000Z",
            },
          ],
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: "2026-12-01T09:50:00.000Z",
      updatedAt: "2026-12-01T10:05:00.000Z",
    };

    const legacyThread = {
      id: "thread-e2e-stored-legacy",
      title: "Add CSV exporter module",
      status: "paused",
      liveness: "settled",
      taskId: legacyTask.taskId,
      model: "qwen4-35b-a3b-ud-iq4_xs",
      reasoningEffort: "medium",
      createdAt: legacyTask.startedAt,
      updatedAt: legacyTask.updatedAt,
      messages: [
        { id: "u-leg-1", role: "user", content: legacyTask.goal, timestamp: legacyTask.startedAt },
        {
          id: "a-leg-1",
          role: "assistant",
          content: "Started autonomous engineering run.",
          thought: "Inspecting export modules.",
          taskId: legacyTask.taskId,
          timestamp: legacyTask.updatedAt,
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [legacyThread] });
    await page.route("**/api/threads/thread-e2e-stored-legacy**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ thread: legacyThread, task: legacyTask, activeTurn: null }),
      });
    });

    await page.goto("/?thread=thread-e2e-stored-legacy");

    await expect(page.getByTestId("activity-timeline")).toHaveAttribute(
      "data-stream-surface",
      "unified"
    );
    await expect(page.getByTestId("timeline-milestone-checklist")).toBeVisible();
    await expect(page.getByTestId("stream-bank-marker").first()).toContainText("deadbee");
    await expect(page.getByTestId("stream-event-card")).toContainText("Run paused for review");

    // Honest absences: no diff card, no +N -M badge, no fabricated thinking duration
    await expect(page.getByTestId("stream-diff-card")).toHaveCount(0);
    await expect(page.getByTestId("timeline-write-stats")).toHaveCount(0);
    await expect(page.getByTestId("thinking-panel")).not.toContainText("Thought for ");
    await expect(page.getByTestId("stint-tokens")).toHaveCount(0);
  });

  test("4. Dec 7 proof run gate-rejection event replays as a plain-language stream item", async ({
    page,
  }) => {
    const ts = "2026-12-07T02:14:33.000Z";
    const dec7GateRaw =
      "Write gate L1 rejected src/host/jobs.ts:1:1: payload matches tool/patch envelope (patches/edits/hunks/diff/tool_calls) for non-JSON target.";

    const proofTask = {
      taskId: "task-1796618267216",
      threadId: "thread-e2e-dec7-proof",
      goal: "Add async host job execution queue",
      toolchain: "node:22",
      branchName: "feat/async-host-jobs",
      status: "blocked",
      autoResumeBlocked: true,
      parkedReason:
        "Circuit breaker tripped on M1: identical failure_signature (syntax_error:9f31a2c4e5b67890) occurred 2 consecutive times (cap K=2).",
      blockedRecord: {
        milestone: "M1",
        milestone_title: "Implement host job queue",
        cumulative_attempts: 2,
        milestone_bank_commits: 0,
        task_resume_count: 0,
        signature: "syntax_error:9f31a2c4e5b67890",
        command: "npx tsx --test tests/hostJobs.test.ts",
        stderr_excerpt: dec7GateRaw,
        git_diff_stat: "(no diff)",
        trigger: "consecutive_failure_signature",
        reason:
          "Circuit breaker tripped on M1: identical failure_signature (syntax_error:9f31a2c4e5b67890) occurred 2 consecutive times (cap K=2).",
        timestamp: ts,
      },
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Implement host job queue",
          description: "Track background host jobs cleanly",
          acceptanceCriteria: [],
          status: "failed",
          builderIterations: 2,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [
        {
          timestamp: ts,
          role: "builder",
          action: "write_gate_rejected",
          message: dec7GateRaw,
          data: { milestoneId: "M1", filePath: "src/host/jobs.ts" },
        },
      ],
      startedAt: "2026-12-07T02:00:00.000Z",
      updatedAt: ts,
      completedAt: ts,
    };

    const proofThread = {
      id: "thread-e2e-dec7-proof",
      title: "Async host job execution queue",
      status: "blocked",
      liveness: "settled",
      taskId: proofTask.taskId,
      model: "qwen4-35b-a3b-ud-iq4_xs",
      reasoningEffort: "high",
      createdAt: proofTask.startedAt,
      updatedAt: ts,
      messages: [
        { id: "u-p-1", role: "user", content: proofTask.goal, timestamp: proofTask.startedAt },
        {
          id: "a-p-1",
          role: "assistant",
          content: "Started autonomous engineering run.",
          taskId: proofTask.taskId,
          timestamp: ts,
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [proofThread] });
    await page.route("**/api/threads/thread-e2e-dec7-proof**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ thread: proofThread, task: proofTask, activeTurn: null }),
      });
    });

    await page.goto("/?thread=thread-e2e-dec7-proof");

    const gateCard = page.locator(
      '[data-testid="stream-event-card"][data-event-category="write_gate"]'
    );
    await expect(gateCard).toBeVisible();
    await expect(gateCard).toContainText("Write rejected — jobs.ts");
    await expect(gateCard).toContainText("patch wrapper instead of source code");

    const breakerCard = page.locator(
      '[data-testid="stream-event-card"][data-event-category="breaker"]'
    );
    await expect(breakerCard).toBeVisible();
    await expect(breakerCard).toContainText("Run stopped automatically");
    await expect(breakerCard).toContainText("Implement host job queue");

    // Primary text omits opaque internal IDs; technical details appear one tap down
    const breakerSummaryText = await breakerCard.locator("p").first().textContent();
    expect(breakerSummaryText || "").not.toMatch(/\bM1\b|\bL1\b|failure_signature|cap K=2/);

    await gateCard.locator("summary").click();
    await expect(gateCard.getByTestId("stream-event-details")).toBeVisible();
    await expect(gateCard.getByTestId("stream-event-details")).toContainText("src/host/jobs.ts");

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(2);
  });
});
