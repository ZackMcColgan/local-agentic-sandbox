import http from "http";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { checkCommandDialect } from "./dialectGuard";
import {
  clampCommandOutput,
  killPowerShellProcessTree,
  POST_KILL_GRACE_MS,
  spawnWrappedPowerShell,
  stripNulAndSanitizeUtf8,
} from "./powershellRunner";
import {
  checkBrowserProfilePathDenylist,
  classifyHostActionForTaint,
  isDestructiveHostAction,
} from "./classifier";
import { classifyBrowserAction } from "./browserClassifier";
import { verifyApprovalToken } from "./approvalToken";
import { applyReplaceString } from "./replaceString";
import { getBridgeManifest } from "./manifest";
import { readMultipleFiles } from "./multiRead";
import { readHostImage } from "./imageRead";
import { JobStore, runAsyncJob, resolveAsyncTimeoutSeconds } from "./jobStore";
import {
  BrowserManager,
  isBrowserTool,
  VIEWER_BACKPRESSURE_BUFFER_BYTES,
  type BrowserExecuteMeta,
  type BrowserRequestPolicy,
} from "./browserManager";
import type { BrowserProfileMode, LiveInputEvent } from "./browserWorker";
import { withDefaultLocalHostAllowlist } from "./ssrfGuard";
import {
  executeGitVerb,
  resolveDefaultGitOpsLogPath,
  type BridgeGitConfig,
  type GitCapability,
  type MergeGrant,
} from "./gitOps";

export interface HostServerOptions {
  port?: number;
  sharedSecret?: string;
  host?: string;
  allowUnattendedGit?: boolean;
  gitRepoAllowlist?: Record<string, string>;
  gitOpsLogPath?: string;
  jobsDir?: string;
  /** Explicit loopback port allowlist ONLY for local browser test fixtures (default empty). */
  browserAllowLoopbackPorts?: number[];
  /** Idle timeout in ms before reaping ephemeral browser workers (default 15 minutes). */
  browserIdleTimeoutMs?: number;
  /** Optional explicit browser worker script path. */
  browserWorkerScriptPath?: string;
  /** Optional explicit playwright-core module path. */
  browserPlaywrightPath?: string;
  /** Optional explicit browser-ops.jsonl audit log path. */
  browserAuditLogPath?: string;
  /** Optional explicit download quarantine base directory. */
  browserDownloadBaseDir?: string;
  /** Optional explicit dedicated browser profile directory (defaults to %LOCALAPPDATA%\local-agentic-sandbox\browser-profiles\default). */
  browserDedicatedProfileDir?: string;
  /** Optional default browser profile mode ("ephemeral" | "dedicated"). */
  browserDefaultProfileMode?: BrowserProfileMode;
  /** Optional default headed mode for browser sessions. */
  browserDefaultHeaded?: boolean;
  /**
   * Owner-approved local host allowlist entries ("host" or "host:port").
   * When omitted, read from HOST_RUNNER_LOCAL_HOST_ALLOWLIST_ENTRIES (comma-separated)
   * or the localHostAllowlist field of the local host-settings.json.
   */
  browserLocalHostAllowlist?: readonly string[];
}

const MAX_OUTPUT_CHARS = 65536;
const MAX_FILE_READ_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_LIST_DIR_ITEMS = 500;

function constantTimeSecretEquals(provided: string | undefined, expected: string): boolean {
  if (!provided || typeof provided !== "string") {
    return false;
  }
  const hashProvided = crypto.createHash("sha256").update(provided).digest();
  const hashExpected = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(hashProvided, hashExpected);
}

