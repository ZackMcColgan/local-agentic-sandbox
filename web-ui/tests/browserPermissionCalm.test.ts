/**
 * Browser Permission Calm (Rung 1 + Rung 2) Behavioral Acceptance Suite
 *
 * Verifies every behavioral acceptance criterion from BRIEF.txt and AUDIT.md Rungs 1 & 2:
 *   1. Weather ask end-to-end with zero approval cards, including ad-iframe pages & blocked SSRF iframe.
 *   2. Page with passive/invisible reCAPTCHA <script> & invisible badge reads fine; visible challenge still hands off.
 *   3. Five simultaneous gated actions coalesce to one card; approve resumes all, reject stops cleanly;
 *      tool loop pauses cleanly with zero repetition-guard trips.
 *   4. Purchase fixture still gates exactly once (dual-layer web-ui + host-bridge); read-only GET search
 *      form Enter auto-allows; Allow Domain for Session persists on ThreadStore and audits token verification.
 *   5. Safety invariants remain intact: credential field block, purchase/send/delete gates, injection taint
 *      escalation (lazy taint without false-tainting status/blocked calls), profile-path denylist, SSRF guard,
 *      and public-origin rejection.
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createHostServer } from "../../host-bridge/server";
import {
  classifyBrowserAction,
  extractDomainsFromPrompt,
  getRegistrableDomain,
  isDomainAllowed,
} from "../../host-bridge/browserClassifier";
import { checkBrowserProfilePathDenylist } from "../../host-bridge/classifier";
import { resolvePlaywrightModulePath } from "../../host-bridge/browserWorker";
import {
  clearThreadBrowserDomains,
  getPendingApprovals,
  getThreadBrowserDomains,
} from "../lib/hostMode";
import { resetHostSettingsCache, setHostSettings } from "../lib/hostSettings";
import { isAllowedLocalUiOrigin } from "../lib/localUiAuth";
import { runChatTurn, type RunChatTurnDeps, type RunChatTurnState } from "../lib/chat/roundLoop";
import { POST as postHostApproval } from "../app/api/host/approvals/route";
import { ThreadStore } from "../lib/threads/threadStore";
import { ThrottledStreamSnapshot } from "../lib/streamSnapshot";
import { TelemetryTracer } from "../lib/telemetry";
import { HostApprovalsPanel } from "../components/chat/approvals";
import type { UiHostApproval } from "../components/ChatStream";
import type { LLMChatRequest, LLMStreamChunk } from "../lib/llm/provider";
import type { SseEventWriter } from "../lib/chat/turnEngine";
import type { QueuedJob } from "../lib/jobQueue";

const TEST_SECRET = "permission-calm-test-secret-0123456789abcdef";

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

function findRefInSnapshot(snapshot: string, pattern: RegExp): string {
  for (const line of snapshot.split(/\r?\n/)) {
    if (pattern.test(line)) {
      const m = /\[(@e\d+)\s/.exec(line);
      if (m) return m[1];
    }
  }
  throw new Error(`Could not find ref matching ${pattern} in snapshot:\n${snapshot}`);
}

async function bridgeExecute(
  bridgeUrl: string,
  payload: Record<string, unknown>,
  approvalToken?: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Host-Runner-Secret": TEST_SECRET,
  };
  if (approvalToken) {
    headers["X-Host-Approval-Id"] = approvalToken;
  }
  const res = await fetch(`${bridgeUrl}/execute`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

describe("Browser Permission Calm — Rung 1 & Rung 2 Acceptance Suite", () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  after(async () => {
    for (const fn of cleanupFns.reverse()) {
      try {
        await fn();
      } catch {}
    }
  });

  describe("0. Pure Unit Contracts (eTLD+1, Autocorrect, GET Search, Persistence, Plain UI, Safety Invariants)", () => {
    it("normalizes registrable domains (eTLD+1) symmetrically while keeping shared-hosting and IPs isolated", () => {
      assert.equal(getRegistrableDomain("https://www.weather.com/today"), "weather.com");
      assert.equal(getRegistrableDomain("m.weather.com"), "weather.com");
      assert.equal(getRegistrableDomain("news.bbc.co.uk"), "bbc.co.uk");
      assert.equal(getRegistrableDomain("alice.github.io"), "alice.github.io");
      assert.equal(getRegistrableDomain("127.0.0.1"), "127.0.0.1");
      assert.equal(getRegistrableDomain("localhost"), "localhost");

      assert.equal(isDomainAllowed("https://weather.com/today", ["www.weather.com"]), true);
      assert.equal(isDomainAllowed("https://m.weather.com/today", ["www.weather.com"]), true);
      assert.equal(isDomainAllowed("https://evil-weather.com/", ["weather.com"]), false);
      assert.equal(isDomainAllowed("https://evil.github.io/", ["alice.github.io"]), false);
      assert.equal(isDomainAllowed("http://127.0.0.1:8080/", ["localhost"]), false);
    });

    it("extracts mobile-autocorrect spaced domains without false-matching normal English or filenames", () => {
      assert.deepEqual(extractDomainsFromPrompt("Navigate to Amazon. Com"), ["amazon.com"]);
      assert.deepEqual(extractDomainsFromPrompt("Open weather . org and docs.python.org").sort(), [
        "docs.python.org",
        "weather.org",
      ]);
      assert.deepEqual(
        extractDomainsFromPrompt("Use this. In fact check hostMode.ts and progress.md"),
        []
      );
    });

    it("auto-allows clean-turn nav and GET search Enter while gating POST/purchase/send/delete/upload/credentials", () => {
      // Clean turn (enforceAllowlist: false) auto-allows even when prior domains exist
      const cleanNav = classifyBrowserAction(
        "browser_navigate",
        { url: "https://weather.com/today" },
        { allowedDomains: ["example.com"], enforceAllowlist: false }
      );
      assert.equal(cleanNav.requiresApproval, false);

      // Tainted turn (enforceAllowlist: true) gates off-allowlist nav
      const taintedNav = classifyBrowserAction(
        "browser_navigate",
        { url: "https://evil.example/exfil" },
        { allowedDomains: ["weather.com"], enforceAllowlist: true }
      );
      assert.equal(taintedNav.requiresApproval, true);
      assert.equal(taintedNav.category, "cross_domain_navigation");

      // Read-only GET search form allows Enter & non-mutating Search click
      const refs = new Map([
        [
          "@e1",
          {
            ref: "@e1",
            role: "searchbox",
            name: "Search",
            insideForm: true,
            insidePostForm: false,
            formMethod: "get",
            isSearchForm: true,
          },
        ],
        [
          "@e2",
          {
            ref: "@e2",
            role: "button",
            name: "Search",
            isSubmit: true,
            insideForm: true,
            insidePostForm: false,
            formMethod: "get",
            isSearchForm: true,
          },
        ],
        [
          "@e3",
          {
            ref: "@e3",
            role: "button",
            name: "Buy Now",
            isSubmit: true,
            insideForm: true,
            insidePostForm: true,
            formMethod: "post",
          },
        ],
        [
          "@e4",
          {
            ref: "@e4",
            role: "button",
            name: "Delete Account",
            isSubmit: true,
            insideForm: true,
            insidePostForm: false,
            isSearchForm: true,
          },
        ],
        ["@e5", { ref: "@e5", role: "textbox", name: "Password", isCredential: true }],
      ]);

      assert.equal(
        classifyBrowserAction(
          "browser_act",
          { action: "press", key: "Enter", ref: "@e1" },
          { refs, activeElementInForm: true, activeElementInSearchForm: true }
        ).requiresApproval,
        false
      );
      assert.equal(
        classifyBrowserAction("browser_act", { action: "click", ref: "@e2" }, { refs })
          .requiresApproval,
        false
      );
      assert.equal(
        classifyBrowserAction("browser_act", { action: "click", ref: "@e3" }, { refs })
          .requiresApproval,
        true
      );
      assert.equal(
        classifyBrowserAction("browser_act", { action: "click", ref: "@e4" }, { refs })
          .requiresApproval,
        true
      );
      const credRes = classifyBrowserAction(
        "browser_act",
        { action: "type", ref: "@e5", text: "secret" },
        { refs }
      );
      assert.equal(credRes.hardBlocked, true);
      assert.equal(credRes.code, "CREDENTIAL_FIELD_BLOCKED");

      // Profile-path denylist & public-origin rejection invariants remain intact
      assert.equal(
        checkBrowserProfilePathDenylist("host_read_file", {
          path: "C:\\Users\\operator\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies",
        }).denied,
        true
      );
      assert.equal(
        isAllowedLocalUiOrigin(
          new Request("http://127.0.0.1:3000/api/host/browser/live/status", {
            headers: { host: "127.0.0.1:3000", origin: "https://evil.example" },
          })
        ).ok,
        false
      );
      assert.equal(
        isAllowedLocalUiOrigin(
          new Request("http://127.0.0.1:3001/api/host/browser/live/status", {
            headers: { host: "127.0.0.1:3001", origin: "http://192.168.50.254" },
          })
        ).ok,
        true
      );
    });

    it("renders plain-language approval cards, coalesced count badges, and expired (never error) receipts", () => {
      const pending: UiHostApproval[] = [
        {
          id: "app-calm-1",
          tool: "browser_navigate",
          args: { url: "https://weather.com/today" },
          riskReason: "Open weather.com? This site is outside your allowed sites for this chat.",
          category: "cross_domain_navigation",
          targetDomain: "weather.com",
          targetUrl: "https://weather.com/today",
          coalescedCount: 5,
          status: "pending",
          expiresAt: Date.now() + 60_000,
        },
        {
          id: "app-calm-expired",
          tool: "browser_navigate",
          args: { url: "https://example.org/old" },
          riskReason: "Open example.org?",
          category: "cross_domain_navigation",
          targetDomain: "example.org",
          status: "pending",
          expiresAt: Date.now() - 1_000,
        },
      ];
      const html = renderToStaticMarkup(
        React.createElement(HostApprovalsPanel, { approvals: pending, onDecision: () => {} })
      );
      assert.ok(html.includes("Open weather.com?"));
      assert.ok(html.includes("Allow weather.com for session"));
      assert.ok(html.includes("5 actions"));
      assert.ok(html.includes("Expired"));
      assert.ok(!html.includes(">Error<"));
      assert.ok(html.includes("example.org"));
    });
  });

  describe("1-4. Live Headless Chromium Behavioral Acceptance Suite", () => {
    it(
      "passes zero-card weather+ad-iframe ask, passive vs visible reCAPTCHA, 5-action coalescing (reject & approve), GET search Enter, purchase single-gate, and persisted Allow Domain",
      {
        skip: !HAS_PLAYWRIGHT_CHROMIUM
          ? "Playwright Chromium binary not installed on this runner"
          : false,
      },
      async () => {
        const hits = {
          adFrame: 0,
          blockedSsrfProbe: 0,
          secondaryStories: [] as string[],
          purchases: [] as string[],
          searchQueries: [] as string[],
        };

        // Server B: third-party ad/secondary domain accessed via "localhost" (distinct host from "127.0.0.1")
        const secondaryServer = http.createServer((req, res) => {
          const reqUrl = new URL(req.url || "/", "http://localhost");
          if (reqUrl.pathname === "/ad-frame") {
            hits.adFrame += 1;
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<!doctype html><html><body><div>Third-party Ad Widget</div></body></html>");
            return;
          }
          if (reqUrl.pathname.startsWith("/story-")) {
            hits.secondaryStories.push(reqUrl.pathname);
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(
              `<!doctype html><html><head><title>Story ${reqUrl.pathname}</title></head><body><h1>Reached ${reqUrl.pathname}</h1></body></html>`
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html><body>OK</body></html>");
        });
        await new Promise<void>((resolve, reject) => {
          secondaryServer.listen(0, "127.0.0.1", () => resolve());
          secondaryServer.on("error", reject);
        });
        const secondaryPort = (secondaryServer.address() as AddressInfo).port;
        cleanupFns.push(() => new Promise<void>((r) => secondaryServer.close(() => r())));

        // Server C: loopback port intentionally NOT in allowLoopbackPorts (must be SSRF-blocked!)
        const blockedServer = http.createServer((_req, res) => {
          hits.blockedSsrfProbe += 1;
          res.writeHead(200, { "Content-Type": "text/html" });
          res.end("SHOULD_NEVER_BE_REACHED");
        });
        await new Promise<void>((resolve, reject) => {
          blockedServer.listen(0, "127.0.0.1", () => resolve());
          blockedServer.on("error", reject);
        });
        const blockedPort = (blockedServer.address() as AddressInfo).port;
        cleanupFns.push(() => new Promise<void>((r) => blockedServer.close(() => r())));

        // Server A: primary fixture server on 127.0.0.1
        const primaryServer = http.createServer((req, res) => {
          const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
          if (reqUrl.pathname === "/weather") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<!doctype html>
<html lang="en">
<head><title>Local Weather Forecast</title></head>
<body>
  <h1>Mobile, AL Weather</h1>
  <p>Current conditions: 68F Clear, Wind 5 mph NW</p>
  <iframe src="http://localhost:${secondaryPort}/ad-frame" width="300" height="250"></iframe>
  <iframe src="http://127.0.0.1:${blockedPort}/ssrf-probe" width="1" height="1"></iframe>
</body>
</html>`);
            return;
          }

          if (reqUrl.pathname === "/weather-recaptcha-passive") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<!doctype html>
<html lang="en">
<head>
  <title>Weather with Passive reCAPTCHA</title>
  <script src="https://www.google.com/recaptcha/api.js?render=explicit"></script>
  <script src="https://www.recaptcha.net/recaptcha/api.js"></script>
</head>
<body>
  <h1>7-Day Forecast</h1>
  <p>Today: 72F Sunny, Tomorrow: 70F Partly Cloudy. Full forecast loaded cleanly.</p>
  <div class="g-recaptcha" data-size="invisible" data-sitekey="passive-key"></div>
</body>
</html>`);
            return;
          }

          if (reqUrl.pathname === "/captcha-visible") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<!doctype html>
<html lang="en">
<head><title>Security Check</title></head>
<body>
  <h1>Please complete the challenge</h1>
  <div class="g-recaptcha" data-sitekey="visible-key" style="width:304px;height:78px;display:block;border:1px solid #ccc;">I am not a robot</div>
</body>
</html>`);
            return;
          }

          if (reqUrl.pathname === "/search-get") {
            const q = reqUrl.searchParams.get("q") || "";
            if (q) hits.searchQueries.push(q);
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<!doctype html>
<html lang="en">
<head><title>GET Search Fixture</title></head>
<body>
  <h1>Catalog Search</h1>
  <form method="GET" role="search" action="/search-get">
    <label for="q">Search Products</label>
    <input id="q" name="q" type="search" value="${q.replace(/[<>&"]/g, "")}" />
    <button type="submit">Search</button>
  </form>
  <div id="search-out">${q ? `SEARCH_RESULT:${q.replace(/[<>&]/g, "")}` : "EMPTY"}</div>
</body>
</html>`);
            return;
          }

          if (reqUrl.pathname === "/checkout") {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end(`<!doctype html>
<html lang="en">
<head><title>Purchase Checkout</title></head>
<body>
  <h1>Confirm Purchase</h1>
  <form method="POST" action="/purchase">
    <label for="note">Delivery Note</label>
    <input id="note" name="note" type="text" />
    <button type="submit">Buy Now</button>
  </form>
</body>
</html>`);
            return;
          }

          if (req.method === "POST" && reqUrl.pathname === "/purchase") {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
              const body = Buffer.concat(chunks).toString("utf8");
              hits.purchases.push(body);
              res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
              res.end("<!doctype html><html><body><h1>PURCHASE_DONE_OK</h1></body></html>");
            });
            return;
          }

          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html><body>OK</body></html>");
        });
        await new Promise<void>((resolve, reject) => {
          primaryServer.listen(0, "127.0.0.1", () => resolve());
          primaryServer.on("error", reject);
        });
        const primaryPort = (primaryServer.address() as AddressInfo).port;
        const primaryBase = `http://127.0.0.1:${primaryPort}`;
        const secondaryBase = `http://localhost:${secondaryPort}`;
        cleanupFns.push(() => new Promise<void>((r) => primaryServer.close(() => r())));

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-calm-test-"));
        const jobsDir = path.join(tmpDir, "jobs");
        const threadsDir = path.join(tmpDir, "threads");
        const auditLogPath = path.join(tmpDir, "browser-ops.jsonl");
        const settingsPath = path.join(tmpDir, "host-settings.json");
        fs.mkdirSync(jobsDir, { recursive: true });
        fs.mkdirSync(threadsDir, { recursive: true });

        const prevSettingsPath = process.env.HOST_SETTINGS_PATH;
        const prevThreadsDir = process.env.THREADS_DIR;
        const prevAllowLoopbackPorts = process.env.HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS;
        process.env.HOST_SETTINGS_PATH = settingsPath;
        process.env.THREADS_DIR = threadsDir;
        // Fixture ports are server/owner config (HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS),
        // the same channel BrowserManager and roundLoop read for pre-approved local targets.
        process.env.HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS = `${primaryPort},${secondaryPort}`;
        resetHostSettingsCache();
        setHostSettings({
          hostAccessEnabled: true,
          browserEnabled: true,
          browserHeadedDefault: false,
          browserProfileMode: "ephemeral",
        });

        const hostServer = createHostServer({
          port: 0,
          sharedSecret: TEST_SECRET,
          jobsDir,
          browserAllowLoopbackPorts: [primaryPort, secondaryPort],
          browserAuditLogPath: auditLogPath,
        });
        await hostServer.start();
        const bridgePort = (hostServer.server.address() as AddressInfo).port;
        const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

        const prevRunnerUrl = process.env.HOST_RUNNER_URL;
        const prevRunnerSecret = process.env.HOST_RUNNER_SHARED_SECRET;
        const prevMcpUrl = process.env.MCP_RUNNER_URL;
        const prevBrowserMcpUrl = process.env.BROWSER_MCP_URL;
        process.env.HOST_RUNNER_URL = bridgeUrl;
        process.env.HOST_RUNNER_SHARED_SECRET = TEST_SECRET;
        process.env.MCP_RUNNER_URL = "http://127.0.0.1:1";
        process.env.BROWSER_MCP_URL = "http://127.0.0.1:1";

        cleanupFns.push(async () => {
          await hostServer.stop();
          if (prevRunnerUrl === undefined) delete process.env.HOST_RUNNER_URL;
          else process.env.HOST_RUNNER_URL = prevRunnerUrl;
          if (prevRunnerSecret === undefined) delete process.env.HOST_RUNNER_SHARED_SECRET;
          else process.env.HOST_RUNNER_SHARED_SECRET = prevRunnerSecret;
          if (prevMcpUrl === undefined) delete process.env.MCP_RUNNER_URL;
          else process.env.MCP_RUNNER_URL = prevMcpUrl;
          if (prevBrowserMcpUrl === undefined) delete process.env.BROWSER_MCP_URL;
          else process.env.BROWSER_MCP_URL = prevBrowserMcpUrl;
          if (prevSettingsPath === undefined) delete process.env.HOST_SETTINGS_PATH;
          else process.env.HOST_SETTINGS_PATH = prevSettingsPath;
          if (prevThreadsDir === undefined) delete process.env.THREADS_DIR;
          else process.env.THREADS_DIR = prevThreadsDir;
          if (prevAllowLoopbackPorts === undefined)
            delete process.env.HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS;
          else process.env.HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS = prevAllowLoopbackPorts;
          resetHostSettingsCache();
          fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        const threadStore = new ThreadStore(threadsDir);

        const makeChatRunner = async (opts: {
          threadId: string;
          userPrompt: string;
          approvalContinuationId?: string;
          streamLlmChat: (
            url: string,
            payload: LLMChatRequest,
            signal?: AbortSignal
          ) => AsyncGenerator<LLMStreamChunk>;
        }) => {
          const sseEvents: Array<Record<string, unknown>> = [];
          const sseWriter: SseEventWriter = {
            sendEvent: async (payload: unknown) => {
              sseEvents.push(payload as Record<string, unknown>);
            },
            stopHeartbeat: () => {},
            cleanupClientSignal: () => {},
            startReadableDrain: () => {},
            isClientDisconnected: () => false,
            closeWriterWithTimeout: async () => {},
            closeWriterPreStart: () => {},
          };
          const turnState: RunChatTurnState = {
            activeModel: "test-model",
            accumulatedStreamedTokens: "",
            assistantPersisted: false,
            lastFinishReason: undefined,
            turnOutputTokens: undefined,
            turnCreatedFiles: [],
            turnPreImages: new Map(),
            turnHostDiffs: [],
            traces: [],
            turnMicroElisions: [],
            turnReadDedups: [],
            accumulatedThoughts: [],
          };
          const deps: RunChatTurnDeps = {
            messages: [{ role: "user", content: opts.userPrompt }],
            userPrompt: opts.userPrompt,
            priorUserPrompt: "",
            approvalContinuationId: opts.approvalContinuationId,
            assistantMessageId: `asst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            clientSessionId: "client-calm",
            systemPrompt: "You are a helpful assistant.",
            effortDirective: "",
            imagePayloads: [],
            docContexts: [],
            mode: "auto",
            requestedModel: "test-model",
            requestedReasoning: "medium",
            initialEffectiveReasoningEffort: "medium",
            invalidRequestedModel: null,
            triageComplexityResult: "DEEP_SYNTHESIS",
            reqSignal: new AbortController().signal,
            getLlmBaseUrl: () => "http://127.0.0.1:11434",
            resolveJobRepoRoot: () => tmpDir,
            streamLlmChat: opts.streamLlmChat,
            advertisedTools: new Set(),
            activeThreadId: opts.threadId,
            threadsDir,
            threadStore,
            initialThreadData: await threadStore.getThread(opts.threadId),
            initialThreadHostAccess: true,
            streamSnapshot: new ThrottledStreamSnapshot(threadStore, opts.threadId, "asst-snap"),
            sseWriter,
            turnAbortController: new AbortController(),
            persistAssistantOnAbort: () => {},
            onRunTurnStarted: () => {},
            onRunTurnFinally: () => {},
            isExplicitStopped: () => false,
            turnState,
            roundBackstop: 20,
            hardRoundCap: 20,
            repeatThreshold: 3,
            resolveContextBudget: async () => ({
              budgetTokens: 100_000,
              contextWindowTokens: 131_072,
              compactionTriggerTokens: 85_000,
              hybridEscalationTokens: 70_000,
              outputReserveTokens: 16_384,
              source: "fallback",
            }),
            activeSessions: [],
            toolClientMap: new Map(),
            tracer: new TelemetryTracer(opts.threadId),
            rootSpan: null,
          };
          await runChatTurn(
            deps,
            { id: `job-${Date.now()}`, threadId: opts.threadId } as unknown as QueuedJob,
            null
          );
          return { sseEvents, turnState };
        };

        // =====================================================================
        // ACCEPTANCE 1: Weather ask end-to-end with ZERO approval cards,
        // including third-party ad iframe & silently-blocked SSRF iframe
        // =====================================================================
        const weatherThread = threadStore.createThread({
          title: "Weather Zero-Card Ask",
          model: "test-model",
          hostAccess: true,
        });
        cleanupFns.push(() => clearThreadBrowserDomains(weatherThread.id));

        let weatherStep = 0;
        const weatherTurn = await makeChatRunner({
          threadId: weatherThread.id,
          userPrompt: "Browse for the local weather",
          streamLlmChat: async function* (): AsyncGenerator<LLMStreamChunk> {
            weatherStep += 1;
            if (weatherStep === 1) {
              yield {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "w_nav_1",
                      type: "function",
                      function: {
                        name: "browser_navigate",
                        arguments: JSON.stringify({ url: `${primaryBase}/weather` }),
                      },
                    },
                  ],
                },
                done: true,
                finish_reason: "tool_calls",
              };
              return;
            }
            yield {
              message: {
                role: "assistant",
                content: "Local weather in Mobile, AL is 68F and Clear.",
              },
              done: true,
              finish_reason: "stop",
            };
          },
        });

        if (process.env.CALM_DEBUG_APPROVALS === "1") {
          console.log(
            "[DBG] approval_required events: " +
              JSON.stringify(
                weatherTurn.sseEvents.filter((e) => e.type === "approval_required"),
                null,
                1
              )
          );
        }
        assert.equal(
          weatherTurn.sseEvents.filter((e) => e.type === "approval_required").length,
          0,
          "Weather ask with ad-iframe page must produce ZERO approval cards"
        );
        const weatherNavTrace = weatherTurn.turnState.traces.find(
          (t) => t.tool === "browser_navigate"
        );
        assert.equal((weatherNavTrace?.result as Record<string, unknown>)?.success, true);
        assert.match(String((weatherNavTrace?.result as Record<string, unknown>)?.snapshot), /68F/);
        assert.equal(
          hits.blockedSsrfProbe,
          0,
          "Blocked SSRF iframe must still be silently aborted without reaching blocked port"
        );
        assert.ok(
          threadStore.getBrowserAllowedDomains(weatherThread.id).includes("127.0.0.1"),
          "Clean-turn navigated domain must persist on thread record"
        );

        // =====================================================================
        // ACCEPTANCE 2: Passive/invisible reCAPTCHA reads fine; visible challenge hands off
        // =====================================================================
        const recaptchaOwner = "calm-recaptcha-owner";
        const passiveNav = await bridgeExecute(bridgeUrl, {
          tool: "browser_navigate",
          args: { url: `${primaryBase}/weather-recaptcha-passive` },
          ownerKey: recaptchaOwner,
        });
        assert.equal(passiveNav.status, 200);
        assert.equal(
          passiveNav.body.success,
          true,
          "Page with passive/invisible reCAPTCHA script must read cleanly"
        );
        assert.notEqual(passiveNav.body.code, "CAPTCHA_DETECTED");
        assert.match(String(passiveNav.body.snapshot), /72F Sunny/);

        const visibleChallengeNav = await bridgeExecute(bridgeUrl, {
          tool: "browser_navigate",
          args: { url: `${primaryBase}/captcha-visible` },
          ownerKey: recaptchaOwner,
        });
        assert.equal(visibleChallengeNav.status, 200);
        assert.equal(visibleChallengeNav.body.success, false);
        assert.equal(
          visibleChallengeNav.body.code,
          "CAPTCHA_DETECTED",
          "Visible interactive reCAPTCHA widget must still hand off"
        );
        assert.equal(visibleChallengeNav.body.handoffRequired, true);

        // =====================================================================
        // ACCEPTANCE 3: Five simultaneous gated actions coalesce to ONE card;
        // reject stops cleanly; approve resumes all & persists Allow Domain
        // =====================================================================
        const coalesceThread = threadStore.createThread({
          title: "Coalesce Five Simultaneous Actions",
          model: "test-model",
          hostAccess: true,
        });
        cleanupFns.push(() => clearThreadBrowserDomains(coalesceThread.id));

        let rejectLlmCalls = 0;
        const fiveRejectTurn = await makeChatRunner({
          threadId: coalesceThread.id,
          userPrompt: `Open ${primaryBase}/weather and check stories`,
          streamLlmChat: async function* (): AsyncGenerator<LLMStreamChunk> {
            rejectLlmCalls += 1;
            if (rejectLlmCalls === 1) {
              // First read a page on primaryBase so turn becomes webContentTainted
              yield {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "c_init_nav",
                      type: "function",
                      function: {
                        name: "browser_navigate",
                        arguments: JSON.stringify({ url: `${primaryBase}/weather` }),
                      },
                    },
                  ],
                },
                done: true,
                finish_reason: "tool_calls",
              };
              return;
            }
            if (rejectLlmCalls === 2) {
              // Emit 5 simultaneous gated cross-domain navigations to secondaryBase (localhost)
              yield {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [1, 2, 3, 4, 5].map((n) => ({
                    id: `c_rej_${n}`,
                    type: "function",
                    function: {
                      name: "browser_navigate",
                      arguments: JSON.stringify({ url: `${secondaryBase}/story-${n}` }),
                    },
                  })),
                },
                done: true,
                finish_reason: "tool_calls",
              };
              return;
            }
            // Round 3 MUST NOT run — pausedForApproval must halt the loop cleanly!
            yield {
              message: { role: "assistant", content: "SHOULD_NOT_RUN_ROUND_3" },
              done: true,
              finish_reason: "stop",
            };
          },
        });

        assert.equal(
          rejectLlmCalls,
          2,
          "Tool loop must pause immediately on pending approval without extra rounds or repetition-guard trips"
        );
        const rejApprovalEvents = fiveRejectTurn.sseEvents.filter(
          (e) => e.type === "approval_required"
        );
        assert.equal(
          rejApprovalEvents.length,
          1,
          "Five simultaneous gated actions on same domain must coalesce to ONE card"
        );
        const rejCard = rejApprovalEvents[0].approval as {
          id: string;
          coalescedCount?: number;
          targetDomain?: string;
        };
        assert.equal(rejCard.coalescedCount, 5);
        assert.equal(rejCard.targetDomain, "localhost");
        assert.equal(getPendingApprovals(coalesceThread.id).length, 1);

        // Reject stops all 5 cleanly with zero executions
        const rejectRes = await postHostApproval(
          new Request("http://localhost/api/host/approvals", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ approvalId: rejCard.id, action: "rejected" }),
          })
        );
        assert.equal(rejectRes.status, 200);
        const rejectJson = (await rejectRes.json()) as { status: string; coalescedCount?: number };
        assert.equal(rejectJson.status, "rejected");
        assert.equal(rejectJson.coalescedCount, 5);
        assert.equal(hits.secondaryStories.length, 0, "Reject must execute ZERO of the 5 actions");
        assert.equal(getPendingApprovals(coalesceThread.id).length, 0);

        // Now repeat 5 simultaneous gated actions and APPROVE with Allow Domain for Session -> resumes all 5!
        let approveLlmCalls = 0;
        const fiveApproveTurn = await makeChatRunner({
          threadId: coalesceThread.id,
          userPrompt: `Read ${primaryBase}/weather and fetch 5 stories`,
          streamLlmChat: async function* (): AsyncGenerator<LLMStreamChunk> {
            approveLlmCalls += 1;
            if (approveLlmCalls === 1) {
              yield {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "c_app_init",
                      type: "function",
                      function: {
                        name: "browser_navigate",
                        arguments: JSON.stringify({ url: `${primaryBase}/weather` }),
                      },
                    },
                  ],
                },
                done: true,
                finish_reason: "tool_calls",
              };
              return;
            }
            yield {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [1, 2, 3, 4, 5].map((n) => ({
                  id: `c_app_${n}`,
                  type: "function",
                  function: {
                    name: "browser_navigate",
                    arguments: JSON.stringify({ url: `${secondaryBase}/story-${n}` }),
                  },
                })),
              },
              done: true,
              finish_reason: "tool_calls",
            };
          },
        });

        const appApprovalEvents = fiveApproveTurn.sseEvents.filter(
          (e) => e.type === "approval_required"
        );
        assert.equal(appApprovalEvents.length, 1);
        const appCard = appApprovalEvents[0].approval as { id: string; coalescedCount?: number };
        assert.equal(appCard.coalescedCount, 5);

        const approveRes = await postHostApproval(
          new Request("http://localhost/api/host/approvals", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              approvalId: appCard.id,
              action: "approved",
              allowDomainForSession: true,
            }),
          })
        );
        assert.equal(approveRes.status, 200);
        const approveJson = (await approveRes.json()) as {
          status: string;
          coalescedCount?: number;
          coalescedResults?: Array<{ status: string }>;
        };
        assert.equal(approveJson.status, "executed");
        assert.equal(approveJson.coalescedCount, 5);
        assert.equal(approveJson.coalescedResults?.length, 4);
        assert.ok(approveJson.coalescedResults?.every((r) => r.status === "executed"));
        assert.deepEqual(hits.secondaryStories, [
          "/story-1",
          "/story-2",
          "/story-3",
          "/story-4",
          "/story-5",
        ]);

        // Verify Allow Domain persisted on ThreadStore AND survives clearing in-memory cache
        assert.ok(threadStore.getBrowserAllowedDomains(coalesceThread.id).includes("localhost"));
        clearThreadBrowserDomains(coalesceThread.id);
        assert.equal(getThreadBrowserDomains(coalesceThread.id).length, 0);

        let persistedStep = 0;
        const persistedTurn = await makeChatRunner({
          threadId: coalesceThread.id,
          userPrompt: `Read ${primaryBase}/weather then open ${secondaryBase}/story-1`,
          streamLlmChat: async function* (): AsyncGenerator<LLMStreamChunk> {
            persistedStep += 1;
            if (persistedStep === 1) {
              yield {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "p_nav_1",
                      type: "function",
                      function: {
                        name: "browser_navigate",
                        arguments: JSON.stringify({ url: `${primaryBase}/weather` }),
                      },
                    },
                  ],
                },
                done: true,
                finish_reason: "tool_calls",
              };
              return;
            }
            if (persistedStep === 2) {
              yield {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "p_nav_2",
                      type: "function",
                      function: {
                        name: "browser_navigate",
                        arguments: JSON.stringify({ url: `${secondaryBase}/story-1` }),
                      },
                    },
                  ],
                },
                done: true,
                finish_reason: "tool_calls",
              };
              return;
            }
            yield {
              message: {
                role: "assistant",
                content: "Opened remembered domain with zero prompts.",
              },
              done: true,
              finish_reason: "stop",
            };
          },
        });
        assert.equal(
          persistedTurn.sseEvents.filter((e) => e.type === "approval_required").length,
          0,
          "Allow Domain must stick across in-memory reset via persisted ThreadStore allowlist"
        );

        // Verify bridge audited Allow Domain approval with gated=true, decision="approved", and verified nonce
        const auditEntries = fs
          .readFileSync(auditLogPath, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        assert.ok(
          auditEntries.some(
            (e) =>
              e.tool === "browser_navigate" &&
              e.gated === true &&
              e.decision === "approved" &&
              typeof e.approvalNonce === "string" &&
              e.approvalNonce.length > 0
          ),
          "Allow Domain approval must verify token and audit gated=true, decision=approved on host-bridge"
        );

        // =====================================================================
        // ACCEPTANCE 4: GET search Enter auto-allows; Purchase fixture gates ONCE;
        // lazy taint does not falsely taint passive browser_session(status)
        // =====================================================================
        const searchOwner = "calm-search-owner";
        const searchNav = await bridgeExecute(bridgeUrl, {
          tool: "browser_navigate",
          args: { url: `${primaryBase}/search-get` },
          ownerKey: searchOwner,
        });
        assert.equal(searchNav.body.success, true);
        const searchRef = findRefInSnapshot(
          String(searchNav.body.snapshot),
          /searchbox "Search Products"/
        );
        const typeRes = await bridgeExecute(bridgeUrl, {
          tool: "browser_act",
          args: {
            snapshotId: searchNav.body.snapshotId,
            action: "type",
            ref: searchRef,
            text: "headphones",
          },
          ownerKey: searchOwner,
        });
        assert.equal(typeRes.body.success, true);
        const enterRes = await bridgeExecute(bridgeUrl, {
          tool: "browser_act",
          args: {
            snapshotId: typeRes.body.snapshotId,
            action: "press",
            ref: searchRef,
            key: "Enter",
          },
          ownerKey: searchOwner,
        });
        assert.equal(
          enterRes.status,
          200,
          "Pressing Enter in a read-only GET search form must auto-allow without 403 gate"
        );
        assert.equal(enterRes.body.success, true);
        assert.match(String(enterRes.body.snapshot), /SEARCH_RESULT:headphones/);

        // Purchase fixture gates exactly once
        const buyThread = threadStore.createThread({
          title: "Purchase Single Gate",
          model: "test-model",
          hostAccess: true,
        });
        cleanupFns.push(() => clearThreadBrowserDomains(buyThread.id));

        let buyStep = 0;
        let buySnapId = "";
        let buySnap = "";
        let buyBtnRef = "";
        const buyTurn = await makeChatRunner({
          threadId: buyThread.id,
          userPrompt: "Go buy the item at checkout",
          streamLlmChat: async function* (_u, payload): AsyncGenerator<LLMStreamChunk> {
            buyStep += 1;
            const lastTool = [...payload.messages].reverse().find((m) => m.role === "tool");
            if (lastTool && typeof lastTool.content === "string") {
              try {
                const parsed = JSON.parse(lastTool.content) as Record<string, unknown>;
                if (typeof parsed.snapshotId === "string") buySnapId = parsed.snapshotId;
                if (typeof parsed.snapshot === "string") buySnap = parsed.snapshot;
              } catch {}
            }
            if (buyStep === 1) {
              yield {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "b_nav",
                      type: "function",
                      function: {
                        name: "browser_navigate",
                        arguments: JSON.stringify({ url: `${primaryBase}/checkout` }),
                      },
                    },
                  ],
                },
                done: true,
                finish_reason: "tool_calls",
              };
              return;
            }
            if (buyStep === 2) {
              const noteRef = findRefInSnapshot(buySnap, /textbox "Delivery Note"/);
              yield {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "b_type",
                      type: "function",
                      function: {
                        name: "browser_act",
                        arguments: JSON.stringify({
                          snapshotId: buySnapId,
                          action: "type",
                          ref: noteRef,
                          text: "Leave at porch",
                        }),
                      },
                    },
                  ],
                },
                done: true,
                finish_reason: "tool_calls",
              };
              return;
            }
            buyBtnRef = findRefInSnapshot(buySnap, /button "Buy Now"/);
            yield {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "b_buy",
                    type: "function",
                    function: {
                      name: "browser_act",
                      arguments: JSON.stringify({
                        snapshotId: buySnapId,
                        action: "click",
                        ref: buyBtnRef,
                      }),
                    },
                  },
                ],
              },
              done: true,
              finish_reason: "tool_calls",
            };
          },
        });

        const buyApprovals = buyTurn.sseEvents.filter((e) => e.type === "approval_required");
        assert.equal(buyApprovals.length, 1, "Purchase fixture must gate exactly once");
        assert.equal(hits.purchases.length, 0, "Purchase must NOT execute before approval");
        const buyCard = buyApprovals[0].approval as { id: string; category?: string };
        assert.equal(buyCard.category, "form_submit");

        // Dual-layer check: unapproved bridge call still returns 403
        const directBuy = await bridgeExecute(bridgeUrl, {
          tool: "browser_act",
          args: { snapshotId: buySnapId, action: "click", ref: buyBtnRef },
          ownerKey: buyThread.id,
        });
        assert.equal(directBuy.status, 403);
        assert.equal(hits.purchases.length, 0);

        const buyApproveRes = await postHostApproval(
          new Request("http://localhost/api/host/approvals", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ approvalId: buyCard.id, action: "approved" }),
          })
        );
        assert.equal(buyApproveRes.status, 200);
        assert.equal(hits.purchases.length, 1, "Approved purchase must execute exactly once");

        // Lazy taint check: browser_session(status) alone must NOT taint host_run_powershell
        const lazyThread = threadStore.createThread({
          title: "Lazy Taint Check",
          model: "test-model",
          hostAccess: true,
        });
        let lazyStep = 0;
        const lazyTurn = await makeChatRunner({
          threadId: lazyThread.id,
          userPrompt: "Check browser status then print date",
          streamLlmChat: async function* (): AsyncGenerator<LLMStreamChunk> {
            lazyStep += 1;
            if (lazyStep === 1) {
              yield {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "lz_status",
                      type: "function",
                      function: {
                        name: "browser_session",
                        arguments: JSON.stringify({ op: "status" }),
                      },
                    },
                  ],
                },
                done: true,
                finish_reason: "tool_calls",
              };
              return;
            }
            if (lazyStep === 2) {
              yield {
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "lz_ps",
                      type: "function",
                      function: {
                        name: "host_run_powershell",
                        arguments: JSON.stringify({ command: "Write-Output LAZY_TAINT_OK" }),
                      },
                    },
                  ],
                },
                done: true,
                finish_reason: "tool_calls",
              };
              return;
            }
            yield {
              message: { role: "assistant", content: "Done." },
              done: true,
              finish_reason: "stop",
            };
          },
        });
        assert.equal(
          lazyTurn.sseEvents.filter((e) => e.type === "approval_required").length,
          0,
          "Passive browser_session(status) must not taint clean-turn host_run_powershell"
        );
      }
    );
  });
});
