import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { setupStubbedEngineRoutes } from "./helpers/mockEngine";

const SCREENSHOT_OUT_DIR =
  process.env.PR3_SCREENSHOT_DIR ||
  path.resolve(__dirname, "../../../..", "sandbox-ui-pr3-20261231", "screenshots");

const LONG_TRACES = Array.from({ length: 6 }, (_, i) => ({
  tool: "host_run_powershell",
  tier: "host",
  args: { command: `Get-Service Service${i + 1}` },
  result: { ok: true, exitCode: 0, stdout: "Running" },
  durationMs: 180 + i * 40,
  timestamp: new Date(Date.parse("2026-12-31T12:00:00.000Z") + i * 1000).toISOString(),
  round: 1,
}));

async function setupPr3Thread(
  page: Page,
  config: {
    messages: Array<Record<string, unknown>>;
    approvals?: Array<Record<string, unknown>>;
    theme: "dark" | "light";
  }
) {
  const nowIso = "2026-12-31T12:01:00.000Z";
  await setupStubbedEngineRoutes(page);
  await page.emulateMedia({ colorScheme: config.theme });
  await page.addInitScript((t) => {
    try {
      window.localStorage.setItem("theme", t);
    } catch {}
  }, config.theme);

  const threadRecord = {
    id: "thread-pr3-chat-feed",
    title: "PR3 chat feed proof",
    status: "active",
    model: "swift-15-27b-mtp",
    reasoningEffort: "medium",
    hostAccess: true,
    createdAt: nowIso,
    updatedAt: nowIso,
    messages: config.messages,
  };

  await page.route("**/api/threads", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          threads: [
            {
              id: threadRecord.id,
              title: threadRecord.title,
              status: threadRecord.status,
              model: threadRecord.model,
              reasoningEffort: threadRecord.reasoningEffort,
              hostAccess: true,
              createdAt: nowIso,
              updatedAt: nowIso,
              messageCount: config.messages.length,
              lastMessagePreview: "PR3 proof",
            },
          ],
        }),
      });
      return;
    }
    await route.continue();
  });

  await page.route(`**/api/threads/${threadRecord.id}**`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ thread: threadRecord, task: null, activeTurn: null }),
    });
  });

  await page.route("**/api/host/status*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ hostAccess: true, runnerAvailable: true, runnerState: "READY" }),
    });
  });

  await page.route("**/api/host/approvals*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ approvals: config.approvals ?? [] }),
    });
  });

  await page.goto(`/?thread=${threadRecord.id}`);
  await page.evaluate((t) => {
    const html = document.documentElement;
    html.setAttribute("data-theme", t);
    html.classList.toggle("dark", t === "dark");
    html.classList.toggle("light", t === "light");
  }, config.theme);
}

