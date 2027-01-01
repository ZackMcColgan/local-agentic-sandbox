import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  deriveBrowserStatusLine,
  deriveBrowserSurfaceHeader,
  formatApprovalPresentation,
  formatCompactUrl,
  formatElapsedCompact,
  formatQuietActionLine,
} from "../lib/browserLiveView";
import { deriveNowLineState } from "../lib/turnSpeed";
import { BrowserDockPill } from "../components/browser/BrowserDockPill";
import { HostApprovalsPanel } from "../components/chat/approvals";
import type { UiHostApproval } from "../components/ChatStream";

describe("Browser UI Single Surface — Pure Helpers & 6 Visual States", () => {
  it("derives all 6 visually distinct states with accurate header dot tone, title, subtitle, and frame badge", () => {
    const idle = deriveBrowserSurfaceHeader({
      sessionState: "idle",
      hasPendingApproval: false,
      hasHandoff: false,
      privacyBlurred: false,
      profileMode: "dedicated",
    });
    assert.equal(idle.visualState, "idle");
    assert.equal(idle.dotTone, "neutral");
    assert.equal(idle.title, "Browser ready");
    assert.equal(idle.subtitle, "Dedicated profile · no active page");
    assert.equal(idle.frameBadge, null);

    const acting = deriveBrowserSurfaceHeader({
      sessionState: "agent_acting",
      hasPendingApproval: false,
      hasHandoff: false,
      privacyBlurred: false,
      profileMode: "dedicated",
      url: "https://www.weather.com/weather/today/l/Mobile+AL",
    });
    assert.equal(acting.visualState, "acting");
    assert.equal(acting.dotTone, "emerald");
    assert.equal(acting.dotPulse, true);
    assert.equal(acting.title, "Browsing");
    assert.equal(acting.subtitle, "Dedicated profile · weather.com");
    assert.deepEqual(acting.frameBadge, { label: "LIVE", tone: "emerald", pulse: true });

    const waiting = deriveBrowserSurfaceHeader({
      sessionState: "agent_acting",
      hasPendingApproval: true,
      hasHandoff: false,
      privacyBlurred: false,
      profileMode: "dedicated",
      url: "https://amazon.com/checkout",
    });
    assert.equal(waiting.visualState, "waiting_approval");
    assert.equal(waiting.dotTone, "amber");
    assert.equal(waiting.title, "Needs your call");
    assert.equal(waiting.subtitle, "Paused · nothing sent yet");
    assert.deepEqual(waiting.frameBadge, { label: "PAUSED", tone: "amber", pulse: false });

    const takeover = deriveBrowserSurfaceHeader({
      sessionState: "owner_takeover",
      hasPendingApproval: false,
      hasHandoff: true,
      privacyBlurred: false,
      profileMode: "ephemeral",
      url: "https://amazon.com/checkout",
    });
    assert.equal(takeover.visualState, "owner_takeover");
    assert.equal(takeover.dotTone, "emerald");
    assert.equal(takeover.dotPulse, false);
    assert.equal(takeover.title, "You're in control");
    assert.equal(takeover.subtitle, "Ephemeral profile · amazon.com");

    const handoffPrivacy = deriveBrowserSurfaceHeader({
      sessionState: "handoff",
      hasPendingApproval: false,
      hasHandoff: true,
      privacyBlurred: true,
      profileMode: "dedicated",
    });
    assert.equal(handoffPrivacy.visualState, "handoff");
    assert.equal(handoffPrivacy.dotTone, "amber");
    assert.equal(handoffPrivacy.title, "Private entry");
    assert.equal(handoffPrivacy.subtitle, "Paused · screen hidden for privacy");

    const handoffCaptcha = deriveBrowserSurfaceHeader({
      sessionState: "handoff",
      hasPendingApproval: false,
      hasHandoff: true,
      privacyBlurred: false,
      profileMode: "dedicated",
    });
    assert.equal(handoffCaptcha.visualState, "handoff");
    assert.equal(handoffCaptcha.dotTone, "amber");
    assert.equal(handoffCaptcha.title, "Paused for you");

    const err = deriveBrowserSurfaceHeader({
      sessionState: "idle",
      hasPendingApproval: false,
      hasHandoff: false,
      privacyBlurred: false,
      hasError: true,
      errorSummary: "Live stream interrupted",
      profileMode: "dedicated",
    });
    assert.equal(err.visualState, "error");
    assert.equal(err.dotTone, "rose");
    assert.equal(err.title, "Browser issue");
    assert.deepEqual(err.frameBadge, { label: "ERROR", tone: "rose", pulse: false });
  });

  it("formats compact URLs, quiet checkmark lines, status line, and elapsed time cleanly", () => {
    const parsed = formatCompactUrl("https://www.weather.com/weather/today/l/Mobile+AL");
    assert.equal(parsed.isHttps, true);
    assert.equal(parsed.host, "weather.com");
    assert.equal(parsed.display, "weather.com/weather/today/l/Mobile+AL");

    assert.equal(formatElapsedCompact(12), "12s");
    assert.equal(formatElapsedCompact(65), "1m 05s");

    const navLine = formatQuietActionLine({
      ts: new Date().toISOString(),
      tool: "browser_navigate",
      domain: "www.weather.com",
      outcome: "ok",
    });
    assert.equal(navLine.text, "Opened weather.com");
    assert.equal(navLine.isError, false);

    const errLine = formatQuietActionLine({
      ts: new Date().toISOString(),
      tool: "browser_navigate",
      domain: "bad.example",
      outcome: "error",
    });
    assert.equal(errLine.text, "Could not open bad.example");
    assert.equal(errLine.isError, true);

    const status = deriveBrowserStatusLine({
      visualState: "acting",
      recentActions: [
        { ts: "2026-12-30T10:00:00Z", tool: "browser_navigate", domain: "weather.com" },
        {
          ts: "2026-12-30T10:00:04Z",
          tool: "browser_act",
          action: "click",
          elementName: "Dismiss",
        },
        { ts: "2026-12-30T10:00:08Z", tool: "browser_snapshot" },
      ],
      pageTitle: "the forecast",
      url: "https://weather.com",
      elapsedSeconds: 12,
    });
    assert.ok(status);
    assert.equal(status.primary, "Reading the forecast");
    assert.equal(status.meta, "step 3 · 12s");
  });

  it("formats plain-language approval copy for purchase, send, delete, upload, and cross-domain actions", () => {
    const buy = formatApprovalPresentation({
      tool: "browser_act",
      category: "form_submit",
      targetDomain: "amazon.com",
      elementName: "Place your order",
      riskReason: "$24.99 to your saved card.",
    });
    assert.equal(buy.title, "Place this order?");
    assert.equal(buy.primaryLabel, "Place order");
    assert.equal(buy.secondaryLabel, "Not now");
    assert.ok(buy.reassurance.toLowerCase().includes("nothing sent yet"));

    const cross = formatApprovalPresentation({
      tool: "browser_navigate",
      category: "cross_domain_navigation",
      targetDomain: "www.weather.com",
      riskReason: "Navigate to weather.com",
    });
    assert.equal(cross.title, "Open weather.com?");
    assert.equal(cross.allowSessionLabel, "Allow weather.com for session");
  });
});

