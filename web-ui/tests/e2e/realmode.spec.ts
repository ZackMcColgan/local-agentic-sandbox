import { test, expect } from "@playwright/test";

const STUB_BASE = process.env.STUB_ENGINE_BASE || "http://127.0.0.1:11435";

async function setStubScript(script: string) {
  const res = await fetch(`${STUB_BASE}/__stub/script`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ script }),
  });
  if (!res.ok) {
    throw new Error(`Failed to set stub script ${script}: ${res.status}`);
  }
}

async function releaseStub() {
  const res = await fetch(`${STUB_BASE}/__stub/release`, {
    method: "POST",
  });
  if (!res.ok) {
    throw new Error(`Failed to release stub: ${res.status}`);
  }
}

async function resetStub() {
  const res = await fetch(`${STUB_BASE}/__stub/reset`, {
    method: "POST",
  });
  if (!res.ok) {
    throw new Error(`Failed to reset stub: ${res.status}`);
  }
}

test.describe("Real-Mode Runtime E2E Invariants (No Browser Route Mocks)", () => {
  test.beforeEach(async () => {
    await resetStub();
  });

  test.afterEach(async () => {
    await resetStub();
  });

  test("UI-A1 (CHAT-14): Reasoning panel visible while content empty, preserved across reload, and completes", async ({
    page,
  }) => {
    await setStubScript("long-thinking");

    await page.goto("/");
    await page.waitForSelector("textarea");

    // 1. Send chat message
    const composer = page.locator("textarea");
    await composer.fill("Please analyze the system architecture in detail.");
    const sendBtn = page.locator('button[data-testid="send-button"]');
    await expect(sendBtn).toBeEnabled();
    await sendBtn.click();

    // 2. Reasoning is available via the collapsed quiet line while assistant content is still empty
    const summaryToggle = page.getByTestId("turn-summary-toggle").last();
    await expect(summaryToggle).toBeVisible({ timeout: 15000 });
    if ((await summaryToggle.getAttribute("aria-expanded")) === "false") {
      await summaryToggle.click();
    }
    const thinkingPanel = page.locator('[data-testid="thinking-panel"]').last();
    await expect(thinkingPanel).toBeVisible({ timeout: 10000 });
    await expect(thinkingPanel).toContainText("Reasoning");
    await expect(page.locator("text=Analyzing requirements").first()).toBeVisible({
      timeout: 15000,
    });

    // Verify assistant content has not arrived yet
    const finalAnswer = page
      .locator("text=Deliberation complete. Here is the verified answer.")
      .last();
    await expect(finalAnswer).toHaveCount(0);

    // 3. Reload page mid-deliberation
    await page.reload();

    // 4. Panel present, thinking preserved (expand quiet summary line first)
    const summaryToggleAfterReload = page.getByTestId("turn-summary-toggle").last();
    await expect(summaryToggleAfterReload).toBeVisible({ timeout: 15000 });
    if ((await summaryToggleAfterReload.getAttribute("aria-expanded")) === "false") {
      await summaryToggleAfterReload.click();
    }
    const thinkingPanelAfterReload = page.locator('[data-testid="thinking-panel"]').last();
    await expect(thinkingPanelAfterReload).toBeVisible({ timeout: 10000 });
    await expect(thinkingPanelAfterReload).toContainText("Reasoning");
    await expect(page.locator("text=Analyzing requirements").first()).toBeVisible({
      timeout: 15000,
    });

    // 5. Release stub engine to stream final answer
    await releaseStub();

    // 6. Complete: final answer renders
    await expect(finalAnswer).toBeVisible({ timeout: 15000 });
  });

  test("UI-A2 (CHAT-13): Mid-turn steer preserves prior thinking and delivers redirected answer", async ({
    page,
  }) => {
    await setStubScript("two-round");

    await page.goto("/");
    await page.waitForSelector("textarea");

    // 1. Send initial message
    const composer = page.locator("textarea");
    await composer.fill("What is the weather today?");
    const sendBtn = page.locator('button[data-testid="send-button"]');
    await expect(sendBtn).toBeEnabled();
    await sendBtn.click();

    // 2. Round 1 streams partial content and thinking
    const r1Content = page.locator("text=The weather today is partly cloudy, 68°F.").last();
    await expect(r1Content).toBeVisible({ timeout: 10000 });

    // Either the thinking placeholder panel is already visible directly, or
    // thought tokens have started and collapsed behind turn-summary-toggle.
    const summaryToggle = page.getByTestId("turn-summary-toggle").last();
    const thinkingPanel = page.locator('[data-testid="thinking-panel"]').last();
    await expect(summaryToggle.or(thinkingPanel).first()).toBeVisible({ timeout: 10000 });
    if (
      (await summaryToggle.isVisible()) &&
      (await summaryToggle.getAttribute("aria-expanded")) === "false"
    ) {
      await summaryToggle.click();
    }
    await expect(thinkingPanel).toBeVisible({ timeout: 10000 });

    // 3. Select Steer in segmented control
    const steerRadio = page.locator('button[role="radio"]:has-text("Steer")');
    if (await steerRadio.isVisible()) {
      await steerRadio.click();
    }

    // 4. Submit Steer in composer
    await composer.fill("Please create an SVG diagram of this weather instead.");
    await expect(sendBtn).toBeEnabled();
    await sendBtn.click();

    // 5. Round 2 delivers redirected answer and auto-collapses the summary line
    const redirectedAnswer = page
      .locator("text=Redirected Answer: Here is the SVG diagram you requested")
      .last();
    await expect(redirectedAnswer).toBeVisible({ timeout: 15000 });

    // 6. Expand the quiet summary line and confirm Round 1 thinking was preserved
    const postSteerSummary = page.getByTestId("turn-summary-toggle").last();
    await expect(postSteerSummary).toBeVisible({ timeout: 10000 });
    if ((await postSteerSummary.getAttribute("aria-expanded")) === "false") {
      await postSteerSummary.click();
    }
    await expect(thinkingPanel).toBeVisible({ timeout: 10000 });
    const toggleButton = thinkingPanel.locator("button[aria-expanded]");
    await expect(toggleButton).toBeVisible({ timeout: 10000 });
    if ((await toggleButton.getAttribute("aria-expanded")) === "false") {
      await toggleButton.click();
    }
    await expect(page.locator("text=Assessing user weather request").first()).toBeVisible({
      timeout: 10000,
    });
  });
});
