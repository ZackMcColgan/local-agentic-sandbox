import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { setupStubbedEngineRoutes } from "./helpers/mockEngine";

const SCREENSHOT_OUT_DIR =
  process.env.CHAT_UX_SCREENSHOT_DIR ||
  path.resolve(__dirname, "../../../..", "sandbox-chat-ux-fix-20261230", "screenshots");

const RICH_MARKDOWN_CONTENT = [
  "# Release Check Summary",
  "",
  "All services responded cleanly. See the [status dashboard](https://example.com/status) or inspect `web-ui/lib/markdown.ts`.",
  "",
  '> **Note:** Raw HTML like <script>window.__richXss=true</script> and <img src=x onerror="window.__richXss=true"> must never execute. Unsafe [link](javascript:window.__richXss=true) stays inert.',
  "",
  "## Key Checks",
  "",
  "- **Build**: green with ~~legacy parser~~ removed",
  "- [x] URL protocol allowlist verified",
  "- [ ] Optional follow-up benchmark",
  "",
  "1. Run unit checks",
  "2. Inspect phone screenshots",
  "",
  "### Sample TypeScript",
  "",
  "```ts",
  "export function formatGreeting(name: string, retries = 3): string {",
  "  // Long horizontal line to verify smooth mobile scrolling without overflowing the viewport",
  '  const endpoint = "https://example.com/api/v1/diagnostics/hardware-transcode/status/check?verbose=true&includeLogs=true";',
  "  return `${name} (${retries}): ${endpoint}`;",
  "}",
  "```",
  "",
  "### Diff Preview",
  "",
  "```diff",
  "--- a/config.ts",
  "+++ b/config.ts",
  "@@ -1,2 +1,2 @@",
  "-export const safeMode = false;",
  "+export const safeMode = true;",
  "```",
  "",
  "### Service Metrics",
  "",
  "| Service | Region | State | Latency (p95) | Notes |",
  "| --- | --- | --- | --- | --- |",
  "| web-ui | local-primary | Healthy | 18 ms | OLED true black canvas verified |",
  "| mcp-server | local-primary | Healthy | 24 ms | Tool routing responsive |",
  "| host-bridge | host-win11 | Ready | 41 ms | Approval flow collapsed cleanly |",
  "",
  "---",
  "",
  "#### Follow-up",
  "Plain untagged block:",
  "",
  "```",
  "EXIT=0 ok=true",
  "```",
].join("\n");

