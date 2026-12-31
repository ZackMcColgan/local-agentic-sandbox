import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { setupStubbedEngineRoutes } from "./helpers/mockEngine";

// Valid 16x10 PNG swatch (emerald gradient-ish solid card) for visual gate thumb verification
const SAMPLE_VISUAL_GATE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAKCAYAAAC9vt6cAAAAJ0lEQVR42mNgYGD4z0AEYBxVSF+FNAZGRkZGBhK1M9DVIaMb4QIAx9cC8f22f5gAAAAASUVORK5CYII=";

const SHOTS_DIR = path.resolve(__dirname, "..", "..", "test-results", "phased-build-view-shots");

function build250CallTraces() {
  const baseMs = Date.now() - 180_000;
  const traces: Array<Record<string, unknown>> = [];

  for (let i = 0; i < 248; i++) {
    const ts = new Date(baseMs + i * 500).toISOString();
    const bucket = i < 90 ? 0 : i < 190 ? 1 : 2;
    if (bucket === 0) {
      traces.push({
        tool: i % 4 === 0 ? "grep_search" : "workspace_read_file",
        args:
          i % 4 === 0
            ? { query: `symbol_${i % 12}` }
            : { path: `web-ui/components/Module${i % 18}.tsx` },
        result: { ok: true, content: `// read result ${i}` },
        durationMs: 18 + (i % 10),
        timestamp: ts,
        round: 1,
      });
    } else if (bucket === 1) {
      traces.push({
        tool: "workspace_patch_file",
        args: {
          path: `web-ui/lib/feature-${i % 8}.ts`,
          oldString: `const v = ${i};`,
          newString: `const v = ${i + 1};`,
        },
        result: {
          addedLines: 3,
          removedLines: 1,
          diff: `@@ -1,2 +1,4 @@\n-const v = ${i};\n+const v = ${i + 1};\n+export const ok${i} = true;\n+export const tag${i} = "v2";`,
        },
        durationMs: 32,
        timestamp: ts,
        round: 2,
      });
    } else {
      const cmd = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; Set-Location 'C:\\repo\\web-ui'; npx tsx --test tests/check-${i % 6}.test.ts 2>&1`;
      traces.push({
        tool: "host_run_powershell",
        args: { command: cmd },
        result: { exitCode: 0, output: "24 tests passed, 0 failed" },
        durationMs: 140,
        timestamp: ts,
        round: 3,
      });
    }
  }

  // Call #249: visual gate screenshot
  traces.push({
    tool: "browser_screenshot",
    args: { label: "visual-gate-check.png" },
    result: { dataUrl: SAMPLE_VISUAL_GATE_PNG, passed: true },
    durationMs: 110,
    timestamp: new Date(baseMs + 248 * 500).toISOString(),
    round: 3,
  });

  // Call #250: PR created
  traces.push({
    tool: "host_run_powershell",
    args: { command: "gh pr create --base develop --title 'feat: phased build view'" },
    result: {
      exitCode: 0,
      output: "https://github.com/ZackMcColgan/local-agentic-sandbox/pull/405",
    },
    durationMs: 350,
    timestamp: new Date(baseMs + 249 * 500).toISOString(),
    round: 3,
  });

  return traces;
}

test.describe("Phased Build View — PR4 acceptance", () => {
  test.beforeAll(() => {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
  });

  test("250-call run collapses to <= 5 phase cards at 44px, with artifact chips, CMD/OUT RAW toggle, and visual gate lightbox", async ({
    page,
  }, testInfo) => {
    const traces = build250CallTraces();
    const ts = new Date().toISOString();
    const thread = {
      id: "thread-e2e-phased-250",
      title: "Phased build view 250 calls",
      status: "completed",
      liveness: "settled",
      model: "swift-15-27b-mtp",
      reasoningEffort: "high",
      createdAt: ts,
      updatedAt: ts,
      messages: [
        {
          id: "u-p-1",
          role: "user",
          content: "Build and verify the phased trace view",
          timestamp: ts,
        },
        {
          id: "a-p-1",
          role: "assistant",
          content: "Completed all 250 tool calls across Explore, Edit, and Verify phases.",
          durationMs: 125_000,
          outputTokens: 1850,
          roundGenerationMs: [12000],
          timestamp: ts,
          traces,
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [thread] });
    await page.route("**/api/threads/thread-e2e-phased-250**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ thread, task: null, activeTurn: null }),
      });
    });

    await page.goto("/?thread=thread-e2e-phased-250");
    const summaryToggle = page.getByTestId("turn-summary-toggle").last();
    await expect(summaryToggle).toBeVisible();
    await summaryToggle.click();

    await expect(page.getByTestId("phased-build-view")).toBeVisible();
    const phaseCards = page.getByTestId("phase-card");
    const phaseCount = await phaseCards.count();
    expect(phaseCount).toBeGreaterThanOrEqual(1);
    expect(phaseCount).toBeLessThanOrEqual(5);

    // Every done phase auto-collapses to 44px height
    for (let i = 0; i < phaseCount; i++) {
      const card = phaseCards.nth(i);
      await expect(card).toHaveAttribute("data-collapsed", "true");
      const headerBox = await card.getByTestId("phase-header").boundingBox();
      expect(headerBox).not.toBeNull();
      expect(Math.round(headerBox!.height)).toBe(44);
    }

    // Artifact chips visible (Files, Tests, Shots, PR)
    await expect(page.getByTestId("artifact-chip-files")).toBeVisible();
    await expect(page.getByTestId("artifact-chip-tests")).toContainText("24 pass");
    await expect(page.getByTestId("artifact-chip-shots")).toContainText("Shots · 1");
    await expect(page.getByTestId("artifact-chip-pr")).toContainText("PR #405");

    // Capture collapsed 250-call view screenshot
    await page.screenshot({
      path: path.join(SHOTS_DIR, `phased-250-collapsed-${testInfo.project.name}.png`),
      fullPage: false,
    });

    // Click Shots chip to jump/expand Verify phase and inspect inline screenshot thumb
    await page.getByTestId("artifact-chip-shots").click();
    const thumb = page.getByTestId("visual-gate-thumb").first();
    await expect(thumb).toBeVisible();

    // Expand a PowerShell verify entry and verify CMD/OUT drawer + RAW toggle
    const psRowBtn = page.locator('button[aria-label="Tool: host_run_powershell"]').first();
    await psRowBtn.click();
    const cmdPre = page.getByTestId("cmd-out-cmd").first();
    await expect(cmdPre).toBeVisible();
    await expect(cmdPre).not.toContainText("$ErrorActionPreference");
    await page.getByTestId("cmd-out-raw-toggle").first().click();
    await expect(cmdPre).toContainText("$ErrorActionPreference");

    await page.screenshot({
      path: path.join(SHOTS_DIR, `phased-verify-expanded-${testInfo.project.name}.png`),
      fullPage: false,
    });

    // Clicking screenshot thumb opens lightbox
    await thumb.click();
    await expect(page.getByTestId("visual-gate-lightbox")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("visual-gate-lightbox")).toHaveCount(0);

    // Zero horizontal overflow
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(2);
  });

  test("active running build task expands active phase and renders Pause/Stop ONCE inside it", async ({
    page,
  }, testInfo) => {
    const now = Date.now();
    const startedAt = new Date(now - 65_000).toISOString();
    const activeTraces = [
      {
        tool: "workspace_read_file",
        args: { path: "web-ui/components/ActivityTimeline.tsx" },
        durationMs: 12,
        timestamp: startedAt,
        round: 1,
      },
      {
        tool: "workspace_read_file",
        args: { path: "web-ui/lib/activityTimeline.ts" },
        durationMs: 15,
        timestamp: startedAt,
        round: 1,
      },
      {
        tool: "workspace_patch_file",
        args: { path: "web-ui/lib/traceNormalizer.ts" },
        result: {
          addedLines: 40,
          removedLines: 0,
          diff: "@@ -0,0 +1,2 @@\n+export const ok = 1;\n",
        },
        durationMs: 28,
        timestamp: new Date(now - 40_000).toISOString(),
        round: 2,
      },
      {
        tool: "workspace_patch_file",
        args: { path: "web-ui/components/PhasedBuildView.tsx" },
        result: {
          addedLines: 60,
          removedLines: 0,
          diff: "@@ -0,0 +1,2 @@\n+export const view = 1;\n",
        },
        durationMs: 30,
        timestamp: new Date(now - 30_000).toISOString(),
        round: 2,
      },
      {
        tool: "browser_screenshot",
        args: { label: "active-visual-gate.png" },
        result: { dataUrl: SAMPLE_VISUAL_GATE_PNG, passed: true },
        durationMs: 90,
        timestamp: new Date(now - 10_000).toISOString(),
        round: 3,
      },
      {
        tool: "host_run_powershell",
        args: { command: "npx playwright test" },
        status: "running",
        timestamp: new Date(now - 4_000).toISOString(),
        round: 3,
      },
    ];

    const task = {
      taskId: "task-e2e-phased-live",
      threadId: "thread-e2e-phased-live",
      goal: "Ship phased build feed",
      toolchain: "node:22",
      scope: "PROJECT",
      branchName: "feat/ui-phased-feed",
      status: "active",
      currentMilestoneIndex: 1,
      milestones: [
        {
          id: "M1",
          title: "Add traceNormalizer",
          description: "Normalize and group traces",
          acceptanceCriteria: [],
          status: "completed",
          builderIterations: 1,
          criticRounds: 0,
        },
        {
          id: "M2",
          title: "Wire PhasedBuildView",
          description: "Verify with Playwright",
          acceptanceCriteria: [],
          status: "in_progress",
          builderIterations: 1,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [{ timestamp: startedAt, role: "planner", message: "Planned 2 milestones." }],
      startedAt,
      updatedAt: new Date(now - 1_000).toISOString(),
    };

    const thread = {
      id: "thread-e2e-phased-live",
      title: "Live phased build",
      status: "running",
      liveness: "alive",
      taskId: task.taskId,
      model: "swift-15-27b-mtp",
      reasoningEffort: "high",
      createdAt: startedAt,
      updatedAt: task.updatedAt,
      messages: [
        { id: "u-pl-1", role: "user", content: task.goal, timestamp: startedAt },
        {
          id: "a-pl-1",
          role: "assistant",
          content: "Started autonomous engineering run (2 milestones).",
          taskId: task.taskId,
          timestamp: startedAt,
          traces: activeTraces,
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [thread] });
    await page.route("**/api/threads/thread-e2e-phased-live**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ thread, task, activeTurn: null }),
      });
    });
    await page.route("**/api/tasks**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ task, activeTask: task, tasks: [task] }),
      });
    });

    await page.goto("/?thread=thread-e2e-phased-live");
    await expect(page.getByTestId("phased-build-view")).toBeVisible();

    const cards = page.getByTestId("phase-card");
    const count = await cards.count();
    expect(count).toBeGreaterThanOrEqual(2);
    expect(count).toBeLessThanOrEqual(5);

    // Completed phases collapsed at 44px; final active phase expanded
    await expect(cards.nth(0)).toHaveAttribute("data-collapsed", "true");
    const last = cards.nth(count - 1);
    await expect(last).toHaveAttribute("data-phase-status", "active");
    await expect(last).toHaveAttribute("data-collapsed", "false");

    // Pause / Stop rendered EXACTLY ONCE inside active phase card
    await expect(page.getByRole("button", { name: "Pause", exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Stop run", exact: true })).toHaveCount(1);
    await expect(last.getByTestId("active-phase-controls")).toBeVisible();

    // Visual gate screenshot thumbnail visible inline inside expanded active phase
    await expect(last.getByTestId("visual-gate-thumb")).toBeVisible();

    await page.screenshot({
      path: path.join(SHOTS_DIR, `phased-active-live-${testInfo.project.name}.png`),
      fullPage: false,
    });

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(2);
  });
});
