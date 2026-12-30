import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { setupStubbedEngineRoutes } from "./helpers/mockEngine";
import {
  evaluateLatencyBudget,
  recordLatencyReportEntry,
  type DelightLatencyMetric,
} from "./helpers/latencyBudgets";

const PHONE_VIEWPORT = { width: 390, height: 844 };

const SCREENSHOT_DIR =
  process.env.DELIGHT_SCREENSHOT_DIR ||
  path.resolve(process.cwd(), "test-results", "delight-screenshots");

const SNAPSHOT_DIR = path.resolve(
  __dirname,
  "__snapshots__",
  "delightGoldenPath.spec.ts-snapshots"
);

/**
 * Generates a realistic base64 JPEG viewport frame via an offscreen canvas in Chromium
 * so browser-surface screenshots render cleanly with zero external network calls.
 */
async function buildCanvasFrameBase64(page: Page, kind: "weather" | "checkout"): Promise<string> {
  return page.evaluate((frameKind) => {
    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.height = 600;
    const ctx = canvas.getContext("2d")!;

    const grad = ctx.createLinearGradient(0, 0, 0, 600);
    grad.addColorStop(0, "#0b3d68");
    grad.addColorStop(0.55, "#0a3357");
    grad.addColorStop(1, "#07233d");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 960, 600);

    ctx.textBaseline = "top";
    if (frameKind === "weather") {
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "500 32px Inter, system-ui, sans-serif";
      ctx.fillText("Mobile, Alabama", 56, 155);
      ctx.fillStyle = "#ffffff";
      ctx.font = "300 132px Inter, system-ui, sans-serif";
      ctx.fillText("71°", 52, 212);
      ctx.fillStyle = "#cbd5e1";
      ctx.font = "400 32px Inter, system-ui, sans-serif";
      ctx.fillText("Partly cloudy · H 76° L 58°", 56, 378);
    } else {
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "500 32px Inter, system-ui, sans-serif";
      ctx.fillText("Order total", 56, 155);
      ctx.fillStyle = "#ffffff";
      ctx.font = "300 116px Inter, system-ui, sans-serif";
      ctx.fillText("$24.99", 52, 218);
      ctx.fillStyle = "#cbd5e1";
      ctx.font = "400 32px Inter, system-ui, sans-serif";
      ctx.fillText("Unicorn plush · arrives Friday", 56, 368);
    }

    return canvas.toDataURL("image/jpeg", 0.9).split(",")[1] || "";
  }, kind);
}

async function applyThemeInit(page: Page, theme: "dark" | "light"): Promise<void> {
  await page.addInitScript((t) => {
    try {
      localStorage.setItem("theme", t);
      localStorage.setItem("app-theme", t);
    } catch {}
    const apply = () => {
      if (!document.documentElement) return;
      document.documentElement.classList.toggle("dark", t === "dark");
      document.documentElement.setAttribute("data-theme", t);
    };
    apply();
    document.addEventListener("DOMContentLoaded", apply);
  }, theme);
}

async function assertPhoneLayoutAndTheme(page: Page, theme: "dark" | "light"): Promise<void> {
  const audit = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const mainEl = document.querySelector("main") as HTMLElement | null;
    const mainBg = mainEl ? getComputedStyle(mainEl).backgroundColor : "";
    return { docOverflow, bodyBg, mainBg };
  });

  expect(audit.docOverflow, "No horizontal page overflow at 390x844").toBeLessThanOrEqual(1);
  if (theme === "dark") {
    const isOled =
      audit.bodyBg === "rgb(0, 0, 0)" ||
      audit.mainBg === "rgb(0, 0, 0)" ||
      audit.bodyBg === "rgba(0, 0, 0, 0)";
    expect(isOled, `Expected OLED true black in dark mode, got body=${audit.bodyBg}`).toBe(true);
  }
}

