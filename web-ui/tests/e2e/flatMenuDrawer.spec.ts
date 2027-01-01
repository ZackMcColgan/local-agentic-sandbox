import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { setupStubbedEngineRoutes } from "./helpers/mockEngine";

const SCREENSHOT_DIR = process.env.FLAT_MENU_SCREENSHOT_DIR || "";

async function saveShot(page: import("@playwright/test").Page, filename: string) {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, filename), fullPage: false });
}

function build594Threads() {
  const now = Date.now();
  const threads: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 594; i++) {
    const dayBucket = Math.floor(i / 45);
    const ts = new Date(now - dayBucket * 86_400_000 - (i % 45) * 60_000).toISOString();
    const status =
      i % 17 === 0 ? "running" : i % 29 === 0 ? "blocked" : i === 0 ? "running" : "completed";
    threads.push({
      id: `thread-virt-${String(i + 1).padStart(3, "0")}`,
      title: `Session ${i + 1}: ${status === "running" ? "Live worker audit" : status === "blocked" ? "Needs input check" : "Routine task log"}`,
      status,
      liveness: status === "running" ? "alive" : undefined,
      model: "swift-15-27b-mtp",
      reasoningEffort: "medium",
      createdAt: ts,
      updatedAt: ts,
      messages: [
        { id: `m-${i}-1`, role: "user", content: `Prompt ${i + 1}`, timestamp: ts },
        { id: `m-${i}-2`, role: "assistant", content: `Reply ${i + 1}`, timestamp: ts },
      ],
    });
  }
  return threads;
}

