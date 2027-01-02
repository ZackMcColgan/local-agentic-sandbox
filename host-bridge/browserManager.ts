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
  getRegistrableDomain,
  normalizeDomainHost,
  type BrowserClassificationContext,
  type BrowserElementMetadata,
} from "./browserClassifier";
import {
  clampScreencastOptions,
  DEFAULT_VIEWPORT,
  isCredentialPrivacyHandoff,
  MAX_SCREENCAST_FRAME_BYTES,
  resolveDefaultDedicatedProfileDir,
  type BrowserProfileMode,
  type LiveInputEvent,
  type ScreencastOptions,
} from "./browserWorker";
import { parseAllowedLoopbackPorts, withDefaultLocalHostAllowlist } from "./ssrfGuard";

export type BrowserLiveSessionState =
  "idle" | "agent_acting" | "waiting_approval" | "handoff" | "owner_takeover";

export interface BrowserLiveStatusSnapshot {
  ownerKey: string;
  sessionActive: boolean;
  sessionState: BrowserLiveSessionState;
  screencastActive: boolean;
  viewerCount: number;
  privacyBlurred: boolean;
  privacyReason?: string;
  takeoverActive: boolean;
  handoffActive: boolean;
  waitingApproval: boolean;
  url: string | null;
  title: string;
  tabId: string | null;
  headed: boolean;
  profileMode: BrowserProfileMode;
  viewportWidth: number;
  viewportHeight: number;
  framesSent: number;
  framesDropped: number;
  recentActions: BrowserAuditLogEntry[];
}

export interface BrowserLiveViewerHandle {
  id: string;
  ownerKey: string;
  onEvent: (eventName: string, payload: Record<string, unknown>) => boolean;
  close: () => void;
}

