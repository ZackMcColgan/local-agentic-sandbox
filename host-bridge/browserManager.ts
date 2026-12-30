/**
 * Browser Worker Supervisor & Session Manager (Rung 1-2)
 *
 * Manages per-ownerKey supervised browserWorker child processes under host-runner:
 * - Binds every ephemeral headless Chromium session to an ownerKey.
 * - Tears down worker + Chromium process tree synchronously on cancelOwner() (/jobs/cancel-owner)
 *   and on daemon shutdown, preventing orphaned Chromium processes.
 * - Reaps idle sessions after idleTimeoutMs (default 15 minutes; 30 minutes during handoff).
 * - Recovers transparently if a worker crashes mid-session by reopening lastUrl.
 * - Maintains per-ownerKey ref metadata cache & session domain allowlist for dual-layer
 *   approval enforcement in host-bridge/server.ts.
 * - Appends structured audit records to browser-ops.jsonl (never logging typed values).
 * - Strips untrusted model args such as allowLoopbackPorts and _policy.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawn, type ChildProcess } from "node:child_process";
import {
  normalizeDomainHost,
  type BrowserClassificationContext,
  type BrowserElementMetadata,
} from "./browserClassifier";
import { resolveDefaultDedicatedProfileDir, type BrowserProfileMode } from "./browserWorker";
import { parseAllowedLoopbackPorts } from "./ssrfGuard";

export const BROWSER_RUNG1_TOOL_NAMES: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_screenshot",
  "browser_tabs",
  "browser_session",
]);

export const BROWSER_ALL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_act",
  "browser_screenshot",
  "browser_tabs",
  "browser_session",
]);

export function isBrowserTool(tool: string): boolean {
  return BROWSER_ALL_TOOL_NAMES.has(tool);
}

export const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_BROWSER_HANDOFF_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_BROWSER_RPC_TIMEOUT_MS = 45_000;
const WORKER_READY_TIMEOUT_MS = 15_000;
const DEFAULT_OWNER_KEY = "__default__";

export function resolveDefaultBrowserAuditLogPath(): string {
  if (process.env.HOST_BROWSER_AUDIT_LOG_PATH?.trim()) {
    return process.env.HOST_BROWSER_AUDIT_LOG_PATH.trim();
  }
  if (process.platform === "win32") {
    return "C:\\AI\\ai-control\\logs\\browser-ops.jsonl";
  }
  return path.join(os.homedir(), ".local-agentic-sandbox", "logs", "browser-ops.jsonl");
}

export interface BrowserRequestPolicy {
  allowedDomains?: string[];
  enforceAllowlist?: boolean;
  allowDomainForSession?: boolean;
  threadId?: string;
  profileMode?: BrowserProfileMode;
  headed?: boolean;
}

export interface BrowserAuditLogEntry {
  ts: string;
  threadId?: string;
  ownerKey: string;
  sessionId?: string;
  tool: string;
  action?: string;
  domain?: string;
  url?: string;
  elementRef?: string;
  elementName?: string;
  gated: boolean;
  approvalNonce?: string;
  decision: "auto_allowed" | "approved" | "denied" | "blocked";
  outcome: "ok" | "error" | "blocked";
  error?: string;
}

export interface BrowserExecuteMeta {
  policy?: BrowserRequestPolicy;
  gated?: boolean;
  approved?: boolean;
  approvalNonce?: string;
  elementName?: string;
  targetDomain?: string;
}

export interface BrowserManagerOptions {
  /**
   * Explicit loopback port allowlist ONLY for local test-harness fixtures.
   * Empty by default. Also read from HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS.
   */
  allowLoopbackPorts?: readonly number[];
  /** Idle timeout before reaping a browser worker (default 15 minutes). */
  idleTimeoutMs?: number;
  /** Idle timeout for sessions awaiting owner handoff (default 30 minutes). */
  handoffTimeoutMs?: number;
  /** Per-RPC execution timeout (default 45s). */
  rpcTimeoutMs?: number;
  /** Optional explicit path to compiled browser-worker.cjs or browserWorker.ts. */
  workerScriptPath?: string;
  /** Optional explicit path to playwright-core module directory. */
  playwrightPath?: string;
  /** Optional explicit path to browser-ops.jsonl audit log. */
  auditLogPath?: string;
  /** Optional explicit quarantine base directory for downloads. */
  downloadBaseDir?: string;
  /** Optional explicit dedicated automation profile directory (defaults to %LOCALAPPDATA%\local-agentic-sandbox\browser-profiles\default). */
  dedicatedProfileDir?: string;
  /** Default profile mode when not specified in browserPolicy (default "ephemeral"). */
  defaultProfileMode?: BrowserProfileMode;
  /** Default headed mode when not specified in browserPolicy (default false). */
  defaultHeaded?: boolean;
}

