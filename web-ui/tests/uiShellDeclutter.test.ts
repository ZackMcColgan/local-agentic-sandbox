import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BrowserDockPill, shouldShowBrowserStrip } from "../components/browser/BrowserDockPill";
import { UnifiedComposer } from "../components/UnifiedComposer";
import { ChatStream } from "../components/ChatStream";

const webUiRoot = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(webUiRoot, rel), "utf8");

describe("UI PR1 — design tokens & scroll fade", () => {
  it("defines exact PR1 dark tokens in design-tokens.css", () => {
    const css = read("app/design-tokens.css");
    const darkStart = css.indexOf('[data-theme="dark"]');
    assert.ok(darkStart >= 0);
    const dark = css.slice(darkStart, css.indexOf("\n}", darkStart));
    for (const [token, val] of [
      ["--bg-canvas", "#000000"],
      ["--bg-surface-1", "#111111"],
      ["--bg-surface-2", "#181818"],
      ["--border-default", "#262626"],
      ["--text-primary", "#e5e7eb"],
      ["--text-secondary", "#9ca3af"],
      ["--text-muted", "#6b7280"],
      ["--accent-emerald", "#10b981"],
      ["--accent-amber", "#f59e0b"],
      ["--accent-coral", "#f87171"],
      ["--accent-violet-temp", "#a78bfa"],
    ]) {
      assert.match(dark, new RegExp(`${token}:\\s*${val}`), `${token} must be ${val}`);
    }
  });

  it("defines 12px top scroll fade in globals.css with fallback", () => {
    const globals = read("app/globals.css");
    assert.ok(globals.includes(".chat-scroll-fade"));
    assert.ok(globals.includes("--chat-fade-size: 12px"));
    assert.ok(globals.includes("scroll-padding-top: 12px"));
    assert.ok(globals.includes("@supports not (animation-timeline: scroll())"));
  });
});

describe("UI PR1 — 2-tier header (48px Row1 + contextual 36px Row2 unmounts idle)", () => {
  it("unmounts Row 2 when chat is idle (empty, no temp, no gate, no live turn)", () => {
    const html = renderToStaticMarkup(
      React.createElement(ChatStream, {
        onTracesUpdate: () => {},
        activeModel: "swift-15-27b-mtp",
        reasoningEffort: "medium",
        messages: [],
        onOpenDrawer: () => {},
        threadScope: "PROJECT",
      })
    );
    assert.ok(html.includes('data-testid="chat-header-row1"'), "Row 1 renders");
    assert.ok(html.includes("h-12 min-h-[48px]"), "Row 1 is 48px");
    assert.ok(!html.includes('data-testid="chat-subheader-strip"'), "Row 2 unmounts idle");
  });

  it("mounts Row 2 with violet temp badge when temporary mode is active", () => {
    const html = renderToStaticMarkup(
      React.createElement(ChatStream, {
        onTracesUpdate: () => {},
        activeModel: "swift-15-27b-mtp",
        reasoningEffort: "medium",
        messages: [],
        isTemporary: true,
        onToggleTemporary: () => {},
        onOpenDrawer: () => {},
      })
    );
    assert.ok(html.includes('data-testid="chat-subheader-strip"'), "Row 2 mounts for temp mode");
    assert.ok(html.includes("h-[36px]"), "Row 2 is 36px");
    assert.ok(html.includes('data-testid="temp-mode-badge"'), "temp badge renders");
    assert.ok(html.includes("--accent-violet-temp"), "temp badge uses violet token");
  });
});

