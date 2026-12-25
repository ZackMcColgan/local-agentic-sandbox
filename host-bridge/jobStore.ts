import fs from "fs";
import path from "path";
import crypto from "crypto";
import { checkCommandDialect } from "./dialectGuard";
import {
  killPowerShellProcessTree,
  POST_KILL_GRACE_MS,
  spawnWrappedPowerShell,
  stripNulAndSanitizeUtf8,
} from "./powershellRunner";

export type JobStatus = "pending" | "running" | "done" | "failed" | "interrupted" | "cancelled";

export interface JobRecord {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  status: JobStatus;
  /** Owning thread/turn key. Stop of the owning thread cancels all its jobs. */
  ownerKey?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  exitCode?: number | null;
  timedOut?: boolean;
  error?: string;
  timeoutMs: number;
}

export interface SpoolSlice {
  chunk: string;
  nextOffset: number;
  totalLength: number;
}

// 60-minute class: async jobs may run up to one hour; default is the full class.
export const MAX_ASYNC_TIMEOUT_SECONDS = 3600;
export const DEFAULT_ASYNC_TIMEOUT_SECONDS = 3600;
const MAX_SPOOL_READ_BYTES = 256 * 1024;

export function resolveAsyncTimeoutSeconds(
  args: Record<string, unknown> | undefined | null
): number {
  let seconds = DEFAULT_ASYNC_TIMEOUT_SECONDS;
  if (typeof args?.timeoutSeconds === "number" && !isNaN(args.timeoutSeconds)) {
    seconds = Math.max(1, Math.min(MAX_ASYNC_TIMEOUT_SECONDS, Math.floor(args.timeoutSeconds)));
  }
  return seconds;
}

export class JobStore {
  readonly jobsDir: string;
  private records = new Map<string, JobRecord>();
  private killFns = new Map<string, () => void>();
  private indexPath: string;

  constructor(jobsDir: string) {
    this.jobsDir = jobsDir;
    this.indexPath = path.join(jobsDir, "jobs.json");
    fs.mkdirSync(jobsDir, { recursive: true });

    // Orphan recovery: a daemon restart means every pending/running job lost its
    // executor. Stamp them interrupted so they never read as running forever.
    let loaded: JobRecord[] = [];
    try {
      if (fs.existsSync(this.indexPath)) {
        loaded = JSON.parse(fs.readFileSync(this.indexPath, "utf8"));
      }
    } catch {
      loaded = [];
    }
    let changed = false;
    for (const rec of loaded) {
      if (rec.status === "pending" || rec.status === "running") {
        rec.status = "interrupted";
        rec.finishedAt = rec.finishedAt ?? Date.now();
        rec.error = "Job orphaned by daemon restart; executor lost.";
        changed = true;
      }
      this.records.set(rec.id, rec);
    }
    if (changed) this.persist();
  }

  registerKill(id: string, kill: () => void): void {
    this.killFns.set(id, kill);
  }

  unregisterKill(id: string): void {
    this.killFns.delete(id);
  }

