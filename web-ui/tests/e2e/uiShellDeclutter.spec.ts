import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const SCREENSHOT_DIR =
  process.env.UI_PR1_SCREENSHOT_DIR ||
  path.resolve(__dirname, "../../../..", "sandbox-ui-pr1-20261231", "screenshots");

async function saveShot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), fullPage: false });
}

async function setupBaseMocks(
  page: Page,
  opts: {
    theme?: "dark" | "light";
    threads?: Array<Record<string, unknown>>;
    approvals?: Array<Record<string, unknown>>;
    handoffs?: Array<Record<string, unknown>>;
    hostState?: "READY" | "UNAVAILABLE";
  } = {}
): Promise<void> {
  const theme = opts.theme ?? "dark";
  const threads = opts.threads ?? [];
  const approvals = opts.approvals ?? [];
  const handoffs = opts.handoffs ?? [];
  const hostState = opts.hostState ?? "READY";

  await page.addInitScript(
    ({ t }) => {
      try {
        localStorage.setItem("theme", t);
        localStorage.setItem("app-theme", t);
      } catch {}
      const apply = () => {
        if (!document.documentElement) return;
        document.documentElement.classList.toggle("dark", t === "dark");
        document.documentElement.classList.toggle("light", t === "light");
        document.documentElement.setAttribute("data-theme", t);
      };
      apply();
      document.addEventListener("DOMContentLoaded", apply);
    },
    { t: theme }
  );

  await page.route("**/api/threads", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ threads }),
      });
      return;
    }
    await route.continue();
  });

  await page.route("**/api/threads/*", async (route) => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop() || "");
    const found = threads.find((t) => t.id === id);
    await route.fulfill({
      status: found ? 200 : 404,
      contentType: "application/json",
      body: JSON.stringify(
        found
          ? {
              thread: found,
              task: null,
              activeTurn: null,
              contextMeter: {
                usedTokens: 42300,
                windowTokens: 131072,
                triggerTokens: 85000,
                fillPercent: 32,
                tickPercent: 65,
                usedLabel: "42.3K",
                windowLabel: "131K",
                source: "chat-round",
              },
            }
          : { error: "Not found" }
      ),
    });
  });

  await page.route("**/api/host/status*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        hostAccess: true,
        runnerAvailable: hostState === "READY",
        runnerState: hostState,
      }),
    });
  });

  await page.route("**/api/host/browser*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        handoffs,
        browserEnabled: true,
        browserHeadedDefault: false,
        browserProfileMode: "dedicated",
        effectiveProfileMode: "dedicated",
      }),
    });
  });

  await page.route("**/api/host/approvals*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ approvals }),
    });
  });

  await page.route("**/api/engine*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "running", installedModels: ["swift-15-27b-mtp"] }),
    });
  });

  await page.route("**/api/tasks*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ tasks: [] }),
    });
  });

  await page.route("**/api/board*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ items: [], control: { state: "stopped", stopAtBoundary: false } }),
    });
  });

  await page.route("**/api/projects*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ projects: [] }),
    });
  });

  await page.route("**/api/skills*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ skills: [], pendingCount: 0 }),
    });
  });
}

