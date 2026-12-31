import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToString } from "react-dom/server";
import { NowLineBar } from "../components/NowLineBar";
import { deriveNowLineState, derivePiEngineBadge } from "../lib/turnSpeed";

const STREAMING_BASE = {
  hasRunTurn: true,
  isStreaming: true,
  taskStatus: "active" as const,
  startedAtMs: 0,
};

describe("NowLineBar — pi-live-badge (Pi engine active)", () => {
  it("ChatStream passes the engine liveness through to the now-line badge", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "components", "ChatStream.tsx"), "utf8");

    assert.match(
      src,
      /engineActive=\{piEngineActive\}/,
      "ChatStream must wire /api/engine liveness into NowLineBar.engineActive"
    );
    assert.match(
      src,
      /setPiEngineActive\(data\.status === "running" && data\.reachable !== false\)/,
      "engine liveness must be server-driven (running + reachable), not assumed"
    );
    assert.match(
      src,
      /const \[piEngineActive, setPiEngineActive\] = useState\(false\)/,
      "badge starts hidden until the engine reports live"
    );
  });
  it("derives an active badge only from an explicit engineActive === true", () => {
    assert.deepEqual(derivePiEngineBadge(true), {
      piEngineActive: true,
      piEngineLabel: "Pi engine active",
    });
    assert.deepEqual(derivePiEngineBadge(false), {
      piEngineActive: false,
      piEngineLabel: null,
    });
    assert.deepEqual(derivePiEngineBadge(undefined), {
      piEngineActive: false,
      piEngineLabel: null,
    });
    assert.deepEqual(derivePiEngineBadge(null), {
      piEngineActive: false,
      piEngineLabel: null,
    });
    // Truthy non-booleans must not fabricate an "active" claim.
    assert.deepEqual(derivePiEngineBadge("yes" as unknown as boolean), {
      piEngineActive: false,
      piEngineLabel: null,
    });
  });

  it("state derivation surfaces piEngineActive/piEngineLabel without changing tone", () => {
    const active = deriveNowLineState({ ...STREAMING_BASE, nowMs: 5_000, engineActive: true });
    assert.equal(active.piEngineActive, true);
    assert.equal(active.piEngineLabel, "Pi engine active");

    const idle = deriveNowLineState({
      ...STREAMING_BASE,
      isStreaming: false,
      nowMs: 5_000,
      engineActive: false,
    });
    assert.equal(idle.piEngineActive, false);
    assert.equal(idle.piEngineLabel, null);
  });

  it("renders data-testid=pi-live-badge with the Pi engine active copy when the engine is live", () => {
    const html = renderToString(
      React.createElement(NowLineBar, { ...STREAMING_BASE, nowMs: 5_000, engineActive: true })
    );

    assert.match(
      html,
      /data-testid="pi-live-badge"/,
      "pi-live-badge testid must be present when the Pi engine is active"
    );
    assert.match(html, /Pi engine active/, "badge must show the Pi engine active copy");
    assert.match(html, /data-testid="pi-live-badge-dot"/, "status dot testid must be present");
    // Badge must sit inside the header now-line container.
    const bar = html.indexOf('data-testid="header-now-line"');
    const badge = html.indexOf('data-testid="pi-live-badge"');
    assert.ok(bar >= 0 && badge > bar, "badge must render inside the header now-line bar");
  });

  it("omits the badge entirely when the engine is not reported active", () => {
    const hidden = renderToString(
      React.createElement(NowLineBar, { ...STREAMING_BASE, nowMs: 5_000 })
    );
    assert.equal(
      hidden.includes('data-testid="pi-live-badge"'),
      false,
      "no badge when engineActive is absent"
    );

    const stopped = renderToString(
      React.createElement(NowLineBar, {
        ...STREAMING_BASE,
        isStreaming: false,
        taskStatus: "completed" as const,
        nowMs: 5_000,
        engineActive: false,
      })
    );
    assert.equal(stopped.includes('data-testid="pi-live-badge"'), false);
  });

  it("badge stays hidden when the now-line itself is hidden (no turn run)", () => {
    const html = renderToString(
      React.createElement(NowLineBar, {
        hasRunTurn: false,
        isStreaming: false,
        nowMs: 5_000,
        engineActive: true,
      })
    );
    assert.equal(html.includes('data-testid="pi-live-badge"'), false);
  });
});