async function captureBaseline(page: Page, fileName: string, projectName: string): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, fileName), animations: "disabled" });

  // Pixel-diff against committed snapshot when the matching platform baseline exists.
  const baseName = fileName.replace(/\.png$/, "");
  const expectedSnapshotFile = `${baseName}-${projectName}-${process.platform}.png`;
  const snapshotPath = path.join(SNAPSHOT_DIR, expectedSnapshotFile);
  if (fs.existsSync(snapshotPath)) {
    await expect(page).toHaveScreenshot(fileName);
  } else {
    test.info().annotations.push({
      type: "screenshot-baseline",
      description: `Captured ${fileName}; platform baseline ${expectedSnapshotFile} not committed yet.`,
    });
  }
}

function checkLatency(metric: DelightLatencyMetric, measuredMs: number): void {
  const result = evaluateLatencyBudget(metric, measuredMs);
  test.info().annotations.push({
    type: `latency:${result.status}`,
    description: result.message,
  });
  recordLatencyReportEntry({
    ...result,
    testTitle: test.info().title,
    viewport: `${PHONE_VIEWPORT.width}x${PHONE_VIEWPORT.height}`,
    recordedAt: new Date().toISOString(),
  });
  expect(result.status, result.message).not.toBe("fail");
}

function startSseServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as { port: number }).port });
    });
  });
}

async function setupBrowserMock(
  page: Page,
  opts: {
    mode: "weather" | "purchase";
    theme: "dark" | "light";
    threadId: string;
    frameBase64: string;
    approvals: Array<Record<string, unknown>>;
  }
): Promise<void> {
  await applyThemeInit(page, opts.theme);
  await page.addInitScript(
    ({ mode, frameBase64 }) => {
      const NativeES = window.EventSource;
      class MockLiveEventSource extends EventTarget {
        url = "";
        readyState = 0;
        withCredentials = true;
        onopen: ((ev: Event) => void) | null = null;
        onerror: ((ev: Event) => void) | null = null;
        onmessage: ((ev: MessageEvent) => void) | null = null;
        private timer: number | null = null;

        constructor(url: string | URL, init?: EventSourceInit) {
          super();
          const urlStr = String(url);
          if (!urlStr.includes("/api/host/browser/live/stream")) {
            return new NativeES(urlStr, init) as unknown as MockLiveEventSource;
          }
          this.url = urlStr;
          const emit = (type: string, data: unknown) => {
            this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
          };
          this.timer = window.setTimeout(() => {
            this.readyState = 1;
            const openEv = new Event("open");
            this.onopen?.(openEv);
            this.dispatchEvent(openEv);
            emit("state", {
              sessionActive: true,
              sessionState: mode === "purchase" ? "waiting_approval" : "agent_acting",
              takeoverActive: false,
              privacyBlurred: false,
              url:
                mode === "purchase"
                  ? "https://amazon.com/checkout"
                  : "https://weather.com/weather/today/l/Mobile+AL",
              title: mode === "purchase" ? "Amazon Checkout" : "Mobile, AL Weather",
              viewportWidth: 960,
              viewportHeight: 600,
              recentActions: [
                {
                  ts: new Date(Date.now() - 8_000).toISOString(),
                  tool: "browser_navigate",
                  domain: mode === "purchase" ? "amazon.com" : "weather.com",
                  outcome: "ok",
                },
              ],
            });
            if (frameBase64) {
              emit("frame", {
                seq: 1,
                ts: Date.now(),
                mimeType: "image/jpeg",
                data: frameBase64,
                bytes: frameBase64.length,
                width: 960,
                height: 600,
                viewportWidth: 960,
                viewportHeight: 600,
                url:
                  mode === "purchase"
                    ? "https://amazon.com/checkout"
                    : "https://weather.com/weather/today/l/Mobile+AL",
                title: mode === "purchase" ? "Amazon Checkout" : "Mobile, AL Weather",
                tabId: "t1",
                privacyBlurred: false,
                sessionState: mode === "purchase" ? "waiting_approval" : "agent_acting",
              });
            }
          }, 30);
        }

        close() {
          this.readyState = 2;
          if (this.timer !== null) window.clearTimeout(this.timer);
        }
      }

      Object.defineProperty(window, "EventSource", {
        value: MockLiveEventSource,
        configurable: true,
        writable: true,
      });
    },
    { mode: opts.mode, frameBase64: opts.frameBase64 }
  );

  await page.route("**/api/host/status**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ hostAccess: true, runnerAvailable: true, runnerState: "READY" }),
    });
  });

  await page.route("**/api/host/browser/live/session**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ authenticated: true, sessionToken: "mock-token" }),
    });
  });

  await page.route("**/api/host/browser**", async (route) => {
    if (route.request().url().includes("/live/")) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        browserEnabled: true,
        effectiveProfileMode: "dedicated",
        browserProfileMode: "dedicated",
        handoffs: [],
      }),
    });
  });

  await page.route("**/api/host/approvals**", async (route) => {
    if (route.request().method() === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: true, status: "executed" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ approvals: opts.approvals }),
    });
  });
}