export const VIEWER_BACKPRESSURE_BUFFER_BYTES = 128 * 1024;
const MAX_RECENT_ACTIONS_PER_OWNER = 40;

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
  /** Owner-approved local host allowlist entries ("host" / "host:port"); server-owned, never model args. */
  localHostAllowlist?: readonly string[];
  threadId?: string;
  profileMode?: BrowserProfileMode;
  headed?: boolean;
  /** When true (temporary mode), suppress browser-ops.jsonl and in-memory recentActions logging. */
  skipAuditLog?: boolean;
  /** When true (temporary mode), force ephemeral browser profile and suppress audit logging. */
  temporary?: boolean;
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
  /**
   * Owner-approved local host allowlist entries ("host" or "host:port"),
   * loaded from host-settings.json by the server at startup.
   */
  localHostAllowlist?: readonly string[];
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
  currentTitle: string;
  currentTabId: string | null;
  activeElementInForm: boolean;
  activeElementInSearchForm: boolean;
  handoffActive: boolean;
  takeoverActive: boolean;
  waitingApproval: boolean;
  agentActing: boolean;
  privacyBlurred: boolean;
  privacyReason?: string;
  recentActions: BrowserAuditLogEntry[];
  framesSent: number;
  framesDropped: number;
  lastFrameAt: number;
  screencastActive: boolean;
  screencastOptions: Required<ScreencastOptions>;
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
  private localHostAllowlist: readonly string[] = [];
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
  private readonly liveViewers = new Map<string, Set<BrowserLiveViewerHandle>>();
  private readonly crashedRecoveryUrls = new Map<string, string>();
  private readonly reaperTimer: NodeJS.Timeout;

  constructor(options: BrowserManagerOptions = {}) {
    if (Array.isArray(options.localHostAllowlist)) {
      // Host-level approval: configured entries + seeded local hosts, deduped.
      this.localHostAllowlist = withDefaultLocalHostAllowlist(options.localHostAllowlist);
    } else {
      this.localHostAllowlist = withDefaultLocalHostAllowlist([]);
    }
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
        currentTitle: "",
        currentTabId: null,
        activeElementInForm: false,
        activeElementInSearchForm: false,
        handoffActive: false,
        takeoverActive: false,
        waitingApproval: false,
        agentActing: false,
        privacyBlurred: false,
        recentActions: [],
        framesSent: 0,
        framesDropped: 0,
        lastFrameAt: 0,
        screencastActive: false,
        screencastOptions: clampScreencastOptions(),
      };
      this.ownerStates.set(owner, state);
    }
    return state;
  }

  public computeSessionState(ownerKey?: string): BrowserLiveSessionState {
    const owner = this.normalizeOwner(ownerKey);
    const state = this.ownerStates.get(owner);
    const hasSession = this.sessions.has(owner);
    if (!hasSession) {
      if (state?.waitingApproval) return "waiting_approval";
      return "idle";
    }
    if (!state) return "agent_acting";
    if (state.takeoverActive) return "owner_takeover";
    if (state.handoffActive) return "handoff";
    if (state.waitingApproval) return "waiting_approval";
    return "agent_acting";
  }

  public getLiveViewerCount(ownerKey?: string): number {
    if (ownerKey !== undefined) {
      return this.liveViewers.get(this.normalizeOwner(ownerKey))?.size ?? 0;
    }
    let total = 0;
    for (const set of this.liveViewers.values()) {
      total += set.size;
    }
    return total;
  }

  public getLiveStatus(ownerKey?: string): BrowserLiveStatusSnapshot {
    const owner = this.normalizeOwner(ownerKey);
    const session = this.sessions.get(owner);
    const state = this.ownerStates.get(owner);
    const viewerCount = this.liveViewers.get(owner)?.size ?? 0;
    return {
      ownerKey: owner,
      sessionActive: Boolean(session),
      sessionState: this.computeSessionState(owner),
      screencastActive: Boolean(session && state?.screencastActive && viewerCount > 0),
      viewerCount,
      privacyBlurred: Boolean(state?.privacyBlurred),
      ...(state?.privacyReason ? { privacyReason: state.privacyReason } : {}),
      takeoverActive: Boolean(state?.takeoverActive),
      handoffActive: Boolean(state?.handoffActive),
      waitingApproval: Boolean(state?.waitingApproval),
      url: session ? state?.currentUrl || session.lastUrl || null : null,
      title: session ? state?.currentTitle || "" : "",
      tabId: session ? (state?.currentTabId ?? null) : null,
      headed: session ? session.headed : this.defaultHeaded,
      profileMode: session ? session.profileMode : this.defaultProfileMode,
      viewportWidth: DEFAULT_VIEWPORT.width,
      viewportHeight: DEFAULT_VIEWPORT.height,
      framesSent: state?.framesSent ?? 0,
      framesDropped: state?.framesDropped ?? 0,
      recentActions: state ? [...state.recentActions] : [],
    };
  }

  private emitToLiveViewers(
    owner: string,
    eventName: string,
    payload: Record<string, unknown>,
    isFrame = false
  ): void {
    const viewers = this.liveViewers.get(owner);
    if (!viewers || viewers.size === 0) return;
    const state = this.ownerStates.get(owner);
    for (const viewer of Array.from(viewers)) {
      try {
        const accepted = viewer.onEvent(eventName, payload);
        if (!accepted && isFrame && state) {
          state.framesDropped += 1;
        }
      } catch {
        if (isFrame && state) {
          state.framesDropped += 1;
        }
      }
    }
  }

  private broadcastLiveState(owner: string): void {
    if ((this.liveViewers.get(owner)?.size ?? 0) === 0) return;
    const status = this.getLiveStatus(owner);
    const { recentActions: _omitActions, ...compactStatus } = status;
    this.emitToLiveViewers(owner, "state", compactStatus as unknown as Record<string, unknown>);
  }

  private async syncWorkerScreencast(
    owner: string,
    action: "start" | "stop" | "privacy",
    opts?: { paused?: boolean; reason?: string }
  ): Promise<void> {
    const session = this.sessions.get(owner);
    const state = this.getOrCreateOwnerState(owner);
    if (!session) {
      state.screencastActive = false;
      return;
    }
    try {
      const rpcArgs: Record<string, unknown> = { action };
      if (action === "start") {
        rpcArgs.fps = state.screencastOptions.fps;
        rpcArgs.quality = state.screencastOptions.quality;
        rpcArgs.maxWidth = state.screencastOptions.maxWidth;
        rpcArgs.maxHeight = state.screencastOptions.maxHeight;
      } else if (action === "privacy") {
        rpcArgs.paused = opts?.paused === true;
        if (opts?.reason) rpcArgs.reason = opts.reason;
      }
      const res = await this.sendRpc(session, "screencast", undefined, rpcArgs);
      state.screencastActive = res.screencastActive === true;
      if (typeof res.privacyBlurred === "boolean") {
        state.privacyBlurred = res.privacyBlurred;
      }
    } catch {
      if (action === "stop") {
        state.screencastActive = false;
      }
    }
    this.broadcastLiveState(owner);
  }

  public subscribeLiveViewer(
    ownerKey: string | undefined,
    onEvent: (eventName: string, payload: Record<string, unknown>) => boolean,
    options?: ScreencastOptions
  ): BrowserLiveViewerHandle {
    const owner = this.normalizeOwner(ownerKey);
    const state = this.getOrCreateOwnerState(owner);
    if (options) {
      state.screencastOptions = clampScreencastOptions(options);
    }

    let bucket = this.liveViewers.get(owner);
    if (!bucket) {
      bucket = new Set<BrowserLiveViewerHandle>();
      this.liveViewers.set(owner, bucket);
    }

    let closed = false;
    const handle: BrowserLiveViewerHandle = {
      id: `viewer-${crypto.randomUUID()}`,
      ownerKey: owner,
      onEvent,
      close: () => {
        if (closed) return;
        closed = true;
        const currentBucket = this.liveViewers.get(owner);
        if (currentBucket) {
          currentBucket.delete(handle);
          if (currentBucket.size === 0) {
            this.liveViewers.delete(owner);
            const curState = this.ownerStates.get(owner);
            if (curState) {
              curState.screencastActive = false;
            }
            // Immediately stop CDP screencast when last viewer closes (zero frame/CPU leak)
            void this.syncWorkerScreencast(owner, "stop");
          }
        }
      },
    };

    const wasEmpty = bucket.size === 0;
    bucket.add(handle);

    // Send initial full status snapshot including recent audit actions
    try {
      const snapshot = this.getLiveStatus(owner);
      onEvent("state", snapshot as unknown as Record<string, unknown>);
    } catch {}

    // Stream ONLY when a viewer is open AND a browser session is active
    if (this.sessions.has(owner) && (wasEmpty || !state.screencastActive)) {
      if (state.privacyBlurred) {
        void this.syncWorkerScreencast(owner, "privacy", {
          paused: true,
          reason: state.privacyReason,
        });
      } else {
        void this.syncWorkerScreencast(owner, "start");
      }
    }

    return handle;
  }

  public setWaitingApproval(ownerKey: string | undefined, waiting: boolean): void {
    const owner = this.normalizeOwner(ownerKey);
    const state = this.getOrCreateOwnerState(owner);
    if (state.waitingApproval === waiting) return;
    state.waitingApproval = waiting;
    this.broadcastLiveState(owner);
  }

  public async setLivePrivacy(
    ownerKey: string | undefined,
    paused: boolean,
    reason?: string
  ): Promise<{ success: boolean; privacyBlurred: boolean; privacyReason?: string }> {
    const owner = this.normalizeOwner(ownerKey);
    const state = this.getOrCreateOwnerState(owner);
    state.privacyBlurred = paused;
    state.privacyReason = paused
      ? reason?.trim() || "Screencast paused and blurred during credential entry handoff."
      : undefined;
    if (this.sessions.has(owner)) {
      await this.syncWorkerScreencast(owner, "privacy", {
        paused,
        reason: state.privacyReason,
      });
    } else {
      this.broadcastLiveState(owner);
    }
    return {
      success: true,
      privacyBlurred: state.privacyBlurred,
      ...(state.privacyReason ? { privacyReason: state.privacyReason } : {}),
    };
  }

  public async startTakeover(
    ownerKey: string | undefined,
    opts?: { reason?: string; credentialPrivacy?: boolean; threadId?: string }
  ): Promise<Record<string, unknown>> {
    const owner = this.normalizeOwner(ownerKey);
    const session = this.sessions.get(owner);
    const state = this.getOrCreateOwnerState(owner);

    const reason =
      opts?.reason?.trim() ||
      "Owner took over the browser session. Use mouse/keyboard in the Live View or headed window, then click Resume.";
    const privacy =
      opts?.credentialPrivacy === true || isCredentialPrivacyHandoff(undefined, reason);

    state.takeoverActive = true;
    state.handoffActive = true;
    state.agentActing = false;
    state.waitingApproval = false;
    if (privacy) {
      state.privacyBlurred = true;
      state.privacyReason = "Screencast paused and blurred during credential entry handoff.";
    }

    let workerRes: Record<string, unknown> | undefined;
    if (session) {
      try {
        workerRes = await this.sendRpc(session, "tool", "browser_session", {
          op: "handoff",
          reason,
          credentialPrivacy: privacy,
        });
        if (typeof workerRes.url === "string") state.currentUrl = workerRes.url;
        if (typeof workerRes.title === "string") state.currentTitle = workerRes.title;
        if (typeof workerRes.tabId === "string") state.currentTabId = workerRes.tabId;
        if (workerRes.privacyBlurred === true) {
          state.privacyBlurred = true;
        }
      } catch {}
    }

    // Audit log records takeover_start, NEVER keystrokes
    this.appendAuditLog({
      ts: new Date().toISOString(),
      threadId: opts?.threadId,
      ownerKey: owner,
      sessionId: session?.sessionId,
      tool: "browser_live",
      action: "takeover_start",
      domain: state.currentDomain,
      url: state.currentUrl,
      gated: false,
      decision: "approved",
      outcome: "ok",
    });

    this.broadcastLiveState(owner);

    return {
      success: true,
      takeoverActive: true,
      sessionActive: Boolean(session),
      sessionState: this.computeSessionState(owner),
      privacyBlurred: state.privacyBlurred,
      ...(state.privacyReason ? { privacyReason: state.privacyReason } : {}),
      url: state.currentUrl || null,
      title: state.currentTitle,
      ...(workerRes ? { result: workerRes } : {}),
    };
  }

  public async endTakeover(
    ownerKey: string | undefined,
    opts?: { threadId?: string }
  ): Promise<Record<string, unknown>> {
    const owner = this.normalizeOwner(ownerKey);
    const session = this.sessions.get(owner);
    const state = this.getOrCreateOwnerState(owner);

    state.takeoverActive = false;
    state.handoffActive = false;
    state.privacyBlurred = false;
    state.privacyReason = undefined;

    let workerRes: Record<string, unknown> | undefined;
    if (session) {
      try {
        workerRes = await this.sendRpc(session, "tool", "browser_session", {
          op: "resume",
        });
        if (typeof workerRes.url === "string") state.currentUrl = workerRes.url;
        if (typeof workerRes.title === "string") state.currentTitle = workerRes.title;
        if (typeof workerRes.tabId === "string") state.currentTabId = workerRes.tabId;
      } catch {}
      if ((this.liveViewers.get(owner)?.size ?? 0) > 0) {
        await this.syncWorkerScreencast(owner, "start");
      }
    }

    // Audit log records takeover_end, NEVER keystrokes
    this.appendAuditLog({
      ts: new Date().toISOString(),
      threadId: opts?.threadId,
      ownerKey: owner,
      sessionId: session?.sessionId,
      tool: "browser_live",
      action: "takeover_end",
      domain: state.currentDomain,
      url: state.currentUrl,
      gated: false,
      decision: "approved",
      outcome: "ok",
    });

    this.broadcastLiveState(owner);

    return {
      success: true,
      takeoverActive: false,
      resumed: true,
      sessionActive: Boolean(session),
      sessionState: this.computeSessionState(owner),
      privacyBlurred: false,
      url: state.currentUrl || null,
      title: state.currentTitle,
      ...(workerRes ? { result: workerRes } : {}),
    };
  }

  public async dispatchLiveInput(
    ownerKey: string | undefined,
    event: LiveInputEvent
  ): Promise<{
    success: boolean;
    httpStatus?: number;
    kind?: string;
    privacyBlurred?: boolean;
    error?: string;
  }> {
    const owner = this.normalizeOwner(ownerKey);
    const session = this.sessions.get(owner);
    if (!session) {
      return {
        success: false,
        httpStatus: 404,
        error: "No active browser session for live input.",
      };
    }
    const state = this.getOrCreateOwnerState(owner);
    if (!state.takeoverActive && !state.handoffActive) {
      return {
        success: false,
        httpStatus: 409,
        error: "Owner takeover must be active before dispatching mouse/keyboard input.",
      };
    }

    try {
      // NEVER log event payloads or keystrokes to audit log or console
      const res = await this.sendRpc(session, "input", undefined, { event });
      if (res.privacyBlurred === true && !state.privacyBlurred) {
        state.privacyBlurred = true;
        state.privacyReason =
          "Credential field focused — live frame paused and blurred for privacy.";
        this.broadcastLiveState(owner);
      }
      return {
        success: res.success === true,
        kind: typeof res.kind === "string" ? res.kind : event.kind,
        privacyBlurred: state.privacyBlurred,
        ...(typeof res.error === "string" ? { error: res.error } : {}),
      };
    } catch (err: unknown) {
      return {
        success: false,
        httpStatus: 500,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  public getAuditLogPath(): string {
    return this.auditLogPath;
  }

  /**
   * Atomically removes all browser-ops.jsonl entries matching the given threadId
   * (by `threadId` or `ownerKey` field) and clears in-memory recentActions for that owner.
   */
  public purgeAuditLogForThread(threadId: string): { removed: number; remaining: number } {
    const trimmed = typeof threadId === "string" ? threadId.trim() : "";
    if (!trimmed) return { removed: 0, remaining: 0 };

    // Clear in-memory recent action history for this owner/thread.
    const ownerState = this.ownerStates.get(trimmed);
    if (ownerState) {
      ownerState.recentActions = [];
      if (!this.sessions.has(trimmed)) {
        this.ownerStates.delete(trimmed);
      }
    }

    let removed = 0;
    let remaining = 0;
    try {
      if (!this.auditLogPath || !fs.existsSync(this.auditLogPath)) {
        return { removed: 0, remaining: 0 };
      }
      const raw = fs.readFileSync(this.auditLogPath, "utf8");
      const lines = raw.split(/\r?\n/);
      const kept: string[] = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        let matches = false;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed && (parsed.threadId === trimmed || parsed.ownerKey === trimmed)) {
            matches = true;
          }
        } catch {
          matches = false;
        }
        if (matches) {
          removed += 1;
        } else {
          kept.push(line);
          remaining += 1;
        }
      }
      if (removed > 0) {
        const tmpPath = `${this.auditLogPath}.${process.pid}.${Date.now()}.tmp`;
        const nextContent = kept.length > 0 ? `${kept.join("\n")}\n` : "";
        fs.writeFileSync(tmpPath, nextContent, "utf8");
        try {
          fs.renameSync(tmpPath, this.auditLogPath);
        } catch {
          fs.copyFileSync(tmpPath, this.auditLogPath);
          try {
            fs.unlinkSync(tmpPath);
          } catch {}
        }
      }
    } catch {}
    return { removed, remaining };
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
      // Keep an in-memory recent action ring buffer per owner for the Live View action feed
      // (skipping noisy status polls; never storing typed text or keystrokes).
      if (
        entry.ownerKey &&
        entry.ownerKey !== "__system__" &&
        !(sanitized.tool === "browser_session" && sanitized.action === "status")
      ) {
        const ownerState = this.ownerStates.get(entry.ownerKey);
        if (ownerState) {
          ownerState.recentActions.push(sanitized);
          if (ownerState.recentActions.length > MAX_RECENT_ACTIONS_PER_OWNER) {
            ownerState.recentActions.splice(
              0,
              ownerState.recentActions.length - MAX_RECENT_ACTIONS_PER_OWNER
            );
          }
          this.emitToLiveViewers(
            entry.ownerKey,
            "action",
            sanitized as unknown as Record<string, unknown>
          );
        }
      }
    } catch {}
  }

  public grantDomainForSession(ownerKey: string | undefined, domainOrUrl: string): void {
    const owner = this.normalizeOwner(ownerKey);
    const state = this.getOrCreateOwnerState(owner);
    const normalized = getRegistrableDomain(domainOrUrl) || normalizeDomainHost(domainOrUrl);
    if (normalized) {
      state.allowedDomains.add(normalized);
    }
  }

  /** Owner-approved local host allowlist (host-settings.json) handed to the worker. */
  public setLocalHostAllowlist(entries: readonly string[]): void {
    // Host-level approval: normalized to bare hosts and merged with seeded hosts.
    this.localHostAllowlist = withDefaultLocalHostAllowlist(entries);
  }

  public getLocalHostAllowlist(): readonly string[] {
    return Array.from(this.localHostAllowlist);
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
        const host = getRegistrableDomain(String(raw)) || normalizeDomainHost(String(raw));
        if (host) mergedDomains.add(host);
      }
    }
    const enforceAllowlist =
      typeof policy?.enforceAllowlist === "boolean"
        ? policy.enforceAllowlist
        : state.enforceAllowlist || mergedDomains.size > 0;
    return {
      allowedDomains: mergedDomains,
      enforceAllowlist,
      localHostAllowlist: Array.from(this.localHostAllowlist),
      // Explicit loopback port allowlist (fixture/dev config) pre-approves those local
      // host:port targets without an owner card. Model args can never add entries:
      // sanitizeBrowserArgs strips allowLoopbackPorts from tool args.
      preApprovedLocalHostPorts: Array.from(this.allowLoopbackPorts),
      refs: state.refs,
      currentUrl: state.currentUrl,
      currentDomain: state.currentDomain,
      activeElementInForm: state.activeElementInForm,
      activeElementInSearchForm: state.activeElementInSearchForm,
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

    proc.stdin?.on("error", () => {});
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
        if (msg.type === "screencast_frame") {
          const viewers = this.liveViewers.get(ownerKey);
          const ownerState = this.ownerStates.get(ownerKey);
          if (!viewers || viewers.size === 0) {
            // Defense-in-depth: stop screencast if frames arrive after all viewers closed
            void this.syncWorkerScreencast(ownerKey, "stop");
            continue;
          }
          if (ownerState?.privacyBlurred) {
            continue;
          }
          const now = Date.now();
          const minIntervalMs = ownerState
            ? Math.max(100, Math.floor(1000 / ownerState.screencastOptions.fps))
            : 125;
          const approxBytes = typeof msg.bytes === "number" ? msg.bytes : 0;
          if (
            approxBytes > MAX_SCREENCAST_FRAME_BYTES ||
            (ownerState &&
              ownerState.framesSent > 0 &&
              now - ownerState.lastFrameAt < minIntervalMs - 15)
          ) {
            if (ownerState) ownerState.framesDropped += 1;
            continue;
          }
          if (ownerState) {
            ownerState.screencastActive = true;
            ownerState.lastFrameAt = now;
            ownerState.framesSent += 1;
            if (typeof msg.url === "string" && msg.url) ownerState.currentUrl = msg.url;
            if (typeof msg.title === "string") ownerState.currentTitle = msg.title;
            if (typeof msg.tabId === "string") ownerState.currentTabId = msg.tabId;
          }
          this.emitToLiveViewers(
            ownerKey,
            "frame",
            {
              ...msg,
              sessionState: this.computeSessionState(ownerKey),
            },
            true
          );
          continue;
        }
        if (msg.type === "screencast_status") {
          const ownerState = this.ownerStates.get(ownerKey);
          if (ownerState) {
            ownerState.screencastActive = msg.active === true;
            if (typeof msg.privacyBlurred === "boolean") {
              ownerState.privacyBlurred = msg.privacyBlurred;
            }
            if (typeof msg.privacyReason === "string") {
              ownerState.privacyReason = msg.privacyReason;
            }
            if (typeof msg.url === "string" && msg.url) ownerState.currentUrl = msg.url;
            if (typeof msg.title === "string") ownerState.currentTitle = msg.title;
          }
          this.broadcastLiveState(ownerKey);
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
      const ownerState = this.ownerStates.get(ownerKey);
      if (ownerState) {
        ownerState.screencastActive = false;
        ownerState.agentActing = false;
        ownerState.takeoverActive = false;
        ownerState.handoffActive = false;
        ownerState.privacyBlurred = false;
        ownerState.privacyReason = undefined;
      }
      this.broadcastLiveState(ownerKey);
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
    method: "tool" | "screencast" | "input" | "shutdown",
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
        const host = getRegistrableDomain(String(raw)) || normalizeDomainHost(String(raw));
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
      const rawGrant = execMeta.targetDomain || navHost;
      const domainToGrant = rawGrant
        ? getRegistrableDomain(rawGrant) || normalizeDomainHost(rawGrant)
        : null;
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

    const isTemporary = policy?.temporary === true;
    const skipAuditLog = isTemporary || policy?.skipAuditLog === true;
    const requestedProfileMode: BrowserProfileMode = isTemporary
      ? "ephemeral"
      : policy?.profileMode === "dedicated" || policy?.profileMode === "ephemeral"
        ? policy.profileMode
        : this.defaultProfileMode;
    const requestedHeaded: boolean =
      typeof policy?.headed === "boolean" ? policy.headed : this.defaultHeaded;

    // Agent pause invariant: while owner takeover is active, agent browser actions are paused
    // until the owner clicks Resume (only status, resume, and close are permitted).
    if (
      state.takeoverActive &&
      !(
        tool === "browser_session" &&
        (args.op === "status" || args.op === "resume" || args.op === "close")
      )
    ) {
      return {
        success: false,
        ok: false,
        code: "OWNER_TAKEOVER_ACTIVE",
        status: "handoff",
        handoffRequired: true,
        error:
          "Browser session is under owner takeover. Agent execution is paused until the owner clicks Resume.",
      };
    }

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
      if (!skipAuditLog) {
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
      }
      return res;
    }

    if (tool === "browser_session" && args.op === "close") {
      this.crashedRecoveryUrls.delete(owner);
      const existing = this.sessions.get(owner);
      const existingSessionId = existing?.sessionId;
      this.ownerStates.delete(owner);
      if (!existing) {
        if (!skipAuditLog) {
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
        }
        return { success: true, status: "closed", closed: true };
      }
      await this.closeSessionGracefully(existing);
      if (!skipAuditLog) {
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
      }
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
      localHostAllowlist: Array.from(this.localHostAllowlist),
      // Fixture/dev loopback ports act as pre-approved local targets at the worker layer too.
      ...(this.allowLoopbackPorts.length > 0
        ? { allowLoopbackPorts: Array.from(this.allowLoopbackPorts) }
        : {}),
      allowedDomains: Array.from(state.allowedDomains),
      enforceAllowlist:
        typeof policy?.enforceAllowlist === "boolean"
          ? policy.enforceAllowlist
          : state.enforceAllowlist || state.allowedDomains.size > 0,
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
      // If a live viewer is already open for this owner, start screencast on the newly spawned session.
      if ((this.liveViewers.get(owner)?.size ?? 0) > 0 && !state.privacyBlurred) {
        void session.ready.then(() => {
          if ((this.liveViewers.get(owner)?.size ?? 0) > 0 && !state.privacyBlurred) {
            void this.syncWorkerScreencast(owner, "start");
          }
        });
      }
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

    state.waitingApproval = false;
    state.agentActing = true;
    this.broadcastLiveState(owner);

    try {
      const rawResult = await this.sendRpc(session, "tool", tool, {
        ...args,
        _policy: buildWorkerPolicy(session.sessionId, oneTimeApprovedUrl),
      });
      session.lastActivityAt = Date.now();
      state.agentActing = false;

      // Update server-side cached element metadata & page URL for dual-layer classification,
      // then strip internal _refMeta / _activeElementInForm / _activeElementInSearchForm before returning to caller.
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawResult)) {
        if (
          k === "_refMeta" ||
          k === "_activeElementInForm" ||
          k === "_activeElementInSearchForm"
        ) {
          continue;
        }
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
      if (typeof rawResult._activeElementInSearchForm === "boolean") {
        state.activeElementInSearchForm = rawResult._activeElementInSearchForm;
      }

      if (typeof result.url === "string" && /^https?:\/\//i.test(result.url)) {
        session.lastUrl = result.url;
        state.currentUrl = result.url;
        const pageHost = normalizeDomainHost(result.url);
        if (pageHost) {
          state.currentDomain = pageHost;
          const registrablePageHost = getRegistrableDomain(pageHost) || pageHost;
          // Seed navigated registrable domain on clean owner-requested navs (enforceAllowlist: false)
          // or first direct API nav so subsequent cross-domain jumps after web taint stay gated.
          if (
            result.success === true &&
            (policy?.enforceAllowlist === false ||
              (!state.enforceAllowlist && state.allowedDomains.size === 0))
          ) {
            state.allowedDomains.add(registrablePageHost);
          }
        }
      }
      if (typeof result.title === "string") {
        state.currentTitle = result.title;
      }
      if (typeof result.tabId === "string") {
        state.currentTabId = result.tabId;
      }

      const wasTakeover = state.takeoverActive;
      if (tool === "browser_session" && args.op === "resume") {
        state.handoffActive = false;
        state.takeoverActive = false;
        state.privacyBlurred = false;
        state.privacyReason = undefined;
        if (wasTakeover && !skipAuditLog) {
          this.appendAuditLog({
            ts: new Date().toISOString(),
            threadId: policy?.threadId,
            ownerKey: owner,
            sessionId: session.sessionId,
            tool: "browser_live",
            action: "takeover_end",
            domain: state.currentDomain,
            url: state.currentUrl,
            gated: false,
            decision: "approved",
            outcome: "ok",
          });
        }
        if ((this.liveViewers.get(owner)?.size ?? 0) > 0) {
          void this.syncWorkerScreencast(owner, "start");
        }
      } else {
        state.handoffActive = result.status === "handoff" || result.handoffRequired === true;
        if (
          result.privacyBlurred === true ||
          isCredentialPrivacyHandoff(
            typeof result.code === "string" ? result.code : undefined,
            typeof result.reason === "string"
              ? result.reason
              : typeof result.error === "string"
                ? result.error
                : undefined
          )
        ) {
          state.privacyBlurred = true;
          state.privacyReason = "Screencast paused and blurred during credential entry handoff.";
        }
      }

      this.broadcastLiveState(owner);

      const outcome: "ok" | "error" | "blocked" =
        result.success === true
          ? "ok"
          : typeof result.code === "string" &&
              (result.code.includes("BLOCKED") || result.code === "CROSS_DOMAIN_APPROVAL_REQUIRED")
            ? "blocked"
            : "error";

      if (!skipAuditLog) {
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
      }

      if (recoveredFromCrash) {
        return { ...result, recoveredFromCrash: true };
      }
      return result;
    } catch (err: unknown) {
      state.agentActing = false;
      this.broadcastLiveState(owner);
      const msg = err instanceof Error ? err.message : String(err);
      if (!skipAuditLog) {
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
      }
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
    const ownerState = this.ownerStates.get(session.ownerKey);
    if (ownerState) {
      ownerState.screencastActive = false;
      ownerState.agentActing = false;
      ownerState.takeoverActive = false;
      ownerState.handoffActive = false;
      ownerState.privacyBlurred = false;
      ownerState.privacyReason = undefined;
    }
    this.broadcastLiveState(session.ownerKey);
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
    if (!session) {
      this.broadcastLiveState(owner);
      return [];
    }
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
    for (const bucket of Array.from(this.liveViewers.values())) {
      for (const viewer of Array.from(bucket)) {
        try {
          viewer.close();
        } catch {}
      }
    }
    this.liveViewers.clear();
  }
}
