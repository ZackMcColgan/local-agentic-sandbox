import { test, expect } from "@playwright/test";
import { setupStubbedEngineRoutes } from "./helpers/mockEngine";

test.describe("Pi A/B badge in header now-line", () => {
  test("renders pi-ab-badge on the now-line when the engine reports live", async ({ page }) => {
    await setupStubbedEngineRoutes(page, { threads: [], engineRunning: true });

    await page.route("**/api/chat", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body:
          `data: ${JSON.stringify({ type: "token", content: "Badge check complete." })}\n\n` +
          `data: ${JSON.stringify({ type: "done", roundPromptTokens: [1200] })}\n\n`,
      });
    });

    await page.goto("/");
    const composer = page.getByPlaceholder(/Ask anything|Message/i).first();
    await composer.fill("check the badge");
    await composer.press("Enter");

    const nowLine = page.getByTestId("header-now-line");
    await expect(nowLine).toBeVisible();

    const badge = page.getByTestId("pi-ab-badge");
    await expect(badge).toBeVisible();
    await expect(badge).toContainText("Pi engine active");
    await expect(page.getByTestId("pi-ab-badge-dot")).toBeVisible();

    // Visual proof for A/B inspection: the badge sits inside the header now-line.
    await expect(nowLine).toHaveScreenshot("pi-ab-badge-nowline.png");
  });

  test("omits pi-ab-badge when the engine is not reported active", async ({ page }) => {
    await setupStubbedEngineRoutes(page, { threads: [], engineRunning: false });

    await page.route("**/api/chat", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body:
          `data: ${JSON.stringify({ type: "token", content: "Done." })}\n\n` +
          `data: ${JSON.stringify({ type: "done", roundPromptTokens: [1200] })}\n\n`,
      });
    });

    await page.goto("/");
    const composer = page.getByPlaceholder(/Ask anything|Message/i).first();
    await composer.fill("no engine");
    await composer.press("Enter");

    await expect(page.getByTestId("header-now-line")).toBeVisible();
    await expect(page.getByTestId("pi-ab-badge")).toHaveCount(0);
  });
});