test.describe("Delight Program Rung 1 — Golden-Path E2E (Phone Portrait Primary)", () => {
  test.beforeEach(({}, testInfo) => {
    // Phone portrait primary suite: skip desktop matrix duplicates in sharded CI runs.
    test.skip(
      testInfo.project.name !== "mobile-dark",
      "Phone-portrait golden paths run under mobile-dark (light baseline explicitly included)."
    );
  });

  test("GOLDEN_PATH: weather ask completes with zero approval cards + OLED baseline", async ({
    page,
  }, testInfo) => {
    const now = Date.now();
    const thread = {
      id: "delight-weather-1",
      title: "Mobile AL weather",
      createdAt: new Date(now - 30_000).toISOString(),
      updatedAt: new Date(now - 5_000).toISOString(),
      messages: [
        { id: "u1", role: "user", content: "Check the weather in Mobile, Alabama" },
        {
          id: "a1",
          role: "assistant",
          content: "It is **71°F and partly cloudy** in Mobile, AL today (H 76° / L 58°).",
          traces: [
            {
              id: "tr-w1",
              tool: "browser_navigate",
              args: { url: "https://weather.com/weather/today/l/Mobile+AL" },
              status: "done",
            },
            {
              id: "tr-w2",
              tool: "browser_snapshot",
              args: {},
              status: "done",
            },
          ],
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [thread] });
    await page.route("**/api/threads/*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...thread, thread }),
      });
    });

    await page.setContent("<!doctype html><html><body></body></html>");
    const frameBase64 = await buildCanvasFrameBase64(page, "weather");
    await setupBrowserMock(page, {
      mode: "weather",
      theme: "dark",
      threadId: thread.id,
      frameBase64,
      approvals: [],
    });

    await page.goto("/");
    await page.waitForSelector("header");
    await expect(page.getByTestId("assistant-summary-content")).toContainText("71°F");
    await expect(page.getByTestId("host-approval-card")).toHaveCount(0);

    const bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toMatch(/\bEXECUTED\b/);

    await assertPhoneLayoutAndTheme(page, "dark");
    await captureBaseline(page, "delight-weather-zero-cards-dark.png", testInfo.project.name);
  });

  test("GOLDEN_PATH: purchase fixture shows exactly one approval card within render budget", async ({
    page,
  }, testInfo) => {
    const now = Date.now();
    const thread = {
      id: "delight-purchase-1",
      title: "Order unicorn plush",
      createdAt: new Date(now - 30_000).toISOString(),
      updatedAt: new Date(now - 5_000).toISOString(),
      messages: [
        { id: "u1", role: "user", content: "Order the unicorn plush on Amazon" },
        {
          id: "a1",
          role: "assistant",
          content: "I reached checkout and paused before placing the order.",
          traces: [
            {
              id: "tr-p1",
              tool: "browser_navigate",
              args: { url: "https://amazon.com/checkout" },
              status: "done",
            },
          ],
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [thread] });
    await page.route("**/api/threads/*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...thread, thread }),
      });
    });

    await page.setContent("<!doctype html><html><body></body></html>");
    const frameBase64 = await buildCanvasFrameBase64(page, "checkout");
    await setupBrowserMock(page, {
      mode: "purchase",
      theme: "dark",
      threadId: thread.id,
      frameBase64,
      approvals: [
        {
          id: "approval-purchase-1",
          threadId: thread.id,
          tool: "browser_act",
          category: "form_submit",
          targetDomain: "amazon.com",
          targetUrl: "https://amazon.com/checkout",
          elementRef: "@e14",
          elementName: "Place your order",
          args: { action: "click", ref: "@e14" },
          riskReason: "$24.99 to your saved card. Nothing sent yet.",
          status: "pending",
          createdAt: now,
          expiresAt: now + 9 * 60_000,
        },
      ],
    });

    await page.goto("/");
    await page.waitForSelector("header");

    const dockPill = page.getByTestId("browser-dock-pill");
    await expect(dockPill).toBeVisible();
    const startMs = Date.now();
    await dockPill.click();

    const card = page.getByTestId("host-approval-card");
    await expect(card).toHaveCount(1);
    await expect(card).toBeVisible();
    checkLatency("approvalCardRenderMs", Date.now() - startMs);

    await expect(card).toContainText("Place this order?");
    await expect(page.getByTestId("host-deny-btn")).toContainText("Not now");
    await expect(page.getByTestId("host-approve-btn")).toContainText("Place order");

    await assertPhoneLayoutAndTheme(page, "dark");
    await captureBaseline(page, "delight-purchase-one-card-dark.png", testInfo.project.name);
  });

  test("REGRESSION_2026_12_30_1025_CT_HARD_ROUND_CAP_40: long 45-round turn completes without Turn blocked", async ({
    page,
  }, testInfo) => {
    await applyThemeInit(page, "dark");
    await setupStubbedEngineRoutes(page, { threads: [] });

    const roundCount = 45;
    await page.route("**/api/chat", async (route) => {
      const lines: string[] = [];
      for (let i = 1; i <= roundCount; i++) {
        lines.push(
          `data: ${JSON.stringify({
            type: "trace",
            trace: {
              id: `tr-long-${i}`,
              tool: "read_file",
              args: { path: `src/module-${i}.ts` },
              status: "done",
              durationMs: 12,
            },
          })}\n\n`
        );
      }
      lines.push(
        `data: ${JSON.stringify({
          type: "token",
          content: "Completed all 45 rounds cleanly without hitting a round cap.",
        })}\n\n`
      );
      lines.push(
        `data: ${JSON.stringify({
          type: "done",
          content: "Completed all 45 rounds cleanly without hitting a round cap.",
          roundPromptTokens: Array.from({ length: roundCount }, (_, idx) => 2000 + idx * 50),
        })}\n\n`
      );

      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: lines.join(""),
      });
    });

    await page.goto("/");
    await page.waitForSelector("header");
    await captureBaseline(page, "delight-empty-chat-dark.png", testInfo.project.name);

    const composer = page.getByPlaceholder(/Ask anything|Message/i).first();
    await composer.fill("Inspect all 45 modules");
    const sendStart = Date.now();
    await composer.press("Enter");

    const assistantText = page.getByTestId("assistant-summary-content").last();
    await expect(assistantText).toContainText("Completed all 45 rounds cleanly");
    checkLatency("firstTokenMs", Date.now() - sendStart);

    const bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain("Turn blocked");
    expect(bodyText).not.toContain("Hard round cap");
    expect(bodyText).not.toContain("Turn incomplete");

    await assertPhoneLayoutAndTheme(page, "dark");
    await captureBaseline(page, "delight-long-turn-45-rounds-dark.png", testInfo.project.name);
  });

  test("GOLDEN_PATH: approval wait mid-turn pauses, approves, and resumes to completion", async ({
    page,
  }, testInfo) => {
    await applyThemeInit(page, "dark");
    await setupStubbedEngineRoutes(page, { threads: [] });

    let chatCall = 0;
    let approvalTriggerMs = 0;
    let approveClickMs = 0;

    await page.route("**/api/host/approvals**", async (route) => {
      if (route.request().method() === "POST") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ success: true, status: "executed" }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ approvals: [] }),
      });
    });

    await page.route("**/api/chat", async (route) => {
      chatCall += 1;
      if (chatCall === 1) {
        approvalTriggerMs = Date.now();
        const now = Date.now();
        const sse = [
          `data: ${JSON.stringify({ type: "token", content: "I need approval before continuing. " })}\n\n`,
          `data: ${JSON.stringify({
            type: "approval_required",
            approval: {
              id: "approval-midturn-1",
              tool: "host_write_file",
              args: { path: "C:\\tmp\\report.txt", content: "hello" },
              riskReason: "Write file outside workspace",
              status: "pending",
              createdAt: now,
              expiresAt: now + 9 * 60_000,
            },
          })}\n\n`,
          `data: ${JSON.stringify({ type: "done", content: "I need approval before continuing. " })}\n\n`,
        ].join("");
        await route.fulfill({ status: 200, contentType: "text/event-stream", body: sse });
        return;
      }

      const sse = [
        `data: ${JSON.stringify({
          type: "token",
          content: "Approved — resumed mid-turn and wrote report.txt successfully.",
        })}\n\n`,
        `data: ${JSON.stringify({
          type: "done",
          content: "Approved — resumed mid-turn and wrote report.txt successfully.",
        })}\n\n`,
      ].join("");
      await route.fulfill({ status: 200, contentType: "text/event-stream", body: sse });
    });

    await page.goto("/");
    const composer = page.getByPlaceholder(/Ask anything|Message/i).first();
    await composer.fill("Write report.txt");
    await composer.press("Enter");

    const card = page.getByTestId("host-approval-card");
    await expect(card).toBeVisible();
    checkLatency("approvalCardRenderMs", Date.now() - approvalTriggerMs);
    await captureBaseline(page, "delight-approval-midturn-paused-dark.png", testInfo.project.name);

    approveClickMs = Date.now();
    await page.getByTestId("host-approve-btn").click();

    await expect(
      page.getByText("Approved — resumed mid-turn and wrote report.txt successfully.")
    ).toBeVisible();
    checkLatency("approvalResumeMs", Date.now() - approveClickMs);

    const bodyText = await page.locator("body").innerText();
    expect(bodyText).not.toContain("Turn blocked");
    expect(bodyText).not.toContain("Turn incomplete");

    await assertPhoneLayoutAndTheme(page, "dark");
    await captureBaseline(page, "delight-approval-midturn-resumed-dark.png", testInfo.project.name);
  });

  test("GOLDEN_PATH: traces collapse into a single summary group and expand on tap", async ({
    page,
  }, testInfo) => {
    await applyThemeInit(page, "dark");
    const now = Date.now();
    const traces = Array.from({ length: 11 }, (_, idx) => ({
      id: `tr-grp-${idx + 1}`,
      tool: "host_run_powershell",
      args: { command: `Get-Item file-${idx + 1}.log` },
      status: "done",
      durationMs: 40 + idx * 5,
    }));

    const thread = {
      id: "delight-traces-1",
      title: "11-action inspection",
      createdAt: new Date(now - 60_000).toISOString(),
      updatedAt: new Date(now - 10_000).toISOString(),
      messages: [
        { id: "u1", role: "user", content: "Inspect the 11 log files" },
        {
          id: "a1",
          role: "assistant",
          content: "All 11 log files are intact with zero errors.",
          traces,
        },
      ],
    };

    await setupStubbedEngineRoutes(page, { threads: [thread] });
    await page.route("**/api/threads/*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...thread, thread }),
      });
    });

    await page.goto("/");
    await page.waitForSelector("header");

    const summaryToggle = page.getByTestId("turn-summary-toggle").first();
    await expect(summaryToggle).toBeVisible();
    await expect(summaryToggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("activity-timeline")).toHaveCount(0);
    await captureBaseline(page, "delight-traces-collapsed-dark.png", testInfo.project.name);

    await summaryToggle.click();
    await expect(summaryToggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("turn-summary-details")).toBeVisible();
    await expect(page.getByTestId("activity-timeline")).toBeVisible();
    await captureBaseline(page, "delight-traces-expanded-dark.png", testInfo.project.name);
  });

  test("GOLDEN_PATH: scroll up mid-stream shows return pill and clicking pill returns to bottom", async ({
    page,
  }, testInfo) => {
    await applyThemeInit(page, "dark");

    const longHistoryMessages = Array.from({ length: 18 }, (_, i) => ({
      id: `hist-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `History message ${i + 1}: ${"Detailed diagnostic note for scrolling check. ".repeat(5)}`,
    }));

    const thread = {
      id: "delight-scroll-1",
      title: "Scroll freedom check",
      createdAt: new Date(Date.now() - 120_000).toISOString(),
      updatedAt: new Date(Date.now() - 30_000).toISOString(),
      messages: longHistoryMessages,
    };

    await setupStubbedEngineRoutes(page, { threads: [thread] });
    await page.route("**/api/threads/*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...thread, thread }),
      });
    });

    let streamClosed = false;
    const { server, port } = await startSseServer((_req, res) => {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      res.write(`data: ${JSON.stringify({ type: "token", content: "Streaming start. " })}\n\n`);
      let count = 0;
      const timer = setInterval(() => {
        if (streamClosed || count >= 14 || res.writableEnded || res.destroyed) {
          clearInterval(timer);
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify({ type: "done" })}\n\n`);
            res.end();
          }
          return;
        }
        count += 1;
        res.write(
          `data: ${JSON.stringify({
            type: "token",
            content: `Chunk ${count}: steady output line for scroll testing.\n\n`,
          })}\n\n`
        );
      }, 220);
    });

    try {
      await page.route("**/api/chat", async (route) => {
        await route.continue({ url: `http://127.0.0.1:${port}/api/chat` });
      });

      await page.goto("/");
      await page.waitForSelector("header");

      const composer = page.getByPlaceholder(/Ask anything|Message/i).first();
      await composer.fill("Stream long output");
      await composer.press("Enter");

      await expect(page.getByText(/Streaming start/)).toBeVisible();

      // Scroll up manually in the chat scroll container.
      // NOTE: On origin/develop prior to PR #344, handleContainerScroll drops scroll events
      // during the 600ms programmatic scroll guard; an upward wheel event breaks follow mode
      // immediately. Touch/scroll-guard yank resistance is covered by the PR #344 fixme test below.
      const scrolledInfo = await page.evaluate(() => {
        const candidates = Array.from(document.querySelectorAll("div")).filter((el) => {
          const style = getComputedStyle(el);
          return (
            (style.overflowY === "auto" || style.overflowY === "scroll") &&
            el.scrollHeight > el.clientHeight + 200
          );
        });
        const scroller = candidates[candidates.length - 1];
        if (!scroller) return null;
        scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
        scroller.scrollTop = 120;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        return { scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight };
      });
      expect(scrolledInfo).not.toBeNull();

      const pill = page.getByTestId("live-follow-pill");
      await expect(pill).toBeVisible({ timeout: 5000 });
      await captureBaseline(page, "delight-streaming-scrolled-up-dark.png", testInfo.project.name);

      // Click return pill to jump back to bottom.
      await pill.click();
      await expect(pill).toHaveCount(0, { timeout: 5000 });
    } finally {
      streamClosed = true;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("GOLDEN_PATH: delete thread via drawer confirms and dispatches DELETE", async ({
    page,
  }, testInfo) => {
    await applyThemeInit(page, "dark");
    const targetId = "delight-delete-1";
    const deletedIds: string[] = [];

    const threads = [
      {
        id: targetId,
        title: "Temporary scratch session",
        createdAt: new Date(Date.now() - 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 20_000).toISOString(),
        messages: [
          { id: "u1", role: "user", content: "Scratch prompt" },
          { id: "a1", role: "assistant", content: "Scratch answer" },
        ],
      },
      {
        id: "delight-keep-1",
        title: "Keep this thread",
        createdAt: new Date(Date.now() - 120_000).toISOString(),
        updatedAt: new Date(Date.now() - 40_000).toISOString(),
        messages: [{ id: "k1", role: "user", content: "Keep me" }],
      },
    ];

    await setupStubbedEngineRoutes(page, { threads });
    await page.route("**/api/threads/*", async (route) => {
      const req = route.request();
      const id = req.url().split("/api/threads/")[1]?.split("?")[0] || "";
      if (req.method() === "DELETE") {
        deletedIds.push(id);
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ success: true, deleted: id }),
        });
        return;
      }
      const found = threads.find((t) => t.id === id) || threads[0];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...found, thread: found }),
      });
    });

    await page.goto("/");
    await page.getByRole("button", { name: "Open navigation menu" }).click();
    await expect(page.getByTestId("navigation-drawer")).toBeVisible();

    const targetRow = page.getByTestId(`thread-row-${targetId}`);
    await expect(targetRow).toBeVisible();
    await targetRow.getByTestId("thread-overflow-btn").click();
    await page.getByTestId("action-sheet-delete-btn").click();

    const dialog = page.getByTestId("thread-delete-dialog");
    await expect(dialog).toBeVisible();
    await captureBaseline(page, "delight-delete-confirm-dark.png", testInfo.project.name);

    await dialog.getByTestId("confirm-delete-btn").click();
    await expect.poll(() => deletedIds).toContain(targetId);
  });

  test("GOLDEN_PATH: rich formatting renders code block copy, link, and table on phone portrait (dark + light)", async ({
    browser,
  }, testInfo) => {
    const richMarkdown = [
      "Here is the summary with code, a link, and a table:",
      "",
      "```ts",
      "export function greet(name: string): string {",
      "  return `Hello, ${name}`;",
      "}",
      "```",
      "",
      "Read more in the [Delight Budgets docs](https://example.com/docs).",
      "",
      "| Check | Status | Budget |",
      "| --- | --- | --- |",
      "| First token | Pass | 3000ms |",
      "| Approval card | Pass | 2000ms |",
      "| Code copy | Pass | 1000ms |",
    ].join("\n");

    const thread = {
      id: "delight-rich-1",
      title: "Rich formatting check",
      createdAt: new Date(Date.now() - 40_000).toISOString(),
      updatedAt: new Date(Date.now() - 5_000).toISOString(),
      messages: [
        { id: "u1", role: "user", content: "Show code, link, and table" },
        { id: "a1", role: "assistant", content: richMarkdown },
      ],
    };

    for (const theme of ["dark", "light"] as const) {
      const context = await browser.newContext({
        viewport: PHONE_VIEWPORT,
        hasTouch: true,
        isMobile: true,
        colorScheme: theme,
        permissions: ["clipboard-read", "clipboard-write"],
      });
      const page = await context.newPage();
      try {
        await applyThemeInit(page, theme);
        await setupStubbedEngineRoutes(page, { threads: [thread] });
        await page.route("**/api/threads/*", async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ...thread, thread }),
          });
        });

        await page.goto("/");
        const summary = page.getByTestId("assistant-summary-content");
        await expect(summary).toBeVisible();

        // Link renders with expected href
        const link = summary.getByRole("link", { name: "Delight Budgets docs" });
        await expect(link).toHaveAttribute("href", "https://example.com/docs");

        // Table renders cleanly with 3 data rows
        await expect(summary.locator("table tbody tr")).toHaveCount(3);

        // Code block copy button works within latency budget
        const copyBtn = summary.getByTitle("Copy code");
        await expect(copyBtn).toBeVisible();
        const copyStart = Date.now();
        await copyBtn.click();
        await expect(copyBtn).toContainText("Copied");
        checkLatency("copyFeedbackMs", Date.now() - copyStart);

        const copiedText = await page.evaluate(() => navigator.clipboard.readText());
        expect(copiedText).toContain("export function greet");

        await assertPhoneLayoutAndTheme(page, theme);
        await captureBaseline(page, `delight-rich-formatting-${theme}.png`, testInfo.project.name);
      } finally {
        await context.close();
      }
    }
  });

  test("REGRESSION_2026_12_30_1101_CT_SCROLL_YANK_AND_APPROVED_LINES: Latest pill while rapid-streaming + 11 approved lines collapse into one quiet line", async ({
    page,
  }) => {
    await applyThemeInit(page, "dark");
    const now = Date.now();
    const threadId = "delight-reg-1101";

    const longHistoryMessages = Array.from({ length: 14 }, (_, i) => ({
      id: `reg-hist-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `History section ${i + 1}: ${"Diagnostic baseline note for rapid-stream scroll check. ".repeat(4)}`,
    }));

    const thread = {
      id: threadId,
      title: "Scroll yank and 11 approved lines regression",
      createdAt: new Date(now - 120_000).toISOString(),
      updatedAt: new Date(now - 10_000).toISOString(),
      messages: longHistoryMessages,
    };

    const elevenPending = Array.from({ length: 11 }, (_, idx) => ({
      id: `reg-app-${idx + 1}`,
      threadId,
      tool: "host_run_powershell",
      args: { command: `Get-Item approved-${idx + 1}.log` },
      riskReason: "Read diagnostic file",
      status: "pending",
      createdAt: now - (20 - idx) * 1000,
      expiresAt: now + 9 * 60_000,
    }));

    await setupStubbedEngineRoutes(page, { threads: [thread] });
    await page.route("**/api/threads/*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...thread, thread }),
      });
    });
    await page.route("**/api/host/approvals**", async (route) => {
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
        body: JSON.stringify({ approvals: elevenPending }),
      });
    });

    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/api/chat")) {
          const bodyStr = typeof init?.body === "string" ? init.body : "";
          if (bodyStr.includes("approvalContinuationId")) {
            return new Response(
              `data: ${JSON.stringify({ type: "done", content: "Action approved.", durationMs: 50 })}\n\n`,
              {
                status: 200,
                headers: {
                  "Content-Type": "text/event-stream",
                  "Cache-Control": "no-cache",
                },
              }
            );
          }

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
                if (i <= 24) {
                  controller.enqueue(
                    encoder.encode(
                      `data: ${JSON.stringify({
                        type: "token",
                        content: `\n\nBurst ${i}: verifying scroll position stays pinned during rapid streaming.`,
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
                        content: "Rapid stream complete.",
                        durationMs: 2400,
                      })}\n\n`
                    )
                  );
                  controller.close();
                }
              }, 100);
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
    await page.waitForSelector("header");

    // Approve all 11 pending non-browser actions and verify they collapse into one quiet line
    const pendingCards = page.getByTestId("host-approval-card");
    await expect(pendingCards).toHaveCount(11);
    for (let remaining = 11; remaining > 0; remaining -= 1) {
      await page.getByTestId("host-approve-btn").first().click();
      await expect(pendingCards).toHaveCount(remaining - 1);
    }

    const approvalToggle = page.getByTestId("host-approval-summary-toggle");
    await expect(approvalToggle).toBeVisible();
    await expect(approvalToggle).toHaveAttribute("aria-expanded", "false");
    await expect(approvalToggle).toContainText("11 actions · all approved");
    await expect(page.getByTestId("host-approval-receipt")).toHaveCount(0);

    await approvalToggle.click();
    await expect(approvalToggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByTestId("host-approval-receipt")).toHaveCount(11);
    await approvalToggle.click();
    await expect(approvalToggle).toHaveAttribute("aria-expanded", "false");

    // Rapid streaming: scrolling up stays pinned and displays "Latest" pill
    const composer = page.getByPlaceholder(/Ask anything|Message/i).first();
    await composer.fill("Stream rapid output");
    await composer.press("Enter");

    await expect(page.getByTestId("stop-button")).toBeVisible();
    await page.waitForTimeout(600);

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
    await expect(latestPill).toBeVisible({ timeout: 5000 });
    await expect(latestPill).toContainText("Latest");

    await page.waitForTimeout(700);
    const afterWait = await scroller.evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
    }));
    expect(afterWait.scrollHeight).toBeGreaterThan(beforeScroll.scrollHeight);
    expect(Math.abs(afterWait.scrollTop - beforeScroll.scrollTop)).toBeLessThanOrEqual(5);

    await latestPill.click();
    await expect(latestPill).toHaveCount(0, { timeout: 5000 });
  });

  // Pending parallel branch — kept explicit with test.fixme until feat/temp-mode-thread-delete merges.

  test.fixme("GOLDEN_PATH_TEMP_CHAT_NOT_PERSISTED: temporary chat mode never persists to thread store, traces, or logs on refresh (pending feat/temp-mode-thread-delete)", async () => {
    // Unblock after feat/temp-mode-thread-delete merges: enable temporary chat toggle,
    // verify badge, complete a turn, reload page, and assert thread is absent from store/drawer.
  });
});
