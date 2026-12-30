import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { setupStubbedEngineRoutes } from "./helpers/mockEngine";

const SCREENSHOT_OUT_DIR =
  process.env.CHAT_UX_SCREENSHOT_DIR ||
  path.resolve(__dirname, "../../../..", "sandbox-chat-ux-20261230", "screenshots");

const ELEVEN_COMMANDS = [
  "Get-Service PlexService",
  "Get-ItemProperty HKLM:\\SOFTWARE\\Plex",
  "Test-Path D:\\Transcode",
  "Get-Process Plex*",
  "Get-Content plex.log -Tail 80",
  "Get-CimInstance Win32_VideoController",
  "nvidia-smi --query-gpu=name,driver_version --format=csv",
  "Get-ChildItem C:\\ProgramData\\Plex\\Logs",
  "Select-String -Path plex.log -Pattern 'Hardware'",
  "Get-Acl D:\\Transcode",
  "Get-Volume D",
];

function makeElevenTraces(options?: { failIndex?: number }) {
  const baseMs = Date.parse("2026-12-30T17:00:00.000Z");
  return ELEVEN_COMMANDS.map((cmd, idx) => {
    const failed = options?.failIndex === idx;
    return {
      tool: "host_run_powershell",
      tier: "host",
      args: { command: cmd },
      result: failed
        ? {
            ok: false,
            exitCode: 1,
            error: "Exit code 1: AMD encoder device busy or inaccessible",
            stderr:
              "Exit code 1: AMD encoder device busy or inaccessible\nRetry after stopping active transcode.",
          }
        : { ok: true, exitCode: 0, stdout: "OK" },
      isError: failed,
      durationMs: 240 + idx * 90,
      timestamp: new Date(baseMs + idx * 3000).toISOString(),
      round: 1,
    };
  });
}

async function setupThreadRoutes(
  page: Page,
  config: {
    messages: Array<Record<string, unknown>>;
    approvals?: Array<Record<string, unknown>>;
    theme: "dark" | "light";
  }
) {
  const nowIso = new Date().toISOString();
  await setupStubbedEngineRoutes(page);

  await page.addInitScript((theme) => {
    try {
      window.localStorage.setItem("theme", theme);
      window.localStorage.setItem("chat-ux-proof", "1");
    } catch {}
  }, config.theme);

  const threadRecord = {
    id: "thread-chat-ux-proof",
    title: "Plex hardware transcoding check",
    status: "active",
    model: "swift-15-27b-mtp",
    reasoningEffort: "xhigh",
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
              lastMessagePreview: "Plex is running and claimed.",
            },
          ],
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, thread: threadRecord }),
    });
  });

  await page.route("**/api/threads/thread-chat-ux-proof*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        thread: threadRecord,
        activeTurn: null,
        task: null,
      }),
    });
  });

  await page.route("**/api/host/status*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        hostAccess: true,
        runnerAvailable: true,
        runnerState: "READY",
      }),
    });
  });

  await page.route("**/api/host/browser*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        browserEnabled: true,
        effectiveProfileMode: "dedicated",
        handoffs: [],
      }),
    });
  });

  await page.route("**/api/host/approvals*", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: true, status: "executed", result: { ok: true } }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        approvals: config.approvals ?? [],
      }),
    });
  });

  await page.route("**/api/engine*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        status: "ready",
        model: "swift-15-27b-mtp",
        max_context: 131072,
        budget_tokens: 100000,
      }),
    });
  });

  await page.route("**/api/sandbox-status*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, available: true }),
    });
  });
}

async function applyTheme(page: Page, theme: "dark" | "light") {
  await page.evaluate((t) => {
    const html = document.documentElement;
    html.setAttribute("data-theme", t);
    if (t === "dark") html.classList.add("dark");
    else html.classList.remove("dark");
  }, theme);
}

