import { test, expect } from "@playwright/test";
import { setupStubbedEngineRoutes } from "./helpers/mockEngine";

function buildActiveTaskFixture(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  const startedAt = new Date(now - 292_000).toISOString();
  const updatedAt = new Date(now - 2_000).toISOString();
  return {
    taskId: "task-e2e-api-1",
    threadId: "thread-e2e-api-1",
    goal: "Unify task thread rendering on ActivityTimeline",
    toolchain: "node:22",
    scope: "PROJECT",
    branchName: "feat/task-e2e-timeline",
    status: "active",
    currentMilestoneIndex: 1,
    builderThinking: "Reviewing timeline rail alignment and server stall-state contract.",
    builderActivity: {
      taskId: "task-e2e-api-1",
      threadId: "thread-e2e-api-1",
      milestoneId: "M2",
      phase: "thinking",
      activity: "Analyzing: integrating milestone checklist onto timeline rail",
      lastActivityAt: updatedAt,
      lastActivityAtMs: now - 2_000,
      bankedCommitCount: 1,
    },
    milestones: [
      {
        id: "M1",
        title: "Bind server stall-state contract",
        description: "Pure UI rendering with zero stall math",
        acceptanceCriteria: [],
        status: "completed",
        builderIterations: 1,
        criticRounds: 1,
        criticScore: 96,
        criticVerdict: "PASS",
        modifiedFiles: ["lib/stallState.ts"],
        bankedCommits: [
          {
            sha: "1111aaaa",
            files: ["lib/stallState.ts"],
            message: "wip(M1): bank stallState.ts",
            timestamp: new Date(now - 120_000).toISOString(),
          },
        ],
        diffSummary: "@@ -0,0 +1,2 @@\n+export type StallState = 'active_thinking';\n",
      },
      {
        id: "M2",
        title: "Render task threads on ActivityTimeline",
        description: "Reuse ActivityTimeline, ThinkingPreviewBlock, and StintCard",
        acceptanceCriteria: [],
        status: "in_progress",
        builderIterations: 1,
        criticRounds: 0,
        builderThinking: "Attaching live-preview thinking to active milestone work.",
      },
      {
        id: "M3",
        title: "Verify mobile viewport parity",
        description: "Check zero overflow and dark/light contrast",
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
        timestamp: startedAt,
        role: "planner",
        message: "Decomposed goal into 3 milestones.",
      },
      {
        timestamp: updatedAt,
        role: "builder",
        message: "Analyzing: integrating milestone checklist onto timeline rail",
      },
    ],
    startedAt,
    updatedAt,
    ...overrides,
  };
}