export function createHostServer(options: HostServerOptions = {}) {
  const port = options.port ?? (parseInt(process.env.PORT || "8765", 10) || 8765);
  const host = options.host || "127.0.0.1";

  // Resolve secret from options or environment
  const sharedSecret =
    options.sharedSecret !== undefined
      ? options.sharedSecret
      : process.env.HOST_RUNNER_SHARED_SECRET;
  if (!sharedSecret) {
    throw new Error(
      "HOST_RUNNER_SHARED_SECRET environment variable is missing or empty. Server failing closed."
    );
  }
  if (sharedSecret.length < 32) {
    throw new Error(
      "HOST_RUNNER_SHARED_SECRET must be at least 32 characters. Server failing closed."
    );
  }

  // Dual-layer approval consumption tracking: approvalId -> timestamp
  const consumedApprovals = new Map<string, number>();

  // Prune consumed approvals older than 1 hour periodically
  function pruneOldApprovals() {
    const oneHourAgo = Date.now() - 3600000;
    for (const [id, time] of consumedApprovals.entries()) {
      if (time < oneHourAgo) {
        consumedApprovals.delete(id);
      }
    }
  }

  const manifest = getBridgeManifest(__dirname);

  // Resolve Git config
  let fileConfig: Partial<BridgeGitConfig> = {};
  const configPath = path.join(__dirname, "config.json");
  if (fs.existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch {}
  }

  const gitConfig: BridgeGitConfig = {
    allowUnattendedGit:
      options.allowUnattendedGit !== undefined
        ? options.allowUnattendedGit
        : process.env.HOST_RUNNER_ALLOW_UNATTENDED_GIT === "true" ||
          fileConfig.allowUnattendedGit === true,
    gitRepoAllowlist: options.gitRepoAllowlist ||
      fileConfig.gitRepoAllowlist || {
        "local-agentic-sandbox": path.resolve(__dirname, ".."),
      },
    gitOpsLogPath:
      options.gitOpsLogPath || fileConfig.gitOpsLogPath || resolveDefaultGitOpsLogPath(),
  };

  // Async host jobs: daemon-owned execution independent of HTTP request lifetime.
  const jobStore = new JobStore(
    options.jobsDir || process.env.HOST_RUNNER_JOBS_DIR || path.resolve(__dirname, "jobs")
  );

  // Owner-approved local host allowlist: options > env > host-settings.json localHostAllowlist,
  // plus seeded local hosts. Approval is HOST-LEVEL (every port on an approved host).
  let localHostAllowlist: readonly string[] = withDefaultLocalHostAllowlist(
    options.browserLocalHostAllowlist ?? []
  );
  if (options.browserLocalHostAllowlist && options.browserLocalHostAllowlist.length === 0) {
    const envRaw = process.env.HOST_RUNNER_LOCAL_HOST_ALLOWLIST_ENTRIES;
    if (typeof envRaw === "string" && envRaw.trim()) {
      localHostAllowlist = withDefaultLocalHostAllowlist(envRaw.split(",").map((e) => e.trim()));
    }
  }
  const settingsDir = process.env.STRATA_SETTINGS_DIR;
  if (settingsDir) {
    const settingsPath = path.join(settingsDir, "host-settings.json");
    if (fs.existsSync(settingsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
        if (Array.isArray(parsed.localHostAllowlist)) {
          localHostAllowlist = withDefaultLocalHostAllowlist(parsed.localHostAllowlist);
        }
      } catch {}
    }
  }
  if (localHostAllowlist.length > 0) {
    console.log(
      `[HostRunner] Local host allowlist loaded (${localHostAllowlist.length} entries: ${localHostAllowlist.join(", ")})`
    );
  }

  // Supervised Chromium sessions bound to ownerKey (Rung 1-3 browser lane).
  const browserManager = new BrowserManager({
    allowLoopbackPorts: options.browserAllowLoopbackPorts,
    localHostAllowlist,
    idleTimeoutMs: options.browserIdleTimeoutMs,
    workerScriptPath: options.browserWorkerScriptPath,
    playwrightPath: options.browserPlaywrightPath,
    auditLogPath: options.browserAuditLogPath,
    downloadBaseDir: options.browserDownloadBaseDir,
    dedicatedProfileDir: options.browserDedicatedProfileDir,
    defaultProfileMode: options.browserDefaultProfileMode,
    defaultHeaded: options.browserDefaultHeaded,
  });

  // Track active live SSE responses so server.stop() terminates cleanly with zero dangling streams.
  const activeLiveStreams = new Set<() => void>();

  // Synchronous /execute calls keyed by ownerKey so POST /jobs/cancel-owner
  // also cancels in-flight direct-executor host_run_powershell process trees.
  const syncActiveByOwner = new Map<string, Map<string, () => void>>();
  const registerSyncCancel = (ownerKey: string, cancel: () => void): (() => void) => {
    const execId = `sync-${crypto.randomUUID()}`;
    let bucket = syncActiveByOwner.get(ownerKey);
    if (!bucket) {
      bucket = new Map<string, () => void>();
      syncActiveByOwner.set(ownerKey, bucket);
    }
    bucket.set(execId, cancel);
    return () => {
      const current = syncActiveByOwner.get(ownerKey);
      if (!current) return;
      current.delete(execId);
      if (current.size === 0) {
        syncActiveByOwner.delete(ownerKey);
      }
    };
  };
  const cancelSyncOwnerExecutions = (ownerKey: string): string[] => {
    const bucket = syncActiveByOwner.get(ownerKey);
    if (!bucket || bucket.size === 0) return [];
    const entries = Array.from(bucket.entries());
    syncActiveByOwner.delete(ownerKey);
    const cancelled: string[] = [];
    for (const [execId, cancel] of entries) {
      try {
        cancel();
      } catch {}
      cancelled.push(execId);
    }
    return cancelled;
  };
  const cancelAllSyncExecutions = (): void => {
    const ownerKeys = Array.from(syncActiveByOwner.keys());
    for (const key of ownerKeys) {
      cancelSyncOwnerExecutions(key);
    }
  };

  const server = http.createServer(async (req, res) => {
    // Zero CORS headers - NEVER set Access-Control-Allow-* headers.

    // 1. Validate Host header
    const hostHeader = (req.headers["host"] || "").toLowerCase().trim();
    const allowedHosts = [
      `host-runner-service:${port}`,
      `host.docker.internal:${port}`,
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      "host-runner-service",
      "host.docker.internal",
      "127.0.0.1",
      "localhost",
    ];
    // Loopback-only hosts with any bound port (supports ephemeral port 0 for tests).
    const loopbackAnyPort =
      /^(host-runner-service|host\.docker\.internal|127\.0\.0\.1|localhost)(:\d+)?$/.test(
        hostHeader
      );
    if (!allowedHosts.includes(hostHeader) && !loopbackAnyPort) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Bad Request: Invalid Host header" }));
      return;
    }

    // 2. Browser-origin rejection: Check for Origin, Sec-Fetch-*, Access-Control-Request-*
    const userAgent = (req.headers["user-agent"] || "").toLowerCase();
    const isNodeFetch = userAgent === "node";

    for (const rawHeader of Object.keys(req.headers)) {
      const h = rawHeader.toLowerCase();
      if (h === "origin" || h.startsWith("access-control-request-")) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden: Browser-originated requests rejected" }));
        return;
      }
      if (h.startsWith("sec-fetch-")) {
        // Node's undici fetch automatically adds sec-fetch-mode: cors without user intervention.
        // If it's pure Node fetch sending only sec-fetch-mode without Origin or browser-specific Sec-Fetch headers, allow it.
        if (
          isNodeFetch &&
          h === "sec-fetch-mode" &&
          !req.headers["origin"] &&
          !req.headers["sec-fetch-site"] &&
          !req.headers["sec-fetch-dest"]
        ) {
          continue;
        }
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden: Browser-originated requests rejected" }));
        return;
      }
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

    // 3. GET /health route
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          protocolVersion: manifest.protocolVersion,
          protocolContractSha256: manifest.protocolContractSha256,
          bridgeSourceSha256: manifest.bridgeSourceSha256,
          pid: process.pid,
          allowUnattendedGit: gitConfig.allowUnattendedGit,
        })
      );
      return;
    }

    // 3b. GET /git-ops/logs route
    if (req.method === "GET" && url.pathname === "/git-ops/logs") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const limit = parseInt(url.searchParams.get("limit") || "50", 10);
      let logs: unknown[] = [];
      if (gitConfig.gitOpsLogPath && fs.existsSync(gitConfig.gitOpsLogPath)) {
        try {
          const lines = fs
            .readFileSync(gitConfig.gitOpsLogPath, "utf8")
            .split(/\r?\n/)
            .filter(Boolean);
          const slice = lines.slice(-limit);
          logs = slice.map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return { raw: l };
            }
          });
        } catch {}
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ logs }));
      return;
    }

    // 3c-2. DELETE /browser-ops/logs route (per-thread audit log purge)
    if (req.method === "DELETE" && url.pathname === "/browser-ops/logs") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const threadId = (url.searchParams.get("threadId") || "").trim();
      if (!threadId || !/^[a-zA-Z0-9._-]+$/.test(threadId)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Valid threadId query parameter is required" }));
        return;
      }

      const result = browserManager.purgeAuditLogForThread(threadId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, threadId, ...result }));
      return;
    }

    // 3c. GET /browser-ops/logs route
    if (req.method === "GET" && url.pathname === "/browser-ops/logs") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const limit = parseInt(url.searchParams.get("limit") || "50", 10);
      const logPath = browserManager.getAuditLogPath();
      let logs: unknown[] = [];
      if (logPath && fs.existsSync(logPath)) {
        try {
          const lines = fs.readFileSync(logPath, "utf8").split(/\r?\n/).filter(Boolean);
          const slice = lines.slice(-limit);
          logs = slice.map((l) => {
            try {
              return JSON.parse(l);
            } catch {
              return { raw: l };
            }
          });
        } catch {}
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ logs }));
      return;
    }

    // 3c-2. DELETE /browser-ops/logs route (per-thread audit log purge)
    if (req.method === "DELETE" && url.pathname === "/browser-ops/logs") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const threadId = (url.searchParams.get("threadId") || "").trim();
      if (!threadId || !/^[a-zA-Z0-9._-]+$/.test(threadId)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Valid threadId query parameter is required" }));
        return;
      }

      const result = browserManager.purgeAuditLogForThread(threadId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, threadId, ...result }));
      return;
    }

    // 3d. POST /browser/profile/reset route (Rung 3: owner-confirmed dedicated profile reset)
    if (req.method === "POST" && url.pathname === "/browser/profile/reset") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", async () => {
        let confirm = false;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          confirm = parsed?.confirm === true;
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body" }));
          return;
        }
        if (!confirm) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error:
                "Explicit owner confirmation (confirm: true) is required to reset the dedicated browser profile.",
            })
          );
          return;
        }
        try {
          const resetRes = await browserManager.resetDedicatedProfile();
          res.writeHead(resetRes.success ? 200 : 500, { "Content-Type": "application/json" });
          res.end(JSON.stringify(resetRes));
        } catch (err: unknown) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              success: false,
              reset: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        }
      });
      return;
    }

    // 3e. GET /browser/live/status route (Browser Live View current status & recent actions)
    if (req.method === "GET" && url.pathname === "/browser/live/status") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const ownerKey = url.searchParams.get("ownerKey") || undefined;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(browserManager.getLiveStatus(ownerKey)));
      return;
    }

    // 3f. GET /browser/live/stream route (CDP Screencast SSE stream; zero CORS; stops cleanly on close)
    if (req.method === "GET" && url.pathname === "/browser/live/stream") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const ownerKey = url.searchParams.get("ownerKey") || undefined;
      const parseOptNum = (name: string): number | undefined => {
        const raw = url.searchParams.get(name);
        if (!raw) return undefined;
        const n = Number(raw);
        return Number.isFinite(n) ? n : undefined;
      };

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();

      let closed = false;
      let viewerHandle: ReturnType<typeof browserManager.subscribeLiveViewer> | null = null;
      let heartbeatTimer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        activeLiveStreams.delete(cleanup);
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        try {
          viewerHandle?.close();
        } catch {}
        viewerHandle = null;
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {}
        }
      };

      activeLiveStreams.add(cleanup);
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);

      viewerHandle = browserManager.subscribeLiveViewer(
        ownerKey,
        (eventName, payload) => {
          if (closed || res.writableEnded || res.destroyed) {
            cleanup();
            return false;
          }
          // Backpressure drops frames, NEVER actions or state transitions
          if (
            eventName === "frame" &&
            (res.writableNeedDrain || res.writableLength > VIEWER_BACKPRESSURE_BUFFER_BYTES)
          ) {
            return false;
          }
          try {
            res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
            return true;
          } catch {
            cleanup();
            return false;
          }
        },
        {
          fps: parseOptNum("fps"),
          quality: parseOptNum("quality"),
          maxWidth: parseOptNum("maxWidth"),
          maxHeight: parseOptNum("maxHeight"),
        }
      );

      heartbeatTimer = setInterval(() => {
        if (closed || res.writableEnded || res.destroyed) {
          cleanup();
          return;
        }
        try {
          res.write(`: heartbeat ${Date.now()}\n\n`);
        } catch {
          cleanup();
        }
      }, 15_000);
      if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
      return;
    }

    // 3g. POST /browser/live/takeover route (start/end owner takeover, privacy pause, approval badge)
    if (req.method === "POST" && url.pathname === "/browser/live/takeover") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      req.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > 64 * 1024) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Payload too large" }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", async () => {
        let body: {
          ownerKey?: string;
          action?: string;
          reason?: string;
          credentialPrivacy?: boolean;
          paused?: boolean;
          waitingApproval?: boolean;
          threadId?: string;
        };
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body" }));
          return;
        }

        const action = typeof body.action === "string" ? body.action.trim() : "";
        const ownerKey =
          typeof body.ownerKey === "string" && body.ownerKey.trim()
            ? body.ownerKey.trim()
            : undefined;
        try {
          if (action === "start") {
            const out = await browserManager.startTakeover(ownerKey, {
              reason: typeof body.reason === "string" ? body.reason : undefined,
              credentialPrivacy: body.credentialPrivacy === true,
              threadId: typeof body.threadId === "string" ? body.threadId : undefined,
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(out));
            return;
          }
          if (action === "end") {
            const out = await browserManager.endTakeover(ownerKey, {
              threadId: typeof body.threadId === "string" ? body.threadId : undefined,
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(out));
            return;
          }
          if (action === "privacy") {
            const out = await browserManager.setLivePrivacy(
              ownerKey,
              body.paused === true,
              typeof body.reason === "string" ? body.reason : undefined
            );
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(out));
            return;
          }
          if (action === "approval_state") {
            browserManager.setWaitingApproval(ownerKey, body.waitingApproval === true);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ success: true, waitingApproval: body.waitingApproval === true })
            );
            return;
          }
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error:
                'Invalid takeover action (expected "start", "end", "privacy", or "approval_state")',
            })
          );
        } catch (err: unknown) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              success: false,
              error: err instanceof Error ? err.message : String(err),
            })
          );
        }
      });
      return;
    }

    // 3h. POST /browser/live/input route (CDP Input dispatch during takeover; NEVER logs keystrokes)
    if (req.method === "POST" && url.pathname === "/browser/live/input") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      req.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > 64 * 1024) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Payload too large" }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", async () => {
        let body: { ownerKey?: string; event?: LiveInputEvent };
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body" }));
          return;
        }
        if (!body.event || typeof body.event !== "object" || typeof body.event.kind !== "string") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "event object with kind is required" }));
          return;
        }
        const ownerKey =
          typeof body.ownerKey === "string" && body.ownerKey.trim()
            ? body.ownerKey.trim()
            : undefined;
        const result = await browserManager.dispatchLiveInput(ownerKey, body.event);
        const status = result.success ? 200 : result.httpStatus || 500;
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      });
      return;
    }

    // 4. POST /execute route
    if (req.method === "POST" && url.pathname === "/execute") {
      // PRE-PARSE authentication check: verify before reading body
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      // Read body
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB

      req.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Payload too large" }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", async () => {
        let body: {
          tool?: string;
          args?: Record<string, unknown>;
          capability?: GitCapability;
          mergeGrant?: MergeGrant;
          ownerKey?: string;
          browserPolicy?: BrowserRequestPolicy;
          taintedByWebContent?: boolean;
        };
        try {
          const rawText = Buffer.concat(chunks).toString("utf8");
          body = JSON.parse(rawText);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body" }));
          return;
        }

        // Owner-approved local host allowlist is server-owned state: web-tainted turns and
        // model args cannot add entries; the manager's settings-loaded list wins.
        if (body.browserPolicy) {
          body.browserPolicy.localHostAllowlist = Array.from(
            browserManager.getLocalHostAllowlist()
          );
        }

        const tool = String(body.tool ?? "");
        const toolArgs = body.args || {};
        const ownerKey =
          typeof body.ownerKey === "string" && body.ownerKey.trim()
            ? body.ownerKey.trim()
            : undefined;
        const isTemporaryBrowserPolicy =
          body.browserPolicy?.temporary === true ||
          (typeof ownerKey === "string" && ownerKey.startsWith("temp-")) ||
          (typeof body.browserPolicy?.threadId === "string" &&
            body.browserPolicy.threadId.startsWith("temp-"));
        const skipBrowserAuditLog =
          isTemporaryBrowserPolicy || body.browserPolicy?.skipAuditLog === true;
        if (isTemporaryBrowserPolicy && body.browserPolicy) {
          body.browserPolicy.profileMode = "ephemeral";
          body.browserPolicy.skipAuditLog = true;
          body.browserPolicy.temporary = true;
        } else if (isTemporaryBrowserPolicy) {
          body.browserPolicy = {
            profileMode: "ephemeral",
            skipAuditLog: true,
            temporary: true,
          };
        }

        // Hardcoded browser profile-path denylist (Rung 3): hard-blocked regardless of approvals.
        const profileDenylist = checkBrowserProfilePathDenylist(tool, toolArgs);
        if (profileDenylist.denied) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: profileDenylist.reason || "Access to browser profile path is hard-blocked.",
              code: profileDenylist.code,
              reason: profileDenylist.reason,
            })
          );
          return;
        }

        // Dual-layer approval gate: verify destructive host actions, gated browser actions,
        // and web-tainted host mutations. The approval header must carry a bridge-issued token
        // bound to this exact tool + payload (Board #131).
        const classification = isDestructiveHostAction(tool, toolArgs);
        const browserClassification = isBrowserTool(tool)
          ? classifyBrowserAction(
              tool,
              toolArgs,
              browserManager.getClassificationContext(ownerKey, body.browserPolicy)
            )
          : null;
        const taintClassification =
          body.taintedByWebContent === true ? classifyHostActionForTaint(tool, toolArgs) : null;
        const taintEscalated = Boolean(taintClassification?.isMutating);

        if (browserClassification?.hardBlocked) {
          if (!skipBrowserAuditLog) {
            browserManager.appendAuditLog({
              ts: new Date().toISOString(),
              threadId: body.browserPolicy?.threadId,
              ownerKey: ownerKey || "__default__",
              sessionId: browserManager.getSessionId(ownerKey),
              tool,
              action: typeof toolArgs.action === "string" ? toolArgs.action : undefined,
              domain: browserClassification.targetDomain,
              url: browserClassification.targetUrl,
              elementRef: browserClassification.elementRef,
              elementName: browserClassification.elementName,
              gated: true,
              decision: "blocked",
              outcome: "blocked",
              error: browserClassification.reason,
            });
          }
          if (browserClassification.code === "CREDENTIAL_FIELD_BLOCKED") {
            void browserManager.setLivePrivacy(
              ownerKey,
              true,
              "Credential field blocked — live frame paused and blurred for privacy."
            );
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                success: false,
                ok: false,
                code: browserClassification.code,
                handoffRequired: true,
                privacyBlurred: true,
                error: browserClassification.reason,
              })
            );
            return;
          }
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: browserClassification.reason || "Browser action hard-blocked by policy",
              code: browserClassification.code,
              reason: browserClassification.reason,
            })
          );
          return;
        }

        const explicitSessionGrantApproval =
          isBrowserTool(tool) &&
          body.browserPolicy?.allowDomainForSession === true &&
          Boolean(req.headers["x-host-approval-id"]);
        const requiresApproval =
          classification.isDestructive ||
          Boolean(browserClassification?.requiresApproval) ||
          taintEscalated ||
          explicitSessionGrantApproval;
        const gateReason =
          classification.reason ||
          browserClassification?.reason ||
          taintClassification?.reason ||
          (taintEscalated
            ? `Cross-lane taint escalation: web content was ingested in this turn; '${tool}' requires explicit owner approval.`
            : undefined);

        let verifiedApprovalNonce: string | undefined;

        if (requiresApproval) {
          const rawApproval = req.headers["x-host-approval-id"];
          const approvalToken = Array.isArray(rawApproval) ? rawApproval[0] : rawApproval;

          if (!approvalToken || typeof approvalToken !== "string" || !approvalToken.trim()) {
            if (isBrowserTool(tool)) {
              browserManager.setWaitingApproval(ownerKey, true);
              if (!skipBrowserAuditLog) {
                browserManager.appendAuditLog({
                  ts: new Date().toISOString(),
                  threadId: body.browserPolicy?.threadId,
                  ownerKey: ownerKey || "__default__",
                  sessionId: browserManager.getSessionId(ownerKey),
                  tool,
                  action: typeof toolArgs.action === "string" ? toolArgs.action : undefined,
                  domain: browserClassification?.targetDomain,
                  url: browserClassification?.targetUrl,
                  elementRef: browserClassification?.elementRef,
                  elementName: browserClassification?.elementName,
                  gated: true,
                  decision: "denied",
                  outcome: "blocked",
                  error: "Missing X-Host-Approval-Id header",
                });
              }
            }
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: isBrowserTool(tool)
                  ? "Browser action requires explicit approval header (X-Host-Approval-Id)"
                  : taintEscalated && !classification.isDestructive
                    ? "Web-tainted host action requires explicit approval header (X-Host-Approval-Id)"
                    : "Destructive host action requires explicit approval header (X-Host-Approval-Id)",
                reason: gateReason,
                approvalRequired: true,
                ...(browserClassification
                  ? {
                      category: browserClassification.category,
                      targetDomain: browserClassification.targetDomain,
                      targetUrl: browserClassification.targetUrl,
                    }
                  : {}),
              })
            );
            return;
          }

          const verification = verifyApprovalToken(sharedSecret, approvalToken, tool, toolArgs);
          if (!verification.ok) {
            const detail =
              verification.reason === "expired"
                ? "Approval token expired (tokens are valid for at most 5 minutes)"
                : verification.reason === "over_ttl"
                  ? "Approval token exceeds the maximum 5-minute TTL"
                  : verification.reason === "signature"
                    ? "Approval token does not match this tool + payload"
                    : "Approval token invalid (malformed or not issued by the bridge)";
            if (isBrowserTool(tool)) {
              if (!skipBrowserAuditLog) {
                browserManager.appendAuditLog({
                  ts: new Date().toISOString(),
                  threadId: body.browserPolicy?.threadId,
                  ownerKey: ownerKey || "__default__",
                  sessionId: browserManager.getSessionId(ownerKey),
                  tool,
                  action: typeof toolArgs.action === "string" ? toolArgs.action : undefined,
                  domain: browserClassification?.targetDomain,
                  url: browserClassification?.targetUrl,
                  elementRef: browserClassification?.elementRef,
                  elementName: browserClassification?.elementName,
                  gated: true,
                  decision: "denied",
                  outcome: "blocked",
                  error: detail,
                });
              }
            }
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: detail,
                reason: gateReason,
              })
            );
            return;
          }

          pruneOldApprovals();
          if (consumedApprovals.has(verification.nonce)) {
            if (isBrowserTool(tool)) {
              if (!skipBrowserAuditLog) {
                browserManager.appendAuditLog({
                  ts: new Date().toISOString(),
                  threadId: body.browserPolicy?.threadId,
                  ownerKey: ownerKey || "__default__",
                  sessionId: browserManager.getSessionId(ownerKey),
                  tool,
                  action: typeof toolArgs.action === "string" ? toolArgs.action : undefined,
                  domain: browserClassification?.targetDomain,
                  url: browserClassification?.targetUrl,
                  elementRef: browserClassification?.elementRef,
                  elementName: browserClassification?.elementName,
                  gated: true,
                  approvalNonce: verification.nonce,
                  decision: "denied",
                  outcome: "blocked",
                  error: `Approval ID already consumed: ${verification.nonce}`,
                });
              }
            }
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: `Approval ID already consumed: ${verification.nonce}`,
                approvalId: verification.nonce,
              })
            );
            return;
          }

          // Mark consumed immediately (single-use, keyed on the token nonce)
          consumedApprovals.set(verification.nonce, Date.now());
          verifiedApprovalNonce = verification.nonce;
        }

        const browserExecMeta: BrowserExecuteMeta | undefined = isBrowserTool(tool)
          ? {
              policy: body.browserPolicy,
              gated: requiresApproval,
              approved: Boolean(verifiedApprovalNonce),
              approvalNonce: verifiedApprovalNonce,
              elementName: browserClassification?.elementName,
              targetDomain: browserClassification?.targetDomain,
            }
          : undefined;
        const onCancelRegister = ownerKey
          ? (cancel: () => void) => registerSyncCancel(ownerKey, cancel)
          : undefined;

        try {
          const result = await handleToolExecution(
            tool,
            toolArgs,
            res,
            body.capability,
            gitConfig,
            body.mergeGrant,
            onCancelRegister,
            ownerKey,
            browserManager,
            browserExecMeta
          );
          if (result !== undefined && !res.writableEnded) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(result));
          }
        } catch (err: unknown) {
          if (!res.writableEnded) {
            const message = err instanceof Error ? err.message : undefined;
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: message || "Internal server error" }));
          }
        }
      });

      return;
    }

    // 5. POST /execute-async route: start a daemon-owned job, return job id immediately.
    if (req.method === "POST" && url.pathname === "/execute-async") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5 MB

      req.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Payload too large" }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", async () => {
        let body: {
          tool?: string;
          args?: Record<string, unknown>;
          capability?: GitCapability;
          mergeGrant?: MergeGrant;
          ownerKey?: string;
          browserPolicy?: BrowserRequestPolicy;
          taintedByWebContent?: boolean;
        };
        try {
          const rawText = Buffer.concat(chunks).toString("utf8");
          body = JSON.parse(rawText);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body" }));
          return;
        }

        // Owner-approved local host allowlist is server-owned state: web-tainted turns and
        // model args cannot add entries; the manager's settings-loaded list wins.
        if (body.browserPolicy) {
          body.browserPolicy.localHostAllowlist = Array.from(
            browserManager.getLocalHostAllowlist()
          );
        }

        const tool = String(body.tool ?? "");
        const toolArgs = body.args || {};
        const ownerKey =
          typeof body.ownerKey === "string" && body.ownerKey.trim()
            ? body.ownerKey.trim()
            : undefined;
        const isTemporaryBrowserPolicy =
          body.browserPolicy?.temporary === true ||
          (typeof ownerKey === "string" && ownerKey.startsWith("temp-")) ||
          (typeof body.browserPolicy?.threadId === "string" &&
            body.browserPolicy.threadId.startsWith("temp-"));
        if (isTemporaryBrowserPolicy && body.browserPolicy) {
          body.browserPolicy.profileMode = "ephemeral";
          body.browserPolicy.skipAuditLog = true;
          body.browserPolicy.temporary = true;
        } else if (isTemporaryBrowserPolicy) {
          body.browserPolicy = {
            profileMode: "ephemeral",
            skipAuditLog: true,
            temporary: true,
          };
        }

        // Hardcoded browser profile-path denylist (Rung 3): hard-blocked regardless of approvals.
        const profileDenylist = checkBrowserProfilePathDenylist(tool, toolArgs);
        if (profileDenylist.denied) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: profileDenylist.reason || "Access to browser profile path is hard-blocked.",
              code: profileDenylist.code,
              reason: profileDenylist.reason,
            })
          );
          return;
        }

        // Destructive + gated browser + web-taint classification applied at START
        // before the job runs. No execution happens without approval. The
        // approval header must carry a bridge-issued token bound to this exact
        // tool + payload (Board #131).
        const classification = isDestructiveHostAction(tool, toolArgs);
        const browserClassification = isBrowserTool(tool)
          ? classifyBrowserAction(
              tool,
              toolArgs,
              browserManager.getClassificationContext(ownerKey, body.browserPolicy)
            )
          : null;
        const taintClassification =
          body.taintedByWebContent === true ? classifyHostActionForTaint(tool, toolArgs) : null;
        const taintEscalated = Boolean(taintClassification?.isMutating);

        if (browserClassification?.hardBlocked) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: browserClassification.reason || "Browser action hard-blocked by policy",
              code: browserClassification.code,
              reason: browserClassification.reason,
            })
          );
          return;
        }

        const explicitSessionGrantApproval =
          isBrowserTool(tool) &&
          body.browserPolicy?.allowDomainForSession === true &&
          Boolean(req.headers["x-host-approval-id"]);
        const requiresApproval =
          classification.isDestructive ||
          Boolean(browserClassification?.requiresApproval) ||
          taintEscalated ||
          explicitSessionGrantApproval;
        const gateReason =
          classification.reason ||
          browserClassification?.reason ||
          taintClassification?.reason ||
          (taintEscalated
            ? `Cross-lane taint escalation: web content was ingested in this turn; '${tool}' requires explicit owner approval.`
            : undefined);

        let verifiedApprovalNonce: string | undefined;

        if (requiresApproval) {
          const rawApproval = req.headers["x-host-approval-id"];
          const approvalToken = Array.isArray(rawApproval) ? rawApproval[0] : rawApproval;

          if (!approvalToken || typeof approvalToken !== "string" || !approvalToken.trim()) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: isBrowserTool(tool)
                  ? "Browser action requires explicit approval header (X-Host-Approval-Id)"
                  : taintEscalated && !classification.isDestructive
                    ? "Web-tainted host action requires explicit approval header (X-Host-Approval-Id)"
                    : "Destructive host action requires explicit approval header (X-Host-Approval-Id)",
                reason: gateReason,
                approvalRequired: true,
                ...(browserClassification
                  ? {
                      category: browserClassification.category,
                      targetDomain: browserClassification.targetDomain,
                      targetUrl: browserClassification.targetUrl,
                    }
                  : {}),
              })
            );
            return;
          }

          const verification = verifyApprovalToken(sharedSecret, approvalToken, tool, toolArgs);
          if (!verification.ok) {
            const detail =
              verification.reason === "expired"
                ? "Approval token expired (tokens are valid for at most 5 minutes)"
                : verification.reason === "over_ttl"
                  ? "Approval token exceeds the maximum 5-minute TTL"
                  : verification.reason === "signature"
                    ? "Approval token does not match this tool + payload"
                    : "Approval token invalid (malformed or not issued by the bridge)";
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: detail,
                reason: gateReason,
              })
            );
            return;
          }

          pruneOldApprovals();
          if (consumedApprovals.has(verification.nonce)) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: `Approval ID already consumed: ${verification.nonce}`,
                approvalId: verification.nonce,
              })
            );
            return;
          }

          consumedApprovals.set(verification.nonce, Date.now());
          verifiedApprovalNonce = verification.nonce;
        }

        const browserExecMeta: BrowserExecuteMeta | undefined = isBrowserTool(tool)
          ? {
              policy: body.browserPolicy,
              gated: requiresApproval,
              approved: Boolean(verifiedApprovalNonce),
              approvalNonce: verifiedApprovalNonce,
              elementName: browserClassification?.elementName,
              targetDomain: browserClassification?.targetDomain,
            }
          : undefined;
        const timeoutMs = resolveAsyncTimeoutSeconds(toolArgs) * 1000;
        const rec = jobStore.create(tool, toolArgs, timeoutMs, ownerKey);

        // Fire-and-forget: the daemon owns execution independent of this request.
        // The job must never write to this HTTP response (it is already ended).
        const jobResponse: http.ServerResponse = {
          writeHead: () => jobResponse,
          end: () => jobResponse,
          writableEnded: true,
        } as unknown as http.ServerResponse;
        runAsyncJob(jobStore, rec, (t, a) =>
          handleToolExecution(
            t,
            a,
            jobResponse,
            body.capability,
            gitConfig,
            body.mergeGrant,
            undefined,
            ownerKey,
            browserManager,
            browserExecMeta
          )
        ).catch(() => {});

        res.writeHead(202, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jobId: rec.id, status: rec.status }));
      });

      return;
    }

    // 6a. POST /jobs/cancel-owner: stop reaping — cancel every in-flight job
    // owned by one thread/turn key and kill their process trees. Synchronous.
    if (req.method === "POST" && url.pathname === "/jobs/cancel-owner") {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        let ownerKey = "";
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          ownerKey = String(parsed?.ownerKey ?? "");
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body" }));
          return;
        }
        if (!ownerKey.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "ownerKey is required" }));
          return;
        }
        const trimmedOwner = ownerKey.trim();
        const cancelledAsync = jobStore.cancelOwnerJobs(trimmedOwner);
        const cancelledSync = cancelSyncOwnerExecutions(trimmedOwner);
        const cancelledBrowser = browserManager.cancelOwner(trimmedOwner);
        const cancelled = [...cancelledAsync, ...cancelledSync, ...cancelledBrowser];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ownerKey: trimmedOwner, cancelled, count: cancelled.length }));
      });
      return;
    }

    // 6b. POST /jobs/:id/cancel: kill the job's ENTIRE process tree, not just
    // the shell wrapper. Stamp the record cancelled.
    if (req.method === "POST" && /^\/jobs\/[A-Za-z0-9-]+\/cancel$/.test(url.pathname)) {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const jobId = url.pathname.split("/")[2];
      const rec = jobStore.get(jobId);
      if (!rec) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `Job not found: ${jobId}` }));
        return;
      }
      const cancelledNow = jobStore.cancelJob(jobId);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jobId,
          cancelled: cancelledNow,
          status: jobStore.get(jobId)?.status,
        })
      );
      return;
    }

    // 6. GET /jobs/:id route: pollable status.
    if (req.method === "GET" && /^\/jobs\/[A-Za-z0-9-]+$/.test(url.pathname)) {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const jobId = url.pathname.split("/")[2];
      const rec = jobStore.get(jobId);
      if (!rec) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `Job not found: ${jobId}` }));
        return;
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jobId: rec.id,
          tool: rec.tool,
          status: rec.status,
          ownerKey: rec.ownerKey,
          createdAt: rec.createdAt,
          startedAt: rec.startedAt,
          finishedAt: rec.finishedAt,
          exitCode: rec.exitCode,
          timedOut: rec.timedOut,
          error: rec.error,
          timeoutMs: rec.timeoutMs,
        })
      );
      return;
    }

    // 7. GET /jobs/:id/output route: spool offset reads (page through output).
    if (req.method === "GET" && /^\/jobs\/[A-Za-z0-9-]+\/output$/.test(url.pathname)) {
      const authHeader = req.headers["x-host-runner-secret"];
      const secretStr = Array.isArray(authHeader) ? authHeader[0] : authHeader;

      if (!constantTimeSecretEquals(secretStr, sharedSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      const parts = url.pathname.split("/");
      const jobId = parts[2];
      const rec = jobStore.get(jobId);
      if (!rec) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `Job not found: ${jobId}` }));
        return;
      }

      const stream = url.searchParams.get("stream") === "stderr" ? "stderr" : "stdout";
      const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
      const limit = Math.max(1, parseInt(url.searchParams.get("limit") || "65536", 10) || 65536);
      const slice = jobStore.readSpool(jobId, stream, offset, limit);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jobId,
          stream,
          chunk: slice.chunk,
          nextOffset: slice.nextOffset,
          totalLength: slice.totalLength,
          status: rec.status,
        })
      );
      return;
    }

    // 404 for unknown endpoints
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found" }));
  });

  return {
    server,
    browserManager,
    start: () =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve();
        });
      }),
    stop: () =>
      new Promise<void>((resolve) => {
        for (const closeStream of Array.from(activeLiveStreams)) {
          try {
            closeStream();
          } catch {}
        }
        activeLiveStreams.clear();
        cancelAllSyncExecutions();
        jobStore.interruptActive();
        void browserManager.shutdown().finally(() => {
          server.close(() => resolve());
        });
      }),
  };
}