  // Graceful shutdown: kill active processes and stamp pending/running jobs
  // interrupted so they never read as running forever.
  interruptActive(): void {
    for (const kill of this.killFns.values()) {
      try {
        kill();
      } catch {}
    }
    this.killFns.clear();
    let changed = false;
    for (const rec of this.records.values()) {
      if (rec.status === "pending" || rec.status === "running") {
        rec.status = "interrupted";
        rec.finishedAt = rec.finishedAt ?? Date.now();
        rec.error = "Job interrupted by daemon shutdown.";
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /**
   * Cancel one job: kill its entire process tree (not just the shell
   * wrapper) and stamp it cancelled. Returns true when the job existed
   * and was in flight.
   */
  cancelJob(id: string): boolean {
    const rec = this.records.get(id);
    if (!rec) return false;
    if (rec.status !== "pending" && rec.status !== "running") return false;
    const kill = this.killFns.get(id);
    if (kill) {
      try {
        kill();
      } catch {}
    }
    return true;
  }

  /**
   * Stop-reaping: cancel every in-flight job owned by a thread/turn key and
   * kill their process trees. Synchronous so the host executor is immediately
   * free when this call returns. Jobs whose process tree has not spawned yet
   * (or that the executor will never report on) are stamped here. Returns the
   * cancelled job ids.
   */
  cancelOwnerJobs(ownerKey: string): string[] {
    const active = this.activeForOwner(ownerKey);
    const cancelled: string[] = [];
    for (const rec of active) {
      if (this.cancelJob(rec.id) && !this.killFns.has(rec.id)) {
        rec.status = "cancelled";
        rec.finishedAt = Date.now();
        rec.error = "Job cancelled (thread stopped).";
        this.persist();
      }
      cancelled.push(rec.id);
    }
    return cancelled;
  }

  create(
    tool: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    ownerKey?: string
  ): JobRecord {
    const rec: JobRecord = {
      id: crypto.randomUUID(),
      tool,
      args,
      status: "pending",
      createdAt: Date.now(),
      timeoutMs,
      ...(ownerKey ? { ownerKey } : {}),
    };
    this.records.set(rec.id, rec);
    this.persist();
    return rec;
  }

  /** Job ids owned by a thread/turn key that are still in flight. */
  activeForOwner(ownerKey: string): JobRecord[] {
    return Array.from(this.records.values()).filter(
      (r) => r.ownerKey === ownerKey && (r.status === "pending" || r.status === "running")
    );
  }

  get(id: string): JobRecord | undefined {
    return this.records.get(id);
  }

  update(id: string, patch: Partial<JobRecord>): JobRecord | undefined {
    const rec = this.records.get(id);
    if (!rec) return undefined;
    Object.assign(rec, patch);
    this.persist();
    return rec;
  }

  private persist(): void {
    const all = Array.from(this.records.values());
    fs.writeFileSync(this.indexPath, JSON.stringify(all), "utf8");
  }

  spoolPath(id: string, stream: "stdout" | "stderr"): string {
    return path.join(this.jobsDir, `${id}.${stream}.log`);
  }

  appendSpool(id: string, stream: "stdout" | "stderr", text: string): void {
    fs.appendFileSync(this.spoolPath(id, stream), text, "utf8");
  }

  readSpool(id: string, stream: "stdout" | "stderr", offset: number, limit: number): SpoolSlice {
    const filePath = this.spoolPath(id, stream);
    let totalLength = 0;
    try {
      if (fs.existsSync(filePath)) {
        totalLength = fs.statSync(filePath).size;
      }
    } catch {}
    if (offset >= totalLength) {
      return { chunk: "", nextOffset: totalLength, totalLength };
    }
    const readLen = Math.min(limit, MAX_SPOOL_READ_BYTES, totalLength - offset);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, offset);
      return { chunk: buf.toString("utf8"), nextOffset: offset + readLen, totalLength };
    } finally {
      fs.closeSync(fd);
    }
  }
}

// Async powershell runner: spools stdout/stderr to files independent of any
// HTTP request lifetime; job-level timeout kills the whole process tree.
function runPowershellJob(store: JobStore, rec: JobRecord, effectiveCwd: string): Promise<void> {
  return new Promise((resolve) => {
    const command = String(rec.args?.command || "");
    const proc = spawnWrappedPowerShell(command, effectiveCwd);
    const stdoutDecoder = new TextDecoder("utf-8", { fatal: false });
    const stderrDecoder = new TextDecoder("utf-8", { fatal: false });

    store.update(rec.id, { status: "running", startedAt: Date.now() });

    let timedOut = false;
    let killed = false;
    let cancelled = false;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let graceTimer: NodeJS.Timeout | null = null;

    const settle = (code: number | null, errMessage?: string) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      store.unregisterKill(rec.id);

      const tailOut = stripNulAndSanitizeUtf8(stdoutDecoder.decode());
      if (tailOut) store.appendSpool(rec.id, "stdout", tailOut);
      const tailErr = stripNulAndSanitizeUtf8(stderrDecoder.decode());
      if (tailErr) store.appendSpool(rec.id, "stderr", tailErr);

      try {
        proc.stdout?.destroy();
      } catch {}
      try {
        proc.stderr?.destroy();
      } catch {}

      if (errMessage && !timedOut && !killed && !cancelled) {
        store.update(rec.id, {
          status: "failed",
          finishedAt: Date.now(),
          timedOut: false,
          error: errMessage,
        });
        resolve();
        return;
      }

      const exitCode = code ?? (code === null ? -1 : 0);
      // If the daemon already stamped a terminal status while this process
      // was being torn down (shutdown interrupted / orphan recovery), keep
      // that verdict instead of overwriting it from the close callback.
      const current = store.get(rec.id)?.status;
      if (current && current !== "pending" && current !== "running") {
        resolve();
        return;
      }
      if (cancelled) {
        store.update(rec.id, {
          status: "cancelled",
          finishedAt: Date.now(),
          exitCode,
          error: "Job cancelled (thread stopped).",
        });
      } else if (timedOut) {
        store.update(rec.id, {
          status: "failed",
          finishedAt: Date.now(),
          exitCode,
          timedOut: true,
          error: `Job timed out after ${Math.round(rec.timeoutMs / 1000)}s (async job-level timeout)`,
        });
      } else if (killed) {
        store.update(rec.id, {
          status: "interrupted",
          finishedAt: Date.now(),
          exitCode,
          error: "Job interrupted by daemon shutdown.",
        });
      } else {
        store.update(rec.id, {
          status: exitCode === 0 ? "done" : "failed",
          finishedAt: Date.now(),
          exitCode,
          error: exitCode === 0 ? undefined : `Process exited with code ${exitCode}`,
        });
      }
      resolve();
    };

    const armGraceTimer = (exitCode: number | null) => {
      if (settled || graceTimer) return;
      graceTimer = setTimeout(() => {
        killPowerShellProcessTree(proc);
        settle(exitCode);
      }, POST_KILL_GRACE_MS);
      if (typeof graceTimer.unref === "function") graceTimer.unref();
    };

    const killTree = () => {
      killed = true;
      killPowerShellProcessTree(proc);
      armGraceTimer(-1);
    };
    const cancelTree = () => {
      cancelled = true;
      killTree();
    };
    store.registerKill(rec.id, cancelTree);

    proc.stdout?.on("data", (d: Buffer) => {
      if (settled) return;
      const text = stripNulAndSanitizeUtf8(stdoutDecoder.decode(d, { stream: true }));
      if (text) store.appendSpool(rec.id, "stdout", text);
    });
    proc.stderr?.on("data", (d: Buffer) => {
      if (settled) return;
      const text = stripNulAndSanitizeUtf8(stderrDecoder.decode(d, { stream: true }));
      if (text) store.appendSpool(rec.id, "stderr", text);
    });

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killTree();
    }, rec.timeoutMs);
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

export async function runAsyncJob(
  store: JobStore,
  rec: JobRecord,
  executeOtherTool: (
    tool: string,
    args: Record<string, unknown>
  ) => Promise<Record<string, unknown> | undefined>
): Promise<void> {
  try {
    if (rec.tool === "host_run_powershell") {
      let effectiveCwd = process.cwd();
      if (rec.args?.cwd && typeof rec.args.cwd === "string" && rec.args.cwd.trim()) {
        if (!fs.existsSync(rec.args.cwd) || !fs.statSync(rec.args.cwd).isDirectory()) {
          store.update(rec.id, {
            status: "failed",
            finishedAt: Date.now(),
            error: `Directory not found: ${rec.args.cwd}`,
          });
          return;
        }
        effectiveCwd = rec.args.cwd;
      }
      const command = String(rec.args?.command || "");
      const dialect = checkCommandDialect(command, "powershell");
      if (!dialect.ok) {
        store.update(rec.id, {
          status: "failed",
          finishedAt: Date.now(),
          error: dialect.reason,
        });
        return;
      }
      await runPowershellJob(store, rec, effectiveCwd);
      return;
    }

    store.update(rec.id, { status: "running", startedAt: Date.now() });
    const result = await executeOtherTool(rec.tool, rec.args);
    store.appendSpool(rec.id, "stdout", JSON.stringify(result ?? {}));
    const failed = result && (result.success === false || result.error);
    store.update(rec.id, {
      status: failed ? "failed" : "done",
      finishedAt: Date.now(),
      exitCode: failed ? 1 : 0,
      error: failed ? String(result.error || "Tool reported failure") : undefined,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : undefined;
    store.update(rec.id, {
      status: "failed",
      finishedAt: Date.now(),
      error: message || "Async job execution error",
    });
  }
}