async function setupRichThread(page: Page, theme: "dark" | "light") {
  const nowIso = new Date().toISOString();
  await setupStubbedEngineRoutes(page);
  await page.emulateMedia({ colorScheme: theme });
  await page.addInitScript((t) => {
    try {
      window.localStorage.setItem("theme", t);
    } catch {}
  }, theme);

  const threadRecord = {
    id: "thread-rich-md-proof",
    title: "Rich formatting proof",
    status: "active",
    model: "swift-15-27b-mtp",
    reasoningEffort: "medium",
    createdAt: nowIso,
    updatedAt: nowIso,
    messages: [
      {
        id: "u-rich-1",
        role: "user",
        content: "Show me a formatted summary with code, diff, links, and a wide table.",
        timestamp: nowIso,
      },
      {
        id: "a-rich-1",
        role: "assistant",
        content: RICH_MARKDOWN_CONTENT,
        durationMs: 14_000,
        outputTokens: 640,
        roundPromptTokens: [3100],
        roundGenerationMs: [4200],
        timestamp: nowIso,
      },
    ],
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
              createdAt: nowIso,
              updatedAt: nowIso,
              messageCount: 2,
              lastMessagePreview: "All services responded cleanly.",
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

  await page.goto(`/?thread=${threadRecord.id}`);
  await page.evaluate((t) => {
    const html = document.documentElement;
    html.setAttribute("data-theme", t);
    html.classList.toggle("dark", t === "dark");
    html.classList.toggle("light", t === "light");
    try {
      window.localStorage.setItem("theme", t);
    } catch {}
  }, theme);
}

test.describe("Rich markdown formatting (390px phone-readable, safe)", () => {
  test.beforeAll(() => {
    fs.mkdirSync(SCREENSHOT_OUT_DIR, { recursive: true });
  });

  test("renders syntax-highlighted code with copy, safe links, tables, lists, headings, blockquotes, and zero overflow (dark)", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-dark", "Runs mobile portrait dark proof once");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await setupRichThread(page, "dark");

    const assistant = page.getByTestId("assistant-summary-content");
    await expect(assistant).toBeVisible();

    // Headings, blockquote, lists, task list, strikethrough, hr
    await expect(assistant.locator("h1")).toContainText("Release Check Summary");
    await expect(assistant.locator("h2")).toContainText("Key Checks");
    await expect(assistant.locator("h3").first()).toContainText("Sample TypeScript");
    await expect(assistant.locator("h4")).toContainText("Follow-up");
    await expect(assistant.locator("blockquote")).toBeVisible();
    await expect(assistant.locator("ul li")).toHaveCount(3);
    await expect(assistant.locator("ol li")).toHaveCount(2);
    await expect(assistant.locator('input[type="checkbox"]')).toHaveCount(2);
    await expect(assistant.locator("del")).toContainText("legacy parser");
    await expect(assistant.locator("hr")).toHaveCount(1);

    // Inline code + clickable safe external link + blocked unsafe HTML/JS
    await expect(assistant.locator("code", { hasText: "web-ui/lib/markdown.ts" })).toBeVisible();
    const safeLink = assistant.locator('a[href="https://example.com/status"]');
    await expect(safeLink).toHaveAttribute("target", "_blank");
    await expect(safeLink).toHaveAttribute("rel", "noopener noreferrer");
    await expect(assistant.locator("script")).toHaveCount(0);
    await expect(assistant.locator("img")).toHaveCount(0);
    await expect(assistant.locator('a[href^="javascript:"]')).toHaveCount(0);
    const xssFlag = await page.evaluate(
      () => (window as unknown as { __richXss?: boolean }).__richXss
    );
    expect(xssFlag).toBeUndefined();

    // Code block horizontal scroll inside container + copy button feedback
    const codeBlocks = assistant.getByTestId("code-block");
    await expect(codeBlocks).toHaveCount(3);
    const firstCodeRegion = codeBlocks.first().locator('[role="region"]');
    const codeMetrics = await firstCodeRegion.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(codeMetrics.scrollWidth).toBeGreaterThan(codeMetrics.clientWidth);

    const copyBtn = codeBlocks.first().getByTestId("code-copy-btn");
    await copyBtn.click();
    await expect(copyBtn).toContainText("Copied");

    // Table horizontal scroll inside wrapper + zero page horizontal overflow
    const tableWrap = assistant.getByTestId("markdown-table-wrapper");
    await expect(tableWrap).toBeVisible();
    const tableMetrics = await tableWrap.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(tableMetrics.scrollWidth).toBeGreaterThan(tableMetrics.clientWidth);

    const pageOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(pageOverflow).toBeLessThanOrEqual(1);

    // OLED true black canvas
    const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bodyBg).toBe("rgb(0, 0, 0)");

    // Screenshot 1: top (heading, link, inline code, blockquote, lists)
    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-dark-rich-top.png"),
      fullPage: false,
    });

    // Screenshot 2: scrolled to code block + diff
    await codeBlocks.first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-dark-rich-code-diff.png"),
      fullPage: false,
    });

    // Screenshot 3: scrolled to wide table
    await tableWrap.scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-dark-rich-table.png"),
      fullPage: false,
    });
  });

  test("renders rich formatting cleanly in phone portrait light mode", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile-light", "Runs mobile portrait light proof once");
    await page.setViewportSize({ width: 390, height: 844 });
    await setupRichThread(page, "light");

    const assistant = page.getByTestId("assistant-summary-content");
    await expect(assistant).toBeVisible();
    const pageOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(pageOverflow).toBeLessThanOrEqual(1);

    const codeBlocks = assistant.getByTestId("code-block");
    await codeBlocks.first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
    await page.screenshot({
      path: path.join(SCREENSHOT_OUT_DIR, "phone-light-rich-code.png"),
      fullPage: false,
    });
  });
});