export interface HostToolResult {
  success?: boolean;
  error?: string;
  stdout?: string;
  stderr?: string;
  output?: string;
  exitCode?: number;
  [key: string]: unknown;
}

export async function handleToolExecution(
  tool: string,
  args: Record<string, unknown>,
  res: http.ServerResponse,
  capability?: GitCapability,
  gitConfig?: BridgeGitConfig,
  mergeGrant?: MergeGrant,
  onCancelRegister?: (cancel: () => void) => () => void,
  ownerKey?: string,
  browserManager?: BrowserManager,
  browserExecMeta?: BrowserExecuteMeta
): Promise<HostToolResult | undefined> {
  if (tool.startsWith("host_git_")) {
    return await executeGitVerb(tool, args, capability, gitConfig, mergeGrant);
  }

  if (isBrowserTool(tool)) {
    if (!browserManager) {
      return { success: false, error: "Browser manager is not initialized on host-runner." };
    }
    return (await browserManager.execute(tool, args, ownerKey, browserExecMeta)) as HostToolResult;
  }

  // Defense-in-depth hardcoded browser profile-path denylist check inside tool executor.
  const profileDenylist = checkBrowserProfilePathDenylist(tool, args);
  if (profileDenylist.denied) {
    return {
      success: false,
      code: profileDenylist.code,
      error: profileDenylist.reason || "Access to browser profile path is hard-blocked.",
    };
  }

  let effectiveCwd = process.cwd();
  if (args && args.cwd && typeof args.cwd === "string" && args.cwd.trim()) {
    if (!fs.existsSync(args.cwd) || !fs.statSync(args.cwd).isDirectory()) {
      return { success: false, error: `Directory not found: ${args.cwd}` };
    }
    effectiveCwd = args.cwd;
  }

  if (tool === "host_run_powershell") {
    const command = String(args?.command || "");
    const dialect = checkCommandDialect(command, "powershell");
    if (!dialect.ok) {
      return { success: false, error: dialect.reason };
    }
    let timeoutSeconds = 240;
    if (typeof args?.timeoutSeconds === "number" && !isNaN(args.timeoutSeconds)) {
      timeoutSeconds = Math.max(1, Math.min(600, Math.floor(args.timeoutSeconds)));
    }

    return new Promise((resolve) => {
      const proc = spawnWrappedPowerShell(command, effectiveCwd);
      const stdoutDecoder = new TextDecoder("utf-8", { fatal: false });
      const stderrDecoder = new TextDecoder("utf-8", { fatal: false });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let cancelled = false;
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let graceTimer: NodeJS.Timeout | null = null;
      let unregisterCancel: (() => void) | null = null;

      const clearTimers = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (graceTimer) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
      };

      const settle = (code: number | null, errMessage?: string) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (unregisterCancel) {
          try {
            unregisterCancel();
          } catch {}
          unregisterCancel = null;
        }
        stdout += stripNulAndSanitizeUtf8(stdoutDecoder.decode());
        stderr += stripNulAndSanitizeUtf8(stderrDecoder.decode());
        try {
          proc.stdout?.destroy();
        } catch {}
        try {
          proc.stderr?.destroy();
        } catch {}

        if (errMessage && !timedOut && !cancelled) {
          resolve({
            success: false,
            exitCode: -1,
            error: errMessage,
            stdout: clampCommandOutput(stdout, MAX_OUTPUT_CHARS),
            stderr: clampCommandOutput(stderr, MAX_OUTPUT_CHARS),
            output: clampCommandOutput(
              [stdout, stderr].filter(Boolean).join("\n"),
              MAX_OUTPUT_CHARS
            ),
            truncated: false,
            originalLength: stdout.length + stderr.length,
          });
          return;
        }

        let combined = stdout;
        if (stderr) {
          if (combined) combined += "\n";
          combined += stderr;
        }

        const originalLength = combined.length;
        const truncated = originalLength > MAX_OUTPUT_CHARS;
        const clampedOutput = clampCommandOutput(combined, MAX_OUTPUT_CHARS);
        const clampedStdout = clampCommandOutput(stdout, MAX_OUTPUT_CHARS);
        const clampedStderr = clampCommandOutput(stderr, MAX_OUTPUT_CHARS);
        const exitCode = code ?? (code === null ? -1 : 0);

        if (cancelled) {
          resolve({
            success: false,
            cancelled: true,
            exitCode,
            stdout: clampedStdout,
            stderr: clampedStderr,
            output: clampedOutput,
            truncated,
            originalLength,
            error: "Command cancelled (owner task stopped).",
          });
        } else if (timedOut) {
          resolve({
            success: false,
            timedOut: true,
            timeoutSeconds,
            exitCode,
            stdout: clampedStdout,
            stderr: clampedStderr,
            output: clampedOutput,
            truncated,
            originalLength,
            error: `Command timed out after ${timeoutSeconds}s (process tree terminated).`,
          });
        } else {
          resolve({
            success: exitCode === 0,
            exitCode,
            stdout: clampedStdout,
            stderr: clampedStderr,
            output: clampedOutput,
            truncated,
            originalLength,
          });
        }
      };

      const armGraceTimer = (exitCode: number | null) => {
        if (settled || graceTimer) return;
        graceTimer = setTimeout(() => {
          killPowerShellProcessTree(proc);
          settle(exitCode);
        }, POST_KILL_GRACE_MS);
        if (typeof graceTimer.unref === "function") graceTimer.unref();
      };

      if (onCancelRegister) {
        unregisterCancel = onCancelRegister(() => {
          if (settled || cancelled) return;
          cancelled = true;
          clearTimers();
          killPowerShellProcessTree(proc);
          armGraceTimer(-1);
        });
      }

      proc.stdout?.on("data", (d: Buffer) => {
        if (settled) return;
        stdout += stripNulAndSanitizeUtf8(stdoutDecoder.decode(d, { stream: true }));
      });

      proc.stderr?.on("data", (d: Buffer) => {
        if (settled) return;
        stderr += stripNulAndSanitizeUtf8(stderrDecoder.decode(d, { stream: true }));
      });

      timer = setTimeout(() => {
        if (settled || cancelled) return;
        timedOut = true;
        killPowerShellProcessTree(proc);
        armGraceTimer(-1);
      }, timeoutSeconds * 1000);
      if (typeof timer.unref === "function") timer.unref();

      proc.on("exit", (code) => {
        armGraceTimer(code ?? -1);
      });

      proc.on("close", (code) => {
        settle(code);
      });

      proc.on("error", (err) => {
        settle(-1, err.message);
      });
    });
  }

  if (tool === "host_read_file") {
    const hasPath = typeof args?.path === "string" && args.path.trim().length > 0;
    const hasPaths = args?.paths !== undefined && args?.paths !== null;

    if (hasPath && hasPaths) {
      return {
        success: false,
        error: "Provide exactly one of 'path' or 'paths', not both.",
      };
    }

    if (!hasPath && !hasPaths) {
      return {
        success: false,
        error: "Provide exactly one of 'path' or 'paths'.",
      };
    }

    if (hasPaths) {
      if (
        !Array.isArray(args.paths) ||
        args.paths.length === 0 ||
        !args.paths.every((p) => typeof p === "string" && p.trim().length > 0)
      ) {
        return {
          success: false,
          error: "'paths' must be a non-empty array of file or directory path strings.",
        };
      }
      const maxTotalChars =
        typeof args?.max_total_chars === "number" && Number.isFinite(args.max_total_chars)
          ? args.max_total_chars
          : undefined;
      return readMultipleFiles(args.paths as string[], effectiveCwd, {
        maxTotalChars,
        maxFileBytes: MAX_FILE_READ_BYTES,
      }) as unknown as HostToolResult;
    }

    const rawPath = String(args?.path || "");
    const resolvedPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(effectiveCwd, rawPath);

    if (!fs.existsSync(resolvedPath)) {
      return { success: false, error: `File not found: ${rawPath}` };
    }

    const stats = fs.statSync(resolvedPath);
    if (stats.isDirectory()) {
      return {
        success: false,
        error: `Path is a directory: ${rawPath}. Pass it via paths: ["${rawPath}"] to read a directory tree.`,
      };
    }
    if (stats.size > MAX_FILE_READ_BYTES) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: `File exceeds 2MB limit: ${rawPath} (${stats.size} bytes)` })
      );
      return undefined;
    }

    const rawBuf = fs.readFileSync(resolvedPath);
    const probeLen = Math.min(rawBuf.length, 8192);
    if (rawBuf.subarray(0, probeLen).includes(0)) {
      return {
        success: false,
        error: `Binary file cannot be read as UTF-8 text: ${rawPath} (${stats.size} bytes)`,
      };
    }
    const decoded = new TextDecoder("utf-8", { fatal: false }).decode(rawBuf);
    const content = decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
    const allLines = content.split(/\r?\n/);

    const start_line =
      typeof args?.start_line === "number"
        ? args.start_line
        : args?.start_line !== undefined && args?.start_line !== null
          ? parseInt(String(args.start_line), 10)
          : undefined;
    const end_line =
      typeof args?.end_line === "number"
        ? args.end_line
        : args?.end_line !== undefined && args?.end_line !== null
          ? parseInt(String(args.end_line), 10)
          : undefined;
    const offset =
      typeof args?.offset === "number"
        ? args.offset
        : args?.offset !== undefined && args?.offset !== null
          ? parseInt(String(args.offset), 10)
          : undefined;
    const limit =
      typeof args?.limit === "number"
        ? args.limit
        : args?.limit !== undefined && args?.limit !== null
          ? parseInt(String(args.limit), 10)
          : undefined;

    const start = start_line
      ? Math.max(1, start_line)
      : offset !== undefined
        ? Math.max(1, offset === 0 ? 1 : offset)
        : 1;
    const end = end_line
      ? Math.min(allLines.length, end_line)
      : limit !== undefined
        ? Math.min(allLines.length, start + limit - 1)
        : allLines.length;

    const slice = allLines.slice(start - 1, end);
    const formatted = slice.map((line, idx) => `${start + idx} | ${line}`).join("\n");
    return {
      success: true,
      path: rawPath,
      total_lines: allLines.length,
      total_bytes: stats.size,
      showing_lines: `${start}-${end}`,
      has_more: end < allLines.length,
      next_start_line: end < allLines.length ? end + 1 : null,
      truncated: false,
      content: formatted,
    };
  }

  if (tool === "host_read_image") {
    const rawPath = typeof args?.path === "string" ? args.path : "";
    return readHostImage(rawPath, effectiveCwd) as unknown as HostToolResult;
  }

  if (tool === "host_write_file") {
    const rawPath = String(args?.path || "");
    const rawContent = String(args?.content ?? "");
    const content = rawContent.startsWith("\uFEFF") ? rawContent.slice(1) : rawContent;
    const resolvedPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(effectiveCwd, rawPath);

    let preImageExists = false;
    let preImageContent: string | null = null;
    let preImageTruncated = false;
    let preImageSha256: string | null = null;

    if (fs.existsSync(resolvedPath)) {
      preImageExists = true;
      try {
        const rawBytes = fs.readFileSync(resolvedPath);
        preImageSha256 = crypto.createHash("sha256").update(rawBytes).digest("hex");
        const fullText = rawBytes.toString("utf8");
        const origLen = fullText.length;
        if (origLen > MAX_OUTPUT_CHARS) {
          preImageContent = fullText.slice(0, MAX_OUTPUT_CHARS);
          preImageTruncated = true;
        } else {
          preImageContent = fullText;
          preImageTruncated = false;
        }
      } catch {
        preImageContent = null;
      }
    }

    const parent = path.dirname(resolvedPath);
    if (parent && !fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true });
    }

    fs.writeFileSync(resolvedPath, content, "utf8");
    return {
      success: true,
      path: rawPath,
      preImageExists,
      preImageContent,
      preImageTruncated,
      preImageSha256,
    };
  }

  if (tool === "host_replace_string") {
    const rawPath = String(args?.path || "");
    const oldString = typeof args?.oldString === "string" ? args.oldString : "";
    const newString = typeof args?.newString === "string" ? args.newString : "";
    const replaceAll = args?.replaceAll === true;
    const resolvedPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(effectiveCwd, rawPath);

    if (!rawPath) {
      return { success: false, error: "path is required" };
    }
    if (!fs.existsSync(resolvedPath)) {
      return { success: false, error: `File not found: ${rawPath}` };
    }
    const stats = fs.statSync(resolvedPath);
    if (stats.size > MAX_FILE_READ_BYTES) {
      return { success: false, error: `File exceeds 2MB limit: ${rawPath} (${stats.size} bytes)` };
    }

    const rawBytes = fs.readFileSync(resolvedPath);
    const preImageSha256 = crypto.createHash("sha256").update(rawBytes).digest("hex");
    const fullText = new TextDecoder("utf-8", { fatal: false }).decode(rawBytes);
    const hadBom = fullText.startsWith("\uFEFF");
    const preImageTruncated = fullText.length > MAX_OUTPUT_CHARS;
    const preImageContent = preImageTruncated ? fullText.slice(0, MAX_OUTPUT_CHARS) : fullText;

    const applied = applyReplaceString(fullText, oldString, newString, replaceAll);
    if (!applied.success || typeof applied.content !== "string") {
      return {
        success: false,
        error: applied.error || "replace failed",
        occurrences: applied.occurrences,
      };
    }

    const nextContent =
      hadBom && !applied.content.startsWith("\uFEFF")
        ? `\uFEFF${applied.content}`
        : applied.content;
    fs.writeFileSync(resolvedPath, nextContent, "utf8");
    return {
      success: true,
      path: rawPath,
      replacements: applied.replacements,
      occurrences: applied.occurrences,
      preImageExists: true,
      preImageContent,
      preImageTruncated,
      preImageSha256,
    };
  }

  if (tool === "host_list_dir") {
    const rawPath = String(args?.path || ".");
    const resolvedPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(effectiveCwd, rawPath);

    if (!fs.existsSync(resolvedPath)) {
      return { success: false, error: `Path not found: ${rawPath}` };
    }

    const entries = fs.readdirSync(resolvedPath, { withFileTypes: true });
    const originalCount = entries.length;
    const truncated = originalCount > MAX_LIST_DIR_ITEMS;
    const items = entries.slice(0, MAX_LIST_DIR_ITEMS).map((entry) => {
      let size = 0;
      let lastWriteTime = "";
      try {
        const s = fs.statSync(path.join(resolvedPath, entry.name));
        size = s.size;
        lastWriteTime = s.mtime.toISOString();
      } catch {}
      return {
        name: entry.name,
        length: size,
        lastWriteTime,
        isDirectory: entry.isDirectory(),
      };
    });

    return {
      success: true,
      items,
      truncated,
      originalCount,
    };
  }

  if (tool === "host_delete_path") {
    const rawPath = String(args?.path || "");
    const resolvedPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(effectiveCwd, rawPath);

    if (!fs.existsSync(resolvedPath)) {
      return { success: false, error: `Path not found: ${rawPath}` };
    }

    const stats = fs.statSync(resolvedPath);
    if (stats.isDirectory() && args?.recursive !== true) {
      return { success: false, error: "Directory deletion requires recursive: true" };
    }

    if (stats.isDirectory()) {
      fs.rmSync(resolvedPath, { recursive: true, force: true });
    } else {
      fs.rmSync(resolvedPath, { force: true });
    }

    return {
      success: true,
      path: rawPath,
    };
  }

  return { error: `Unknown host tool: ${tool}` };
}