test.describe("UI PR1 Shell + Declutter — phone portrait (390×844)", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
  });

  test("01 idle dark: 48px Row1, Row2 unmounted, 85K tick, UnifiedComposer Queue/Steer/Send + globe icon", async ({
    page,
  }) => {
    await setupBaseMocks(page, { theme: "dark" });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="chat-header-row1"]');

    // Row 1 exact 48px height, Row 2 completely unmounted
    const row1Box = await page.getByTestId("chat-header-row1").boundingBox();
    expect(row1Box).not.toBeNull();
    expect(Math.round(row1Box!.height)).toBe(48);
    await expect(page.getByTestId("chat-subheader-strip")).toHaveCount(0);

    // Context meter track + 85K compaction tick visible
    await expect(page.getByTestId("context-meter-track")).toBeVisible();
    await expect(page.getByTestId("context-meter-tick")).toBeVisible();
    const tickBox = await page.getByTestId("context-meter-tick").boundingBox();
    expect(tickBox).not.toBeNull();
    expect(tickBox!.width).toBeGreaterThanOrEqual(1);
    expect(tickBox!.height).toBeGreaterThanOrEqual(8);

    // UnifiedComposer: Queue / Steer / Send always visible, browser collapses to globe icon idle
    await expect(page.getByTestId("composer-queue-btn")).toBeVisible();
    await expect(page.getByTestId("composer-steer-btn")).toBeVisible();
    await expect(page.getByTestId("send-button")).toBeVisible();
    await expect(page.getByTestId("browser-dock-globe-btn")).toBeVisible();
    await expect(page.getByTestId("browser-dock-pill")).toHaveCount(0);

    // Verify OLED dark tokens & zero horizontal overflow
    const audit = await page.evaluate(() => {
      const form = document.querySelector('[data-testid="unified-composer"] form') as HTMLElement;
      return {
        bodyBg: getComputedStyle(document.body).backgroundColor,
        composerBg: getComputedStyle(form).backgroundColor,
        composerBorder: getComputedStyle(form).borderTopColor,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        scrollPadTop: getComputedStyle(
          document.querySelector('[data-scroll-container="true"]') as HTMLElement
        ).scrollPaddingTop,
      };
    });
    expect(audit.bodyBg).toBe("rgb(0, 0, 0)");
    expect(audit.composerBg).toBe("rgb(17, 17, 17)");
    expect(audit.composerBorder).toBe("rgb(38, 38, 38)");
    expect(audit.scrollPadTop).toBe("12px");
    expect(audit.overflow).toBeLessThanOrEqual(1);

    await saveShot(page, "01-phone-dark-idle-shell.png");
  });

  test("02 idle light companion: crisp 48px header, Row2 unmounted, globe icon", async ({
    page,
  }) => {
    await setupBaseMocks(page, { theme: "light" });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('[data-testid="chat-header-row1"]');

    const row1Box = await page.getByTestId("chat-header-row1").boundingBox();
    expect(Math.round(row1Box!.height)).toBe(48);
    await expect(page.getByTestId("chat-subheader-strip")).toHaveCount(0);
    await expect(page.getByTestId("browser-dock-globe-btn")).toBeVisible();
    await expect(page.getByTestId("browser-dock-pill")).toHaveCount(0);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);

    await saveShot(page, "02-phone-light-idle-shell.png");
  });

  test("03 scrolled conversation + idle browser history collapses to globe icon (no strip)", async ({
    page,
  }) => {
    const now = new Date().toISOString();
    const longMessages = Array.from({ length: 10 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content:
        i % 2 === 0
          ? `Turn ${i + 1}: Inspect the shell layout and verify padding & fade behavior on phone portrait.`
          : `Turn ${i + 1}: Confirmed pure #000000 canvas, #111111 cards, #181818 elevated surfaces, #262626 hairline borders, and 12px scroll top fade/padding with bottom safe-area inset.`,
      timestamp: now,
      ...(i === 1
        ? {
            traces: [
              {
                id: "tr-b1",
                tool: "browser_navigate",
                args: { url: "https://example.com" },
                status: "done",
              },
            ],
          }
        : {}),
    }));
    const thread = {
      id: "thread-pr1-scroll",
      title: "Scroll & idle browser check",
      status: "completed",
      model: "swift-15-27b-mtp",
      reasoningEffort: "medium",
      createdAt: now,
      updatedAt: now,
      messageCount: longMessages.length,
      lastMessagePreview: "Confirmed pure #000000 canvas",
      messages: longMessages,
    };

    await setupBaseMocks(page, { theme: "dark", threads: [thread] });
    await page.goto("/?thread=thread-pr1-scroll", { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Turn 10:")).toBeVisible();

    // Settled thread with past browser trace: Row 2 unmounted AND browser strip collapsed to globe icon!
    await expect(page.getByTestId("chat-subheader-strip")).toHaveCount(0);
    await expect(page.getByTestId("browser-dock-pill")).toHaveCount(0);
    await expect(page.getByTestId("browser-dock-globe-btn")).toBeVisible();

    // Scroll mid-way down to show 12px top fade and clear bottom inset
    await page.evaluate(() => {
      const el = document.querySelector('[data-scroll-container="true"]') as HTMLElement;
      el.scrollTop = 260;
    });
    await page.waitForTimeout(100);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
    await saveShot(page, "03-phone-dark-scrolled-idle-browser.png");
  });

  test("04 temp mode: Row2 mounts at 36px with violet #a78bfa badge", async ({ page }) => {
    await setupBaseMocks(page, { theme: "dark" });
    await page.goto("/", { waitUntil: "domcontentloaded" });

    await page.getByLabel("Open navigation menu").locator("visible=true").first().click();
    await page.getByRole("button", { name: "New temporary chat" }).first().click();

    const row2 = page.getByTestId("chat-subheader-strip");
    await expect(row2).toBeVisible();
    const row2Box = await row2.boundingBox();
    expect(Math.round(row2Box!.height)).toBe(36);

    const badge = page.getByTestId("temp-mode-badge");
    await expect(badge).toBeVisible();
    const violetColor = await badge.evaluate((el) => {
      const pill = el.querySelector("span") as HTMLElement;
      return getComputedStyle(pill).color;
    });
    expect(violetColor).toBe("rgb(167, 139, 250)");

    await saveShot(page, "04-phone-dark-temp-violet-row2.png");
  });

  test("05 amber gate + tainted browser strip + live phase strip", async ({ page }) => {
    const now = Date.now();
    const thread = {
      id: "thread-pr1-gate",
      title: "Approval gate check",
      status: "completed",
      model: "swift-15-27b-mtp",
      reasoningEffort: "medium",
      createdAt: new Date(now - 60_000).toISOString(),
      updatedAt: new Date(now - 10_000).toISOString(),
      messages: [
        {
          id: "u1",
          role: "user",
          content: "Open checkout and pause for my approval before submitting.",
          timestamp: new Date(now - 60_000).toISOString(),
        },
      ],
    };

    await setupBaseMocks(page, {
      theme: "dark",
      threads: [thread],
      approvals: [
        {
          id: "app-taint-1",
          threadId: thread.id,
          tool: "browser_act",
          category: "form_submit",
          targetDomain: "example.com",
          targetUrl: "https://example.com/checkout",
          riskReason: "Submitting order form requires your approval.",
          webContentTainted: true,
          args: { url: "https://example.com/checkout" },
          createdAt: now - 5_000,
          expiresAt: now + 300_000,
          status: "pending",
        },
      ],
    });

    await page.goto("/?thread=thread-pr1-gate", { waitUntil: "domcontentloaded" });

    // Row 2 mounts at 36px with amber gate
    const row2 = page.getByTestId("chat-subheader-strip");
    await expect(row2).toBeVisible();
    const row2Box = await row2.boundingBox();
    expect(Math.round(row2Box!.height)).toBe(36);
    await expect(page.getByTestId("header-amber-gate")).toBeVisible();

    // Browser strip renders because approval is pending & tainted (globe icon hides)
    await expect(page.getByTestId("browser-dock-pill")).toBeVisible();
    await expect(page.getByTestId("browser-dock-globe-btn")).toHaveCount(0);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
    await saveShot(page, "05-phone-dark-amber-gate-browser-strip.png");
  });

  test("06 live streaming phase strip + Queue/Steer/Send/Stop all visible", async ({ page }) => {
    await setupBaseMocks(page, { theme: "dark" });

    // Keep /api/chat open so we observe the active streaming state
    await page.route("**/api/chat", async (route) => {
      await new Promise((r) => setTimeout(r, 8000));
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: `data: ${JSON.stringify({ type: "done" })}\n\n`,
      });
    });

    await page.goto("/", { waitUntil: "domcontentloaded" });
    const textarea = page.locator("textarea").first();
    await textarea.fill("Run full shell audit");
    await page.getByTestId("send-button").click();

    // Row 2 mounts at 36px with live phase strip
    const row2 = page.getByTestId("chat-subheader-strip");
    await expect(row2).toBeVisible({ timeout: 5000 });
    const row2Box = await row2.boundingBox();
    expect(Math.round(row2Box!.height)).toBe(36);
    await expect(page.getByTestId("header-now-line")).toBeVisible();

    // Queue / Steer / Send / Stop ALL visible during live turn
    await expect(page.getByTestId("composer-queue-btn")).toBeVisible();
    await expect(page.getByTestId("composer-steer-btn")).toBeVisible();
    await expect(page.getByTestId("send-button")).toBeVisible();
    await expect(page.getByTestId("stop-button")).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
    await saveShot(page, "06-phone-dark-live-phase-strip.png");
  });
});