describe("Browser UI Single Surface — Component Rendering & Deduplication Invariants", () => {
  it("BrowserDockPill auto-hides when inactive or when BrowserLivePanel is open, and renders >=48px pill when closed", () => {
    const hidden = renderToStaticMarkup(
      React.createElement(BrowserDockPill, {
        visible: false,
        isOpen: false,
        isActing: false,
        pendingApprovalCount: 0,
        handoff: null,
        profileMode: "dedicated",
        onOpen: () => {},
      })
    );
    assert.equal(hidden, "");

    const openHidden = renderToStaticMarkup(
      React.createElement(BrowserDockPill, {
        visible: true,
        isOpen: true,
        isActing: true,
        pendingApprovalCount: 1,
        handoff: null,
        profileMode: "dedicated",
        onOpen: () => {},
      })
    );
    assert.equal(openHidden, "");

    const actingHtml = renderToStaticMarkup(
      React.createElement(BrowserDockPill, {
        visible: true,
        isOpen: false,
        isActing: true,
        pendingApprovalCount: 0,
        handoff: null,
        activeUrl: "https://weather.com/weather/today/l/Mobile+AL",
        profileMode: "dedicated",
        onOpen: () => {},
      })
    );
    assert.ok(actingHtml.includes('data-testid="browser-dock-pill"'));
    assert.ok(actingHtml.includes("Browsing · weather.com"));
    assert.ok(actingHtml.includes("min-h-[48px]"));

    const approvalHtml = renderToStaticMarkup(
      React.createElement(BrowserDockPill, {
        visible: true,
        isOpen: false,
        isActing: false,
        pendingApprovalCount: 1,
        handoff: null,
        activeUrl: "https://amazon.com/checkout",
        profileMode: "dedicated",
        onOpen: () => {},
      })
    );
    assert.ok(approvalHtml.includes("Needs your call · amazon.com"));
    assert.ok(approvalHtml.includes('data-testid="browser-dock-pending-badge"'));
  });

  it("weather-style ask renders zero approval cards; purchase fixture renders exactly one card", () => {
    const weatherHtml = renderToStaticMarkup(
      React.createElement(HostApprovalsPanel, { approvals: [], onDecision: () => {} })
    );
    assert.equal(weatherHtml, "");

    const purchase: UiHostApproval[] = [
      {
        id: "buy-1",
        tool: "browser_act",
        category: "form_submit",
        targetDomain: "amazon.com",
        targetUrl: "https://amazon.com/checkout",
        elementName: "Place order",
        args: { action: "click", ref: "@e14" },
        riskReason: "$24.99 to your saved card.",
        status: "pending",
        expiresAt: Date.now() + 300_000,
      },
    ];
    const purchaseHtml = renderToStaticMarkup(
      React.createElement(HostApprovalsPanel, { approvals: purchase, onDecision: () => {} })
    );
    assert.equal((purchaseHtml.match(/data-testid="host-approval-card"/g) ?? []).length, 1);
    assert.ok(purchaseHtml.includes("Place this order?"));
    assert.ok(purchaseHtml.includes("Not now"));
    assert.ok(purchaseHtml.includes("Place order"));
  });

  it("ChatStream suppresses duplicate browser approvals & handoff banners when BrowserLivePanel is open and drops sub-header browser pills", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../components/ChatStream.tsx"), "utf8");
    assert.ok(
      src.includes("browserHandoff && !showBrowserLivePanel"),
      "handoff banner in chat must hide when single BrowserLivePanel is open"
    );
    assert.ok(
      src.includes('!String(a.tool || "").startsWith("browser_")'),
      "browser approvals must be suppressed from chat when single BrowserLivePanel is open"
    );
    const composerSrc = fs.readFileSync(
      path.resolve(__dirname, "../components/UnifiedComposer.tsx"),
      "utf8"
    );
    assert.ok(
      src.includes("<UnifiedComposer") && composerSrc.includes("<BrowserDockPill"),
      "ChatStream must mount UnifiedComposer which mounts single BrowserDockPill above composer"
    );
    assert.ok(
      !src.includes('data-testid="browser-profile-pill"'),
      "cluttered sub-header browser-profile-pill must be removed"
    );
    assert.ok(
      !src.includes('data-testid="browser-liveview-btn"'),
      "cluttered sub-header browser-liveview-btn must be removed"
    );
  });

  it("NowLineBar suppresses stale tok/s while Queued", () => {
    const queued = deriveNowLineState({
      hasRunTurn: true,
      isStreaming: true,
      streamStatus: "Queued (position 1)",
      liveTokPerSec: 42.5,
      nowMs: Date.now(),
    });
    assert.equal(queued.actionLabel, "Queued (position 1)…");
    assert.equal(queued.tokPerSecLabel, null);
  });
});
