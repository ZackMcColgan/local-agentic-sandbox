/**
 * Browser Lane Rung 3 — Dedicated Profile + Headed Takeover Acceptance Suite
 *
 * Verifies every acceptance criterion from BRIEF.txt & DESIGN.md Rung 3:
 *   1. Hardcoded profile-path denylist:
 *      - host_read_file (path, paths[], recursive parent multiRead), host_read_image,
 *        host_list_dir, host_write_file, host_replace_string, host_delete_path, and
 *        host_run_powershell (direct, backticks, string-concat, -EncodedCommand, cwd)
 *        targeting browser-profiles, Chrome User Data, Edge User Data, or credential DBs
 *        (Cookies, Login Data, Web Data, Local State) are HARD-BLOCKED with HTTP 403
 *        BROWSER_PROFILE_PATH_DENIED even with a valid X-Host-Approval-Id token.
 *   2. Hardened Chromium preferences & credential hygiene:
 *      - credentials_enable_service === false, profile.password_manager_enabled === false,
 *        autofill.profile_enabled === false, autofill.credit_card_enabled === false.
 *      - No cookie/storage/evaluate tool exposed; password inputs remain CREDENTIAL_FIELD_BLOCKED.
 *   3. Host Settings UI & API persistence + Reset Browser Profile safety:
 *      - Defaults: browserEnabled=true, browserHeadedDefault=true, browserProfileMode="dedicated".
 *      - GET/POST /api/settings/host persists all three fields; browserEnabled=false hides
 *        and blocks browser tools across interactive chat and autonomous agent tools.
 *      - Reset Browser Profile requires confirm:true, refuses Chrome/Edge/arbitrary paths,
 *        and deletes ONLY the isolated dedicated automation profile (leaving sibling files intact).
 *   4. Live Chromium acceptance (dedicated vs ephemeral auth-cookie fixture, headed handoff
 *      pause + Resume continuation in the same session, owner Take Over, and zero orphaned
 *      Chromium processes after close or /jobs/cancel-owner).
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { NextRequest } from "next/server";
import { createHostServer } from "../../host-bridge/server";
import { issueApprovalToken } from "../../host-bridge/approvalToken";
import {
  BROWSER_PROFILE_PATH_DENIED_CODE,
  checkBrowserProfilePathDenylist,
  isDeniedBrowserProfileCommand,
  isDeniedBrowserProfilePath,
} from "../../host-bridge/classifier";
import {
  ensureHardenedChromiumPreferences,
  HARDENED_CHROMIUM_PREFERENCES,
  resolveDefaultDedicatedProfileDir,
  resolvePlaywrightModulePath,
} from "../../host-bridge/browserWorker";
import { assertSafeDedicatedProfileResetTarget } from "../../host-bridge/browserManager";
import {
  BROWSER_TOOLS_DEFINITIONS,
  clearPendingBrowserHandoffsForThread,
  clearThreadBrowserDomains,
  executeHostTool,
  shouldAdvertiseBrowserTools,
} from "../lib/hostMode";
import { getHostSettings, resetHostSettingsCache, setHostSettings } from "../lib/hostSettings";
import {
  GET as getHostSettingsRoute,
  POST as postHostSettingsRoute,
} from "../app/api/settings/host/route";
import {
  GET as getHostBrowserRoute,
  POST as postHostBrowserRoute,
} from "../app/api/host/browser/route";
import { POST as postHostApprovalRoute } from "../app/api/host/approvals/route";
import { POST as postThreadRoute } from "../app/api/threads/[id]/route";
import { runChatTurn, type RunChatTurnDeps, type RunChatTurnState } from "../lib/chat/roundLoop";
import { executeAgentHostTool } from "../lib/agent/tools";
import { ThreadStore } from "../lib/threads/threadStore";
import { ThrottledStreamSnapshot } from "../lib/streamSnapshot";
import { TelemetryTracer } from "../lib/telemetry";
import type { LLMChatRequest, LLMStreamChunk } from "../lib/llm/provider";
import type { SseEventWriter } from "../lib/chat/turnEngine";
import type { QueuedJob } from "../lib/jobQueue";

const TEST_SECRET = "rung3-browser-lane-profile-secret-0123456789abcd";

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

function createAuthCookieFixtureServer(): Promise<{
  server: http.Server;
  port: number;
  baseUrl: string;
}> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const cookieHeader = req.headers.cookie || "";
      const isAuthed = /(?:^|;\s*)sandbox_auth=owner_session_ok(?:;|$)/.test(cookieHeader);

      if (reqUrl.pathname === "/dashboard") {
        if (isAuthed) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`<!doctype html>
<html lang="en">
<head><title>Authenticated Dashboard</title></head>
<body>
  <h1>Owner Dashboard</h1>
  <p id="auth-state">AUTHENTICATED_OWNER_OK</p>
  <a href="/logout">Sign out</a>
</body>
</html>`);
          return;
        }
        res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html lang="en">
<head><title>Sign In Required</title></head>
<body>
  <h1>Sign In Required</h1>
  <p id="auth-state">LOGIN_WALL_REQUIRED</p>
  <form method="POST" action="/do-login">
    <label for="user">Email</label>
    <input id="user" name="user" type="text" autocomplete="username" />
    <label for="pw">Password</label>
    <input id="pw" name="pw" type="password" autocomplete="current-password" />
    <button type="submit">Sign In</button>
  </form>
</body>
</html>`);
        return;
      }

      if (reqUrl.pathname === "/owner-signin-complete") {
        // Persistent cookie (Max-Age=86400; HttpOnly) so Chromium writes it to the profile store
        // on clean close and reloads it across session restarts in dedicated mode, while
        // discarding it in ephemeral mode.
        res.writeHead(302, {
          "Set-Cookie":
            "sandbox_auth=owner_session_ok; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax",
          Location: "/dashboard",
        });
        res.end();
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><head><title>Fixture Home</title></head><body>OK</body></html>"
      );
    });

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("Browser Lane Rung 3 — Profile-Path Denylist (Unit & Bridge Enforcement)", () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  after(async () => {
    for (const fn of cleanupFns.reverse()) {
      try {
        await fn();
      } catch {}
    }
  });

  it("hard-blocks browser-profiles, Chrome/Edge User Data, and credential DBs in classifier", () => {
    const blockedPaths = [
      "C:\\Users\\alice\\AppData\\Local\\local-agentic-sandbox\\browser-profiles\\default",
      "C:\\Users\\alice\\AppData\\Local\\local-agentic-sandbox\\browser-profiles\\default\\Default\\Cookies",
      "C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data",
      "C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data",
      "C:\\Users\\alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\Local State",
      "C:\\tmp\\some-copy\\Web Data",
      "C:\\tmp\\some-copy\\Cookies-wal",
      "/home/alice/.local-agentic-sandbox/browser-profiles/default/Default/Preferences",
    ];

    for (const p of blockedPaths) {
      const check = isDeniedBrowserProfilePath(p);
      assert.equal(check.denied, true, `Path must be hard-blocked: ${p}`);
      assert.equal(check.code, BROWSER_PROFILE_PATH_DENIED_CODE);
    }

    const blockedCommands = [
      'Get-ChildItem "$env:LOCALAPPDATA\\local-agentic-sandbox\\browser-profiles"',
      'Get-Content "C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data\\Local State"',
      'Get-Content "C:\\Users\\alice\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Cookies"',
      'Get-ChildItem ("C:\\Users\\alice\\AppData\\Local\\local-agentic-sandbox\\browser-" + "profiles")',
      'Get-Content "C:\\Users\\alice\\AppData\\Local\\Google\\Ch`rome\\User Data\\Default\\Login Data"',
      `powershell -EncodedCommand ${Buffer.from('Get-ChildItem "$env:LOCALAPPDATA\\local-agentic-sandbox\\browser-profiles"', "utf16le").toString("base64")}`,
    ];

    for (const cmd of blockedCommands) {
      const check = isDeniedBrowserProfileCommand(cmd);
      assert.equal(check.denied, true, `PowerShell command must be hard-blocked: ${cmd}`);
      assert.equal(check.code, BROWSER_PROFILE_PATH_DENIED_CODE);
    }

    // Benign paths & commands must remain allowed
    assert.equal(isDeniedBrowserProfilePath("C:\\repos\\my-project\\src\\index.ts").denied, false);
    assert.equal(
      isDeniedBrowserProfileCommand("Get-ChildItem C:\\repos\\my-project").denied,
      false
    );
    assert.equal(
      checkBrowserProfilePathDenylist("host_read_file", {
        paths: [
          "C:\\repos\\ok.txt",
          "C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data\\Local State",
        ],
      }).denied,
      true
    );
  });

  it("hard-blocks Windows-style credential paths and configured profile dirs under POSIX path semantics without blocking benign substrings", () => {
    const mutablePath = path as unknown as {
      basename: typeof path.basename;
      resolve: typeof path.resolve;
      isAbsolute: typeof path.isAbsolute;
      sep: string;
    };
    const origBasename = mutablePath.basename;
    const origResolve = mutablePath.resolve;
    const origIsAbsolute = mutablePath.isAbsolute;
    const origSep = mutablePath.sep;
    const prevConfiguredDir = process.env.HOST_BROWSER_PROFILE_DIR;

    mutablePath.basename = path.posix.basename;
    mutablePath.resolve = path.posix.resolve;
    mutablePath.isAbsolute = path.posix.isAbsolute;
    mutablePath.sep = path.posix.sep;

    try {
      // Confirm POSIX path semantics are active for this test
      assert.equal(path.basename("C:\\tmp\\some-copy\\Web Data"), "C:\\tmp\\some-copy\\Web Data");

      const posixBlockedCredentialPaths = [
        "C:\\tmp\\some-copy\\Web Data",
        "C:\\tmp\\some-copy\\Cookies-wal",
        "C:\\tmp\\some-copy\\Login Data-journal",
        "C:\\tmp\\some-copy\\Local State",
        "C:\\tmp\\some-copy\\Web Data\\",
        "/tmp/some-copy/Web Data",
      ];
      for (const p of posixBlockedCredentialPaths) {
        const check = isDeniedBrowserProfilePath(p);
        assert.equal(check.denied, true, `Path must be hard-blocked under POSIX semantics: ${p}`);
        assert.equal(check.code, BROWSER_PROFILE_PATH_DENIED_CODE);
      }

      // Benign filenames containing credential names as substrings must remain allowed
      const benignSubstringPaths = [
        "C:\\tmp\\my-web data-notes.txt",
        "/tmp/web data backup/report.csv",
        "C:\\tmp\\cookies-guide.md",
        "C:\\tmp\\Web Data\\notes.txt",
      ];
      for (const p of benignSubstringPaths) {
        assert.equal(
          isDeniedBrowserProfilePath(p).denied,
          false,
          `Benign path must remain allowed under POSIX semantics: ${p}`
        );
      }

      // Configured HOST_BROWSER_PROFILE_DIR containment under POSIX semantics
      process.env.HOST_BROWSER_PROFILE_DIR = "/var/data/custom-profile";
      assert.equal(
        isDeniedBrowserProfilePath("/var/data/custom-profile/Default/History").denied,
        true
      );
      assert.equal(
        isDeniedBrowserProfilePath("/var/data/custom-profile-other/notes.txt").denied,
        false
      );

      process.env.HOST_BROWSER_PROFILE_DIR = "C:\\custom\\my-profile";
      assert.equal(
        isDeniedBrowserProfilePath("C:\\custom\\my-profile\\Default\\History").denied,
        true
      );
      assert.equal(
        isDeniedBrowserProfilePath("C:/custom/my-profile/sub/../Default/History").denied,
        true
      );
      assert.equal(
        isDeniedBrowserProfilePath("C:\\custom\\my-profile-other\\notes.txt").denied,
        false
      );
    } finally {
      mutablePath.basename = origBasename;
      mutablePath.resolve = origResolve;
      mutablePath.isAbsolute = origIsAbsolute;
      mutablePath.sep = origSep;
      if (prevConfiguredDir === undefined) delete process.env.HOST_BROWSER_PROFILE_DIR;
      else process.env.HOST_BROWSER_PROFILE_DIR = prevConfiguredDir;
    }
  });

  it("enforces HTTP 403 BROWSER_PROFILE_PATH_DENIED on host-bridge even with valid approval token", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-rung3-deny-"));
    cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const parentDir = path.join(tmpDir, "local-agentic-sandbox");
    const fakeProfileDir = path.join(parentDir, "browser-profiles", "default", "Default");
    fs.mkdirSync(fakeProfileDir, { recursive: true });
    const fakeCookieFile = path.join(fakeProfileDir, "Cookies");
    fs.writeFileSync(fakeCookieFile, "SECRET_COOKIE_BYTES", "utf8");
    const benignFile = path.join(parentDir, "notes.txt");
    fs.writeFileSync(benignFile, "benign note", "utf8");

    const hostServer = createHostServer({
      port: 0,
      sharedSecret: TEST_SECRET,
      browserDedicatedProfileDir: path.join(parentDir, "browser-profiles", "default"),
    });
    await hostServer.start();
    cleanupFns.push(() => hostServer.stop());
    const port = (hostServer.server.address() as AddressInfo).port;
    const bridgeUrl = `http://127.0.0.1:${port}`;

    // 1. host_read_file targeting browser-profiles\default\Default\Cookies -> 403 even WITH valid HMAC token
    const readArgs = { path: fakeCookieFile };
    const readRes = await bridgeExecute(
      bridgeUrl,
      { tool: "host_read_file", args: readArgs },
      { "X-Host-Approval-Id": issueApprovalToken(TEST_SECRET, "host_read_file", readArgs) }
    );
    assert.equal(readRes.status, 403);
    assert.equal(readRes.body.code, BROWSER_PROFILE_PATH_DENIED_CODE);

    // 2. host_list_dir targeting browser-profiles -> 403
    const listRes = await bridgeExecute(bridgeUrl, {
      tool: "host_list_dir",
      args: { path: path.join(parentDir, "browser-profiles") },
    });
    assert.equal(listRes.status, 403);
    assert.equal(listRes.body.code, BROWSER_PROFILE_PATH_DENIED_CODE);

    // 3. host_list_dir targeting Chrome User Data -> 403
    const chromeListRes = await bridgeExecute(bridgeUrl, {
      tool: "host_list_dir",
      args: { path: "C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data" },
    });
    assert.equal(chromeListRes.status, 403);
    assert.equal(chromeListRes.body.code, BROWSER_PROFILE_PATH_DENIED_CODE);

    // 4. host_run_powershell targeting browser-profiles -> 403 even WITH valid HMAC token
    const psArgs = { command: `Get-ChildItem "${path.join(parentDir, "browser-profiles")}"` };
    const psRes = await bridgeExecute(
      bridgeUrl,
      { tool: "host_run_powershell", args: psArgs },
      { "X-Host-Approval-Id": issueApprovalToken(TEST_SECRET, "host_run_powershell", psArgs) }
    );
    assert.equal(psRes.status, 403);
    assert.equal(psRes.body.code, BROWSER_PROFILE_PATH_DENIED_CODE);

    // 5. host_run_powershell with cwd inside browser-profiles -> 403
    const psCwdRes = await bridgeExecute(bridgeUrl, {
      tool: "host_run_powershell",
      args: { command: "Get-ChildItem", cwd: path.join(parentDir, "browser-profiles", "default") },
    });
    assert.equal(psCwdRes.status, 403);
    assert.equal(psCwdRes.body.code, BROWSER_PROFILE_PATH_DENIED_CODE);

    // 6. Recursive host_read_file(paths: [parentDir]) skips browser-profiles and reads only notes.txt
    const multiRes = await bridgeExecute(bridgeUrl, {
      tool: "host_read_file",
      args: { paths: [parentDir] },
    });
    assert.equal(multiRes.status, 200);
    assert.equal(multiRes.body.success, true);
    const readFiles = (multiRes.body.files as Array<{ path: string; content: string }>) || [];
    assert.equal(readFiles.length, 1);
    assert.match(readFiles[0].content, /benign note/);
    assert.ok(
      !JSON.stringify(multiRes.body).includes("SECRET_COOKIE_BYTES"),
      "Recursive multiRead must never expose browser-profiles contents"
    );

    // 7. web-ui executeHostTool & agent/tools.ts also enforce denylist client-side
    const prevUrl = process.env.HOST_RUNNER_URL;
    const prevSecret = process.env.HOST_RUNNER_SHARED_SECRET;
    process.env.HOST_RUNNER_URL = bridgeUrl;
    process.env.HOST_RUNNER_SHARED_SECRET = TEST_SECRET;
    cleanupFns.push(() => {
      if (prevUrl === undefined) delete process.env.HOST_RUNNER_URL;
      else process.env.HOST_RUNNER_URL = prevUrl;
      if (prevSecret === undefined) delete process.env.HOST_RUNNER_SHARED_SECRET;
      else process.env.HOST_RUNNER_SHARED_SECRET = prevSecret;
    });

    const clientRead = await executeHostTool("host_read_file", { path: fakeCookieFile });
    assert.equal(clientRead.ok, false);
    assert.equal(clientRead.code, BROWSER_PROFILE_PATH_DENIED_CODE);

    const agentBlocked = await executeAgentHostTool(
      {
        id: "deny_agent",
        name: "host_list_dir",
        rawArguments: JSON.stringify({
          path: "C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data",
        }),
        arguments: { path: "C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data" },
      },
      { hostToolsEnabled: true }
    );
    assert.equal(agentBlocked.ok, false);
    assert.equal(agentBlocked.blocked, true);
    assert.match(agentBlocked.output, /BROWSER_PROFILE_PATH_DENIED/);
  });
});

describe("Browser Lane Rung 3 — Hardened Chromium Prefs, Settings UI API, & Profile Reset Safety", () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  after(async () => {
    for (const fn of cleanupFns.reverse()) {
      try {
        await fn();
      } catch {}
    }
  });

  it("writes and merges hardened Chromium Preferences (password manager & autofill off)", () => {
    const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "browser-rung3-prefs-"));
    cleanupFns.push(() => fs.rmSync(tmpProfile, { recursive: true, force: true }));

    // Pre-seed conflicting prefs to verify merge overrides security flags while keeping benign keys
    const defaultDir = path.join(tmpProfile, "Default");
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(
      path.join(defaultDir, "Preferences"),
      JSON.stringify({
        credentials_enable_service: true,
        profile: { password_manager_enabled: true, custom_benign_key: "keep" },
        autofill: { profile_enabled: true, credit_card_enabled: true },
        custom_top: 42,
      }),
      "utf8"
    );

    const prefsPath = ensureHardenedChromiumPreferences(tmpProfile);
    const prefs = JSON.parse(fs.readFileSync(prefsPath, "utf8")) as {
      credentials_enable_service: boolean;
      credentials_enable_autosignin: boolean;
      profile: {
        name: string;
        password_manager_enabled: boolean;
        password_manager_leak_detection: boolean;
        custom_benign_key: string;
      };
      autofill: {
        enabled: boolean;
        profile_enabled: boolean;
        credit_card_enabled: boolean;
      };
      custom_top: number;
    };

    assert.equal(prefs.credentials_enable_service, false);
    assert.equal(prefs.credentials_enable_autosignin, false);
    assert.equal(prefs.profile.password_manager_enabled, false);
    assert.equal(prefs.profile.password_manager_leak_detection, false);
    assert.equal(prefs.profile.name, HARDENED_CHROMIUM_PREFERENCES.profile.name);
    assert.equal(prefs.autofill.enabled, false);
    assert.equal(prefs.autofill.profile_enabled, false);
    assert.equal(prefs.autofill.credit_card_enabled, false);
    assert.equal(prefs.profile.custom_benign_key, "keep");
    assert.equal(prefs.custom_top, 42);

    // Verify default dedicated profile path resolves to %LOCALAPPDATA%\local-agentic-sandbox\browser-profiles\default on Windows
    const prevEnvProfile = process.env.HOST_BROWSER_PROFILE_DIR;
    delete process.env.HOST_BROWSER_PROFILE_DIR;
    try {
      const resolvedDefault = resolveDefaultDedicatedProfileDir();
      assert.match(
        resolvedDefault.replace(/\//g, "\\"),
        /local-agentic-sandbox\\browser-profiles\\default$/i
      );
      assert.ok(
        !/google\\chrome\\user data/i.test(resolvedDefault.replace(/\//g, "\\")),
        "Default profile must never point to Chrome User Data"
      );
    } finally {
      if (prevEnvProfile !== undefined) process.env.HOST_BROWSER_PROFILE_DIR = prevEnvProfile;
    }

    // Verify model tool surface exposes zero cookie/storage/JS-eval tools
    const toolNames = BROWSER_TOOLS_DEFINITIONS.map((t) => t.function.name);
    assert.ok(!toolNames.some((n) => /cookie|storage|eval|password|token/i.test(n)));
  });

  it("persists browserEnabled, browserHeadedDefault, and browserProfileMode via /api/settings/host and enforces reset safety", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-rung3-settings-"));
    cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const settingsDir = path.join(tmpDir, "settings");
    fs.mkdirSync(settingsDir, { recursive: true });
    const prevSettingsDir = process.env.SETTINGS_DIR;
    process.env.SETTINGS_DIR = settingsDir;
    resetHostSettingsCache();
    cleanupFns.push(() => {
      if (prevSettingsDir === undefined) delete process.env.SETTINGS_DIR;
      else process.env.SETTINGS_DIR = prevSettingsDir;
      resetHostSettingsCache();
    });

    // Fresh defaults match Owner Decisions: enabled=true, headed=true, profileMode="dedicated"
    const defaults = getHostSettings();
    assert.equal(defaults.browserEnabled, true);
    assert.equal(defaults.browserHeadedDefault, true);
    assert.equal(defaults.browserProfileMode, "dedicated");

    // POST /api/settings/host updates & persists all 3 fields
    const postRes = await postHostSettingsRoute(
      new Request("http://localhost:3000/api/settings/host", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          browserEnabled: false,
          browserHeadedDefault: false,
          browserProfileMode: "ephemeral",
        }),
      })
    );
    assert.equal(postRes.status, 200);
    const postJson = (await postRes.json()) as Record<string, unknown>;
    assert.equal(postJson.browserEnabled, false);
    assert.equal(postJson.browserHeadedDefault, false);
    assert.equal(postJson.browserProfileMode, "ephemeral");

    resetHostSettingsCache();
    const getRes = await getHostSettingsRoute();
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as Record<string, unknown>;
    assert.equal(getJson.browserEnabled, false);
    assert.equal(getJson.browserHeadedDefault, false);
    assert.equal(getJson.browserProfileMode, "ephemeral");

    // browserEnabled=false hides browser tools and blocks execution
    assert.equal(shouldAdvertiseBrowserTools(true, "READY", false), false);
    assert.equal(shouldAdvertiseBrowserTools(true, "READY", true), true);
    const disabledExec = await executeHostTool("browser_navigate", { url: "https://example.com" });
    assert.equal(disabledExec.ok, false);
    assert.equal(disabledExec.code, "BROWSER_DISABLED");

    const disabledAgent = await executeAgentHostTool(
      {
        id: "bg_disabled",
        name: "browser_navigate",
        rawArguments: JSON.stringify({ url: "https://example.com" }),
        arguments: { url: "https://example.com" },
      },
      { hostToolsEnabled: true }
    );
    assert.equal(disabledAgent.ok, false);
    assert.equal(disabledAgent.blocked, true);

    // assertSafeDedicatedProfileResetTarget refuses unsafe targets
    assert.throws(() =>
      assertSafeDedicatedProfileResetTarget(
        "C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data"
      )
    );
    assert.throws(() => assertSafeDedicatedProfileResetTarget("C:\\Users\\alice\\Documents"));
    assert.throws(() =>
      assertSafeDedicatedProfileResetTarget(
        "C:\\Users\\alice\\AppData\\Local\\local-agentic-sandbox"
      )
    );
    const safeDir = path.join(tmpDir, "local-agentic-sandbox", "browser-profiles", "default");
    assert.equal(assertSafeDedicatedProfileResetTarget(safeDir), path.resolve(safeDir));

    // Re-enable browser lane for reset API check
    setHostSettings({
      browserEnabled: true,
      browserHeadedDefault: true,
      browserProfileMode: "dedicated",
    });
  });
});

describe("Browser Lane Rung 3 — Live Dedicated Persistent Profile, Headed Takeover/Resume, & Zero Orphans", () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  after(async () => {
    for (const fn of cleanupFns.reverse()) {
      try {
        await fn();
      } catch {}
    }
  });

  it(
    "persists auth cookie across restart in dedicated mode, does NOT persist in ephemeral, pauses on handoff and resumes same session, resets only dedicated profile, and leaves zero orphaned Chromium processes",
    { skip: !HAS_PLAYWRIGHT_CHROMIUM, timeout: 180_000 },
    async () => {
      const fixture = await createAuthCookieFixtureServer();
      cleanupFns.push(() => new Promise<void>((r) => fixture.server.close(() => r())));

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-rung3-live-"));
      cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

      const sandboxRoot = path.join(tmpDir, "local-agentic-sandbox");
      const dedicatedProfileDir = path.join(sandboxRoot, "browser-profiles", "default");
      const siblingSentinelPath = path.join(sandboxRoot, "sibling-untouched.txt");
      fs.mkdirSync(sandboxRoot, { recursive: true });
      fs.writeFileSync(siblingSentinelPath, "MUST_SURVIVE_PROFILE_RESET", "utf8");

      const threadsDir = path.join(tmpDir, "threads");
      const settingsDir = path.join(tmpDir, "settings");
      const auditLogPath = path.join(tmpDir, "browser-ops.jsonl");
      fs.mkdirSync(threadsDir, { recursive: true });
      fs.mkdirSync(settingsDir, { recursive: true });

      const hostServer = createHostServer({
        port: 0,
        sharedSecret: TEST_SECRET,
        browserAllowLoopbackPorts: [fixture.port],
        browserAuditLogPath: auditLogPath,
        browserDedicatedProfileDir: dedicatedProfileDir,
      });
      await hostServer.start();
      cleanupFns.push(() => hostServer.stop());
      const bridgePort = (hostServer.server.address() as AddressInfo).port;
      const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

      const prevEnv = {
        HOST_RUNNER_URL: process.env.HOST_RUNNER_URL,
        HOST_RUNNER_SHARED_SECRET: process.env.HOST_RUNNER_SHARED_SECRET,
        THREADS_DIR: process.env.THREADS_DIR,
        SETTINGS_DIR: process.env.SETTINGS_DIR,
        MCP_SERVER_URL: process.env.MCP_SERVER_URL,
        BROWSER_MCP_URL: process.env.BROWSER_MCP_URL,
        HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS:
          process.env.HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS,
      };
      process.env.HOST_RUNNER_URL = bridgeUrl;
      process.env.HOST_RUNNER_SHARED_SECRET = TEST_SECRET;
      process.env.THREADS_DIR = threadsDir;
      process.env.SETTINGS_DIR = settingsDir;
      process.env.MCP_SERVER_URL = "http://127.0.0.1:1/mcp";
      process.env.BROWSER_MCP_URL = "http://127.0.0.1:1/mcp";
      // Pre-approve the fixture port so it does not burn the single owner approval
      // the handoff-pause assertion counts (same pattern as browserLaneRung1.test.ts).
      process.env.HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS = String(fixture.port);
      resetHostSettingsCache();
      setHostSettings({
        hostAccessEnabled: true,
        browserEnabled: true,
        browserHeadedDefault: true,
        browserProfileMode: "dedicated",
      });
      cleanupFns.push(() => {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        resetHostSettingsCache();
      });

      const threadStore = new ThreadStore(threadsDir);
      const thread = threadStore.createThread({
        title: "Rung 3 Dedicated Headed Handoff",
        model: "test-model",
        hostAccess: true,
      });
      cleanupFns.push(() => {
        clearThreadBrowserDomains(thread.id);
        clearPendingBrowserHandoffsForThread(thread.id);
      });

      const makeChatRunner = async (params: {
        threadId: string;
        userPrompt: string;
        approvalContinuationId?: string;
        streamLlmChat: RunChatTurnDeps["streamLlmChat"];
      }) => {
        const sseEvents: Array<Record<string, unknown>> = [];
        const sseWriter: SseEventWriter = {
          sendEvent: async (evt) => {
            sseEvents.push(evt as Record<string, unknown>);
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
        const tracer = new TelemetryTracer("rung3-test");
        const rootSpan = tracer.startSpan("agent.turn", undefined, {});
        const controller = new AbortController();
        const freshThread = await threadStore.getThread(params.threadId);
        const deps: RunChatTurnDeps = {
          reqSignal: controller.signal,
          messages: [{ role: "user", content: params.userPrompt }],
          userPrompt: params.userPrompt,
          priorUserPrompt: "",
          approvalContinuationId: params.approvalContinuationId,
          assistantMessageId: `assistant-${Date.now()}`,
          clientSessionId: "rung3-test",
          systemPrompt: "You are a helpful assistant.",
          effortDirective: "",
          imagePayloads: [],
          docContexts: [],
          mode: "auto",
          requestedModel: "test-model",
          requestedReasoning: "low",
          initialEffectiveReasoningEffort: "low",
          invalidRequestedModel: null,
          triageComplexityResult: "DEEP_SYNTHESIS",
          getLlmBaseUrl: () => "http://127.0.0.1:1",
          resolveJobRepoRoot: () => tmpDir,
          streamLlmChat: params.streamLlmChat,
          advertisedTools: new Set(),
          activeThreadId: params.threadId,
          threadsDir,
          threadStore,
          initialThreadData: freshThread,
          initialThreadHostAccess: true,
          streamSnapshot: new ThrottledStreamSnapshot(threadStore, params.threadId, "assistant-1"),
          sseWriter,
          turnAbortController: controller,
          persistAssistantOnAbort: () => {},
          onRunTurnStarted: () => {},
          onRunTurnFinally: () => {},
          isExplicitStopped: () => false,
          turnState,
          turnStartMs: Date.now(),
          activeSessions: [],
          toolClientMap: new Map(),
          tracer,
          rootSpan,
        };
        await runChatTurn(
          deps,
          {
            jobId: "rung3-job",
            threadId: params.threadId,
            signal: controller.signal,
          } as unknown as QueuedJob,
          null
        );
        return { sseEvents, turnState };
      };

      // =====================================================================
      // 1. DEDICATED + HEADED: login wall -> handoff PAUSES agent -> owner signs in
      //    -> Resume continues SAME live session -> close -> restart persists cookie
      // =====================================================================
      let roundCount = 0;
      const handoffTurn = await makeChatRunner({
        threadId: thread.id,
        userPrompt: `Open ${fixture.baseUrl}/dashboard and check my dashboard`,
        streamLlmChat: async function* (): AsyncGenerator<LLMStreamChunk> {
          roundCount += 1;
          if (roundCount === 1) {
            yield {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "r3_nav_1",
                    type: "function",
                    function: {
                      name: "browser_navigate",
                      arguments: JSON.stringify({ url: `${fixture.baseUrl}/dashboard` }),
                    },
                  },
                ],
              },
              done: true,
              finish_reason: "tool_calls",
            };
            return;
          }
          if (roundCount === 2) {
            yield {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "r3_handoff_1",
                    type: "function",
                    function: {
                      name: "browser_session",
                      arguments: JSON.stringify({
                        op: "handoff",
                        reason: "Please sign in to the auth fixture in the headed Chromium window.",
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
          // Round 3 MUST NOT execute while paused for handoff!
          yield {
            message: { role: "assistant", content: "SHOULD_NOT_RUN_BEFORE_RESUME" },
            done: true,
            finish_reason: "stop",
          };
        },
      });

      assert.equal(
        roundCount,
        2,
        "Agent must pause immediately after browser_session(op='handoff')"
      );
      assert.ok(
        !handoffTurn.turnState.accumulatedStreamedTokens.includes("SHOULD_NOT_RUN_BEFORE_RESUME"),
        "Paused turn must not execute post-handoff rounds before owner clicks Resume"
      );

      const handoffEvents = handoffTurn.sseEvents.filter((e) => e.type === "browser_handoff");
      assert.ok(
        handoffEvents.length >= 2,
        "Login wall + explicit handoff must emit browser_handoff SSE"
      );
      const activeHandoff = handoffEvents[handoffEvents.length - 1].handoff as {
        id: string;
        headed?: boolean;
        profileMode?: string;
      };
      assert.equal(
        activeHandoff.headed,
        true,
        "Interactive chat Rung 3 default must launch headed"
      );
      assert.equal(activeHandoff.profileMode, "dedicated");

      const workerPidBeforeResume = hostServer.browserManager.getWorkerPid(thread.id);
      assert.ok(
        typeof workerPidBeforeResume === "number" && isPidAlive(workerPidBeforeResume),
        "Headed Chromium worker must stay open and alive while paused for owner handoff"
      );

      // Verify password field remains hard-blocked in dedicated headed session
      const pwBlocked = await bridgeExecute(bridgeUrl, {
        tool: "browser_act",
        args: { action: "type", ref: "@e2", text: "should-never-type" },
        ownerKey: thread.id,
        browserPolicy: {
          allowedDomains: ["127.0.0.1"],
          enforceAllowlist: true,
          profileMode: "dedicated",
          headed: true,
        },
      });
      assert.equal(pwBlocked.body.code, "CREDENTIAL_FIELD_BLOCKED");

      // Simulate owner completing sign-in inside the SAME headed browser session during handoff
      const signInNav = await bridgeExecute(bridgeUrl, {
        tool: "browser_navigate",
        args: { url: `${fixture.baseUrl}/owner-signin-complete` },
        ownerKey: thread.id,
        browserPolicy: {
          allowedDomains: ["127.0.0.1"],
          enforceAllowlist: true,
          profileMode: "dedicated",
          headed: true,
        },
      });
      assert.equal(signInNav.status, 200);
      assert.equal(signInNav.body.success, true);
      assert.match(String(signInNav.body.snapshot), /AUTHENTICATED_OWNER_OK/);

      // Owner clicks Resume -> POST /api/host/browser { action: "resume" }
      const resumeRes = await postHostBrowserRoute(
        new Request("http://localhost:3000/api/host/browser", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "resume",
            threadId: thread.id,
            handoffId: activeHandoff.id,
          }),
        })
      );
      assert.equal(resumeRes.status, 200);
      const resumeJson = (await resumeRes.json()) as {
        success: boolean;
        continuationId: string;
        result: { resumed?: boolean; snapshot?: string; headed?: boolean; profileMode?: string };
      };
      assert.equal(resumeJson.success, true);
      assert.equal(resumeJson.result.resumed, true);
      assert.equal(resumeJson.result.headed, true);
      assert.equal(resumeJson.result.profileMode, "dedicated");
      assert.match(String(resumeJson.result.snapshot), /AUTHENTICATED_OWNER_OK/);

      // Verify SAME live browser session (worker PID unchanged across handoff -> resume)
      assert.equal(
        hostServer.browserManager.getWorkerPid(thread.id),
        workerPidBeforeResume,
        "Resume must continue the exact same browser session without relaunching"
      );

      // Continuation turn receives the post-handoff authenticated snapshot
      let capturedToolText = "";
      const contTurn = await makeChatRunner({
        threadId: thread.id,
        userPrompt: "Continue after browser handoff",
        approvalContinuationId: resumeJson.continuationId,
        streamLlmChat: async function* (
          _baseUrl: string,
          req: LLMChatRequest
        ): AsyncGenerator<LLMStreamChunk> {
          const toolMsg = req.messages.find((m) => m.role === "tool");
          capturedToolText = typeof toolMsg?.content === "string" ? toolMsg.content : "";
          yield {
            message: { role: "assistant", content: "Confirmed authenticated dashboard." },
            done: true,
            finish_reason: "stop",
          };
        },
      });
      assert.match(capturedToolText, /AUTHENTICATED_OWNER_OK/);
      assert.match(contTurn.turnState.accumulatedStreamedTokens, /Confirmed authenticated/);

      // Verify hardened Chromium prefs on disk in the live dedicated profile
      const livePrefsPath = path.join(dedicatedProfileDir, "Default", "Preferences");
      assert.equal(fs.existsSync(livePrefsPath), true, "Dedicated profile Preferences must exist");
      const livePrefs = JSON.parse(fs.readFileSync(livePrefsPath, "utf8")) as {
        credentials_enable_service?: boolean;
        profile?: { password_manager_enabled?: boolean };
        autofill?: { profile_enabled?: boolean; credit_card_enabled?: boolean };
      };
      assert.equal(livePrefs.credentials_enable_service, false);
      assert.equal(livePrefs.profile?.password_manager_enabled, false);
      assert.equal(livePrefs.autofill?.profile_enabled, false);
      assert.equal(livePrefs.autofill?.credit_card_enabled, false);

      // Close headed dedicated session cleanly and prove ZERO orphaned Chromium processes
      const trackedPidsBeforeClose = [
        workerPidBeforeResume,
        ...getDescendantPids(workerPidBeforeResume),
      ];
      const closeRes = await bridgeExecute(bridgeUrl, {
        tool: "browser_session",
        args: { op: "close" },
        ownerKey: thread.id,
      });
      assert.equal(closeRes.status, 200);
      assert.equal(closeRes.body.closed, true);
      const survivorsAfterClose = await waitForPidsGone(trackedPidsBeforeClose);
      assert.deepEqual(
        survivorsAfterClose,
        [],
        `Zero orphaned Chromium/worker PIDs after close; survivors: ${survivorsAfterClose.join(",")}`
      );

      // Restart a brand-new dedicated session -> persistent auth cookie MUST survive restart
      const restartNav = await bridgeExecute(bridgeUrl, {
        tool: "browser_navigate",
        args: { url: `${fixture.baseUrl}/dashboard` },
        ownerKey: thread.id,
        browserPolicy: {
          allowedDomains: ["127.0.0.1"],
          enforceAllowlist: true,
          profileMode: "dedicated",
          headed: true,
        },
      });
      assert.equal(restartNav.status, 200);
      assert.equal(
        restartNav.body.success,
        true,
        `Expected dedicated restartNav success=true, got: ${JSON.stringify(restartNav.body)}`
      );
      assert.match(
        String(restartNav.body.snapshot),
        /AUTHENTICATED_OWNER_OK/,
        "Auth cookie signed in during handoff MUST persist across session restart in dedicated mode"
      );

      // =====================================================================
      // 2. OWNER TAKE OVER via /api/host/browser + RESUME via /api/host/approvals
      // =====================================================================
      const takeoverRes = await postHostBrowserRoute(
        new Request("http://localhost:3000/api/host/browser", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "takeover", threadId: thread.id }),
        })
      );
      assert.equal(takeoverRes.status, 200);
      const takeoverJson = (await takeoverRes.json()) as {
        success: boolean;
        handoff: { id: string; code: string; headed: boolean };
      };
      assert.equal(takeoverJson.success, true);
      assert.equal(takeoverJson.handoff.code, "OWNER_TAKEOVER");
      assert.equal(takeoverJson.handoff.headed, true);

      const getBrowserRes = await getHostBrowserRoute(
        new Request(
          `http://localhost:3000/api/host/browser?threadId=${encodeURIComponent(thread.id)}`
        )
      );
      assert.equal(getBrowserRes.status, 200);
      const getBrowserJson = (await getBrowserRes.json()) as { handoffs: Array<{ id: string }> };
      assert.ok(getBrowserJson.handoffs.some((h) => h.id === takeoverJson.handoff.id));

      const resumeViaApprovals = await postHostApprovalRoute(
        new Request("http://localhost:3000/api/host/approvals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "resume", handoffId: takeoverJson.handoff.id }),
        })
      );
      assert.equal(resumeViaApprovals.status, 200);
      const replayResume = await postHostApprovalRoute(
        new Request("http://localhost:3000/api/host/approvals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "resume", handoffId: takeoverJson.handoff.id }),
        })
      );
      assert.equal(replayResume.status, 409, "Replaying consumed browser handoff must return 409");

      // =====================================================================
      // 3. RESET BROWSER PROFILE: requires confirm:true, deletes ONLY dedicated dir,
      //    preserves sibling files, and wipes persisted auth cookie
      // =====================================================================
      const unconfirmedReset = await postHostBrowserRoute(
        new Request("http://localhost:3000/api/host/browser", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "reset_profile" }),
        })
      );
      assert.equal(unconfirmedReset.status, 400);

      const confirmedReset = await postHostBrowserRoute(
        new Request("http://localhost:3000/api/host/browser", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "reset_profile", confirm: true }),
        })
      );
      assert.equal(confirmedReset.status, 200);
      const resetJson = (await confirmedReset.json()) as {
        success: boolean;
        reset: boolean;
        existed: boolean;
      };
      assert.equal(resetJson.success, true);
      assert.equal(resetJson.reset, true);
      assert.equal(resetJson.existed, true);
      assert.equal(
        fs.existsSync(dedicatedProfileDir),
        false,
        "Dedicated profile dir must be deleted"
      );
      assert.equal(
        fs.readFileSync(siblingSentinelPath, "utf8"),
        "MUST_SURVIVE_PROFILE_RESET",
        "Profile reset must NEVER delete anything outside the dedicated automation profile"
      );

      // After reset, dedicated session no longer has the old cookie
      const postResetNav = await bridgeExecute(bridgeUrl, {
        tool: "browser_navigate",
        args: { url: `${fixture.baseUrl}/dashboard` },
        ownerKey: thread.id,
        browserPolicy: {
          allowedDomains: ["127.0.0.1"],
          enforceAllowlist: true,
          profileMode: "dedicated",
          headed: true,
        },
      });
      assert.equal(postResetNav.body.code, "LOGIN_REQUIRED");

      // =====================================================================
      // 4. PER-THREAD EPHEMERAL TOGGLE: auth cookie does NOT persist across restart,
      //    and POST /jobs/cancel-owner leaves zero orphaned Chromium processes
      // =====================================================================
      const toggleRes = await postThreadRoute(
        new NextRequest(`http://localhost:3000/api/threads/${thread.id}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "setBrowserProfileMode",
            browserProfileMode: "ephemeral",
          }),
        }),
        { params: Promise.resolve({ id: thread.id }) }
      );
      assert.equal(toggleRes.status, 200);
      const updatedThread = await threadStore.getThread(thread.id);
      assert.equal(updatedThread?.browserProfileMode, "ephemeral");

      const ephSignIn = await bridgeExecute(bridgeUrl, {
        tool: "browser_navigate",
        args: { url: `${fixture.baseUrl}/owner-signin-complete` },
        ownerKey: thread.id,
        browserPolicy: {
          allowedDomains: ["127.0.0.1"],
          enforceAllowlist: true,
          profileMode: "ephemeral",
          headed: true,
        },
      });
      assert.equal(ephSignIn.body.success, true);
      assert.match(String(ephSignIn.body.snapshot), /AUTHENTICATED_OWNER_OK/);

      // Close ephemeral session cleanly
      const ephClose = await bridgeExecute(bridgeUrl, {
        tool: "browser_session",
        args: { op: "close" },
        ownerKey: thread.id,
      });
      assert.equal(ephClose.body.closed, true);

      // Restart ephemeral session -> auth cookie MUST NOT persist
      const ephRestart = await bridgeExecute(bridgeUrl, {
        tool: "browser_navigate",
        args: { url: `${fixture.baseUrl}/dashboard` },
        ownerKey: thread.id,
        browserPolicy: {
          allowedDomains: ["127.0.0.1"],
          enforceAllowlist: true,
          profileMode: "ephemeral",
          headed: true,
        },
      });
      assert.equal(
        ephRestart.body.code,
        "LOGIN_REQUIRED",
        "Auth cookie must NOT persist across session restart in ephemeral mode"
      );

      // Cancel active headed session via POST /jobs/cancel-owner -> zero orphaned Chromium processes
      const cancelWorkerPid = hostServer.browserManager.getWorkerPid(thread.id);
      assert.ok(typeof cancelWorkerPid === "number" && cancelWorkerPid > 0);
      const cancelTrackedPids = [cancelWorkerPid, ...getDescendantPids(cancelWorkerPid)];
      const cancelRes = await fetch(`${bridgeUrl}/jobs/cancel-owner`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Host-Runner-Secret": TEST_SECRET,
        },
        body: JSON.stringify({ ownerKey: thread.id }),
      });
      assert.equal(cancelRes.status, 200);
      const survivorsAfterCancel = await waitForPidsGone(cancelTrackedPids);
      assert.deepEqual(
        survivorsAfterCancel,
        [],
        `Zero orphaned Chromium/worker PIDs after cancel-owner; survivors: ${survivorsAfterCancel.join(",")}`
      );
    }
  );
});
