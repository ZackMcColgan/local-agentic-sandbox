import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { setupStubbedEngineRoutes } from "./helpers/mockEngine";

const SCREENSHOT_OUT_DIR =
  process.env.BROWSER_UI_SCREENSHOT_DIR ||
  path.resolve(__dirname, "../../../..", "sandbox-browser-ui-20261230", "screenshots");

type ScenarioMode = "acting" | "approval" | "idle" | "takeover" | "handoff" | "error";

interface ViewportSpec {
  name: string;
  width: number;
  height: number;
  hasTouch: boolean;
}

const REQUIRED_VIEWPORTS: ViewportSpec[] = [
  { name: "phone", width: 390, height: 844, hasTouch: true },
  { name: "narrow", width: 360, height: 740, hasTouch: true },
  { name: "ipad", width: 768, height: 1024, hasTouch: true },
];

const THEMES: Array<"dark" | "light"> = ["dark", "light"];
const REQUIRED_STATES: Array<"acting" | "approval" | "idle"> = ["acting", "approval", "idle"];

/**
 * Generates a realistic base64 JPEG viewport frame via an offscreen canvas in Chromium
 * so screenshots depict authentic browser page content without external network calls.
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

    // Subtle atmospheric radial glow
    const glow = ctx.createRadialGradient(740, 220, 10, 740, 220, 360);
    glow.addColorStop(0, "rgba(16, 185, 129, 0.14)");
    glow.addColorStop(1, "rgba(16, 185, 129, 0)");
    ctx.fillStyle = glow;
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

    const dataUrl = canvas.toDataURL("image/jpeg", 0.9);
    return dataUrl.split(",")[1] || "";
  }, kind);
}

async function configureBrowserScenario(
  page: Page,
  opts: {
    mode: ScenarioMode;
    theme: "dark" | "light";
    frameBase64?: string;
  }
): Promise<void> {
  const now = Date.now();
  const threadId = "thread-browser-ui-proof";

  const weatherThread = {
    id: threadId,
    title: opts.mode === "approval" ? "Order unicorn plush" : "Local weather check",
    createdAt: new Date(now - 60_000).toISOString(),
    updatedAt: new Date(now - 10_000).toISOString(),
    messages:
      opts.mode === "approval"
        ? [
            { id: "u1", role: "user", content: "Order the unicorn plush on Amazon" },
            {
              id: "a1",
              role: "assistant",
              content: "I have the item ready in checkout and paused before placing the order.",
              traces: [
                {
                  id: "tr-1",
                  tool: "browser_navigate",
                  input: { url: "https://amazon.com/checkout" },
                  status: "done",
                },
              ],
            },
          ]
        : [
            { id: "u1", role: "user", content: "Check the local weather in Mobile, Alabama" },
            {
              id: "a1",
              role: "assistant",
              content: "Checking weather.com for Mobile, Alabama.",
              traces: [
                {
                  id: "tr-1",
                  tool: "browser_navigate",
                  input: { url: "https://weather.com/weather/today/l/Mobile+AL" },
                  status: "done",
                },
              ],
            },
          ],
  };

  await setupStubbedEngineRoutes(page, { threads: [weatherThread] });

  // Override /api/threads/* so both { thread } and flat fields are returned cleanly
  await page.route("**/api/threads/*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...weatherThread, thread: weatherThread }),
    });
  });

  // Theme init + hermetic EventSource mock for /api/host/browser/live/stream so the SSE stream
  // stays open cleanly during screenshot capture (unless testing the explicit error state).
  await page.addInitScript(
    ({ theme, mode, frameBase64 }) => {
      try {
        localStorage.setItem("theme", theme);
        localStorage.setItem("app-theme", theme);
      } catch {}

      const applyTheme = () => {
        if (!document.documentElement) return;
        document.documentElement.classList.toggle("dark", theme === "dark");
        document.documentElement.setAttribute("data-theme", theme);
      };
      applyTheme();
      document.addEventListener("DOMContentLoaded", applyTheme);

      const NativeES = window.EventSource;
      class MockLiveEventSource extends EventTarget {
        url = "";
        readyState = 0;
        withCredentials = true;
        onopen: ((ev: Event) => void) | null = null;
        onerror: ((ev: Event) => void) | null = null;
        onmessage: ((ev: MessageEvent) => void) | null = null;
        private timers: number[] = [];

        constructor(url: string | URL, init?: EventSourceInit) {
          super();
          const urlStr = String(url);
          if (!urlStr.includes("/api/host/browser/live/stream")) {
            return new NativeES(urlStr, init) as unknown as MockLiveEventSource;
          }
          this.url = urlStr;
          const emit = (type: string, data: unknown) => {
            const ev = new MessageEvent(type, { data: JSON.stringify(data) });
            this.dispatchEvent(ev);
          };

          const t1 = window.setTimeout(() => {
            this.readyState = 1;
            const openEv = new Event("open");
            this.onopen?.(openEv);
            this.dispatchEvent(openEv);

            if (mode === "error") {
              const errEv = new Event("error");
              this.onerror?.(errEv);
              this.dispatchEvent(errEv);
              return;
            }

            if (mode === "idle") {
              emit("state", {
                sessionActive: false,
                sessionState: "idle",
                takeoverActive: false,
                privacyBlurred: false,
                url: "",
                title: "",
                recentActions: [],
              });
              return;
            }

            if (mode === "acting") {
              emit("state", {
                sessionActive: true,
                sessionState: "agent_acting",
                takeoverActive: false,
                privacyBlurred: false,
                url: "https://weather.com/weather/today/l/Mobile+AL",
                title: "the forecast",
                viewportWidth: 960,
                viewportHeight: 600,
                recentActions: [
                  {
                    ts: new Date(Date.now() - 12_000).toISOString(),
                    tool: "browser_navigate",
                    domain: "weather.com",
                    outcome: "ok",
                  },
                  {
                    ts: new Date(Date.now() - 7_000).toISOString(),
                    tool: "browser_act",
                    action: "click",
                    elementName: "location prompt",
                    outcome: "ok",
                  },
                  {
                    ts: new Date(Date.now() - 2_000).toISOString(),
                    tool: "browser_snapshot",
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
                  url: "https://weather.com/weather/today/l/Mobile+AL",
                  title: "the forecast",
                  tabId: "t1",
                  privacyBlurred: false,
                  sessionState: "agent_acting",
                });
              }
              return;
            }

            if (mode === "approval") {
              emit("state", {
                sessionActive: true,
                sessionState: "waiting_approval",
                takeoverActive: false,
                privacyBlurred: false,
                url: "https://amazon.com/checkout",
                title: "Amazon Checkout",
                viewportWidth: 960,
                viewportHeight: 600,
                recentActions: [
                  {
                    ts: new Date(Date.now() - 14_000).toISOString(),
                    tool: "browser_navigate",
                    domain: "amazon.com",
                    outcome: "ok",
                  },
                  {
                    ts: new Date(Date.now() - 4_000).toISOString(),
                    tool: "browser_act",
                    action: "click",
                    elementName: "Proceed to checkout",
                    outcome: "ok",
                  },
                ],
              });
              if (frameBase64) {
                emit("frame", {
                  seq: 2,
                  ts: Date.now(),
                  mimeType: "image/jpeg",
                  data: frameBase64,
                  bytes: frameBase64.length,
                  width: 960,
                  height: 600,
                  viewportWidth: 960,
                  viewportHeight: 600,
                  url: "https://amazon.com/checkout",
                  title: "Amazon Checkout",
                  tabId: "t1",
                  privacyBlurred: false,
                  sessionState: "waiting_approval",
                });
              }
              return;
            }

            if (mode === "takeover") {
              emit("state", {
                sessionActive: true,
                sessionState: "owner_takeover",
                takeoverActive: true,
                privacyBlurred: false,
                url: "https://amazon.com/checkout",
                title: "Amazon Checkout",
                viewportWidth: 960,
                viewportHeight: 600,
                recentActions: [
                  {
                    ts: new Date(Date.now() - 4_000).toISOString(),
                    tool: "browser_live",
                    action: "takeover_start",
                    domain: "amazon.com",
                    outcome: "ok",
                  },
                ],
              });
              if (frameBase64) {
                emit("frame", {
                  seq: 3,
                  ts: Date.now(),
                  mimeType: "image/jpeg",
                  data: frameBase64,
                  bytes: frameBase64.length,
                  width: 960,
                  height: 600,
                  viewportWidth: 960,
                  viewportHeight: 600,
                  url: "https://amazon.com/checkout",
                  title: "Amazon Checkout",
                  tabId: "t1",
                  privacyBlurred: false,
                  sessionState: "owner_takeover",
                });
              }
              return;
            }

            if (mode === "handoff") {
              emit("state", {
                sessionActive: true,
                sessionState: "handoff",
                takeoverActive: false,
                privacyBlurred: true,
                privacyReason: "Sign in directly, then tap Resume.",
                url: "https://amazon.com/ap/signin",
                title: "Sign In",
                recentActions: [],
              });
            }
          }, 40);
          this.timers.push(t1);
        }

        close() {
          this.readyState = 2;
          for (const t of this.timers) window.clearTimeout(t);
        }
      }

      Object.defineProperty(window, "EventSource", {
        value: MockLiveEventSource,
        configurable: true,
        writable: true,
      });
    },
    { theme: opts.theme, mode: opts.mode, frameBase64: opts.frameBase64 || "" }
  );

  await page.route("**/api/host/status**", async (route) => {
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
    const handoffs =
      opts.mode === "handoff"
        ? [
            {
              id: "handoff-1",
              threadId,
              code: "CREDENTIAL_FIELD_BLOCKED",
              reason: "Sign in directly, then tap Resume.",
              url: "https://amazon.com/ap/signin",
              title: "Sign In",
              profileMode: "dedicated",
              createdAt: now,
            },
          ]
        : [];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        browserEnabled: true,
        effectiveProfileMode: "dedicated",
        browserProfileMode: "dedicated",
        handoffs,
      }),
    });
  });

  await page.route("**/api/host/approvals**", async (route) => {
    const approvals =
      opts.mode === "approval"
        ? [
            {
              id: "approval-order-1",
              threadId,
              tool: "browser_act",
              category: "form_submit",
              targetDomain: "amazon.com",
              targetUrl: "https://amazon.com/checkout",
              elementRef: "@e14",
              elementName: "Place your order",
              args: { action: "click", ref: "@e14" },
              riskReason:
                "$24.99 to your saved card. This is the only kind of step that stops for you: spending, sending, deleting.",
              status: "pending",
              createdAt: now,
              expiresAt: now + 9 * 60_000,
            },
          ]
        : [];
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ approvals }),
    });
  });
}

