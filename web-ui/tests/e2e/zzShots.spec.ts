import { test, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";

const OUT = "shots-s2";

test.describe("visual capture", () => {
  test("phone: build-run milestone checklist + dense trace rows", async ({ page }) => {
    mkdirSync(OUT, { recursive: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.waitForSelector("textarea");
    await page.locator("textarea").first().fill("/simulate build-run 25");
    await page.locator("textarea").first().press("Enter");
    await expect(page.locator('[data-testid="send-button"]').first()).toBeVisible({
      timeout: 20000,
    });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/01-task-complete-phone.png`, fullPage: true });

    const toggle = page.getByTestId("turn-summary-toggle").first();
    if ((await toggle.count()) > 0) {
      await toggle.click();
      await page.waitForTimeout(300);
    }
    await page.screenshot({ path: `${OUT}/02-task-expanded-phone.png`, fullPage: true });
  });

  test("phone: chat-tools turn summary + thinking", async ({ page }) => {
    mkdirSync(OUT, { recursive: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.waitForSelector("textarea");
    await page.locator("textarea").first().fill("/simulate chat-tools 25");
    await page.locator("textarea").first().press("Enter");
    await expect(page.locator('[data-testid="send-button"]').first()).toBeVisible({
      timeout: 20000,
    });
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/03-chat-tools-phone.png`, fullPage: true });
    const toggle = page.getByTestId("turn-summary-toggle").first();
    if ((await toggle.count()) > 0) {
      await toggle.click();
      await page.waitForTimeout(300);
    }
    await page.screenshot({ path: `${OUT}/04-chat-tools-expanded-phone.png`, fullPage: true });
  });
});