test.describe("Chat UX Hybrid — scroll freedom & collapsed traces/approvals", () => {
  test.beforeAll(() => {
    fs.mkdirSync(SCREENSHOT_OUT_DIR, { recursive: true });
  });

  test("phone portrait: collapsed 11-action turn, expand/collapse, failed action visible, approval card, and light check", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-dark", "Runs mobile portrait proof once");
    await page.setViewportSize({ width: 390, height: 844 });

    // 1. Collapsed 11 actions + text-first answer (OLED true black)
    await setupThreadRoutes(page, {
      theme: "dark",
      messages: [
        {
          id: "u-1",
          role: "user",
          content: "Check if Plex hardware transcoding works",
          timestamp: "2026-12-30T17:00:00.000Z",
        },
        {
          id: "a-1",
          role: "assistant",
          content:
            "Plex is running and claimed. Hardware transcoding is enabled, but the last three transcodes fell back to CPU — the AMD encoder is not being picked up.\n\nWant me to switch the transcoder device and retest with a 4K file?",
          durationMs: 42_000,
          outputTokens: 1204,
          roundPromptTokens: [8400],
          roundGenerationMs: [5816],
          traces: makeElevenTraces(),
          timestamp: "2026-12-30T17:00:42.000Z",
        },
      ],
    });

    await page.goto("/");
    await applyTheme(page, "dark");

    const toggle = page.getByTestId("turn-summary-toggle").first();
    await expect(toggle).toBeVisible();
    await expect(toggle).toContainText("11 actions");
    await expect(toggle).toContainText("1 round");
    await expect(toggle).toContainText("42s");
    await expect(toggle).toContainText("1.2k tok");
    await expect(toggle).toContainText("207 tok/s");
    await expect(page.getByTestId("activity-timeline")).toHaveCount(0);
    await expect(page.getByTestId("stint-card")).toHaveCount(0);

    // OLED true black check + no horizontal overflow
    const darkCheck = await page.evaluate(() => {
      const container = document.querySelector('[data-scroll-container="true"]') as HTMLElement;
      return {
        bg: container ? getComputedStyle(container).backgroundColor : "",
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    expect(darkCheck.bg).toBe("rgb(0, 0, 0)");
    expect(darkCheck.overflow).toBe(false);

    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-dark-collapsed-traces.png"),
      fullPage: false,
    });

    // 2. Expanded traces + StintCard on tap
    await toggle.click();
    await expect(page.getByTestId("activity-timeline")).toBeVisible();
    await expect(page.getByTestId("stint-card")).toBeVisible();
    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-dark-expanded-traces.png"),
      fullPage: false,
    });

    // 3. Light mode sanity screenshot (collapsed)
    await toggle.click();
    await applyTheme(page, "light");
    await page.waitForTimeout(100);
    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-light-collapsed-traces.png"),
      fullPage: false,
    });

    // 4. Failed action stays visible immediately with reason while collapsed
    await setupThreadRoutes(page, {
      theme: "dark",
      messages: [
        {
          id: "u-fail",
          role: "user",
          content: "Check if Plex hardware transcoding works",
          timestamp: "2026-12-30T17:00:00.000Z",
        },
        {
          id: "a-fail",
          role: "assistant",
          content: "One diagnostic command failed while checking the encoder.",
          durationMs: 42_000,
          outputTokens: 640,
          roundPromptTokens: [8400],
          roundGenerationMs: [5000],
          traces: makeElevenTraces({ failIndex: 5 }),
          timestamp: "2026-12-30T17:00:42.000Z",
        },
      ],
    });
    await page.goto("/");
    await applyTheme(page, "dark");
    await expect(page.getByTestId("turn-summary-toggle").first()).toContainText("1 failed");
    await expect(page.getByTestId("turn-failed-actions")).toBeVisible();
    await expect(page.getByTestId("turn-failed-actions")).toContainText("AMD encoder device busy");
    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-dark-failed-action-visible.png"),
      fullPage: false,
    });

    // 5. Paused state: single plain approval card
    await setupThreadRoutes(page, {
      theme: "dark",
      messages: [
        {
          id: "u-app",
          role: "user",
          content: "Switch Plex transcoder device to AMD VAAPI",
          timestamp: "2026-12-30T17:01:00.000Z",
        },
        {
          id: "a-app",
          role: "assistant",
          content: "Ready to update Plex transcoder settings and restart the service.",
          durationMs: 12_000,
          traces: makeElevenTraces(),
          timestamp: "2026-12-30T17:01:12.000Z",
        },
      ],
      approvals: [
        {
          id: "app-pending-1",
          threadId: "thread-chat-ux-proof",
          tool: "host_run_powershell",
          args: { command: "Restart-Service PlexService" },
          riskReason: "Changes Plex settings and restarts the service.",
          status: "pending",
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 540_000,
        },
      ],
    });
    await page.goto("/");
    await applyTheme(page, "dark");
    await expect(page.getByTestId("host-approval-card")).toBeVisible();
    await expect(page.getByTestId("host-approval-card")).toHaveCount(1);
    await expect(page.getByTestId("host-approve-btn")).toBeVisible();
    await expect(page.getByTestId("host-deny-btn")).toBeVisible();
    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-dark-approval-paused.png"),
      fullPage: false,
    });

    // Approving collapses into a single quiet line (no permanent Approved block)
    await page.route("**/api/chat", async (route) => {
      await route.fulfill({
        status: 200,
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
        body: `data: ${JSON.stringify({ type: "done", content: "Plex service restarted.", durationMs: 1200 })}\n\n`,
      });
    });
    await page.getByTestId("host-approve-btn").click();
    await expect(page.getByTestId("host-approval-summary-toggle")).toContainText(
      "1 action · approved"
    );
    await expect(page.getByTestId("host-approval-receipt")).toHaveCount(0);
    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-dark-approval-collapsed.png"),
      fullPage: false,
    });
  });

  test("phone portrait: streaming mid-response scrolled up stays pinned with Latest pill", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-dark", "Runs mobile portrait streaming proof once");
    await page.setViewportSize({ width: 390, height: 844 });

    const longIntro = Array.from(
      { length: 14 },
      (_, i) =>
        `Section ${i + 1}: Diagnostic baseline verified across host service, storage volume, and media pipeline.`
    ).join("\n\n");

    await setupThreadRoutes(page, {
      theme: "dark",
      messages: [
        {
          id: "u-s1",
          role: "user",
          content: "Summarize the previous transcode audit before running the new check",
          timestamp: "2026-12-30T16:58:00.000Z",
        },
        {
          id: "a-s1",
          role: "assistant",
          content: longIntro,
          durationMs: 28_000,
          outputTokens: 980,
          roundPromptTokens: [5200],
          roundGenerationMs: [6100],
          traces: makeElevenTraces(),
          timestamp: "2026-12-30T16:58:28.000Z",
        },
      ],
    });

    // Live SSE ReadableStream via addInitScript so tokens truly stream while owner scrolls up
    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/api/chat")) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ type: "meta", model: "swift-15-27b-mtp", ts: Date.now() })}\n\n`
                )
              );
              let i = 0;
              const timer = window.setInterval(() => {
                i += 1;
                if (i <= 30) {
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({
                        type: "token",
                        content: `\n\nStreaming check ${i}: verifying encoder node, driver caps, buffer alignment, and fallback events in Plex logs.`,
                        ts: Date.now(),
                      })}\n\n`
                    )
                  );
                } else {
                  window.clearInterval(timer);
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({
                        type: "done",
                        content: "Live diagnostic stream complete.",
                        durationMs: 4200,
                      })}\n\n`
                    )
                  );
                  controller.close();
                }
              }, 120);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
            },
          });
        }
        return origFetch(input, init);
      };
    });

    await page.goto("/");
    await applyTheme(page, "dark");
    await expect(page.getByTestId("turn-summary-toggle").first()).toBeVisible();

    // Start a real streaming turn via composer
    await page.locator("textarea").fill("Stream a live hardware transcode check");
    await page.getByTestId("send-button").click();

    await expect(page.getByTestId("stop-button")).toBeVisible();
    await page.waitForTimeout(700);

    // Scroll UP cleanly into history mid-stream
    const scroller = page.locator('[data-scroll-container="true"]');
    const beforeScroll = await scroller.evaluate((el) => {
      el.scrollTop = 180;
      el.dispatchEvent(new Event("scroll", { bubbles: true }));
      return {
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    });
    expect(beforeScroll.scrollHeight).toBeGreaterThan(beforeScroll.clientHeight + 200);

    const latestPill = page.getByTestId("live-follow-pill");
    await expect(latestPill).toBeVisible();
    await expect(latestPill).toContainText("Latest");

    // Wait while new tokens continue streaming in and verify scrollTop was NOT yanked back down
    await page.waitForTimeout(700);
    const afterWait = await scroller.evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
    }));
    expect(afterWait.scrollHeight).toBeGreaterThan(beforeScroll.scrollHeight);
    expect(Math.abs(afterWait.scrollTop - beforeScroll.scrollTop)).toBeLessThanOrEqual(5);

    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-dark-streaming-scrolled-up-latest.png"),
      fullPage: false,
    });

    // Click Latest pill -> returns to bottom and hides pill
    await latestPill.click();
    await page.waitForTimeout(350);
    await expect(latestPill).toHaveCount(0);
    const atBottom = await scroller.evaluate(
      (el) => el.scrollHeight - (el.scrollTop + el.clientHeight) <= 120
    );
    expect(atBottom).toBe(true);
  });
});