test.describe("Flat menu drawer + virtualized 594 recents", () => {
  test("clean full-width overlay, 40px flat nav rows, 60%+ recents, virtualized 594 threads, All/Running/Pinned filters, single-row footer", async ({
    page,
    isMobile,
  }, testInfo) => {
    test.skip(!isMobile, "Navigation Drawer overlay spec runs on mobile viewports");
    const threads594 = build594Threads();
    await setupStubbedEngineRoutes(page, { threads: threads594 });

    const scheme = testInfo.project.name.includes("light") ? "light" : "dark";
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector("header");

    await page.locator('button[aria-label="Open navigation menu"]').first().click();
    const drawer = page.getByTestId("navigation-drawer");
    await expect(drawer).toBeVisible();
    await page.waitForTimeout(250);

    // 1. Clean overlay — zero chat sliver on mobile 390px
    const drawerBox = await drawer.boundingBox();
    expect(drawerBox).not.toBeNull();
    expect(drawerBox!.x).toBe(0);
    expect(Math.round(drawerBox!.width)).toBe(390);
    expect(Math.round(drawerBox!.height)).toBe(844);

    // 2. Flat 40px nav rows
    const navButtons = drawer.locator("nav > button");
    expect(await navButtons.count()).toBe(6);
    for (let i = 0; i < 6; i++) {
      const box = await navButtons.nth(i).boundingBox();
      expect(box).not.toBeNull();
      expect(Math.round(box!.height)).toBe(40);
    }

    // 3. Recents occupies >= 60% of viewport height
    const recentsSection = drawer.getByTestId("drawer-recents-section");
    const recentsBox = await recentsSection.boundingBox();
    expect(recentsBox).not.toBeNull();
    const recentsPct = recentsBox!.height / 844;
    expect(
      recentsPct,
      `Recents height ${recentsBox!.height}px should be >= 60% of 844px`
    ).toBeGreaterThanOrEqual(0.6);

    // 4. Virtualized 594 threads — only a small slice is mounted in the DOM
    const scroller = drawer.getByTestId("drawer-recents-scroller");
    await expect(scroller).toHaveAttribute("data-virtualized", "true");
    await expect(scroller).toHaveAttribute("data-total-count", "594");
    const mountedAtTop = await drawer.locator('[data-testid^="thread-row-"]').count();
    expect(mountedAtTop).toBeGreaterThan(5);
    expect(mountedAtTop).toBeLessThan(40);

    // Verify dense 48px row height
    const firstRowBox = await drawer.getByTestId("thread-row-thread-virt-001").boundingBox();
    expect(firstRowBox).not.toBeNull();
    expect(Math.round(firstRowBox!.height)).toBe(48);

    // Top view screenshot
    await saveShot(page, `flat-drawer-top-${scheme}-390.png`);

    // 5. Scroll to bottom and verify thread #594 mounts cleanly
    await scroller.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(150);
    await expect(drawer.getByTestId("thread-row-thread-virt-594")).toBeVisible();
    const mountedAtBottom = await drawer.locator('[data-testid^="thread-row-"]').count();
    expect(mountedAtBottom).toBeLessThan(40);
    await saveShot(page, `flat-drawer-bottom-${scheme}-390.png`);

    // Scroll back to top
    await scroller.evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.waitForTimeout(100);

    // 6. Filter chips: All / Running / Pinned
    await expect(drawer.getByTestId("drawer-filter-all")).toBeVisible();
    await expect(drawer.getByTestId("drawer-filter-running")).toBeVisible();
    await expect(drawer.getByTestId("drawer-filter-pinned")).toBeVisible();

    // Pin thread #2 and verify Pinned filter isolates it
    await drawer.getByTestId("thread-pin-toggle-thread-virt-002").click();
    await drawer.getByTestId("drawer-filter-pinned").click();
    await expect(scroller).toHaveAttribute("data-total-count", "1");
    await expect(drawer.getByTestId("thread-row-thread-virt-002")).toBeVisible();

    // Running filter shows only running threads
    await drawer.getByTestId("drawer-filter-running").click();
    const runningCount = Number(await scroller.getAttribute("data-total-count"));
    expect(runningCount).toBeGreaterThan(0);
    expect(runningCount).toBeLessThan(594);

    // Back to All and verify More expands Skills / Morning report / Settings
    await drawer.getByTestId("drawer-filter-all").click();
    await drawer.getByTestId("drawer-more-toggle").click();
    await expect(drawer.locator('button:has-text("Skills")').first()).toBeVisible();
    await expect(drawer.locator('button:has-text("Morning report")').first()).toBeVisible();
    await expect(drawer.getByTestId("drawer-more-settings-item")).toBeVisible();
    await saveShot(page, `flat-drawer-more-${scheme}-390.png`);

    // Collapse More, test search across all 594 threads
    await drawer.getByTestId("drawer-more-toggle").click();
    await drawer.getByTestId("drawer-search-toggle").click();
    await drawer.getByTestId("drawer-search-input").fill("Session 594");
    await expect(scroller).toHaveAttribute("data-total-count", "1");
    await expect(drawer.getByTestId("thread-row-thread-virt-594")).toBeVisible();
    await drawer.getByTestId("drawer-search-input").fill("");
    await drawer.getByTestId("drawer-search-toggle").click();

    // 7. Footer single row: gear + eye-off temp + emerald +New FAB on same horizontal band
    const gearBox = await drawer.locator('button[title="Settings"]').boundingBox();
    const tempBox = await drawer.getByTestId("new-temp-thread-btn").boundingBox();
    const newBox = await drawer.getByTestId("drawer-new-session-btn").boundingBox();
    expect(gearBox).not.toBeNull();
    expect(tempBox).not.toBeNull();
    expect(newBox).not.toBeNull();
    expect(Math.abs(gearBox!.y - tempBox!.y)).toBeLessThan(2);
    expect(Math.abs(gearBox!.y - newBox!.y)).toBeLessThan(2);

    // 8. Overflow delete opens artifact cleanup confirm dialog
    await drawer
      .getByTestId("thread-row-thread-virt-001")
      .getByTestId("thread-overflow-btn")
      .click();
    await expect(page.getByTestId("thread-action-sheet")).toBeVisible();
    await page.getByTestId("action-sheet-delete-btn").click();
    const dialog = page.getByTestId("thread-delete-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("transcript, traces, attachments, and browser-ops entries");
    await saveShot(page, `flat-drawer-delete-confirm-${scheme}-390.png`);
    await page.getByTestId("cancel-delete-btn").click();
    await expect(dialog).toBeHidden();
  });
});
