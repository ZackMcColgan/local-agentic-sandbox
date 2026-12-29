/**
 * Browser Worker Supervisor & Session Manager (Rung 1 — Read-Only Browse + Screenshot)
 *
 * Manages per-ownerKey supervised browserWorker child processes under host-runner:
 * - Binds every ephemeral headless Chromium session to an ownerKey.
 * - Tears down worker + Chromium process tree synchronously on cancelOwner() (/jobs/cancel-owner)
 *   and on daemon shutdown, preventing orphaned Chromium processes.
 * - Reaps idle sessions after idleTimeoutMs (default 15 minutes).
 * - Recovers transparently if a worker crashes mid-session by reopening lastUrl.
 * - Strips untrusted model args such as allowLoopbackPorts (server-configured only).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { parseAllowedLoopbackPorts } from "./ssrfGuard";

export const BROWSER_RUNG1_TOOL_NAMES: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_screenshot",
  "browser_tabs",
  "browser_session",
]);

export function isBrowserTool(tool: string): boolean {
  return BROWSER_RUNG1_TOOL_NAMES.has(tool);
}

export const DEFAULT_BROWSER_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_BROWSER_RPC_TIMEOUT_MS = 45_000;
const WORKER_READY_TIMEOUT_MS = 15_000;
const DEFAULT_OWNER_KEY = "__default__";

export interface BrowserManagerOptions {
  /**
   * Explicit loopback port allowlist ONLY for local test-harness fixtures.
   * Empty by default. Also read from HOST_RUNNER_BROWSER_ALLOW_LOOPBACK_PORTS.
   */
  allowLoopbackPorts?: readonly number[];
  /** Idle timeout before reaping a browser worker (default 15 minutes). */
  idleTimeoutMs?: number;
  /** Per-RPC execution timeout (default 45s). */
  rpcTimeoutMs?: number;
  /** Optional explicit path to compiled browser-worker.cjs or browserWorker.ts. */
  workerScriptPath?: string;
  /** Optional explicit path to playwright-core module directory. */
  playwrightPath?: string;
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface WorkerSession {
  sessionId: string;
  ownerKey: string;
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
    // Never allow model-provided tool arguments to override server SSRF loopback allowlist.
    if (key === "allowLoopbackPorts") continue;
    clean[key] = value;
  }
  return clean;
}

export class BrowserManager {
  private readonly allowLoopbackPorts: number[];
  private readonly idleTimeoutMs: number;
  private readonly rpcTimeoutMs: number;
  private readonly workerScriptPath?: string;
  private readonly playwrightPath?: string;
  private readonly sessions = new Map<string, WorkerSession>();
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
    this.rpcTimeoutMs =
      typeof options.rpcTimeoutMs === "number" &&
      Number.isFinite(options.rpcTimeoutMs) &&
      options.rpcTimeoutMs > 0
        ? Math.floor(options.rpcTimeoutMs)
        : DEFAULT_BROWSER_RPC_TIMEOUT_MS;
    this.workerScriptPath = options.workerScriptPath;
    this.playwrightPath = options.playwrightPath;

    const reapIntervalMs = Math.max(1_000, Math.min(60_000, Math.floor(this.idleTimeoutMs / 2)));
    this.reaperTimer = setInterval(() => this.reapIdleSessions(), reapIntervalMs);
    if (typeof this.reaperTimer.unref === "function") {
      this.reaperTimer.unref();
    }
  }

  private normalizeOwner(ownerKey?: string): string {
    return typeof ownerKey === "string" && ownerKey.trim() ? ownerKey.trim() : DEFAULT_OWNER_KEY;
  }

  private spawnSession(ownerKey: string): WorkerSession {
    const launch = resolveWorkerLaunchCommand(this.workerScriptPath);
    const sessionId = `browser-${crypto.randomUUID()}`;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(this.allowLoopbackPorts.length > 0
        ? { HOST_BROWSER_WORKER_ALLOW_LOOPBACK_PORTS: this.allowLoopbackPorts.join(",") }
        : { HOST_BROWSER_WORKER_ALLOW_LOOPBACK_PORTS: "" }),
      ...(this.playwrightPath ? { HOST_PLAYWRIGHT_PATH: this.playwrightPath } : {}),
    };

    const proc = spawn(launch.command, launch.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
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
    ownerKey?: string
  ): Promise<Record<string, unknown>> {
    if (!isBrowserTool(tool)) {
      return { success: false, error: `Unknown browser tool: ${tool}` };
    }

    const owner = this.normalizeOwner(ownerKey);
    const args = sanitizeBrowserArgs(rawArgs);

    // Avoid spawning Chromium for status/close on an idle owner.
    if (tool === "browser_session" && args.op === "status" && !this.sessions.has(owner)) {
      return {
        success: true,
        status: "idle",
        activeTabId: null,
        url: null,
        title: "",
        tabCount: 0,
        tabs: [],
      };
    }

    if (tool === "browser_session" && args.op === "close") {
      this.crashedRecoveryUrls.delete(owner);
      const existing = this.sessions.get(owner);
      if (!existing) {
        return { success: true, status: "closed", closed: true };
      }
      existing.intentionalClose = true;
      try {
        await Promise.race([
          this.sendRpc(existing, "tool", "browser_session", { op: "close" }),
          new Promise<void>((r) => setTimeout(r, 3_000)),
        ]);
      } catch {}
      this.terminateSession(existing);
      return { success: true, status: "closed", closed: true };
    }

    let session = this.sessions.get(owner);
    let recoveredFromCrash = false;

    if (!session) {
      session = this.spawnSession(owner);
      const recoveryUrl = this.crashedRecoveryUrls.get(owner);
      if (recoveryUrl) {
        this.crashedRecoveryUrls.delete(owner);
        if (tool !== "browser_navigate") {
          try {
            await this.sendRpc(session, "tool", "browser_navigate", { url: recoveryUrl });
            session.lastUrl = recoveryUrl;
            recoveredFromCrash = true;
          } catch {}
        }
      }
    }

    try {
      const result = await this.sendRpc(session, "tool", tool, args);
      session.lastActivityAt = Date.now();
      if (typeof result.url === "string" && /^https?:\/\//i.test(result.url)) {
        session.lastUrl = result.url;
      }
      if (recoveredFromCrash) {
        return { ...result, recoveredFromCrash: true };
      }
      return result;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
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
    const session = this.sessions.get(owner);
    if (!session) return [];
    const cancelledId = session.sessionId;
    this.terminateSession(session);
    return [cancelledId];
  }

  public reapIdleSessions(now: number = Date.now()): string[] {
    const reaped: string[] = [];
    for (const session of Array.from(this.sessions.values())) {
      if (now - session.lastActivityAt >= this.idleTimeoutMs) {
        reaped.push(session.sessionId);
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
