import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { GlobalWindow } from "happy-dom";
import { HostApprovalsPanel } from "../components/chat/approvals";
import { CompactionPill } from "../components/chat/compactionPill";
import type { UiHostApproval } from "../components/ChatStream";

describe("chat/approvals and chat/compactionPill", () => {
  it("HostApprovalsPanel renders pending approval card with Approve/Deny buttons and reassurance", () => {
    const approvals: UiHostApproval[] = [
      {
        id: "app-1",
        tool: "host_exec",
        args: { command: "rm -rf /tmp/test", cwd: "/workspace", recursive: true },
        riskReason: "Destructive command",
        status: "pending",
        expiresAt: Date.now() + 60_000,
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(HostApprovalsPanel, { approvals, onDecision: () => {} })
    );
    assert.ok(html.includes('data-testid="host-approval-card"'));
    assert.ok(html.includes('data-testid="host-approve-btn"'));
    assert.ok(html.includes('data-testid="host-deny-btn"'));
    assert.ok(html.includes("Security Approval Required"));
    assert.ok(html.includes("rm -rf /tmp/test"));
    assert.ok(html.includes("Nothing has run yet."));
  });

  it("HostApprovalsPanel renders plain-language purchase card with two buttons and nothing-sent-yet reassurance", () => {
    const approvals: UiHostApproval[] = [
      {
        id: "app-buy-1",
        tool: "browser_act",
        category: "form_submit",
        targetDomain: "amazon.com",
        targetUrl: "https://amazon.com/checkout",
        elementRef: "@e14",
        elementName: "Place your order",
        args: { action: "click", ref: "@e14" },
        riskReason: "$24.99 to your saved card.",
        status: "pending",
        expiresAt: Date.now() + 5 * 60_000,
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(HostApprovalsPanel, { approvals, onDecision: () => {} })
    );
    assert.equal((html.match(/data-testid="host-approval-card"/g) ?? []).length, 1);
    assert.ok(html.includes("Place this order?"));
    assert.ok(html.includes("Not now"));
    assert.ok(html.includes("Place order"));
    assert.ok(html.includes("Nothing sent yet"));
  });

  it("HostApprovalsPanel collapses resolved non-browser approvals to one quiet line and omits permanent EXECUTED blocks for browser actions", () => {
    const approvals: UiHostApproval[] = [
      {
        id: "app-2",
        tool: "host_write",
        args: { path: "foo.txt" },
        riskReason: "Write file",
        status: "executed",
      },
      {
        id: "app-browser-done",
        tool: "browser_navigate",
        targetDomain: "weather.com",
        args: { url: "https://weather.com" },
        riskReason: "Navigate",
        status: "executed",
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(HostApprovalsPanel, { approvals, onDecision: () => {} })
    );
    // Non-browser approval collapses to one quiet summary line, never an uppercase EXECUTED card
    assert.ok(html.includes('data-testid="host-approval-summary-toggle"'));
    assert.ok(html.includes("1 action · approved"));
    assert.ok(!html.includes("EXECUTED"));
    // Individual receipt stays hidden behind the collapsed toggle by default
    assert.ok(!html.includes('data-testid="host-approval-receipt"'));
    // Resolved browser approval disappears cleanly (no clutter in chat)
    assert.ok(!html.includes("weather.com"));
  });

  it("HostApprovalsPanel collapses 11 approved host actions into one quiet expandable line", async () => {
    const win = new GlobalWindow();
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    globalThis.window = win as unknown as Window & typeof globalThis;
    globalThis.document = win.document as unknown as Document;
    const container = win.document.createElement("div") as unknown as HTMLDivElement;
    win.document.body.appendChild(
      container as unknown as Parameters<typeof win.document.body.appendChild>[0]
    );
    const root = createRoot(container);

    const elevenApprovals: UiHostApproval[] = Array.from({ length: 11 }, (_, i) => ({
      id: `app-${i + 1}`,
      tool: "host_run_powershell",
      args: { command: `Get-Item item-${i + 1}.txt` },
      riskReason: "Run command",
      status: "executed",
    }));

    try {
      await act(async () => {
        root.render(
          React.createElement(HostApprovalsPanel, {
            approvals: elevenApprovals,
            onDecision: () => {},
          })
        );
      });

      const toggle = container.querySelector(
        '[data-testid="host-approval-summary-toggle"]'
      ) as HTMLButtonElement | null;
      assert.ok(toggle, "Must render one collapsed summary toggle");
      assert.equal(toggle!.getAttribute("aria-expanded"), "false");
      assert.ok(
        toggle!.textContent?.includes("11 actions · all approved"),
        `Expected '11 actions · all approved', got: ${toggle!.textContent}`
      );
      assert.equal(
        container.querySelectorAll('[data-testid="host-approval-receipt"]').length,
        0,
        "No permanent per-command Approved lines should be visible before expanding"
      );

      await act(async () => {
        toggle!.click();
      });

      assert.equal(toggle!.getAttribute("aria-expanded"), "true");
      assert.equal(
        container.querySelectorAll('[data-testid="host-approval-receipt"]').length,
        11,
        "Expanding reveals all 11 individual receipts"
      );

      // Adding a 12th completed action auto-collapses the summary line again
      await act(async () => {
        root.render(
          React.createElement(HostApprovalsPanel, {
            approvals: [
              ...elevenApprovals,
              {
                id: "app-12",
                tool: "host_run_powershell",
                args: { command: "Get-Item item-12.txt" },
                riskReason: "Run command",
                status: "executed",
              },
            ],
            onDecision: () => {},
          })
        );
      });

      assert.equal(
        container
          .querySelector('[data-testid="host-approval-summary-toggle"]')
          ?.getAttribute("aria-expanded"),
        "false",
        "New completed approval must auto-collapse summary line"
      );
      assert.ok(
        container
          .querySelector('[data-testid="host-approval-summary-toggle"]')
          ?.textContent?.includes("12 actions · all approved")
      );
    } finally {
      act(() => {
        root.unmount();
      });
      const g = globalThis as unknown as Partial<Record<"window" | "document", unknown>>;
      delete g.window;
      delete g.document;
    }
  });

  it("HostApprovalsPanel labels execution failures honestly as Failed (never Executed)", () => {
    const approvals: UiHostApproval[] = [
      {
        id: "app-fail-1",
        tool: "browser_act",
        targetDomain: "amazon.com",
        args: { action: "click", ref: "@e9" },
        riskReason: "Submit order",
        status: "error",
        error: "STALE_SNAPSHOT: Page navigated before click.",
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(HostApprovalsPanel, { approvals, onDecision: () => {} })
    );
    assert.ok(html.includes('data-testid="host-approval-receipt"'));
    assert.ok(html.includes("Failed"));
    assert.ok(html.includes("STALE_SNAPSHOT"));
    assert.ok(!html.includes("Executed"));
    assert.ok(!html.includes("Approved"));
  });

  it("CompactionPill renders token counts and caps action chips at 3 with overflow", () => {
    const html = renderToStaticMarkup(
      React.createElement(CompactionPill, {
        tokensBeforeCompaction: 120000,
        tokensAfterCompaction: 45000,
        compactionActions: [
          "compaction",
          "elide_tool_outputs",
          "drop_old_turns",
          "truncate_oversize",
        ],
      })
    );
    assert.ok(html.includes('data-testid="compaction-turn-note"'));
    assert.ok(html.includes("History compacted:"));
    assert.ok(html.includes("Elide tool outputs"));
    assert.ok(html.includes('data-testid="compaction-action-overflow"'));
    assert.ok(html.includes("+1 more"));
  });
});
