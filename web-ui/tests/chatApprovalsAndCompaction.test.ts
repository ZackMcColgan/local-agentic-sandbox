import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
    // Non-browser approval collapses to one quiet line ("Approved"), never an uppercase EXECUTED card
    assert.ok(html.includes('data-testid="host-approval-receipt"'));
    assert.ok(html.includes("Approved"));
    assert.ok(html.includes("foo.txt"));
    assert.ok(!html.includes("EXECUTED"));
    // Resolved browser approval disappears cleanly (no clutter in chat)
    assert.ok(!html.includes("weather.com"));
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
