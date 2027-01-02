/**
 * Browser Live View — Acceptance, Privacy, Backpressure & Performance Suite
 *
 * Covers every requirement in BRIEF.txt:
 *   1. Unit tests for screencast bounds, credential privacy detection, coordinate/key
 *      mapping, session state badges, and action feed formatting.
 *   2. Privacy & auth fail-closed enforcement on local UI session endpoints (401/403, zero CORS).
 *   3. Live Chromium acceptance on an interactive local fixture page:
 *      - Live view streams JPEG frames (<=256KB, throttled 5-10 fps) showing navigate + click + type.
 *      - Recent action feed emits navigate/click/type with @eN ref labels & timestamps (no typed values).
 *      - Owner takeover pauses agent (`OWNER_TAKEOVER_ACTIVE`), dispatches CDP mouse & keyboard
 *        events that mutate live DOM state, logs `takeover_start`/`takeover_end` (NEVER keystrokes),
 *        and Resume hands back to the exact same worker PID with updated DOM state.
 *      - Approval gate transitions live session state to `waiting_approval`.
 *      - Credential handoff (`CREDENTIAL_FIELD_BLOCKED`) pauses & blurs stream (zero pixel frames sent).
 *      - Viewer close immediately stops CDP screencast (zero extra frames, zero orphaned processes).
 *      - Backpressure drops frames, NEVER actions or state events.
 *      - Zero frames persisted to disk.
 *      - Performance overhead benchmark (no viewer vs active viewer streaming).
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createHostServer } from "../../host-bridge/server";
import {
  clampScreencastOptions,
  DEFAULT_SCREENCAST_FPS,
  DEFAULT_SCREENCAST_QUALITY,
  isCredentialPrivacyHandoff,
  MAX_SCREENCAST_FPS,
  MAX_SCREENCAST_FRAME_BYTES,
  MAX_SCREENCAST_QUALITY,
  resolvePlaywrightModulePath,
} from "../../host-bridge/browserWorker";
import {
  buildCdpKeyPayload,
  computeCdpModifiers,
  describeLiveSessionState,
  formatLiveActionSummary,
  mapClientPointToViewport,
  mapMouseButtonToCdp,
} from "../lib/browserLiveView";
import {
  isAllowedLocalUiOrigin,
  issueLocalUiSessionToken,
  LOCAL_UI_SESSION_COOKIE_NAME,
  LOCAL_UI_SESSION_HEADER_NAME,
  verifyLocalUiSessionRequest,
  verifyLocalUiSessionToken,
} from "../lib/localUiAuth";
import { resetHostSettingsCache, setHostSettings } from "../lib/hostSettings";
import {
  GET as getLiveSessionRoute,
  POST as postLiveSessionRoute,
} from "../app/api/host/browser/live/session/route";
import { GET as getLiveStreamRoute } from "../app/api/host/browser/live/stream/route";
import { POST as postLiveInputRoute } from "../app/api/host/browser/live/input/route";
import {
  GET as getLiveControlRoute,
  POST as postLiveControlRoute,
} from "../app/api/host/browser/live/control/route";

const TEST_SECRET = "browser-live-view-test-secret-0123456789abcdef";

function hasInstalledPlaywrightChromium(): boolean {
  try {
    const modPath = resolvePlaywrightModulePath();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pw = require(modPath) as {
      chromium?: { executablePath?: () => string };
    };
    const exePath = pw?.chromium?.executablePath?.();
    return typeof exePath === "string" && exePath.length > 0 && fs.existsSync(exePath);
  } catch {
    return false;
  }
}

const HAS_PLAYWRIGHT_CHROMIUM = hasInstalledPlaywrightChromium();

function getDescendantPids(rootPid: number): number[] {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  if (process.platform === "win32") {
    try {
      const out = execSync(
        `powershell.exe -NoProfile -NonInteractive -Command "$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId; $q = [System.Collections.Generic.Queue[int]]::new(); $q.Enqueue(${rootPid}); $seen = @{}; while ($q.Count -gt 0) { $cur = $q.Dequeue(); foreach ($p in $all) { if ($p.ParentProcessId -eq $cur -and -not $seen.ContainsKey($p.ProcessId)) { $seen[$p.ProcessId] = $true; $q.Enqueue([int]$p.ProcessId); Write-Output $p.ProcessId } } }"`,
        {
          encoding: "utf8",
          timeout: 5_000,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      return out
        .split(/\r?\n/)
        .map((l) => Number.parseInt(l.trim(), 10))
        .filter((n) => Number.isInteger(n) && n > 0);
    } catch {
      return [];
    }
  }
  return [];
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidsGone(pids: number[], timeoutMs = 6_000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = pids.filter((pid) => isPidAlive(pid));
    if (alive.length === 0) return [];
    await new Promise<void>((r) => setTimeout(r, 150));
  }
  return pids.filter((pid) => isPidAlive(pid));
}

async function bridgeExecute(
  baseUrl: string,
  payload: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/execute`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Host-Runner-Secret": TEST_SECRET,
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

function startSseCollector(response: Response): {
  events: ParsedSseEvent[];
  waitFor: (
    predicate: (evt: ParsedSseEvent, all: ParsedSseEvent[]) => boolean,
    timeoutMs?: number
  ) => Promise<ParsedSseEvent>;
  stop: () => Promise<void>;
} {
  const events: ParsedSseEvent[] = [];
  const waiters: Array<{
    predicate: (evt: ParsedSseEvent, all: ParsedSseEvent[]) => boolean;
    resolve: (evt: ParsedSseEvent) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;

  const checkWaiters = (evt: ParsedSseEvent) => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      if (w.predicate(evt, events)) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve(evt);
      }
    }
  };

  const pump = (async () => {
    try {
      while (!done) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let sepIdx = buffer.indexOf("\n\n");
        while (sepIdx !== -1) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          sepIdx = buffer.indexOf("\n\n");

          let eventName = "message";
          const dataLines: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith(":")) continue;
            if (line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length > 0) {
            try {
              const parsed: ParsedSseEvent = {
                event: eventName,
                data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
              };
              events.push(parsed);
              checkWaiters(parsed);
            } catch {}
          }
        }
      }
    } catch {
      // Closed / aborted
    }
  })();

  return {
    events,
    waitFor(predicate, timeoutMs = 8_000) {
      for (const existing of events) {
        if (predicate(existing, events)) {
          return Promise.resolve(existing);
        }
      }
      return new Promise<ParsedSseEvent>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for matching SSE event`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, reject, timer });
      });
    },
    async stop() {
      done = true;
      try {
        await reader.cancel();
      } catch {}
      await pump.catch(() => {});
      for (const w of waiters) {
        clearTimeout(w.timer);
      }
      waiters.length = 0;
    },
  };
}

function createInteractiveLiveFixtureServer(): Promise<{
  server: http.Server;
  port: number;
  baseUrl: string;
}> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/submitted") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          "<!doctype html><html><head><title>Submitted</title></head><body><h1>Form Submitted</h1></body></html>"
        );
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Live View Interactive Fixture</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: sans-serif; padding: 24px; background: #101418; color: #f4f4f5; }
    #counter-btn {
      position: fixed; left: 40px; top: 40px; width: 220px; height: 64px;
      background: #10b981; color: #052e16; font-size: 20px; font-weight: bold;
      border: 0; border-radius: 8px; cursor: pointer;
    }
    #counter-box {
      position: fixed; left: 280px; top: 40px; width: 280px; height: 64px;
      background: #18181b; border: 2px solid #10b981; display: flex;
      align-items: center; justify-content: center; font-size: 24px;
    }
    #note-input {
      position: fixed; left: 40px; top: 140px; width: 320px; height: 48px;
      font-size: 18px; padding: 8px 12px; background: #ffffff; color: #09090b;
    }
    #note-echo {
      position: fixed; left: 380px; top: 140px; width: 320px; height: 48px;
      background: #27272a; padding: 12px; font-size: 18px;
    }
    #secret-pw {
      position: fixed; left: 40px; top: 220px; width: 320px; height: 48px;
      font-size: 18px; padding: 8px 12px;
    }
    #submit-form-btn {
      position: fixed; left: 40px; top: 300px; width: 220px; height: 50px;
      background: #e11d48; color: #ffffff; font-size: 16px; font-weight: bold; border: 0;
    }
  </style>
</head>
<body>
  <button id="counter-btn" type="button">Increment Counter</button>
  <div id="counter-box">Count: <span id="counter-val">0</span></div>

  <label for="note-input" style="position:fixed;left:40px;top:118px;font-size:12px;">Status Note</label>
  <input id="note-input" name="note" type="text" aria-label="Status Note" />
  <div id="note-echo">Echo: <span id="note-echo-val">empty</span></div>

  <form method="POST" action="/submitted">
    <label for="secret-pw" style="position:fixed;left:40px;top:198px;font-size:12px;">Account Password</label>
    <input id="secret-pw" name="password" type="password" autocomplete="current-password" aria-label="Account Password" />
    <button id="submit-form-btn" type="submit">Submit Order</button>
  </form>

  <script>
    let count = 0;
    const btn = document.getElementById('counter-btn');
    const val = document.getElementById('counter-val');
    const box = document.getElementById('counter-box');
    btn.addEventListener('click', () => {
      count += 1;
      val.textContent = String(count);
      box.style.background = count % 2 === 1 ? '#064e3b' : '#312e81';
    });
    const note = document.getElementById('note-input');
    const echo = document.getElementById('note-echo-val');
    note.addEventListener('input', () => {
      echo.textContent = note.value || 'empty';
    });
  </script>
</body>
</html>`);
    });

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("Browser Live View — Unit & Auth / Privacy Guards", () => {
  it("clamps screencast options to bounded FPS, quality, and dimensions", () => {
    const defaults = clampScreencastOptions();
    assert.equal(defaults.fps, DEFAULT_SCREENCAST_FPS);
    assert.equal(defaults.quality, DEFAULT_SCREENCAST_QUALITY);
    assert.ok(defaults.fps >= 5 && defaults.fps <= 10);

    const high = clampScreencastOptions({
      fps: 60,
      quality: 100,
      maxWidth: 4000,
      maxHeight: 3000,
    });
    assert.equal(high.fps, MAX_SCREENCAST_FPS);
    assert.equal(high.quality, MAX_SCREENCAST_QUALITY);
    assert.equal(high.maxWidth, 1280);
    assert.equal(high.maxHeight, 800);

    const low = clampScreencastOptions({ fps: 0, quality: 5, maxWidth: 50, maxHeight: 50 });
    assert.equal(low.fps, 1);
    assert.equal(low.quality, 20);
    assert.equal(low.maxWidth, 320);
    assert.equal(low.maxHeight, 240);
  });

  it("detects credential handoff privacy triggers accurately", () => {
    assert.equal(isCredentialPrivacyHandoff("CREDENTIAL_FIELD_BLOCKED", ""), true);
    assert.equal(isCredentialPrivacyHandoff("LOGIN_REQUIRED", ""), true);
    assert.equal(
      isCredentialPrivacyHandoff(undefined, "Please enter your password and 2FA code"),
      true
    );
    assert.equal(isCredentialPrivacyHandoff(undefined, "Enter credit card CVV"), true);
    assert.equal(
      isCredentialPrivacyHandoff("OWNER_TAKEOVER", "Owner clicked Take Over to inspect chart"),
      false
    );
  });

  it("maps pointer coordinates, keyboard payloads, session badges, and audit actions accurately", () => {
    const center = mapClientPointToViewport(
      350,
      250,
      { left: 100, top: 50, width: 500, height: 400 },
      1280,
      800
    );
    assert.deepEqual(center, { x: 640, y: 400 });

    // Clamped to viewport bounds
    assert.deepEqual(
      mapClientPointToViewport(-50, 9999, { left: 0, top: 0, width: 640, height: 400 }, 1280, 800),
      { x: 0, y: 800 }
    );

    assert.equal(computeCdpModifiers({ altKey: true, shiftKey: true }), 9);
    assert.equal(mapMouseButtonToCdp(0), "left");
    assert.equal(mapMouseButtonToCdp(2), "right");

    const keyDown = buildCdpKeyPayload("keyDown", { key: "a", code: "KeyA", keyCode: 65 });
    assert.equal(keyDown.kind, "key");
    assert.equal(keyDown.text, "a");
    assert.equal(keyDown.windowsVirtualKeyCode, 65);

    const enterKey = buildCdpKeyPayload("keyDown", { key: "Enter", code: "Enter" });
    assert.equal(enterKey.windowsVirtualKeyCode, 13);
    assert.equal(enterKey.text, undefined);

    const takeoverBadge = describeLiveSessionState({
      sessionState: "owner_takeover",
      hasPendingApproval: false,
      hasHandoff: true,
      privacyBlurred: false,
    });
    assert.equal(takeoverBadge.label, "Owner takeover");

    const approvalBadge = describeLiveSessionState({
      sessionState: "agent_acting",
      hasPendingApproval: true,
      hasHandoff: false,
      privacyBlurred: false,
    });
    assert.equal(approvalBadge.state, "waiting_approval");

    const actSummary = formatLiveActionSummary({
      ts: new Date().toISOString(),
      tool: "browser_act",
      action: "click",
      elementRef: "@e4",
      elementName: "Increment Counter",
    });
    assert.equal(actSummary.verb, "click");
    assert.equal(actSummary.refLabel, "@e4");
    assert.equal(actSummary.target, '"Increment Counter"');

    const takeoverSummary = formatLiveActionSummary({
      ts: new Date().toISOString(),
      tool: "browser_live",
      action: "takeover_start",
      domain: "127.0.0.1",
    });
    assert.equal(takeoverSummary.verb, "Takeover started");
  });

  it("enforces fail-closed authenticated local UI session on all live view API routes", async () => {
    const tmpSettings = fs.mkdtempSync(path.join(os.tmpdir(), "liveview-auth-settings-"));
    const prevSettingsDir = process.env.SETTINGS_DIR;
    process.env.SETTINGS_DIR = tmpSettings;
    resetHostSettingsCache();
    setHostSettings({ browserEnabled: true });

    try {
      // 1. Token minting & verification
      const issued = issueLocalUiSessionToken();
      assert.equal(verifyLocalUiSessionToken(issued.token).ok, true);
      assert.equal(verifyLocalUiSessionToken("bad.token.value").ok, false);
      assert.equal(verifyLocalUiSessionToken(issued.token, issued.expiresAt + 1000).ok, false);

      // 2. Unauthenticated requests to stream / input / control fail closed with 401
      const unauthStream = await getLiveStreamRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/stream?threadId=t1", {
          headers: { host: "127.0.0.1:3000" },
        })
      );
      assert.equal(unauthStream.status, 401);
      assert.equal(unauthStream.headers.get("access-control-allow-origin"), null);

      const unauthInput = await postLiveInputRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/input", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({
            threadId: "t1",
            event: { kind: "mouse", type: "mouseMoved", x: 10, y: 10 },
          }),
        })
      );
      assert.equal(unauthInput.status, 401);

      const unauthControl = await postLiveControlRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/control", {
          method: "POST",
          headers: { host: "127.0.0.1:3000", "content-type": "application/json" },
          body: JSON.stringify({ threadId: "t1", action: "start_takeover" }),
        })
      );
      assert.equal(unauthControl.status, 401);

      // 3. Cross-origin and cross-site requests fail closed with 403 even with a valid token
      const crossOrigin = verifyLocalUiSessionRequest(
        new Request("http://127.0.0.1:3000/api/host/browser/live/stream", {
          headers: {
            host: "127.0.0.1:3000",
            origin: "https://evil.example",
            [LOCAL_UI_SESSION_HEADER_NAME]: issued.token,
          },
        })
      );
      assert.equal(crossOrigin.ok, false);
      if (!crossOrigin.ok) assert.equal(crossOrigin.status, 403);

      const crossSite = await postLiveSessionRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/session", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            "sec-fetch-site": "cross-site",
          },
        })
      );
      assert.equal(crossSite.status, 403);

      const nonLocalHost = await postLiveSessionRoute(
        new Request("https://public.example.com/api/host/browser/live/session", {
          method: "POST",
          headers: { host: "public.example.com" },
        })
      );
      assert.equal(nonLocalHost.status, 403);

      // 4. Same-origin local session minting returns HttpOnly SameSite=Strict cookie and validates GET
      const sessionRes = await postLiveSessionRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/session", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            origin: "http://127.0.0.1:3000",
            "sec-fetch-site": "same-origin",
          },
        })
      );
      assert.equal(sessionRes.status, 200);
      const setCookie = sessionRes.headers.get("set-cookie") || "";
      assert.match(setCookie, new RegExp(`${LOCAL_UI_SESSION_COOKIE_NAME}=`));
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Strict/i);
      const sessionBody = (await sessionRes.json()) as {
        authenticated: boolean;
        sessionToken: string;
      };
      assert.equal(sessionBody.authenticated, true);
      assert.ok(sessionBody.sessionToken);

      const checkRes = await getLiveSessionRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/session", {
          headers: {
            host: "127.0.0.1:3000",
            cookie: `${LOCAL_UI_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionBody.sessionToken)}`,
          },
        })
      );
      assert.equal(checkRes.status, 200);
    } finally {
      if (prevSettingsDir === undefined) delete process.env.SETTINGS_DIR;
      else process.env.SETTINGS_DIR = prevSettingsDir;
      resetHostSettingsCache();
      fs.rmSync(tmpSettings, { recursive: true, force: true });
    }
  });

  it("allows LAN phone origin behind reverse proxy bridge while rejecting public, cross-site, and malformed origins", async () => {
    const tmpSettings = fs.mkdtempSync(path.join(os.tmpdir(), "liveview-lan-origin-"));
    const prevSettingsDir = process.env.SETTINGS_DIR;
    process.env.SETTINGS_DIR = tmpSettings;
    resetHostSettingsCache();
    setHostSettings({ browserEnabled: true });

    try {
      const issued = issueLocalUiSessionToken();

      // Exact LAN phone screenshot scenario: phone accesses http://192.168.50.254 via lan-bridge.js,
      // which rewrites Host to 127.0.0.1:3001 while Origin stays http://192.168.50.254.
      for (const secFetchSite of ["same-origin", "none", undefined] as const) {
        const headers: Record<string, string> = {
          host: "127.0.0.1:3001",
          origin: "http://192.168.50.254",
        };
        if (secFetchSite !== undefined) {
          headers["sec-fetch-site"] = secFetchSite;
        }
        const postRes = await postLiveSessionRoute(
          new Request("http://127.0.0.1:3001/api/host/browser/live/session", {
            method: "POST",
            headers,
          })
        );
        assert.equal(
          postRes.status,
          200,
          `LAN origin with sec-fetch-site=${String(secFetchSite)} should be allowed`
        );
        const body = (await postRes.json()) as { authenticated: boolean; sessionToken: string };
        assert.equal(body.authenticated, true);
        assert.ok(body.sessionToken);

        // Session token verification remains unchanged and required (401 without token)
        const unauthReq = verifyLocalUiSessionRequest(
          new Request("http://127.0.0.1:3001/api/host/browser/live/stream", { headers })
        );
        assert.equal(unauthReq.ok, false);
        if (!unauthReq.ok) assert.equal(unauthReq.status, 401);

        // Valid token/cookie passes for LAN origin + internal host
        const authRes = await getLiveSessionRoute(
          new Request("http://127.0.0.1:3001/api/host/browser/live/session", {
            headers: {
              ...headers,
              cookie: `${LOCAL_UI_SESSION_COOKIE_NAME}=${encodeURIComponent(body.sessionToken)}`,
            },
          })
        );
        assert.equal(authRes.status, 200);
      }

      // Additional valid private/local origins behind internal Host
      for (const origin of [
        "https://192.168.50.254",
        "http://192.168.50.254:3000",
        "http://10.0.0.15:3000",
        "http://172.16.0.10",
        "http://100.64.0.5:3000",
        "http://localhost:3000",
        "http://[::1]:3000",
      ]) {
        const res = isAllowedLocalUiOrigin(
          new Request("http://127.0.0.1:3001/api/host/browser/live/session", {
            headers: {
              host: "127.0.0.1:3001",
              origin,
              "sec-fetch-site": "same-origin",
            },
          })
        );
        assert.equal(res.ok, true, `Expected ${origin} -> 127.0.0.1:3001 to be allowed`);
      }

      // Reject public Origin, public Host, spoofed x-forwarded-host, cross-site/same-site, malformed, and non-HTTP origins
      const rejectedCases: Array<{
        label: string;
        url: string;
        headers: Record<string, string>;
        expectedReason?: string;
      }> = [
        {
          label: "public origin with internal host",
          url: "http://127.0.0.1:3001/api/host/browser/live/session",
          headers: {
            host: "127.0.0.1:3001",
            origin: "https://evil.example",
            "sec-fetch-site": "same-origin",
          },
          expectedReason: "Cross-origin live view requests are rejected.",
        },
        {
          label: "public IP origin with internal host",
          url: "http://127.0.0.1:3001/api/host/browser/live/session",
          headers: {
            host: "127.0.0.1:3001",
            origin: "http://8.8.8.8",
            "sec-fetch-site": "same-origin",
          },
          expectedReason: "Cross-origin live view requests are rejected.",
        },
        {
          label: "lookalike private prefix origin",
          url: "http://127.0.0.1:3001/api/host/browser/live/session",
          headers: {
            host: "127.0.0.1:3001",
            origin: "http://192.168.50.254.evil.example",
            "sec-fetch-site": "same-origin",
          },
          expectedReason: "Cross-origin live view requests are rejected.",
        },
        {
          label: "public host with LAN origin",
          url: "https://public.example.com/api/host/browser/live/session",
          headers: {
            host: "public.example.com",
            origin: "http://192.168.50.254",
            "sec-fetch-site": "same-origin",
          },
          expectedReason: "Browser live view is restricted to local UI sessions.",
        },
        {
          label: "public host with spoofed x-forwarded-host",
          url: "https://public.example.com/api/host/browser/live/session",
          headers: {
            host: "public.example.com",
            "x-forwarded-host": "192.168.50.254",
            origin: "http://192.168.50.254",
            "sec-fetch-site": "same-origin",
          },
          expectedReason: "Browser live view is restricted to local UI sessions.",
        },
        {
          label: "LAN origin with cross-site sec-fetch-site",
          url: "http://127.0.0.1:3001/api/host/browser/live/session",
          headers: {
            host: "127.0.0.1:3001",
            origin: "http://192.168.50.254",
            "sec-fetch-site": "cross-site",
          },
          expectedReason: "Cross-site live view requests are rejected.",
        },
        {
          label: "LAN origin with same-site sec-fetch-site",
          url: "http://127.0.0.1:3001/api/host/browser/live/session",
          headers: {
            host: "127.0.0.1:3001",
            origin: "http://192.168.50.254",
            "sec-fetch-site": "same-site",
          },
          expectedReason: "Cross-site live view requests are rejected.",
        },
        {
          label: "malformed Origin header",
          url: "http://127.0.0.1:3001/api/host/browser/live/session",
          headers: {
            host: "127.0.0.1:3001",
            origin: "not-a-valid-origin",
            "sec-fetch-site": "same-origin",
          },
          expectedReason: "Malformed Origin header.",
        },
        {
          label: "opaque null Origin header",
          url: "http://127.0.0.1:3001/api/host/browser/live/session",
          headers: {
            host: "127.0.0.1:3001",
            origin: "null",
            "sec-fetch-site": "same-origin",
          },
          expectedReason: "Malformed Origin header.",
        },
        {
          label: "non-HTTP(S) Origin scheme",
          url: "http://127.0.0.1:3001/api/host/browser/live/session",
          headers: {
            host: "127.0.0.1:3001",
            origin: "ftp://192.168.50.254",
            "sec-fetch-site": "same-origin",
          },
          expectedReason: "Cross-origin live view requests are rejected.",
        },
      ];

      for (const tc of rejectedCases) {
        const res = verifyLocalUiSessionRequest(
          new Request(tc.url, {
            headers: {
              ...tc.headers,
              [LOCAL_UI_SESSION_HEADER_NAME]: issued.token,
            },
          })
        );
        assert.equal(res.ok, false, `Expected rejection for: ${tc.label}`);
        if (!res.ok) {
          assert.equal(res.status, 403, `Expected 403 for: ${tc.label}`);
          if (tc.expectedReason) {
            assert.equal(res.error, tc.expectedReason, `Unexpected reason for: ${tc.label}`);
          }
        }
      }
    } finally {
      if (prevSettingsDir === undefined) delete process.env.SETTINGS_DIR;
      else process.env.SETTINGS_DIR = prevSettingsDir;
      resetHostSettingsCache();
      fs.rmSync(tmpSettings, { recursive: true, force: true });
    }
  });

  it("BrowserLivePanel meets Design Lock #1 (zero cyan/sky accents, no sub-floor dark text, inline approvals)", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../components/BrowserLivePanel.tsx"),
      "utf8"
    );
    const bannedAccents =
      /\b(?:text|bg|border|hover:bg|dark:hover:bg|shadow-\[[^\]]*)-(?:cyan|sky)-\d{2,3}\b/g;
    assert.deepEqual(src.match(bannedAccents) ?? [], []);
    assert.equal(/\bdark:text-(?:zinc|slate|neutral|gray)-[5-9]00\b/.test(src), false);
    assert.ok(src.includes("HostApprovalsPanel"), "must render inline approval cards");
    assert.ok(src.includes("browser-live-privacy-overlay"), "must render credential blur overlay");
    assert.ok(src.includes("browser-live-action-feed"), "must render recent audit action feed");
    assert.ok(src.includes("browser-live-takeover-btn"), "must render Take Over button");
    assert.ok(src.includes("browser-live-resume-btn"), "must render Resume button");
  });
});

describe("Browser Live View — Live Chromium End-to-End Acceptance & Performance", () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  after(async () => {
    for (const fn of cleanupFns.reverse()) {
      try {
        await fn();
      } catch {}
    }
  });

  it(
    "streams navigate/click/type, supports CDP mouse+key takeover & resume, blurs credentials, gates approvals, stops cleanly on viewer close, handles backpressure, and measures overhead",
    { skip: !HAS_PLAYWRIGHT_CHROMIUM, timeout: 120_000 },
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-liveview-e2e-"));
      cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

      const auditLogPath = path.join(tmpDir, "browser-ops.jsonl");
      const downloadBaseDir = path.join(tmpDir, "downloads");
      const settingsDir = path.join(tmpDir, "settings");
      fs.mkdirSync(settingsDir, { recursive: true });

      const fixture = await createInteractiveLiveFixtureServer();
      cleanupFns.push(
        () =>
          new Promise<void>((resolve) => {
            fixture.server.close(() => resolve());
          })
      );

      const hostServer = createHostServer({
        port: 0,
        sharedSecret: TEST_SECRET,
        browserAllowLoopbackPorts: [fixture.port],
        browserAuditLogPath: auditLogPath,
        browserDownloadBaseDir: downloadBaseDir,
        browserDefaultProfileMode: "ephemeral",
        browserDefaultHeaded: false,
      });
      await hostServer.start();
      cleanupFns.push(() => hostServer.stop());

      const bridgePort = (hostServer.server.address() as AddressInfo).port;
      const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

      const prevHostRunnerUrl = process.env.HOST_RUNNER_URL;
      const prevSecret = process.env.HOST_RUNNER_SHARED_SECRET;
      const prevSettingsDir = process.env.SETTINGS_DIR;
      process.env.HOST_RUNNER_URL = bridgeUrl;
      process.env.HOST_RUNNER_SHARED_SECRET = TEST_SECRET;
      process.env.SETTINGS_DIR = settingsDir;
      resetHostSettingsCache();
      setHostSettings({
        browserEnabled: true,
        browserHeadedDefault: false,
        browserProfileMode: "ephemeral",
      });
      cleanupFns.push(() => {
        if (prevHostRunnerUrl === undefined) delete process.env.HOST_RUNNER_URL;
        else process.env.HOST_RUNNER_URL = prevHostRunnerUrl;
        if (prevSecret === undefined) delete process.env.HOST_RUNNER_SHARED_SECRET;
        else process.env.HOST_RUNNER_SHARED_SECRET = prevSecret;
        if (prevSettingsDir === undefined) delete process.env.SETTINGS_DIR;
        else process.env.SETTINGS_DIR = prevSettingsDir;
        resetHostSettingsCache();
      });

      const threadId = "thread-liveview-acceptance";
      const sessionMint = await postLiveSessionRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/session", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            origin: "http://127.0.0.1:3000",
            "sec-fetch-site": "same-origin",
          },
        })
      );
      assert.equal(sessionMint.status, 200);
      const { sessionToken } = (await sessionMint.json()) as { sessionToken: string };
      const authHeaders = {
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
        "sec-fetch-site": "same-origin",
        cookie: `${LOCAL_UI_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}`,
      };

      // =====================================================================
      // 1. PERFORMANCE BASELINE: NO VIEWER OPEN -> ZERO SCREENCAST FRAMES
      // =====================================================================
      const navRes = await bridgeExecute(bridgeUrl, {
        tool: "browser_navigate",
        args: { url: `${fixture.baseUrl}/` },
        ownerKey: threadId,
        browserPolicy: {
          allowedDomains: ["127.0.0.1"],
          enforceAllowlist: true,
          threadId,
          profileMode: "ephemeral",
          headed: false,
        },
      });
      assert.equal(navRes.status, 200);
      assert.equal(navRes.body.success, true);

      const initialSnap = String(navRes.body.snapshot || "");
      const counterBtnRefMatch = /\[(@e\d+)\s+button\s+"Increment Counter"/.exec(initialSnap);
      const noteInputRefMatch = /\[(@e\d+)\s+textbox\s+"Status Note"/.exec(initialSnap);
      const pwInputRefMatch = /\[(@e\d+)\s+textbox\s+"Account Password"/.exec(initialSnap);
      const submitBtnRefMatch = /\[(@e\d+)\s+button\s+"Submit Order"/.exec(initialSnap);
      assert.ok(counterBtnRefMatch, `Expected Increment Counter ref in snapshot:\n${initialSnap}`);
      assert.ok(noteInputRefMatch, `Expected Status Note ref in snapshot:\n${initialSnap}`);
      assert.ok(pwInputRefMatch, `Expected Account Password ref in snapshot:\n${initialSnap}`);
      assert.ok(submitBtnRefMatch, `Expected Submit Order ref in snapshot:\n${initialSnap}`);

      let latestSnapId = String(navRes.body.snapshotId || "");
      const counterRef = counterBtnRefMatch[1];
      const noteRef = noteInputRefMatch[1];
      const pwRef = pwInputRefMatch[1];
      const submitRef = submitBtnRefMatch[1];

      // Measure 5 agent clicks with NO viewer open
      const noViewerStart = Date.now();
      for (let i = 0; i < 5; i++) {
        const clickRes = await bridgeExecute(bridgeUrl, {
          tool: "browser_act",
          args: { snapshotId: latestSnapId, action: "click", ref: counterRef },
          ownerKey: threadId,
        });
        assert.equal(clickRes.body.success, true);
        latestSnapId = String(clickRes.body.snapshotId || latestSnapId);
      }
      const noViewerDurationMs = Date.now() - noViewerStart;
      const statusBeforeViewer = hostServer.browserManager.getLiveStatus(threadId);
      assert.equal(statusBeforeViewer.viewerCount, 0);
      assert.equal(statusBeforeViewer.screencastActive, false);
      assert.equal(
        statusBeforeViewer.framesSent,
        0,
        "Zero screencast frames must be produced when no viewer is open"
      );

      // =====================================================================
      // 2. OPEN AUTHENTICATED LIVE VIEW STREAM -> NAVIGATE + CLICK + TYPE
      // =====================================================================
      const streamAbort = new AbortController();
      const streamRes = await getLiveStreamRoute(
        new Request(
          `http://127.0.0.1:3000/api/host/browser/live/stream?threadId=${encodeURIComponent(threadId)}&fps=8&quality=65`,
          {
            headers: authHeaders,
            signal: streamAbort.signal,
          }
        )
      );
      assert.equal(streamRes.status, 200);
      assert.match(streamRes.headers.get("content-type") || "", /text\/event-stream/i);
      assert.equal(streamRes.headers.get("access-control-allow-origin"), null);

      const collector = startSseCollector(streamRes);
      cleanupFns.push(async () => {
        streamAbort.abort();
        await collector.stop();
      });

      // Wait for first valid JPEG frame
      const firstFrameEvt = await collector.waitFor(
        (e) => e.event === "frame" && typeof e.data.data === "string" && e.data.data.length > 100
      );
      const firstJpegBuf = Buffer.from(String(firstFrameEvt.data.data), "base64");
      assert.equal(firstJpegBuf[0], 0xff, "Frame must be valid JPEG (SOI 0xFF)");
      assert.equal(firstJpegBuf[1], 0xd8, "Frame must be valid JPEG (SOI 0xD8)");
      assert.ok(
        firstJpegBuf.length <= MAX_SCREENCAST_FRAME_BYTES,
        `Frame size ${firstJpegBuf.length} must be <= ${MAX_SCREENCAST_FRAME_BYTES}`
      );
      assert.equal(firstFrameEvt.data.title, "Live View Interactive Fixture");

      // Measure 5 agent clicks WITH active viewer streaming at 8 fps
      const withViewerStart = Date.now();
      for (let i = 0; i < 5; i++) {
        const clickRes = await bridgeExecute(bridgeUrl, {
          tool: "browser_act",
          args: { snapshotId: latestSnapId, action: "click", ref: counterRef },
          ownerKey: threadId,
        });
        assert.equal(clickRes.body.success, true);
        latestSnapId = String(clickRes.body.snapshotId || latestSnapId);
      }
      const withViewerDurationMs = Date.now() - withViewerStart;
      const overheadPerActionMs = (withViewerDurationMs - noViewerDurationMs) / 5;
      console.log(
        `[LIVEVIEW-PERF] 5 actions no-viewer=${noViewerDurationMs}ms (${(noViewerDurationMs / 5).toFixed(1)}ms/act), with-viewer=${withViewerDurationMs}ms (${(withViewerDurationMs / 5).toFixed(1)}ms/act), delta=${overheadPerActionMs.toFixed(1)}ms/act`
      );

      // Type into Status Note via agent and verify action feed + updated frame
      const agentTypedValue = "AgentTypedNote42";
      const typeRes = await bridgeExecute(bridgeUrl, {
        tool: "browser_act",
        args: { snapshotId: latestSnapId, action: "type", ref: noteRef, text: agentTypedValue },
        ownerKey: threadId,
      });
      assert.equal(typeRes.body.success, true);
      latestSnapId = String(typeRes.body.snapshotId || latestSnapId);

      // Verify action SSE events include click & type with ref labels & timestamps, NEVER typed text
      const typeActionEvt = await collector.waitFor(
        (e) => e.event === "action" && e.data.tool === "browser_act" && e.data.action === "type"
      );
      assert.equal(typeActionEvt.data.elementRef, noteRef);
      assert.ok(typeof typeActionEvt.data.ts === "string" && typeActionEvt.data.ts.length > 0);
      assert.equal(
        JSON.stringify(typeActionEvt.data).includes(agentTypedValue),
        false,
        "Action feed must never contain typed values"
      );

      // Verify at least one frame differs from the initial frame (visual state updated live)
      const updatedFrameEvt = await collector.waitFor(
        (e) =>
          e.event === "frame" &&
          typeof e.data.data === "string" &&
          e.data.data !== firstFrameEvt.data.data
      );
      assert.ok(Number(updatedFrameEvt.data.seq) > Number(firstFrameEvt.data.seq));

      // =====================================================================
      // 3. LIVE INPUT REJECTED BEFORE TAKEOVER -> TAKEOVER -> CLICK & TYPE -> RESUME
      // =====================================================================
      const workerPidBeforeTakeover = hostServer.browserManager.getWorkerPid(threadId);
      assert.ok(typeof workerPidBeforeTakeover === "number" && workerPidBeforeTakeover > 0);

      // Input before takeover must be rejected with 409
      const preTakeoverInput = await postLiveInputRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/input", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            threadId,
            event: {
              kind: "mouse",
              type: "mousePressed",
              x: 150,
              y: 70,
              button: "left",
              clickCount: 1,
            },
          }),
        })
      );
      assert.equal(preTakeoverInput.status, 409);

      // Start owner takeover
      const startTakeoverRes = await postLiveControlRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/control", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ action: "start_takeover", threadId }),
        })
      );
      assert.equal(startTakeoverRes.status, 200);
      const startTakeoverJson = (await startTakeoverRes.json()) as {
        success: boolean;
        takeoverActive: boolean;
        handoff: { id: string };
      };
      assert.equal(startTakeoverJson.success, true);
      assert.equal(startTakeoverJson.takeoverActive, true);

      await collector.waitFor(
        (e) => e.event === "state" && e.data.sessionState === "owner_takeover"
      );

      // Agent action MUST be paused while takeover is active
      const pausedAgentRes = await bridgeExecute(bridgeUrl, {
        tool: "browser_act",
        args: { snapshotId: latestSnapId, action: "click", ref: counterRef },
        ownerKey: threadId,
      });
      assert.equal(pausedAgentRes.body.success, false);
      assert.equal(pausedAgentRes.body.code, "OWNER_TAKEOVER_ACTIVE");

      // Owner clicks #counter-btn via CDP mouse dispatch (button sits at left=40..260, top=40..104 -> center 150,72)
      const pressRes = await postLiveInputRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/input", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            threadId,
            event: {
              kind: "mouse",
              type: "mousePressed",
              x: 150,
              y: 72,
              button: "left",
              buttons: 1,
              clickCount: 1,
            },
          }),
        })
      );
      assert.equal(pressRes.status, 200);

      const releaseRes = await postLiveInputRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/input", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            threadId,
            event: {
              kind: "mouse",
              type: "mouseReleased",
              x: 150,
              y: 72,
              button: "left",
              buttons: 0,
              clickCount: 1,
            },
          }),
        })
      );
      assert.equal(releaseRes.status, 200);

      // Owner clicks #note-input (left=40..360, top=140..188 -> 120,164) and types via CDP text input
      const ownerSecretTyped = "OwnerLiveInput99";
      for (const evt of [
        { kind: "mouse", type: "mousePressed", x: 120, y: 164, button: "left", clickCount: 1 },
        { kind: "mouse", type: "mouseReleased", x: 120, y: 164, button: "left", clickCount: 1 },
        { kind: "text", text: ` ${ownerSecretTyped}` },
      ]) {
        const r = await postLiveInputRoute(
          new Request("http://127.0.0.1:3000/api/host/browser/live/input", {
            method: "POST",
            headers: { ...authHeaders, "content-type": "application/json" },
            body: JSON.stringify({ threadId, event: evt }),
          })
        );
        assert.equal(r.status, 200);
      }

      // Resume hands back to agent in the EXACT SAME browser session
      const endTakeoverRes = await postLiveControlRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/control", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            action: "end_takeover",
            threadId,
            handoffId: startTakeoverJson.handoff.id,
          }),
        })
      );
      assert.equal(endTakeoverRes.status, 200);
      const endTakeoverJson = (await endTakeoverRes.json()) as {
        success: boolean;
        resumed: boolean;
      };
      assert.equal(endTakeoverJson.success, true);
      assert.equal(endTakeoverJson.resumed, true);

      assert.equal(
        hostServer.browserManager.getWorkerPid(threadId),
        workerPidBeforeTakeover,
        "Takeover + Resume must stay on the exact same Chromium worker session"
      );

      // Agent immediately resumes and observes BOTH the owner's click (Count: 11) and typed text!
      const postResumeSnap = await bridgeExecute(bridgeUrl, {
        tool: "browser_snapshot",
        args: { mode: "full" },
        ownerKey: threadId,
      });
      assert.equal(postResumeSnap.body.success, true);
      const postResumeText = String(postResumeSnap.body.snapshot || "");
      assert.match(
        postResumeText,
        /Count:\s*11/,
        `Expected Count: 11 after takeover click; got:\n${postResumeText}`
      );
      assert.match(
        postResumeText,
        new RegExp(ownerSecretTyped),
        `Expected owner typed text in live DOM after resume; got:\n${postResumeText}`
      );
      latestSnapId = String(postResumeSnap.body.snapshotId || latestSnapId);

      // =====================================================================
      // 4. APPROVAL GATE VISIBLE IN LIVE PANEL STATE
      // =====================================================================
      const gatedSubmitRes = await bridgeExecute(bridgeUrl, {
        tool: "browser_act",
        args: { snapshotId: latestSnapId, action: "click", ref: submitRef },
        ownerKey: threadId,
      });
      assert.equal(gatedSubmitRes.status, 403);
      await collector.waitFor(
        (e) => e.event === "state" && e.data.sessionState === "waiting_approval"
      );

      // =====================================================================
      // 5. CREDENTIAL HANDOFF BLURS & PAUSES STREAM (NO PIXEL FRAMES SENT)
      // =====================================================================
      const pwBlockedRes = await bridgeExecute(bridgeUrl, {
        tool: "browser_act",
        args: { snapshotId: latestSnapId, action: "type", ref: pwRef, text: "SuperSecretPass!" },
        ownerKey: threadId,
      });
      assert.equal(pwBlockedRes.body.code, "CREDENTIAL_FIELD_BLOCKED");
      assert.equal(pwBlockedRes.body.privacyBlurred, true);

      await collector.waitFor((e) => e.event === "state" && e.data.privacyBlurred === true);

      const frameCountWhileBlurredStart = collector.events.filter(
        (e) => e.event === "frame"
      ).length;
      await new Promise<void>((r) => setTimeout(r, 350));
      const frameCountWhileBlurredEnd = collector.events.filter((e) => e.event === "frame").length;
      assert.equal(
        frameCountWhileBlurredEnd,
        frameCountWhileBlurredStart,
        "Zero pixel frames may be emitted while credential privacy blur/pause is active"
      );

      // Resume clears privacy blur
      const resumeAfterCred = await bridgeExecute(bridgeUrl, {
        tool: "browser_session",
        args: { op: "resume" },
        ownerKey: threadId,
      });
      assert.equal(resumeAfterCred.body.resumed, true);
      await collector.waitFor((e) => e.event === "state" && e.data.privacyBlurred === false);

      // =====================================================================
      // 6. BACKPRESSURE DROPS FRAMES, NEVER ACTIONS
      // =====================================================================
      const backpressureActions: string[] = [];
      let backpressureFrameDrops = 0;
      const bpHandle = hostServer.browserManager.subscribeLiveViewer(
        threadId,
        (eventName, payload) => {
          if (eventName === "frame") {
            backpressureFrameDrops += 1;
            return false; // Simulate saturated downstream socket buffer
          }
          if (eventName === "action") {
            backpressureActions.push(`${String(payload.tool)}:${String(payload.action || "")}`);
          }
          return true;
        }
      );
      const bpClick = await bridgeExecute(bridgeUrl, {
        tool: "browser_act",
        args: {
          snapshotId: String(resumeAfterCred.body.snapshotId || latestSnapId),
          action: "click",
          ref: counterRef,
        },
        ownerKey: threadId,
      });
      assert.equal(bpClick.body.success, true);
      assert.ok(
        backpressureActions.includes("browser_act:click"),
        "Backpressured viewer must still receive action events without dropping actions"
      );
      assert.ok(backpressureFrameDrops > 0, "Backpressure simulation must record dropped frames");
      bpHandle.close();

      // =====================================================================
      // 7. VIEWER CLOSE STOPS STREAM & ZERO ORPHANED PROCESSES / DISK FRAMES
      // =====================================================================
      streamAbort.abort();
      await collector.stop();
      await new Promise<void>((r) => setTimeout(r, 250));

      const controlStatusAfterClose = await getLiveControlRoute(
        new Request(
          `http://127.0.0.1:3000/api/host/browser/live/control?threadId=${encodeURIComponent(threadId)}`,
          { headers: authHeaders }
        )
      );
      assert.equal(controlStatusAfterClose.status, 200);
      const statusAfterClose = (await controlStatusAfterClose.json()) as {
        viewerCount: number;
        screencastActive: boolean;
        framesSent: number;
      };
      assert.equal(statusAfterClose.viewerCount, 0, "Viewer count must drop to 0 after close");
      assert.equal(
        statusAfterClose.screencastActive,
        false,
        "Screencast must stop cleanly when viewer closes"
      );

      // Perform another click while viewer is closed -> framesSent MUST NOT increase
      const framesSentAtClose = statusAfterClose.framesSent;
      await bridgeExecute(bridgeUrl, {
        tool: "browser_act",
        args: {
          snapshotId: String(bpClick.body.snapshotId || latestSnapId),
          action: "click",
          ref: counterRef,
        },
        ownerKey: threadId,
      });
      await new Promise<void>((r) => setTimeout(r, 250));
      assert.equal(
        hostServer.browserManager.getLiveStatus(threadId).framesSent,
        framesSentAtClose,
        "No frames may be sent after viewer closes"
      );

      // Verify audit log recorded takeover_start & takeover_end and NEVER logged keystrokes
      const auditRaw = fs.readFileSync(auditLogPath, "utf8");
      const auditEntries = auditRaw
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.ok(
        auditEntries.some((e) => e.tool === "browser_live" && e.action === "takeover_start"),
        "Audit log must record takeover_start"
      );
      assert.ok(
        auditEntries.some((e) => e.tool === "browser_live" && e.action === "takeover_end"),
        "Audit log must record takeover_end"
      );
      assert.equal(
        auditRaw.includes(ownerSecretTyped),
        false,
        "Audit log must NEVER record owner takeover keystrokes"
      );
      assert.equal(
        auditRaw.includes(agentTypedValue),
        false,
        "Audit log must NEVER record agent typed values"
      );
      assert.equal(
        auditRaw.includes("SuperSecretPass!"),
        false,
        "Audit log must NEVER record blocked credential input"
      );

      // Verify ZERO frames persisted to disk anywhere in tmpDir
      const collectAllFiles = (dir: string): string[] => {
        const out: string[] = [];
        if (!fs.existsSync(dir)) return out;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) out.push(...collectAllFiles(full));
          else out.push(full);
        }
        return out;
      };
      const persistedImageFiles = collectAllFiles(tmpDir).filter((f) =>
        /\.(?:jpe?g|png|webp)$/i.test(f)
      );
      assert.deepEqual(
        persistedImageFiles,
        [],
        `Zero screencast frames may be persisted to disk; found: ${persistedImageFiles.join(", ")}`
      );

      // Close session and prove ZERO orphaned Chromium / worker PIDs remain
      const trackedPids = [workerPidBeforeTakeover, ...getDescendantPids(workerPidBeforeTakeover)];
      const closeRes = await bridgeExecute(bridgeUrl, {
        tool: "browser_session",
        args: { op: "close" },
        ownerKey: threadId,
      });
      assert.equal(closeRes.body.closed, true);
      const survivors = await waitForPidsGone(trackedPids);
      assert.deepEqual(
        survivors,
        [],
        `Zero orphaned Chromium/worker PIDs after close; survivors: ${survivors.join(",")}`
      );
    }
  );

  it(
    "keeps headed Chromium window and live view panel consistent on one single browser session",
    { skip: !HAS_PLAYWRIGHT_CHROMIUM, timeout: 60_000 },
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-liveview-headed-"));
      cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

      const auditLogPath = path.join(tmpDir, "browser-ops.jsonl");
      const settingsDir = path.join(tmpDir, "settings");
      fs.mkdirSync(settingsDir, { recursive: true });

      const fixture = await createInteractiveLiveFixtureServer();
      cleanupFns.push(
        () =>
          new Promise<void>((resolve) => {
            fixture.server.close(() => resolve());
          })
      );

      const hostServer = createHostServer({
        port: 0,
        sharedSecret: TEST_SECRET,
        browserAllowLoopbackPorts: [fixture.port],
        browserAuditLogPath: auditLogPath,
        browserDefaultProfileMode: "ephemeral",
        browserDefaultHeaded: true,
      });
      await hostServer.start();
      cleanupFns.push(() => hostServer.stop());

      const bridgePort = (hostServer.server.address() as AddressInfo).port;
      const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

      const prevHostRunnerUrl = process.env.HOST_RUNNER_URL;
      const prevSecret = process.env.HOST_RUNNER_SHARED_SECRET;
      const prevSettingsDir = process.env.SETTINGS_DIR;
      process.env.HOST_RUNNER_URL = bridgeUrl;
      process.env.HOST_RUNNER_SHARED_SECRET = TEST_SECRET;
      process.env.SETTINGS_DIR = settingsDir;
      resetHostSettingsCache();
      setHostSettings({
        browserEnabled: true,
        browserHeadedDefault: true,
        browserProfileMode: "ephemeral",
      });
      cleanupFns.push(() => {
        if (prevHostRunnerUrl === undefined) delete process.env.HOST_RUNNER_URL;
        else process.env.HOST_RUNNER_URL = prevHostRunnerUrl;
        if (prevSecret === undefined) delete process.env.HOST_RUNNER_SHARED_SECRET;
        else process.env.HOST_RUNNER_SHARED_SECRET = prevSecret;
        if (prevSettingsDir === undefined) delete process.env.SETTINGS_DIR;
        else process.env.SETTINGS_DIR = prevSettingsDir;
        resetHostSettingsCache();
      });

      const threadId = "thread-liveview-headed-consistency";
      const nav = await bridgeExecute(bridgeUrl, {
        tool: "browser_navigate",
        args: { url: `${fixture.baseUrl}/` },
        ownerKey: threadId,
        browserPolicy: {
          allowedDomains: ["127.0.0.1"],
          enforceAllowlist: true,
          threadId,
          profileMode: "ephemeral",
          headed: true,
        },
      });
      assert.equal(nav.body.success, true);
      const workerPid = hostServer.browserManager.getWorkerPid(threadId);
      assert.ok(typeof workerPid === "number" && workerPid > 0);
      assert.equal(hostServer.browserManager.getLiveStatus(threadId).headed, true);

      const sessionMint = await postLiveSessionRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/session", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3000",
            origin: "http://127.0.0.1:3000",
            "sec-fetch-site": "same-origin",
          },
        })
      );
      const { sessionToken } = (await sessionMint.json()) as { sessionToken: string };
      const authHeaders = {
        host: "127.0.0.1:3000",
        origin: "http://127.0.0.1:3000",
        "sec-fetch-site": "same-origin",
        cookie: `${LOCAL_UI_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionToken)}`,
      };

      const abort = new AbortController();
      const streamRes = await getLiveStreamRoute(
        new Request(
          `http://127.0.0.1:3000/api/host/browser/live/stream?threadId=${encodeURIComponent(threadId)}`,
          { headers: authHeaders, signal: abort.signal }
        )
      );
      assert.equal(streamRes.status, 200);
      const collector = startSseCollector(streamRes);
      cleanupFns.push(async () => {
        abort.abort();
        await collector.stop();
      });

      const initialFrame = await collector.waitFor(
        (e) => e.event === "frame" && typeof e.data.data === "string"
      );

      // Start takeover, click via live panel CDP, verify same worker PID & updated DOM & frame
      const startRes = await postLiveControlRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/control", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ action: "start_takeover", threadId }),
        })
      );
      assert.equal(startRes.status, 200);

      for (const type of ["mousePressed", "mouseReleased"] as const) {
        const r = await postLiveInputRoute(
          new Request("http://127.0.0.1:3000/api/host/browser/live/input", {
            method: "POST",
            headers: { ...authHeaders, "content-type": "application/json" },
            body: JSON.stringify({
              threadId,
              event: { kind: "mouse", type, x: 150, y: 72, button: "left", clickCount: 1 },
            }),
          })
        );
        assert.equal(r.status, 200);
      }

      await collector.waitFor((e) => e.event === "frame" && e.data.data !== initialFrame.data.data);

      const endRes = await postLiveControlRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/control", {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ action: "end_takeover", threadId }),
        })
      );
      assert.equal(endRes.status, 200);
      assert.equal(hostServer.browserManager.getWorkerPid(threadId), workerPid);

      const snap = await bridgeExecute(bridgeUrl, {
        tool: "browser_snapshot",
        args: { mode: "full" },
        ownerKey: threadId,
      });
      assert.match(String(snap.body.snapshot || ""), /Count:\s*1/);

      abort.abort();
      await collector.stop();

      const trackedPids = [workerPid, ...getDescendantPids(workerPid)];
      await bridgeExecute(bridgeUrl, {
        tool: "browser_session",
        args: { op: "close" },
        ownerKey: threadId,
      });
      const survivors = await waitForPidsGone(trackedPids);
      assert.deepEqual(survivors, []);
    }
  );

  it("preserves complete SSE framing across multi-chunk frame events", async () => {
    const prevSecret = process.env.HOST_RUNNER_SHARED_SECRET;
    const prevUrl = process.env.HOST_RUNNER_URL;
    const prevFetch = globalThis.fetch;
    process.env.HOST_RUNNER_SHARED_SECRET = TEST_SECRET;
    process.env.HOST_RUNNER_URL = "http://127.0.0.1:9999";

    const bigPayload = JSON.stringify({
      seq: 1,
      mimeType: "image/jpeg",
      data: "A".repeat(48_000),
      url: "https://www.amazon.com/s?k=test",
      title: "Amazon",
      viewportWidth: 1280,
      viewportHeight: 800,
      privacyBlurred: false,
    });
    const fullStreamText =
      `event: frame\ndata: ${bigPayload}\n\n` +
      `event: state\ndata: ${JSON.stringify({ sessionActive: true, sessionState: "agent_acting" })}\n\n`;
    const fullBytes = new TextEncoder().encode(fullStreamText);
    const chunkSize = 4096;

    globalThis.fetch = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < fullBytes.length; offset += chunkSize) {
            controller.enqueue(fullBytes.subarray(offset, offset + chunkSize));
          }
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    try {
      const token = issueLocalUiSessionToken().token;
      const res = await getLiveStreamRoute(
        new Request("http://127.0.0.1:3000/api/host/browser/live/stream?threadId=t-chunk", {
          headers: { "X-Sandbox-UI-Session": token },
        })
      );
      assert.equal(res.status, 200);
      const collector = startSseCollector(res);
      const frameEvt = await collector.waitFor((e) => e.event === "frame");
      const stateEvt = await collector.waitFor((e) => e.event === "state");
      await collector.stop();
      assert.equal(String(frameEvt.data.data || "").length, 48_000);
      assert.equal(stateEvt.data.sessionActive, true);
    } finally {
      globalThis.fetch = prevFetch;
      process.env.HOST_RUNNER_SHARED_SECRET = prevSecret;
      process.env.HOST_RUNNER_URL = prevUrl;
    }
  });

  it("binds Pi harness browser tool calls to threadId (not per-message runId)", () => {
    const piWorkerSrc = fs.readFileSync(
      path.resolve(process.cwd(), "..", "host-bridge", "harness", "piWorker.ts"),
      "utf8"
    );
    assert.match(
      piWorkerSrc,
      /const\s+ownerKey\s*=\s*cmd\.threadId\s*\|\|\s*cmd\.runId\s*;/,
      "piWorker must key host-runner browser sessions by threadId so live view matches the thread"
    );
  });
});
