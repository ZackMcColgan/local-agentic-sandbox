import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultIsPidAlive, DEFAULT_LEASE_STALE_AFTER_MS } from "./builderLease";

export interface WorktreeLock {
  pid: number;
  runId: string;
  threadId: string;
  worktreePath: string;
  acquiredAt: string;
  heartbeat: string;
}

export interface WorktreeLockOptions {
  lockDir?: string;
  staleAfterMs?: number;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
}

export function resolveDefaultWorktreeLockDir(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = env.LOCALAPPDATA?.trim();
  if (process.platform === "win32" && localAppData) {
    return path.join(localAppData, "local-agentic-sandbox", "worktree-locks");
  }
  return path.join(os.homedir(), ".local-agentic-sandbox", "worktree-locks");
}

function getLockFilePath(worktreePath: string, lockDir: string): string {
  const normalized = path.resolve(worktreePath).toLowerCase();
  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 24);
  return path.join(lockDir, `${hash}.lock.json`);
}

function isLockStale(
  lock: WorktreeLock,
  staleAfterMs: number,
  isPidAlive: (pid: number) => boolean,
  nowMs: number
): boolean {
  if (!isPidAlive(lock.pid)) {
    return true;
  }
  const hbMs = Date.parse(lock.heartbeat);
  if (!Number.isFinite(hbMs)) {
    return true;
  }
  return nowMs - hbMs > staleAfterMs;
}

export function readWorktreeLock(
  worktreePath: string,
  options: WorktreeLockOptions = {}
): WorktreeLock | null {
  const lockDir = options.lockDir ?? resolveDefaultWorktreeLockDir();
  const lockPath = getLockFilePath(worktreePath, lockDir);
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<WorktreeLock>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.runId === "string" &&
      typeof parsed.threadId === "string" &&
      typeof parsed.worktreePath === "string" &&
      typeof parsed.acquiredAt === "string" &&
      typeof parsed.heartbeat === "string"
    ) {
      return parsed as WorktreeLock;
    }
    return null;
  } catch {
    return null;
  }
}

export function acquireWorktreeLock(
  req: { worktreePath: string; runId: string; threadId: string; pid?: number },
  options: WorktreeLockOptions = {}
):
  | { acquired: true; lock: WorktreeLock }
  | { acquired: false; statusCode: 409; lock: WorktreeLock } {
  const lockDir = options.lockDir ?? resolveDefaultWorktreeLockDir();
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_LEASE_STALE_AFTER_MS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const nowMs = (options.now ?? (() => Date.now()))();
  const nowIso = new Date(nowMs).toISOString();
  const resolvedWt = path.resolve(req.worktreePath);
  const lockPath = getLockFilePath(resolvedWt, lockDir);

  fs.mkdirSync(lockDir, { recursive: true });

  const lock: WorktreeLock = {
    pid: req.pid ?? process.pid,
    runId: req.runId,
    threadId: req.threadId,
    worktreePath: resolvedWt,
    acquiredAt: nowIso,
    heartbeat: nowIso,
  };

  try {
    fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2), { flag: "wx", encoding: "utf8" });
    return { acquired: true, lock };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EEXIST") {
      throw err;
    }
  }

  const existing = readWorktreeLock(resolvedWt, options);
  if (
    existing &&
    existing.runId !== req.runId &&
    !isLockStale(existing, staleAfterMs, isPidAlive, nowMs)
  ) {
    return { acquired: false, statusCode: 409, lock: existing };
  }

  const tmpPath = `${lockPath}.${process.pid}.${nowMs}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(lock, null, 2), "utf8");
  fs.renameSync(tmpPath, lockPath);
  return { acquired: true, lock };
}

export function releaseWorktreeLock(
  worktreePath: string,
  runId: string,
  options: WorktreeLockOptions = {}
): boolean {
  const existing = readWorktreeLock(worktreePath, options);
  if (!existing || existing.runId !== runId) {
    return false;
  }
  const lockDir = options.lockDir ?? resolveDefaultWorktreeLockDir();
  const lockPath = getLockFilePath(worktreePath, lockDir);
  try {
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

export async function withWorktreeLock<T>(
  req: { worktreePath: string; runId: string; threadId: string; pid?: number },
  fn: (lock: WorktreeLock) => Promise<T>,
  options: WorktreeLockOptions = {}
): Promise<T> {
  const result = acquireWorktreeLock(req, options);
  if (!result.acquired) {
    throw new Error(
      `Worktree locked by runId=${result.lock.runId} (pid=${result.lock.pid}, statusCode=409)`
    );
  }
  try {
    return await fn(result.lock);
  } finally {
    releaseWorktreeLock(req.worktreePath, req.runId, options);
  }
}