export interface BrowserProfileResetResult {
  success: boolean;
  reset: boolean;
  existed: boolean;
  profilePath: string;
  error?: string;
}

/**
 * Safety invariant for Reset Browser Profile:
 * guarantees we ONLY ever delete a dedicated automation profile directory ending in
 * `browser-profiles\default` (never Chrome/Edge User Data, never a parent directory,
 * never home or %LOCALAPPDATA%).
 */
export function assertSafeDedicatedProfileResetTarget(targetDir: string): string {
  const resolved = path.resolve(targetDir);
  const normalized = resolved.replace(/\//g, "\\").toLowerCase();
  if (
    normalized.includes("\\google\\chrome\\user data") ||
    normalized.includes("\\microsoft\\edge\\user data")
  ) {
    throw new Error(`Refusing to reset non-automation browser profile path: ${resolved}`);
  }
  const suffix = "\\browser-profiles\\default";
  if (!normalized.endsWith(suffix)) {
    throw new Error(
      `Refusing to reset browser profile path outside dedicated automation directory (${resolved})`
    );
  }
  return resolved;
}

interface OwnerSessionState {
  allowedDomains: Set<string>;
  enforceAllowlist: boolean;
  refs: Map<string, BrowserElementMetadata>;
  currentUrl?: string;
  currentDomain?: string;
  activeElementInForm: boolean;
  handoffActive: boolean;
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface WorkerSession {
  sessionId: string;
  ownerKey: string;
  profileMode: BrowserProfileMode;
  headed: boolean;
  proc: ChildProcess;
  ready: Promise<void>;
  pending: Map<string, PendingRpc>;
  stdoutBuffer: string;
  stderrTail: string;
  lastActivityAt: number;
  lastUrl: string | null;
  intentionalClose: boolean;
}

/**
 * Kills a supervised worker process AND every descendant process (including Chromium
 * browser/renderer/GPU/utility children) synchronously so zero Chromium processes leak.
 */
export function killWorkerProcessTree(proc: ChildProcess): void {
  const pid = proc.pid;
  if (pid) {
    if (process.platform === "win32") {
      // Snapshot direct & nested descendants before killing root so any reparented
      // Chromium helper is also caught.
      const extraPids: number[] = [];
      try {
        const out = execSync(
          `powershell.exe -NoProfile -NonInteractive -Command "$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId; $queue = [System.Collections.Generic.Queue[int]]::new(); $queue.Enqueue(${pid}); $seen = @{}; while ($queue.Count -gt 0) { $cur = $queue.Dequeue(); foreach ($p in $all) { if ($p.ParentProcessId -eq $cur -and -not $seen.ContainsKey($p.ProcessId)) { $seen[$p.ProcessId] = $true; $queue.Enqueue([int]$p.ProcessId); Write-Output $p.ProcessId } } }"`,
          {
            encoding: "utf8",
            timeout: 3000,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
          }
        );
        for (const line of out.split(/\r?\n/)) {
          const parsed = Number.parseInt(line.trim(), 10);
          if (Number.isInteger(parsed) && parsed > 0) {
            extraPids.push(parsed);
          }
        }
      } catch {}

      try {
        execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore", timeout: 3000 });
      } catch {}

      for (const childPid of extraPids) {
        try {
          execSync(`taskkill /PID ${childPid} /T /F`, { stdio: "ignore", timeout: 2000 });
        } catch {}
      }
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {}
}

function resolveWorkerLaunchCommand(explicitScriptPath?: string): {
  command: string;
  args: string[];
} {
  const envScript = process.env.HOST_BROWSER_WORKER_SCRIPT?.trim();
  const bundledCandidates = [
    explicitScriptPath?.trim(),
    envScript,
    path.join(__dirname, "browser-worker.cjs"),
    path.join(__dirname, "dist", "browser-worker.cjs"),
    path.join(path.dirname(process.execPath), "browser-worker.cjs"),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of bundledCandidates) {
    if (fs.existsSync(candidate) && candidate.endsWith(".ts") === false) {
      return { command: resolveNodeExecutable(), args: [candidate] };
    }
  }

  // Dev / test mode: execute host-bridge/browserWorker.ts via tsx CLI
  const tsScript =
    explicitScriptPath && explicitScriptPath.endsWith(".ts")
      ? explicitScriptPath
      : path.join(__dirname, "browserWorker.ts");
  const tsxCandidates = [
    path.resolve(__dirname, "..", "node_modules", "tsx", "dist", "cli.mjs"),
    path.resolve(__dirname, "..", "web-ui", "node_modules", "tsx", "dist", "cli.mjs"),
    path.join(
      os.homedir(),
      "Desktop",
      "repos",
      "local-agentic-sandbox",
      "node_modules",
      "tsx",
      "dist",
      "cli.mjs"
    ),
  ];
  for (const tsxCli of tsxCandidates) {
    if (fs.existsSync(tsxCli)) {
      return { command: resolveNodeExecutable(), args: [tsxCli, tsScript] };
    }
  }

  return { command: resolveNodeExecutable(), args: [tsScript] };
}

function resolveNodeExecutable(): string {
  // When running inside compiled host-runner.exe (Node 22 SEA), process.execPath is
  // host-runner.exe, NOT node.exe. Prefer explicit HOST_NODE_PATH or system `node`.
  const exeName = path.basename(process.execPath).toLowerCase();
  if (exeName === "node.exe" || exeName === "node") {
    return process.execPath;
  }
  if (process.env.HOST_NODE_PATH && fs.existsSync(process.env.HOST_NODE_PATH)) {
    return process.env.HOST_NODE_PATH;
  }
  return "node";
}

function sanitizeBrowserArgs(rawArgs: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs || {})) {
    // Never allow model-provided tool arguments to override server SSRF or worker policy.
    if (key === "allowLoopbackPorts" || key === "_policy") continue;
    clean[key] = value;
  }
  return clean;
}

export class BrowserManager {
  private readonly allowLoopbackPorts: number[];
  private readonly idleTimeoutMs: number;
  private readonly handoffTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly workerScriptPath?: string;
  private readonly playwrightPath?: string;
  private readonly auditLogPath: string;
  private readonly downloadBaseDir?: string;
  private readonly dedicatedProfileDir?: string;
  private readonly defaultProfileMode: BrowserProfileMode;
  private readonly defaultHeaded: boolean;
  private readonly sessions = new Map<string, WorkerSession>();
  private readonly ownerStates = new Map<string, OwnerSessionState>();
  private readonly crashedRecoveryUrls = new Map<string, string>();
  private readonly reaperTimer: NodeJS.Timeout;

  constructor(options: BrowserManagerOptions = {}) {
    this.allowLoopbackPorts =
      options.allowLoopbackPorts !== undefined
        ? parseAllowedLoopbackPorts(options.allowLoopbackPorts)
        : parseAllowedLoopbackPorts(process.env.HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS);
    this.idleTimeoutMs =
      typeof options.idleTimeoutMs === "number" &&
      Number.isFinite(options.idleTimeoutMs) &&
      options.idleTimeoutMs > 0
        ? Math.floor(options.idleTimeoutMs)
        : DEFAULT_BROWSER_IDLE_TIMEOUT_MS;
    this.handoffTimeoutMs =
      typeof options.handoffTimeoutMs === "number" &&
      Number.isFinite(options.handoffTimeoutMs) &&
      options.handoffTimeoutMs > 0
        ? Math.floor(options.handoffTimeoutMs)
        : DEFAULT_BROWSER_HANDOFF_TIMEOUT_MS;
    this.rpcTimeoutMs =
      typeof options.rpcTimeoutMs === "number" &&
      Number.isFinite(options.rpcTimeoutMs) &&
      options.rpcTimeoutMs > 0
        ? Math.floor(options.rpcTimeoutMs)
        : DEFAULT_BROWSER_RPC_TIMEOUT_MS;
    this.workerScriptPath = options.workerScriptPath;
    this.playwrightPath = options.playwrightPath;
    this.auditLogPath = options.auditLogPath?.trim() || resolveDefaultBrowserAuditLogPath();
    this.downloadBaseDir = options.downloadBaseDir?.trim() || undefined;
    this.dedicatedProfileDir = options.dedicatedProfileDir?.trim() || undefined;
    this.defaultProfileMode =
      options.defaultProfileMode === "dedicated" ? "dedicated" : "ephemeral";
    this.defaultHeaded = options.defaultHeaded === true;

    const reapIntervalMs = Math.max(1_000, Math.min(60_000, Math.floor(this.idleTimeoutMs / 2)));
    this.reaperTimer = setInterval(() => this.reapIdleSessions(), reapIntervalMs);
    if (typeof this.reaperTimer.unref === "function") {
      this.reaperTimer.unref();
    }
  }

  private normalizeOwner(ownerKey?: string): string {
    return typeof ownerKey === "string" && ownerKey.trim() ? ownerKey.trim() : DEFAULT_OWNER_KEY;
  }

  private getOrCreateOwnerState(owner: string): OwnerSessionState {
    let state = this.ownerStates.get(owner);
    if (!state) {
      state = {
        allowedDomains: new Set<string>(),
        enforceAllowlist: false,
        refs: new Map<string, BrowserElementMetadata>(),
        activeElementInForm: false,
        handoffActive: false,
      };
      this.ownerStates.set(owner, state);
    }
    return state;
  }

  public getAuditLogPath(): string {
    return this.auditLogPath;
  }

  public appendAuditLog(entry: BrowserAuditLogEntry): void {
    try {
      const dir = path.dirname(this.auditLogPath);
      if (dir && !fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      // Explicitly omit any form text values — log only structural audit fields.
      const sanitized: BrowserAuditLogEntry = {
        ts: entry.ts || new Date().toISOString(),
        ...(entry.threadId ? { threadId: entry.threadId } : {}),
        ownerKey: entry.ownerKey,
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        tool: entry.tool,
        ...(entry.action ? { action: entry.action } : {}),
        ...(entry.domain ? { domain: entry.domain } : {}),
        ...(entry.url ? { url: entry.url } : {}),
        ...(entry.elementRef ? { elementRef: entry.elementRef } : {}),
        ...(entry.elementName ? { elementName: entry.elementName } : {}),
        gated: Boolean(entry.gated),
        ...(entry.approvalNonce ? { approvalNonce: entry.approvalNonce } : {}),
        decision: entry.decision,
        outcome: entry.outcome,
        ...(entry.error ? { error: entry.error.slice(0, 500) } : {}),
      };
      fs.appendFileSync(this.auditLogPath, `${JSON.stringify(sanitized)}\n`, "utf8");
    } catch {}
  }

  public grantDomainForSession(ownerKey: string | undefined, domainOrUrl: string): void {
    const owner = this.normalizeOwner(ownerKey);
    const state = this.getOrCreateOwnerState(owner);
    const normalized = normalizeDomainHost(domainOrUrl);
    if (normalized) {
      state.allowedDomains.add(normalized);
    }
  }

  public getClassificationContext(
    ownerKey?: string,
    policy?: BrowserRequestPolicy
  ): BrowserClassificationContext {
    const owner = this.normalizeOwner(ownerKey);
    const state = this.getOrCreateOwnerState(owner);
    const mergedDomains = new Set<string>(state.allowedDomains);
    if (Array.isArray(policy?.allowedDomains)) {
      for (const raw of policy.allowedDomains) {
        const host = normalizeDomainHost(String(raw));
        if (host) mergedDomains.add(host);
      }
    }
    const enforceAllowlist =
      policy?.enforceAllowlist === true || state.enforceAllowlist || mergedDomains.size > 0;
    return {
      allowedDomains: mergedDomains,
      enforceAllowlist,
      refs: state.refs,
      currentUrl: state.currentUrl,
      currentDomain: state.currentDomain,
      activeElementInForm: state.activeElementInForm,
    };
  }

  public getDedicatedProfileDir(): string {
    return resolveDefaultDedicatedProfileDir(this.dedicatedProfileDir);
  }

  public getSessionId(ownerKey?: string): string | undefined {
    const owner = this.normalizeOwner(ownerKey);
    return this.sessions.get(owner)?.sessionId;
  }

  private async closeSessionGracefully(session: WorkerSession): Promise<void> {
    session.intentionalClose = true;
    try {
      await Promise.race([
        this.sendRpc(session, "tool", "browser_session", { op: "close" }),
        new Promise<void>((r) => setTimeout(r, 6_000)),
      ]);
    } catch {}
    this.terminateSession(session);
  }

  /**
   * Owner-confirmed reset of the isolated dedicated automation profile.
   * Closes any active sessions using the dedicated profile and deletes ONLY
   * `%LOCALAPPDATA%\local-agentic-sandbox\browser-profiles\default` (or configured test path).
   */
  public async resetDedicatedProfile(): Promise<BrowserProfileResetResult> {
    const targetDir = assertSafeDedicatedProfileResetTarget(this.getDedicatedProfileDir());

    // Gracefully close any live sessions holding the dedicated profile so SQLite/Chromium locks release.
    const dedicatedSessions = Array.from(this.sessions.values()).filter(
      (s) => s.profileMode === "dedicated"
    );
    for (const s of dedicatedSessions) {
      this.crashedRecoveryUrls.delete(s.ownerKey);
      this.ownerStates.delete(s.ownerKey);
      await this.closeSessionGracefully(s);
    }

    const existed = fs.existsSync(targetDir);
    if (existed) {
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          fs.rmSync(targetDir, { recursive: true, force: true });
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          await new Promise<void>((r) => setTimeout(r, 120));
        }
      }
      if (lastErr) {
        const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
        this.appendAuditLog({
          ts: new Date().toISOString(),
          ownerKey: "__system__",
          tool: "browser_profile_reset",
          action: "reset",
          gated: true,
          decision: "approved",
          outcome: "error",
          error: msg,
        });
        return {
          success: false,
          reset: false,
          existed,
          profilePath: targetDir,
          error: `Failed to delete dedicated browser profile: ${msg}`,
        };
      }
    }

    this.appendAuditLog({
      ts: new Date().toISOString(),
      ownerKey: "__system__",
      tool: "browser_profile_reset",
      action: "reset",
      gated: true,
      decision: "approved",
      outcome: "ok",
    });
    return {
      success: true,
      reset: true,
      existed,
      profilePath: targetDir,
    };
  }

  private spawnSession(
    ownerKey: string,
    profileMode: BrowserProfileMode,
    headed: boolean
  ): WorkerSession {
    const launch = resolveWorkerLaunchCommand(this.workerScriptPath);
    const sessionId = `browser-${crypto.randomUUID()}`;
    const resolvedDedicatedDir = this.getDedicatedProfileDir();

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(this.allowLoopbackPorts.length > 0
        ? { HOST_BROWSER_WORKER_ALLOW_LOOPBACK_PORTS: this.allowLoopbackPorts.join(",") }
        : { HOST_BROWSER_WORKER_ALLOW_LOOPBACK_PORTS: "" }),
      ...(this.playwrightPath ? { HOST_PLAYWRIGHT_PATH: this.playwrightPath } : {}),
      HOST_BROWSER_PROFILE_MODE: profileMode,
      HOST_BROWSER_HEADED: headed ? "true" : "false",
      HOST_BROWSER_PROFILE_DIR: resolvedDedicatedDir,
    };

    const proc = spawn(launch.command, launch.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: !headed,
      detached: process.platform !== "win32",
      env,
    });

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const readyTimer = setTimeout(() => {
      rejectReady(new Error("Browser worker did not signal ready within timeout."));
    }, WORKER_READY_TIMEOUT_MS);
    if (typeof readyTimer.unref === "function") readyTimer.unref();

    const session: WorkerSession = {
      sessionId,
      ownerKey,
      profileMode,
      headed,
      proc,
      ready,
      pending: new Map<string, PendingRpc>(),
      stdoutBuffer: "",
      stderrTail: "",
      lastActivityAt: Date.now(),
      lastUrl: null,
      intentionalClose: false,
    };

    proc.stderr?.on("data", (chunk: Buffer) => {
      session.stderrTail = (session.stderrTail + chunk.toString("utf8")).slice(-4096);
    });

    proc.stdout?.on("data", (chunk: Buffer) => {
      session.stdoutBuffer += chunk.toString("utf8");
      const lines = session.stdoutBuffer.split(/\r?\n/);
      session.stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.type === "ready") {
          clearTimeout(readyTimer);
          resolveReady();
          continue;
        }
        const id = typeof msg.id === "string" ? msg.id : "";
        const pending = id ? session.pending.get(id) : undefined;
        if (!pending) continue;
        session.pending.delete(id);
        clearTimeout(pending.timer);
        if (msg.ok === true && msg.result && typeof msg.result === "object") {
          pending.resolve(msg.result as Record<string, unknown>);
        } else {
          pending.reject(
            new Error(typeof msg.error === "string" ? msg.error : "Browser worker RPC error")
          );
        }
      }
    });

    const handleExit = (reason: string) => {
      clearTimeout(readyTimer);
      rejectReady(new Error(`Browser worker exited before ready: ${reason}`));
      if (this.sessions.get(ownerKey) === session) {
        this.sessions.delete(ownerKey);
      }
      if (!session.intentionalClose && session.lastUrl) {
        this.crashedRecoveryUrls.set(ownerKey, session.lastUrl);
      }
      for (const [id, pending] of session.pending.entries()) {
        session.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new Error(`Browser worker terminated (${reason})`));
      }
    };

    proc.on("exit", (code, signal) => {
      handleExit(`code=${code ?? "null"}, signal=${signal ?? "none"}`);
    });

    proc.on("error", (err) => {
      handleExit(err.message);
    });

    this.sessions.set(ownerKey, session);
    return session;
  }

  private async sendRpc(
    session: WorkerSession,
    method: "tool" | "shutdown",
    tool?: string,
    args?: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    await session.ready;
    session.lastActivityAt = Date.now();

    const id = `rpc-${crypto.randomUUID()}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pending.delete(id);
        reject(
          new Error(`Browser worker timed out after ${this.rpcTimeoutMs}ms on ${tool || method}`)
        );
      }, this.rpcTimeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      session.pending.set(id, { resolve, reject, timer });

      const payload = JSON.stringify({
        id,
        method,
        ...(tool ? { tool } : {}),
        ...(args ? { args } : {}),
      });

      try {
        session.proc.stdin?.write(`${payload}\n`);
      } catch (err: unknown) {
        clearTimeout(timer);
        session.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public async execute(
    tool: string,
    rawArgs: Record<string, unknown>,
    ownerKey?: string,
    execMeta?: BrowserExecuteMeta
  ): Promise<Record<string, unknown>> {
    if (!isBrowserTool(tool)) {
      return { success: false, error: `Unknown browser tool: ${tool}` };
    }

    const owner = this.normalizeOwner(ownerKey);
    const args = sanitizeBrowserArgs(rawArgs);
    const state = this.getOrCreateOwnerState(owner);
    const policy = execMeta?.policy;

    if (policy?.enforceAllowlist === true) {
      state.enforceAllowlist = true;
    }
    if (Array.isArray(policy?.allowedDomains)) {
      for (const raw of policy.allowedDomains) {
        const host = normalizeDomainHost(String(raw));
        if (host) state.allowedDomains.add(host);
      }
    }

    const navUrl =
      tool === "browser_navigate" || (tool === "browser_tabs" && args.op === "new")
        ? typeof args.url === "string"
          ? args.url.trim()
          : ""
        : "";
    const navHost = navUrl ? normalizeDomainHost(navUrl) : null;

    if (execMeta?.approved && policy?.allowDomainForSession) {
      const domainToGrant = execMeta.targetDomain || navHost;
      if (domainToGrant) {
        state.allowedDomains.add(domainToGrant);
      }
    }

    const actionName =
      tool === "browser_act"
        ? typeof args.action === "string"
          ? args.action
          : undefined
        : tool === "browser_tabs" || tool === "browser_session"
          ? typeof args.op === "string"
            ? args.op
            : undefined
          : undefined;
    const elementRef = typeof args.ref === "string" ? args.ref.trim() : undefined;
    const elementName =
      execMeta?.elementName || (elementRef ? state.refs.get(elementRef)?.name : undefined);

    const requestedProfileMode: BrowserProfileMode =
      policy?.profileMode === "dedicated" || policy?.profileMode === "ephemeral"
        ? policy.profileMode
        : this.defaultProfileMode;
    const requestedHeaded: boolean =
      typeof policy?.headed === "boolean" ? policy.headed : this.defaultHeaded;

    // Avoid spawning Chromium for status/close on an idle owner.
    if (tool === "browser_session" && args.op === "status" && !this.sessions.has(owner)) {
      const res = {
        success: true,
        status: "idle",
        activeTabId: null,
        url: null,
        title: "",
        tabCount: 0,
        tabs: [],
        headed: requestedHeaded,
        profileMode: requestedProfileMode,
        handoffActive: false,
      };
      this.appendAuditLog({
        ts: new Date().toISOString(),
        threadId: policy?.threadId,
        ownerKey: owner,
        tool,
        action: actionName,
        gated: Boolean(execMeta?.gated),
        approvalNonce: execMeta?.approvalNonce,
        decision: execMeta?.approved ? "approved" : "auto_allowed",
        outcome: "ok",
      });
      return res;
    }

    if (tool === "browser_session" && args.op === "close") {
      this.crashedRecoveryUrls.delete(owner);
      const existing = this.sessions.get(owner);
      const existingSessionId = existing?.sessionId;
      this.ownerStates.delete(owner);
      if (!existing) {
        this.appendAuditLog({
          ts: new Date().toISOString(),
          threadId: policy?.threadId,
          ownerKey: owner,
          tool,
          action: "close",
          gated: false,
          decision: "auto_allowed",
          outcome: "ok",
        });
        return { success: true, status: "closed", closed: true };
      }
      await this.closeSessionGracefully(existing);
      this.appendAuditLog({
        ts: new Date().toISOString(),
        threadId: policy?.threadId,
        ownerKey: owner,
        sessionId: existingSessionId,
        tool,
        action: "close",
        gated: false,
        decision: "auto_allowed",
        outcome: "ok",
      });
      return { success: true, status: "closed", closed: true };
    }

    let session = this.sessions.get(owner);
    let recoveredFromCrash = false;

    // If the owner toggled profileMode (ephemeral <-> dedicated) mid-thread, cleanly close the
    // existing worker before launching a new worker with the requested profile mode.
    if (
      session &&
      policy?.profileMode &&
      session.profileMode !== requestedProfileMode &&
      !(tool === "browser_session" && (args.op === "status" || args.op === "resume"))
    ) {
      await this.closeSessionGracefully(session);
      session = undefined;
    }

    const effectiveProfileMode = session ? session.profileMode : requestedProfileMode;
    const effectiveHeaded = session ? session.headed : requestedHeaded;

    const buildWorkerPolicy = (sessId: string, oneTimeUrl?: string): Record<string, unknown> => ({
      sessionId: sessId,
      ...(this.downloadBaseDir ? { downloadDir: this.downloadBaseDir } : {}),
      allowedDomains: Array.from(state.allowedDomains),
      enforceAllowlist: state.enforceAllowlist || state.allowedDomains.size > 0,
      profileMode: effectiveProfileMode,
      headed: effectiveHeaded,
      dedicatedProfileDir: this.getDedicatedProfileDir(),
      ...(oneTimeUrl ? { oneTimeApprovedUrl: oneTimeUrl } : {}),
    });

    if (!session) {
      // Dedicated profile uses a single Chromium userDataDir lock; gracefully release any other
      // owner's idle dedicated worker before spawning so cookies flush cleanly without lock errors.
      if (effectiveProfileMode === "dedicated") {
        for (const other of Array.from(this.sessions.values())) {
          if (other.ownerKey !== owner && other.profileMode === "dedicated") {
            await this.closeSessionGracefully(other);
          }
        }
      }

      session = this.spawnSession(owner, effectiveProfileMode, effectiveHeaded);
      const recoveryUrl = this.crashedRecoveryUrls.get(owner);
      if (recoveryUrl) {
        this.crashedRecoveryUrls.delete(owner);
        if (tool !== "browser_navigate") {
          try {
            await this.sendRpc(session, "tool", "browser_navigate", {
              url: recoveryUrl,
              _policy: buildWorkerPolicy(session.sessionId, recoveryUrl),
            });
            session.lastUrl = recoveryUrl;
            recoveredFromCrash = true;
          } catch {}
        }
      }
    }

    const oneTimeApprovedUrl =
      execMeta?.approved && navUrl
        ? navUrl
        : execMeta?.approved && execMeta.targetDomain
          ? `https://${execMeta.targetDomain}/`
          : undefined;

    try {
      const rawResult = await this.sendRpc(session, "tool", tool, {
        ...args,
        _policy: buildWorkerPolicy(session.sessionId, oneTimeApprovedUrl),
      });
      session.lastActivityAt = Date.now();

      // Update server-side cached element metadata & page URL for dual-layer classification,
      // then strip internal _refMeta / _activeElementInForm before returning to caller.
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawResult)) {
        if (k === "_refMeta" || k === "_activeElementInForm") continue;
        result[k] = v;
      }

      if (Array.isArray(rawResult._refMeta)) {
        state.refs.clear();
        for (const item of rawResult._refMeta as BrowserElementMetadata[]) {
          if (item && typeof item.ref === "string") {
            state.refs.set(item.ref, item);
          }
        }
      }
      if (typeof rawResult._activeElementInForm === "boolean") {
        state.activeElementInForm = rawResult._activeElementInForm;
      }

      if (typeof result.url === "string" && /^https?:\/\//i.test(result.url)) {
        session.lastUrl = result.url;
        state.currentUrl = result.url;
        const pageHost = normalizeDomainHost(result.url);
        if (pageHost) {
          state.currentDomain = pageHost;
          // Direct API callers without explicit enforceAllowlist seed their first navigated domain
          // so subsequent cross-domain jumps are still gated.
          if (
            !state.enforceAllowlist &&
            state.allowedDomains.size === 0 &&
            result.success === true
          ) {
            state.allowedDomains.add(pageHost);
          }
        }
      }

      state.handoffActive = result.status === "handoff" || result.handoffRequired === true;

      const outcome: "ok" | "error" | "blocked" =
        result.success === true
          ? "ok"
          : typeof result.code === "string" &&
              (result.code.includes("BLOCKED") || result.code === "CROSS_DOMAIN_APPROVAL_REQUIRED")
            ? "blocked"
            : "error";

      this.appendAuditLog({
        ts: new Date().toISOString(),
        threadId: policy?.threadId,
        ownerKey: owner,
        sessionId: session.sessionId,
        tool,
        action: actionName,
        domain: state.currentDomain || navHost || undefined,
        url: (typeof result.url === "string" ? result.url : navUrl) || undefined,
        elementRef,
        elementName,
        gated: Boolean(execMeta?.gated),
        approvalNonce: execMeta?.approvalNonce,
        decision:
          outcome === "blocked" ? "blocked" : execMeta?.approved ? "approved" : "auto_allowed",
        outcome,
        ...(typeof result.error === "string" ? { error: result.error } : {}),
      });

      if (recoveredFromCrash) {
        return { ...result, recoveredFromCrash: true };
      }
      return result;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.appendAuditLog({
        ts: new Date().toISOString(),
        threadId: policy?.threadId,
        ownerKey: owner,
        sessionId: session.sessionId,
        tool,
        action: actionName,
        domain: state.currentDomain || navHost || undefined,
        url: navUrl || state.currentUrl,
        elementRef,
        elementName,
        gated: Boolean(execMeta?.gated),
        approvalNonce: execMeta?.approvalNonce,
        decision: execMeta?.approved ? "approved" : "auto_allowed",
        outcome: "error",
        error: msg,
      });
      return {
        success: false,
        error: msg || "Browser worker execution error",
      };
    }
  }

  private terminateSession(session: WorkerSession): void {
    session.intentionalClose = true;
    if (this.sessions.get(session.ownerKey) === session) {
      this.sessions.delete(session.ownerKey);
    }
    for (const [id, pending] of session.pending.entries()) {
      session.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error("Browser session cancelled (owner task stopped)."));
    }
    killWorkerProcessTree(session.proc);
  }

  /**
   * Synchronously kills the browser worker and Chromium process tree for ownerKey.
   * Called by POST /jobs/cancel-owner.
   */
  public cancelOwner(ownerKey: string): string[] {
    const owner = this.normalizeOwner(ownerKey);
    this.crashedRecoveryUrls.delete(owner);
    this.ownerStates.delete(owner);
    const session = this.sessions.get(owner);
    if (!session) return [];
    const cancelledId = session.sessionId;
    this.terminateSession(session);
    return [cancelledId];
  }

  public reapIdleSessions(now: number = Date.now()): string[] {
    const reaped: string[] = [];
    for (const session of Array.from(this.sessions.values())) {
      const ownerState = this.ownerStates.get(session.ownerKey);
      const limitMs = ownerState?.handoffActive ? this.handoffTimeoutMs : this.idleTimeoutMs;
      if (now - session.lastActivityAt >= limitMs) {
        reaped.push(session.sessionId);
        this.ownerStates.delete(session.ownerKey);
        this.terminateSession(session);
      }
    }
    return reaped;
  }

  public getWorkerPid(ownerKey?: string): number | undefined {
    const owner = this.normalizeOwner(ownerKey);
    return this.sessions.get(owner)?.proc.pid;
  }

  public getActiveSessionCount(): number {
    return this.sessions.size;
  }

  public async shutdown(): Promise<void> {
    clearInterval(this.reaperTimer);
    this.crashedRecoveryUrls.clear();
    for (const session of Array.from(this.sessions.values())) {
      this.terminateSession(session);
    }
  }
}