async function openBrowserSurfaceAndVerifyLayout(
  page: Page,
  opts: { theme: "dark" | "light"; expectedState: string; expectedApprovalCards: number }
): Promise<void> {
  await page.goto("/");
  await page.waitForSelector("header");

  // Open single browser surface: strip renders when pending approval/handoff (or live/tainted/takeover reported by chat);
  // idle threads (including mock scenarios whose EventSource only starts once BrowserLivePanel mounts) collapse to globe icon (PR1).
  const dockPill = page.getByTestId("browser-dock-pill");
  const globeBtn = page.getByTestId("browser-dock-globe-btn");
  const trigger =
    opts.expectedState === "waiting_approval" || opts.expectedState === "handoff"
      ? dockPill
      : globeBtn;
  await expect(trigger).toBeVisible({ timeout: 6000 });
  await trigger.click();

  const panel = page.getByTestId("browser-live-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute("data-browser-state", opts.expectedState, { timeout: 5000 });
  await page.waitForTimeout(180);

  // Single-surface deduplication: exact approval card count across ENTIRE document
  await expect(page.getByTestId("host-approval-card")).toHaveCount(opts.expectedApprovalCards);

  // Zero permanent EXECUTED blocks anywhere
  const bodyText = await page.locator("body").innerText();
  expect(bodyText).not.toMatch(/\bEXECUTED\b/);

  // Zero horizontal clipping & >= 44px touch targets on all visible buttons inside BrowserLivePanel
  const audit = await page.evaluate(() => {
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const panelEl = document.querySelector(
      '[data-testid="browser-live-panel"]'
    ) as HTMLElement | null;
    if (!panelEl) return { docOverflow, panelBg: "", smallButtons: [] as string[], clipped: false };

    const panelRect = panelEl.getBoundingClientRect();
    const panelBg = getComputedStyle(panelEl).backgroundColor;
    const smallButtons: string[] = [];
    let clipped = panelEl.scrollWidth > panelEl.clientWidth + 1;

    const buttons = panelEl.querySelectorAll("button, summary");
    buttons.forEach((btn) => {
      const rect = btn.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      // Ignore the thin grab handle button on mobile top bar
      if (btn.getAttribute("aria-label") === "Collapse browser view") return;
      if (rect.height < 43.5) {
        smallButtons.push(
          `${btn.getAttribute("data-testid") || btn.getAttribute("aria-label") || btn.textContent?.trim()}:${Math.round(rect.height)}px`
        );
      }
      if (rect.right > panelRect.right + 2 || rect.left < panelRect.left - 2) {
        clipped = true;
      }
    });

    return { docOverflow, panelBg, smallButtons, clipped };
  });

  expect(audit.docOverflow, "No page horizontal overflow").toBeLessThanOrEqual(1);
  expect(audit.clipped, "No horizontal clipping inside BrowserLivePanel").toBe(false);
  expect(audit.smallButtons, "All interactive controls >= 44px").toEqual([]);

  if (opts.theme === "dark") {
    expect(audit.panelBg, "OLED true black #000000 surface in dark mode").toBe("rgb(0, 0, 0)");
  }
}

test.describe("Browser UI Single Surface — Multi-Viewport Screenshot Proof & State Matrix", () => {
  test.beforeAll(() => {
    fs.mkdirSync(SCREENSHOT_OUT_DIR, { recursive: true });
  });

  // 18-shot required matrix: phone/narrow/iPad × light/dark × acting/approval/idle
  for (const vp of REQUIRED_VIEWPORTS) {
    for (const theme of THEMES) {
      for (const state of REQUIRED_STATES) {
        test(`${vp.name} (${vp.width}x${vp.height}) · ${theme} · ${state}`, async ({ browser }) => {
          const context = await browser.newContext({
            viewport: { width: vp.width, height: vp.height },
            hasTouch: vp.hasTouch,
            colorScheme: theme,
          });
          const page = await context.newPage();
          try {
            let frameBase64 = "";
            if (state === "acting" || state === "approval") {
              await page.setContent("<!doctype html><html><body></body></html>");
              frameBase64 = await buildCanvasFrameBase64(
                page,
                state === "acting" ? "weather" : "checkout"
              );
            }

            await configureBrowserScenario(page, { mode: state, theme, frameBase64 });
            await openBrowserSurfaceAndVerifyLayout(page, {
              theme,
              expectedState: state === "approval" ? "waiting_approval" : state,
              expectedApprovalCards: state === "approval" ? 1 : 0,
            });

            if (state === "acting") {
              await expect(page.getByTestId("browser-live-title")).toHaveText("Browsing");
              await expect(page.getByTestId("browser-live-url")).toContainText("weather.com");
              await expect(page.getByTestId("browser-live-frame-badge")).toContainText("LIVE");
              await expect(page.getByTestId("browser-live-status-line")).toBeVisible();
            } else if (state === "approval") {
              await expect(page.getByTestId("browser-live-title")).toHaveText("Needs your call");
              await expect(page.getByTestId("browser-live-subtitle")).toHaveText(
                "Paused · nothing sent yet"
              );
              await expect(page.getByTestId("browser-live-frame-badge")).toContainText("PAUSED");
              await expect(page.getByTestId("host-approval-card")).toContainText(
                "Place this order?"
              );
              await expect(page.getByTestId("host-deny-btn")).toContainText("Not now");
              await expect(page.getByTestId("host-approve-btn")).toContainText("Place order");
            } else {
              await expect(page.getByTestId("browser-live-title")).toHaveText("Browser ready");
              await expect(page.getByTestId("browser-live-idle-card")).toBeVisible();
            }

            const fileName = `${vp.name}-${theme}-${state}.png`;
            await page.screenshot({ path: path.join(SCREENSHOT_OUT_DIR, fileName) });
          } finally {
            await context.close();
          }
        });
      }
    }
  }

  // Distinctness verification for the remaining 3 states: takeover, handoff (privacy), error
  for (const extraState of ["takeover", "handoff", "error"] as const) {
    test(`phone dark · distinct state: ${extraState}`, async ({ browser }) => {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        colorScheme: "dark",
      });
      const page = await context.newPage();
      try {
        let frameBase64 = "";
        if (extraState === "takeover") {
          await page.setContent("<!doctype html><html><body></body></html>");
          frameBase64 = await buildCanvasFrameBase64(page, "checkout");
        }
        await configureBrowserScenario(page, { mode: extraState, theme: "dark", frameBase64 });
        await openBrowserSurfaceAndVerifyLayout(page, {
          theme: "dark",
          expectedState: extraState === "takeover" ? "owner_takeover" : extraState,
          expectedApprovalCards: 0,
        });

        if (extraState === "takeover") {
          await expect(page.getByTestId("browser-live-title")).toHaveText("You're in control");
          await expect(page.getByTestId("browser-live-takeover-controls")).toBeVisible();
          await expect(page.getByTestId("browser-live-resume-btn")).toBeVisible();
        } else if (extraState === "handoff") {
          await expect(page.getByTestId("browser-live-title")).toHaveText("Private entry");
          await expect(page.getByTestId("browser-live-privacy-overlay")).toBeVisible();
          // Ensure chat handoff banner is NOT duplicated while BrowserLivePanel is open
          await expect(page.getByTestId("browser-handoff-banner")).toHaveCount(0);
        } else {
          await expect(page.getByTestId("browser-live-title")).toHaveText("Browser issue");
          await expect(page.getByTestId("browser-live-retry-btn")).toBeVisible();
        }

        await page.screenshot({
          path: path.join(SCREENSHOT_OUT_DIR, `phone-dark-${extraState}.png`),
        });
      } finally {
        await context.close();
      }
    });
  }
});
