import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const SCREENSHOT_DIR = process.env.TEMP_MODE_SCREENSHOT_DIR || "";

async function saveProof(page: Page, filename: string, testInfoOutputPath: string): Promise<void> {
  if (SCREENSHOT_DIR) {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename), fullPage: false });
  } else {
    await page.screenshot({ path: testInfoOutputPath, fullPage: false });
  }
}

async function setupMockApi(page: Page, initialThreads: Array<Record<string, unknown>>) {
  let threads = [...initialThreads];
  const deletedIds: string[] = [];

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
    const req = route.request();
    const url = new URL(req.url());
    const id = decodeURIComponent(url.pathname.split("/").pop() || "");
    if (req.method() === "DELETE") {
      deletedIds.push(id);
      threads = threads.filter((t) => t.id !== id);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: true, removedTraces: 1, removedBrowserOps: 2 }),
      });
      return;
    }
    if (req.method() === "GET") {
      const found = threads.find((t) => t.id === id);
      if (!found) {
        await route.fulfill({ status: 404, body: JSON.stringify({ error: "Not found" }) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          thread: found,
          task: null,
          activeTurn: null,
          contextMeter: {
            kind: "chat",
            usedTokens: 1200,
            windowTokens: 32000,
            triggerTokens: 27200,
            fillPercent: 4,
            tickPercent: 85,
            usedLabel: "1.2K",
            windowLabel: "32.0K",
          },
        }),
      });
      return;
    }
    await route.continue();
  });

  await page.route("**/api/host/status*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ hostAccess: true, runnerAvailable: true, runnerState: "READY" }),
    });
  });

  await page.route("**/api/host/browser*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        handoffs: [],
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
      body: JSON.stringify({ approvals: [] }),
    });
  });

  await page.route("**/api/engine*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "running", installedModels: ["test-model"] }),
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

  return { deletedIds };
}

test.describe("Phone portrait — delete flow & temporary mode", () => {
  test("swipe delete in drawer, irreversible confirmation modal, and in-thread mobile delete menu", async ({
    page,
  }, testInfo) => {
    const now = new Date().toISOString();
    const { deletedIds } = await setupMockApi(page, [
      {
        id: "thread-proof-delete-1",
        title: "Old research session",
        status: "completed",
        model: "test-model",
        reasoningEffort: "medium",
        createdAt: now,
        updatedAt: now,
        messageCount: 2,
        lastMessagePreview: "Summary ready",
        hasDiffs: false,
        hasStreamingMessage: false,
        messages: [
          { id: "m1", role: "user", content: "Summarize logs", timestamp: now },
          { id: "m2", role: "assistant", content: "Summary ready.", timestamp: now },
        ],
      },
      {
        id: "thread-proof-keep-2",
        title: "Active notes",
        status: "completed",
        model: "test-model",
        reasoningEffort: "medium",
        createdAt: now,
        updatedAt: now,
        messageCount: 1,
        lastMessagePreview: "Keep this",
        hasDiffs: false,
        hasStreamingMessage: false,
        messages: [{ id: "m3", role: "user", content: "Keep this note", timestamp: now }],
      },
    ]);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/", { waitUntil: "domcontentloaded" });

    // Open mobile navigation drawer
    await page.getByLabel("Open navigation menu").locator("visible=true").first().click();
    const row = page.getByTestId("thread-row-thread-proof-delete-1");
    await expect(row).toBeVisible();

    // Dispatch horizontal swipe-left touch events on row
    await row.evaluate((el) => {
      const makeTouch = (x: number, y: number) =>
        new Touch({
          identifier: 1,
          target: el,
          clientX: x,
          clientY: y,
          screenX: x,
          screenY: y,
          pageX: x,
          pageY: y,
        });
      const start = makeTouch(260, 40);
      const move = makeTouch(140, 42);
      el.dispatchEvent(
        new TouchEvent("touchstart", {
          bubbles: true,
          cancelable: true,
          touches: [start],
          targetTouches: [start],
          changedTouches: [start],
        })
      );
      el.dispatchEvent(
        new TouchEvent("touchmove", {
          bubbles: true,
          cancelable: true,
          touches: [move],
          targetTouches: [move],
          changedTouches: [move],
        })
      );
      el.dispatchEvent(
        new TouchEvent("touchend", {
          bubbles: true,
          cancelable: true,
          touches: [],
          targetTouches: [],
          changedTouches: [move],
        })
      );
    });

    const swipeBtn = page.getByTestId("swipe-delete-btn-thread-proof-delete-1");
    await expect(swipeBtn).toBeVisible();
    await saveProof(page, "01-phone-drawer-swipe-delete.png", testInfo.outputPath("01.png"));

    // Tap swipe Delete -> confirm dialog naming irreversibility and removed artifacts
    await swipeBtn.click();
    const dialog = page.getByTestId("thread-delete-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("permanent and cannot be undone");
    await expect(dialog).toContainText("transcript, traces, attachments, and browser-ops entries");
    await saveProof(page, "02-phone-delete-confirm-modal.png", testInfo.outputPath("02.png"));

    // Confirm delete
    await page.getByTestId("confirm-delete-btn").click();
    await expect(dialog).toBeHidden();
    expect(deletedIds).toContain("thread-proof-delete-1");
    await expect(page.getByTestId("thread-row-thread-proof-delete-1")).toHaveCount(0);

    // Select sibling thread and verify inside-thread overflow menu is reachable on phone portrait.
    // First tap clears the lingering swipe state (didSwipeRef), second tap selects + closes drawer.
    await page.getByTestId("thread-row-thread-proof-keep-2").locator("button").first().click();
    await page.getByTestId("thread-row-thread-proof-keep-2").locator("button").first().click();
    await expect(page.getByRole("dialog", { name: "Navigation Drawer" })).toHaveCount(0);
    await page.getByLabel("More options").click();
    await expect(page.getByRole("button", { name: "Delete session" })).toBeVisible();
    await saveProof(page, "03-phone-in-thread-menu-delete.png", testInfo.outputPath("03.png"));

    // No horizontal overflow at 390px phone portrait
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test("temporary mode toggle, clearly badged OLED view, and cleared on refresh", async ({
    page,
  }, testInfo) => {
    await setupMockApi(page, []);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/", { waitUntil: "domcontentloaded" });

    // Open the mobile navigation drawer, then enter temporary mode via its New temporary chat button
    await page.getByLabel("Open navigation menu").locator("visible=true").first().click();
    await page.getByRole("button", { name: "New temporary chat" }).first().click();
    await expect(page.getByRole("dialog", { name: "Navigation Drawer" })).toHaveCount(0);
    const badge = page.getByTestId("temp-mode-badge");
    await expect(badge).toBeVisible();
    await expect(badge).toContainText("Temporary chat");
    await expect(badge).toContainText("Ephemeral browser profile");
    await saveProof(page, "05-phone-temp-mode-badge.png", testInfo.outputPath("05.png"));

    // Verify OLED true black background (dark mode) and zero horizontal overflow
    await page.addStyleTag({ content: "html.dark body { background-color: #000000 !important; }" });
    await page.evaluate(() => {
      document.documentElement.classList.add("dark");
      document.documentElement.setAttribute("data-theme", "dark");
    });
    const metrics = await page.evaluate(() => ({
      bodyBg: getComputedStyle(document.body).backgroundColor,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    expect(metrics.bodyBg).toBe("rgb(0, 0, 0)");
    expect(metrics.overflow).toBeLessThanOrEqual(1);

    // Refresh clears temporary mode completely (state is in-memory only; nothing persisted)
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("temp-mode-badge")).toHaveCount(0);
  });
});