test.describe("UI PR3 — Chat Feed + Safety", () => {
  test.beforeAll(() => {
    fs.mkdirSync(SCREENSHOT_OUT_DIR, { recursive: true });
  });

  test("mobile dark: #101f17 user bubble, 3-slot assistant turn with quiet footer, code copy, sticky table, and safe link", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-dark", "Runs mobile portrait dark proof once");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

    await setupPr3Thread(page, {
      theme: "dark",
      messages: [
        {
          id: "u-1",
          role: "user",
          content: "Show the service status summary with a code snippet and table.",
          timestamp: "2026-12-31T12:00:00.000Z",
        },
        {
          id: "a-1",
          role: "assistant",
          content: [
            "All checks passed. See [status docs](https://example.com/status).",
            "",
            "```ts",
            "export const status = 'healthy';",
            "console.log('ready:', status);",
            "```",
            "",
            "| Service | Status | Latency | Notes |",
            "| --- | --- | --- | --- |",
            "| web-ui | Healthy | 18 ms | OLED canvas #000000 |",
            "| mcp-server | Healthy | 24 ms | Tool routing ok |",
            "| host-bridge | Ready | 41 ms | Approval policy active |",
          ].join("\n"),
          durationMs: 14_000,
          outputTokens: 640,
          roundPromptTokens: [3200],
          roundGenerationMs: [3500],
          traces: LONG_TRACES,
          timestamp: "2026-12-31T12:00:14.000Z",
        },
      ],
    });

    // User bubble exact #101f17 = rgb(16, 31, 23)
    const bubble = page.getByTestId("user-message-bubble").first();
    await expect(bubble).toBeVisible();
    const bubbleBg = await bubble.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bubbleBg).toBe("rgb(16, 31, 23)");

    // Slot 1: collapsed trace row
    await expect(page.getByTestId("turn-summary-toggle").first()).toBeVisible();
    await expect(page.getByTestId("turn-summary-toggle").first()).toContainText("6 actions");

    // Slot 2: rich body + copy button + table + safe link
    const assistantBody = page.getByTestId("assistant-summary-content").first();
    await expect(assistantBody).toBeVisible();
    const copyCodeBtn = assistantBody.getByTestId("code-copy-btn").first();
    await copyCodeBtn.click();
    await expect(copyCodeBtn).toContainText("Copied");
    await expect(assistantBody.getByTestId("markdown-table-wrapper")).toBeVisible();
    await expect(assistantBody.locator('a[href="https://example.com/status"]')).toHaveAttribute(
      "rel",
      "noopener noreferrer"
    );

    // Slot 3: quiet footer with stats + copy + time
    const footer = page.getByTestId("assistant-footer").first();
    await expect(footer).toBeVisible();
    await expect(footer.getByTestId("copy-response-btn")).toBeVisible();
    await expect(footer.getByTestId("assistant-footer-stats")).toContainText("14s");
    await expect(footer.getByTestId("assistant-footer-stats")).toContainText("640 tok");
    await expect(footer.getByTestId("assistant-footer-time")).toBeVisible();

    // No horizontal page overflow
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);

    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "pr3-dark-3slot-feed.png"),
      fullPage: false,
    });
  });

  test("mobile dark: amber ApprovalCard (timer paused free) and coral hard-block card (no approve)", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-dark", "Runs mobile portrait safety proof once");
    await page.setViewportSize({ width: 390, height: 844 });

    await setupPr3Thread(page, {
      theme: "dark",
      messages: [
        {
          id: "u-sec",
          role: "user",
          content: "Restart the service and inspect the login form.",
          timestamp: "2026-12-31T12:00:00.000Z",
        },
        {
          id: "a-sec",
          role: "assistant",
          content: "One action is paused for your approval, and one action was hard-blocked.",
          durationMs: 8_000,
          outputTokens: 120,
          timestamp: "2026-12-31T12:00:08.000Z",
        },
      ],
      approvals: [
        {
          id: "app-amber-1",
          threadId: "thread-pr3-chat-feed",
          tool: "host_run_powershell",
          args: { command: "Restart-Service DemoService" },
          riskReason: "Restarts the local service.",
          status: "pending",
          timerPaused: true,
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 30_000,
        },
      ],
    });

    const card = page.getByTestId("host-approval-card").first();
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute("data-status-tone", "amber");
    await expect(card.getByTestId("host-approval-countdown")).toContainText("Timer paused");
    await expect(card.getByTestId("host-approve-btn")).toContainText("Approve once");
    await expect(card.getByTestId("host-deny-btn")).toBeVisible();

    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "pr3-dark-approval-amber.png"),
      fullPage: false,
    });
  });

  test("mobile light: amber ApprovalCard (timer paused free)", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-light", "Runs mobile portrait light proof once");
    await page.setViewportSize({ width: 390, height: 844 });

    await setupPr3Thread(page, {
      theme: "light",
      messages: [
        {
          id: "u-sec-l",
          role: "user",
          content: "Restart the service.",
          timestamp: "2026-12-31T12:00:00.000Z",
        },
        {
          id: "a-sec-l",
          role: "assistant",
          content: "Waiting for your approval before restarting the service.",
          durationMs: 8_000,
          outputTokens: 120,
          timestamp: "2026-12-31T12:00:08.000Z",
        },
      ],
      approvals: [
        {
          id: "app-amber-l1",
          threadId: "thread-pr3-chat-feed",
          tool: "host_run_powershell",
          args: { command: "Restart-Service DemoService" },
          riskReason: "Restarts the local service.",
          status: "pending",
          timerPaused: true,
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 30_000,
        },
      ],
    });

    const card = page.getByTestId("host-approval-card").first();
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute("data-status-tone", "amber");
    await expect(card.getByTestId("host-approval-countdown")).toContainText("Timer paused");
    await expect(card.getByTestId("host-approve-btn")).toContainText("Approve once");
    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "pr3-light-approval-amber.png"),
      fullPage: false,
    });
  });

  test("mobile dark: hard-block card renders exclusive coral with zero approve button", async ({
    page,
  }, testInfo) => {
    test.skip(
      testInfo.project.name !== "mobile-dark",
      "Runs mobile portrait hard-block proof once"
    );
    await page.setViewportSize({ width: 390, height: 844 });

    await setupPr3Thread(page, {
      theme: "dark",
      messages: [
        {
          id: "u-hb",
          role: "user",
          content: "Type into the banking password field.",
          timestamp: "2026-12-31T12:00:00.000Z",
        },
        {
          id: "a-hb",
          role: "assistant",
          content: "Stopped at credential field.",
          status: "error",
          timestamp: "2026-12-31T12:00:02.000Z",
        },
      ],
      approvals: [
        {
          id: "hb-1",
          threadId: "thread-pr3-chat-feed",
          tool: "browser_act",
          args: { url: "https://bank.example/login" },
          riskReason: "Credential field blocked by safety policy.",
          hardBlocked: true,
          blockCode: "CREDENTIAL_FIELD_BLOCKED",
          status: "blocked",
        },
      ],
    });

    const errBadge = page.getByTestId("message-status-badge").first();
    await expect(errBadge).toBeVisible();
    await expect(errBadge).toHaveAttribute("data-status-tone", "coral");
    await expect(errBadge).toContainText("Error");

    const hbCard = page.getByTestId("host-hard-block-card").first();
    await expect(hbCard).toBeVisible();
    await expect(hbCard).toHaveAttribute("data-status-tone", "coral");
    await expect(hbCard).toContainText("Hard-blocked");
    await expect(hbCard).toContainText("CREDENTIAL_FIELD_BLOCKED");
    await expect(hbCard.getByTestId("host-approve-btn")).toHaveCount(0);
    await expect(hbCard.getByTestId("host-allow-domain-btn")).toHaveCount(0);

    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "pr3-dark-hard-block-coral.png"),
      fullPage: false,
    });
  });
});
