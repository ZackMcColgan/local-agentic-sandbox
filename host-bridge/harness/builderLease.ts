import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface BuilderLease {
  pid: number;
  runId: string;
  threadId: string;
  heartbeat: string;
  acquiredAt: string;
  worktreePath?: string;
}

export interface BuilderLeaseAcquireRequest {
  runId: string;
  threadId: string;
  pid?: number;
  worktreePath?: string;
  mode?: "reject" | "queue";
  queueTimeoutMs?: number;
}

export type BuilderLeaseAcquireResult =
  | { acquired: true; statusCode: 200; lease: BuilderLease; tookOverStale?: boolean }
  | {
      acquired: false;
      statusCode: 409;
      lease: BuilderLease | null;
      reason: "lease_held" | "queue_timeout";
    };

export interface BuilderLeaseOptions {
  leasePath?: string;
  staleAfterMs?: number;
  pollIntervalMs?: number;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
}

export const DEFAULT_LEASE_STALE_AFTER_MS = 30_000;
const DEFAULT_QUEUE_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_INTERVAL_MS = 50;

export function resolveDefaultBuilderLeasePath(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (process.platform === "win32" && localAppData) {
    return path.join(localAppData, "local-agentic-sandbox", "builder.lease.json");
  }
  return path.join(os.homedir(), ".local-agentic-sandbox", "builder.lease.json");
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means the process exists but we lack permission to signal it.
    return code === "EPERM";
  }
}

function writeFileAtomic(filePath: string, data: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmpPath, data, "utf8");
  fs.renameSync(tmpPath, filePath);
}

export class BuilderLeaseManager {
  readonly leasePath: string;
  private readonly staleAfterMs: number;
  private readonly pollIntervalMs: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly now: () => number;

  constructor(options: BuilderLeaseOptions = {}) {
    this.leasePath = options.leasePath ?? resolveDefaultBuilderLeasePath();
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_LEASE_STALE_AFTER_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.now = options.now ?? (() => Date.now());
  }

  read(): BuilderLease | null {
    try {
      const raw = fs.readFileSync(this.leasePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<BuilderLease>;
      if (
        typeof parsed.pid === "number" &&
        typeof parsed.runId === "string" &&
        typeof parsed.threadId === "string" &&
        typeof parsed.heartbeat === "string" &&
        typeof parsed.acquiredAt === "string"
      ) {
        return parsed as BuilderLease;
      }
      return null;
    } catch {
      return null;
    }
  }

  isStale(lease: BuilderLease): boolean {
    if (!this.isPidAlive(lease.pid)) {
      return true;
    }
    const hbMs = Date.parse(lease.heartbeat);
    if (!Number.isFinite(hbMs)) {
      return true;
    }
    return this.now() - hbMs > this.staleAfterMs;
  }

  tryAcquire(
    req: Omit<BuilderLeaseAcquireRequest, "mode" | "queueTimeoutMs">
  ): BuilderLeaseAcquireResult {
    const pid = req.pid ?? process.pid;
    const nowIso = new Date(this.now()).toISOString();
    const existing = this.read();

    if (existing) {
      if (existing.runId === req.runId) {
        const refreshed: BuilderLease = {
          ...existing,
          pid,
          threadId: req.threadId,
          heartbeat: nowIso,
          ...(req.worktreePath !== undefined ? { worktreePath: req.worktreePath } : {}),
        };
        writeFileAtomic(this.leasePath, JSON.stringify(refreshed, null, 2));
        return { acquired: true, statusCode: 200, lease: refreshed };
      }

      if (!this.isStale(existing)) {
        return { acquired: false, statusCode: 409, lease: existing, reason: "lease_held" };
      }
    }

    const lease: BuilderLease = {
      pid,
      runId: req.runId,
      threadId: req.threadId,
      acquiredAt: nowIso,
      heartbeat: nowIso,
      ...(req.worktreePath !== undefined ? { worktreePath: req.worktreePath } : {}),
    };
    writeFileAtomic(this.leasePath, JSON.stringify(lease, null, 2));
    return {
      acquired: true,
      statusCode: 200,
      lease,
      tookOverStale: Boolean(existing),
    };
  }

  async acquire(req: BuilderLeaseAcquireRequest): Promise<BuilderLeaseAcquireResult> {
    const mode = req.mode ?? "reject";
    const first = this.tryAcquire(req);
    if (first.acquired || mode === "reject") {
      return first;
    }

    const timeoutMs = req.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
    const deadline = this.now() + timeoutMs;

    while (this.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      const attempt = this.tryAcquire(req);
      if (attempt.acquired) {
        return attempt;
      }
    }

    return {
      acquired: false,
      statusCode: 409,
      lease: this.read(),
      reason: "queue_timeout",
    };
  }

  heartbeat(runId: string): BuilderLease | null {
    const existing = this.read();
    if (!existing || existing.runId !== runId) {
      return null;
    }
    const refreshed: BuilderLease = {
      ...existing,
      heartbeat: new Date(this.now()).toISOString(),
    };
    writeFileAtomic(this.leasePath, JSON.stringify(refreshed, null, 2));
    return refreshed;
  }

  release(runId: string): boolean {
    const existing = this.read();
    if (!existing || existing.runId !== runId) {
      return false;
    }
    try {
      fs.unlinkSync(this.leasePath);
      return true;
    } catch {
      return false;
    }
  }

  startHeartbeat(runId: string, intervalMs = 5_000): () => void {
    const timer = setInterval(() => {
      this.heartbeat(runId);
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }
}