describe("UI PR1 — BrowserDockPill strip rule & UnifiedComposer", () => {
  it("shouldShowBrowserStrip returns false idle and true ONLY for live/tainted/takeover/approval", () => {
    assert.equal(
      shouldShowBrowserStrip({
        visible: true,
        isOpen: false,
        isActing: false,
        isTainted: false,
        pendingApprovalCount: 0,
        handoff: null,
      }),
      false
    );
    assert.equal(
      shouldShowBrowserStrip({
        visible: true,
        isOpen: false,
        isActing: true,
        isTainted: false,
        pendingApprovalCount: 0,
        handoff: null,
      }),
      true
    );
    assert.equal(
      shouldShowBrowserStrip({
        visible: true,
        isOpen: false,
        isActing: false,
        isTainted: true,
        pendingApprovalCount: 0,
        handoff: null,
      }),
      true
    );
    assert.equal(
      shouldShowBrowserStrip({
        visible: true,
        isOpen: false,
        isActing: false,
        isTainted: false,
        pendingApprovalCount: 0,
        handoff: { id: "h1", code: "OWNER_TAKEOVER", reason: "Owner driving", createdAt: 1 },
      }),
      true
    );
    assert.equal(
      shouldShowBrowserStrip({
        visible: true,
        isOpen: true,
        isActing: true,
        isTainted: true,
        pendingApprovalCount: 2,
        handoff: null,
      }),
      false
    );
  });

  it("UnifiedComposer always shows Queue/Steer/Send and collapses browser dock to globe icon when idle", () => {
    const idleHtml = renderToStaticMarkup(
      React.createElement(UnifiedComposer, {
        input: "",
        onInputChange: () => {},
        onKeyDown: () => {},
        onSubmit: () => {},
        onStop: () => {},
        textareaRef: { current: null },
        fileInputRef: { current: null },
        isGeneratingOrRunning: false,
        isSubmittingSteer: false,
        midTurnAction: "queue",
        onSelectMidTurnAction: () => {},
        composerMode: "chat",
        autoDeployOnGreen: false,
        onAutoDeployChange: () => {},
        pendingSteers: [],
        onRemovePendingSteer: () => {},
        onClearPendingSteers: () => {},
        queueItems: [],
        onRemoveQueueItem: () => {},
        onClearQueue: () => {},
        attachedFiles: [],
        onRemoveAttachment: () => {},
        compactCommandNotice: null,
        browserAvailable: true,
        browserPanelOpen: false,
        browserIsActing: false,
        browserIsTainted: false,
        browserPendingApprovalCount: 0,
        browserHandoff: null,
        browserProfileMode: "dedicated",
        onOpenBrowser: () => {},
      })
    );
    assert.ok(idleHtml.includes('data-testid="composer-queue-btn"'), "Queue visible idle");
    assert.ok(idleHtml.includes('data-testid="composer-steer-btn"'), "Steer visible idle");
    assert.ok(idleHtml.includes('data-testid="send-button"'), "Send visible idle");
    assert.ok(idleHtml.includes('data-testid="browser-dock-globe-btn"'), "globe icon visible idle");
    assert.ok(!idleHtml.includes('data-testid="browser-dock-pill"'), "strip hidden idle");

    const liveHtml = renderToStaticMarkup(
      React.createElement(UnifiedComposer, {
        input: "",
        onInputChange: () => {},
        onKeyDown: () => {},
        onSubmit: () => {},
        onStop: () => {},
        textareaRef: { current: null },
        fileInputRef: { current: null },
        isGeneratingOrRunning: true,
        isSubmittingSteer: false,
        midTurnAction: "steer",
        onSelectMidTurnAction: () => {},
        composerMode: "chat",
        autoDeployOnGreen: false,
        onAutoDeployChange: () => {},
        pendingSteers: [],
        onRemovePendingSteer: () => {},
        onClearPendingSteers: () => {},
        queueItems: [],
        onRemoveQueueItem: () => {},
        onClearQueue: () => {},
        attachedFiles: [],
        onRemoveAttachment: () => {},
        compactCommandNotice: null,
        browserAvailable: true,
        browserPanelOpen: false,
        browserIsActing: true,
        browserIsTainted: false,
        browserPendingApprovalCount: 0,
        browserHandoff: null,
        browserActiveUrl: "https://example.com",
        browserProfileMode: "dedicated",
        onOpenBrowser: () => {},
      })
    );
    assert.ok(liveHtml.includes('data-testid="composer-queue-btn"'), "Queue visible live");
    assert.ok(liveHtml.includes('data-testid="composer-steer-btn"'), "Steer visible live");
    assert.ok(liveHtml.includes('data-testid="send-button"'), "Send visible live");
    assert.ok(liveHtml.includes('data-testid="stop-button"'), "Stop visible live");
    assert.ok(liveHtml.includes('data-testid="browser-dock-pill"'), "strip visible live");
    assert.ok(
      !liveHtml.includes('data-testid="browser-dock-globe-btn"'),
      "globe hides when strip shows"
    );

    const taintedHtml = renderToStaticMarkup(
      React.createElement(BrowserDockPill, {
        visible: true,
        isOpen: false,
        isActing: false,
        isTainted: true,
        pendingApprovalCount: 0,
        handoff: null,
        activeUrl: "https://example.com",
        profileMode: "dedicated",
        onOpen: () => {},
      })
    );
    assert.ok(taintedHtml.includes("Tainted · example.com"), "tainted strip copy");
  });
});