test.describe("Task thread unified ActivityTimeline & server stall-state acceptance", () => {
  test("API-launched task renders ActivityTimeline, milestone checklist, live thinking, and no Stalled banner while active at 292s", async ({
    page,
  }) => {
    const task = buildActiveTaskFixture();
    const thread = {
      id: "thread-e2e-api-1",
      title: "API-launched task thread",
      status: "running",
      liveness: "alive",
      taskId: task.taskId,
      scope: "PROJECT",
      model: "swift-15-27b-mtp",
      reasoningEffort: "high",
      createdAt: task.startedAt,
      updatedAt: task.updatedAt,
      builderActivity: task.builderActivity,
      messages: [
        {
          id: "u-api-1",
          role: "user",
          content: task.goal,
          timestamp: task.startedAt,
        },
        {
          id: "a-api-1",
          role: "assistant",
          content: "Started autonomous engineering run (3 milestones).",
          taskId: task.taskId,
          timestamp: task.startedAt,
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [thread] });
    await page.route("**/api/threads/thread-e2e-api-1**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          thread,
          task,
          activeTurn: null,
          builderActivity: task.builderActivity,
        }),
      });
    });
    await page.route("**/api/tasks**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          task,
          activeTask: task,
          tasks: [task],
          builderActivity: task.builderActivity,
        }),
      });
    });

    await page.goto("/?thread=thread-e2e-api-1");

    await expect(page.getByTestId("header-now-line")).toBeVisible();
    await expect(page.getByTestId("now-line-stalled")).toHaveCount(0);
    await expect(page.getByTestId("activity-timeline")).toBeVisible();
    await expect(page.getByTestId("timeline-milestone-checklist")).toBeVisible();
    await expect(page.getByTestId("timeline-milestone-row")).toHaveCount(3);
    await expect(page.getByTestId("thinking-panel").first()).toBeVisible();
    await expect(page.getByTestId("running-pill")).toHaveCount(0);

    // Zero horizontal overflow on mobile/desktop viewports
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(2);
  });

  test("App-UI-launched task (/build) renders the same unified ActivityTimeline with no Stalled banner while active", async ({
    page,
  }) => {
    const uiTask = buildActiveTaskFixture({
      taskId: "task-e2e-ui-1",
      threadId: "thread-e2e-ui-1",
      goal: "Build mobile timeline widget",
    });
    const uiThread = {
      id: "thread-e2e-ui-1",
      title: "Build mobile timeline widget",
      status: "active",
      liveness: "alive",
      taskId: uiTask.taskId,
      scope: "PROJECT",
      model: "swift-15-27b-mtp",
      reasoningEffort: "high",
      createdAt: uiTask.startedAt,
      updatedAt: uiTask.updatedAt,
      builderActivity: uiTask.builderActivity,
      messages: [
        { id: "u-ui-1", role: "user", content: uiTask.goal, timestamp: uiTask.startedAt },
        {
          id: "a-ui-1",
          role: "assistant",
          content: "Started autonomous engineering run.",
          taskId: uiTask.taskId,
          timestamp: uiTask.startedAt,
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [] });
    await page.route("**/api/threads", async (route) => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON() as { action?: string } | null;
        if (body?.action === "launchTask") {
          await route.fulfill({
            status: 201,
            contentType: "application/json",
            body: JSON.stringify({ thread: uiThread, task: uiTask }),
          });
          return;
        }
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ threads: [uiThread] }),
      });
    });
    await page.route("**/api/threads/thread-e2e-ui-1**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          thread: uiThread,
          task: uiTask,
          activeTurn: null,
          builderActivity: uiTask.builderActivity,
        }),
      });
    });
    await page.route("**/api/tasks**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          task: uiTask,
          activeTask: uiTask,
          tasks: [uiTask],
          builderActivity: uiTask.builderActivity,
        }),
      });
    });

    await page.goto("/");
    const composer = page.locator("textarea").first();
    await composer.fill("/build Build mobile timeline widget");
    await composer.press("Enter");

    await expect(page.getByTestId("header-now-line")).toBeVisible();
    await expect(page.getByTestId("now-line-stalled")).toHaveCount(0);
    await expect(page.getByTestId("activity-timeline")).toBeVisible();
    await expect(page.getByTestId("timeline-milestone-checklist")).toBeVisible();
    await expect(page.getByTestId("thinking-panel").first()).toBeVisible();
    await expect(page.getByTestId("running-pill")).toHaveCount(0);
  });

  test("Resumed task thread renders the same unified timeline and shows StintCard when completed", async ({
    page,
  }) => {
    const completedTask = buildActiveTaskFixture({
      taskId: "task-e2e-resumed-1",
      threadId: "thread-e2e-resumed-1",
      status: "completed",
      completedAt: new Date().toISOString(),
      prUrl: "https://github.com/ZackMcColgan/local-agentic-sandbox/pull/305",
      testSummary: { passed: 18, failed: 0 },
      milestones: buildActiveTaskFixture().milestones.map((m) => ({
        ...m,
        status: "completed",
      })),
    });
    const resumedThread = {
      id: "thread-e2e-resumed-1",
      title: "Resumed task thread",
      status: "completed",
      liveness: "settled",
      taskId: completedTask.taskId,
      resumedFromThreadId: "thread-e2e-orig-1",
      autoResumeCount: 1,
      model: "swift-15-27b-mtp",
      reasoningEffort: "high",
      createdAt: completedTask.startedAt,
      updatedAt: completedTask.updatedAt,
      messages: [
        {
          id: "u-r-1",
          role: "user",
          content: completedTask.goal,
          timestamp: completedTask.startedAt,
        },
        {
          id: "a-r-1",
          role: "assistant",
          content: "Task completed successfully! All 3 milestones verified.",
          taskId: completedTask.taskId,
          timestamp: completedTask.updatedAt,
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [resumedThread] });
    await page.route("**/api/threads/thread-e2e-resumed-1**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          thread: resumedThread,
          task: completedTask,
          activeTurn: null,
          builderActivity: null,
        }),
      });
    });

    await page.goto("/?thread=thread-e2e-resumed-1");

    const summaryToggle = page.getByTestId("turn-summary-toggle").last();
    await expect(summaryToggle).toBeVisible();
    await expect(summaryToggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("stint-pr-chip")).toContainText("PR #305");

    await summaryToggle.click();
    await expect(page.getByTestId("activity-timeline")).toBeVisible();
    await expect(page.getByTestId("timeline-milestone-checklist")).toBeVisible();
    await expect(page.getByTestId("stint-card")).toBeVisible();
    await expect(page.getByTestId("stint-pr-chip")).toContainText("PR #305");
    await expect(page.getByTestId("assistant-summary-content")).toContainText(
      "Task completed successfully!"
    );
    await expect(page.getByTestId("now-line-stalled")).toHaveCount(0);
  });

  test("Genuinely inactive run flagged by server displays Stalled in header now-line", async ({
    page,
  }) => {
    const staleIso = new Date(Date.now() - 900_000).toISOString();
    const stalledTask = buildActiveTaskFixture({
      taskId: "task-e2e-stalled-1",
      threadId: "thread-e2e-stalled-1",
      builderActivity: undefined,
      updatedAt: staleIso,
    });
    const stalledThread = {
      id: "thread-e2e-stalled-1",
      title: "Stalled task thread",
      status: "running",
      liveness: "stalled",
      taskId: stalledTask.taskId,
      model: "swift-15-27b-mtp",
      reasoningEffort: "high",
      createdAt: stalledTask.startedAt,
      updatedAt: staleIso,
      messages: [
        { id: "u-s-1", role: "user", content: stalledTask.goal, timestamp: stalledTask.startedAt },
        {
          id: "a-s-1",
          role: "assistant",
          content: "Started autonomous engineering run.",
          taskId: stalledTask.taskId,
          timestamp: stalledTask.startedAt,
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [stalledThread] });
    await page.route("**/api/threads/thread-e2e-stalled-1**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          thread: stalledThread,
          task: stalledTask,
          activeTurn: null,
          builderActivity: null,
        }),
      });
    });
    await page.route("**/api/tasks**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          task: stalledTask,
          activeTask: stalledTask,
          tasks: [stalledTask],
          builderActivity: null,
        }),
      });
    });

    await page.goto("/?thread=thread-e2e-stalled-1");

    await expect(page.getByTestId("header-now-line")).toBeVisible();
    await expect(page.getByTestId("now-line-stalled")).toBeVisible();
    await expect(page.getByTestId("now-line-stalled")).toContainText("Stalled");
  });
});
