import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SettingsView,
  getHostCardPresentation,
  formatEngineActionMessage,
} from "../components/SettingsView";
import { ProjectsView } from "../components/ProjectsView";

const SettingsViewComponent = SettingsView as unknown as React.ComponentType<
  Record<string, unknown>
>;
const ProjectsViewComponent = ProjectsView as unknown as React.ComponentType<
  Record<string, unknown>
>;

describe("E3: Installed default model identity & XHIGH effort default (UI-035)", () => {
  it("SettingsView displays installed Qwen4 default model and 'Deep' (xhigh effort) by default", () => {
    const html = renderToStaticMarkup(
      React.createElement(SettingsViewComponent, {
        theme: "dark",
        onThemeChange: () => {},
        onResetOnboarding: () => {},
      })
    );
    assert.equal(
      html.includes("Qwen4") || html.includes("qwen4-35b-a3b-ud-iq3_xxs"),
      true,
      "Expected SettingsView to display installed default Qwen4 model"
    );
    assert.equal(
      html.includes("Deep"),
      true,
      "Expected SettingsView to display 'Deep' (xhigh effort)"
    );
    assert.equal(html.includes("swift-15-27b-mtp"), false, "Expected no stale 'swift-15-27b-mtp'");
  });

  it("ProjectsView displays 'Engine: Flash-Next' instead of 'Swift 1.5'", () => {
    const html = renderToStaticMarkup(React.createElement(ProjectsViewComponent, {}));
    assert.equal(
      html.includes("Swift 1.5"),
      false,
      "Expected no stale 'Swift 1.5' in ProjectsView"
    );
  });
});

describe("E7: Settings view nits (UI-043)", () => {
  it("Self-Deploy section contains href='#settings-danger-zone' matching id='settings-danger-zone'", () => {
    const html = renderToStaticMarkup(
      React.createElement(SettingsViewComponent, {
        theme: "dark",
        onThemeChange: () => {},
        onResetOnboarding: () => {},
      })
    );
    assert.ok(
      html.includes('href="#settings-danger-zone"'),
      "Expected href='#settings-danger-zone'"
    );
    assert.ok(html.includes('id="settings-danger-zone"'), "Expected id='settings-danger-zone'");
    assert.equal(
      html.includes("Stop engine to reclaim 16GB VRAM."),
      false,
      "Expected duplicate VRAM sentence trimmed"
    );
  });
});

describe("Settings engine card honesty", () => {
  it("does not fabricate llama.cpp identity, GPU name, or 16,384 MB VRAM when unreported", () => {
    const html = renderToStaticMarkup(
      React.createElement(SettingsViewComponent, {
        theme: "dark",
        onThemeChange: () => {},
      })
    );
    assert.equal(
      html.includes("Standalone llama.cpp"),
      false,
      "Should not hardcode 'Standalone llama.cpp'"
    );
    assert.equal(html.includes("AMD Radeon RX 9070 XT"), false, "Should not hardcode GPU model");
    assert.equal(html.includes("16,384 MB"), false, "Should not fabricate 16,384 MB VRAM");
    assert.ok(
      html.toLowerCase().includes("not reported by this engine"),
      "Should display explicit 'not reported by this engine' copy when VRAM is null"
    );
  });
});

describe("Settings host card MISMATCH state", () => {
  it("renders MISMATCH distinctly from DISABLED, UNAVAILABLE, and READY", () => {
    const mismatch = getHostCardPresentation({
      hostAccessEnabled: true,
      runnerAvailable: false,
      runnerState: "MISMATCH",
    });
    const unavailable = getHostCardPresentation({
      hostAccessEnabled: true,
      runnerAvailable: false,
      runnerState: "UNAVAILABLE",
    });
    const ready = getHostCardPresentation({
      hostAccessEnabled: true,
      runnerAvailable: true,
      runnerState: "READY",
    });
    const disabled = getHostCardPresentation({
      hostAccessEnabled: false,
      runnerAvailable: false,
      runnerState: "DISABLED",
    });

    assert.notEqual(mismatch.badgeLabel, unavailable.badgeLabel);
    assert.notEqual(mismatch.badgeLabel, ready.badgeLabel);
    assert.notEqual(mismatch.badgeLabel, disabled.badgeLabel);
    assert.ok(
      mismatch.badgeLabel.toLowerCase().includes("mismatch"),
      `Expected mismatch badge label, got: ${mismatch.badgeLabel}`
    );
    assert.ok(
      mismatch.reasonText.toLowerCase().includes("match") ||
        mismatch.reasonText.toLowerCase().includes("mismatch"),
      `Expected mismatch explanation copy, got: ${mismatch.reasonText}`
    );
  });
});

describe("Settings Danger Zone title polarity", () => {
  it("labels the self-deploy switch as 'Enable self-deploy' matching ON=enabled / OFF=disabled", () => {
    const html = renderToStaticMarkup(
      React.createElement(SettingsViewComponent, {
        theme: "dark",
        onThemeChange: () => {},
        selfDeployEnabled: false,
      })
    );
    assert.equal(
      html.includes("Disable self-deploy"),
      false,
      "Should not invert switch title as 'Disable self-deploy'"
    );
    assert.ok(html.includes("Enable self-deploy"), "Should label switch as 'Enable self-deploy'");
  });
});

describe("Settings engine unload/stop honesty", () => {
  it("does not claim VRAM released when engine returns 404 / unsupported", () => {
    const msg = formatEngineActionMessage("stop", false, 404, { success: false });
    assert.equal(msg.toLowerCase().includes("vram released"), false);
    assert.equal(msg.toLowerCase().includes("reclaimed"), false);
    assert.ok(
      msg.toLowerCase().includes("not applicable"),
      `Expected 'not applicable' message, got: ${msg}`
    );
  });

  it("claims VRAM released only when engine confirms unload", () => {
    const confirmed = formatEngineActionMessage("stop", true, 200, {
      success: true,
      vramReleased: true,
    });
    assert.ok(
      confirmed.toLowerCase().includes("vram"),
      `Expected VRAM confirmation, got: ${confirmed}`
    );

    const unconfirmed = formatEngineActionMessage("stop", true, 200, { success: true });
    assert.equal(
      unconfirmed.toLowerCase().includes("vram"),
      false,
      "Should not claim VRAM released without confirmation"
    );
  });
});
