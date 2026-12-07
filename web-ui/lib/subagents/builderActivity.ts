import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { MAX_DIFF_LINES_CAP } from "../chatDiffs";

/**
 * Maximum elapsed builder activity interval before an in-progress milestone
 * must either bank a commit in the worktree or journal a concrete blocker.
 * Default: 10 minutes (600,000 ms).
 */
export const BUILDER_BANK_INTERVAL_MS = 10 * 60 * 1000;

export type BuilderActivityPhase =
  | "planning"
  | "editing"
  | "patching"
  | "banking"
  | "testing"
  | "reviewing"
  | "thinking"
  | "blocked"
  | "idle";

export interface BankCommitFileStat {
  path: string;
  addedLines: number;
  removedLines: number;
  binary?: boolean;
  diff?: string;
}

export interface BankCommitRecord {
  sha: string;
  files: string[];
  message: string;
  timestamp: string;
  fileStats?: BankCommitFileStat[];
}

export interface BuilderActivityHeartbeat {
  taskId?: string;
  threadId?: string;
  milestoneId?: string;
  phase: BuilderActivityPhase;
  activity: string;
  targetFile?: string;
  tool?: string;
  lastActivityAt: string;
  lastActivityAtMs: number;
  bankedCommitCount?: number;
  lastBankedAt?: string;
}

export interface RecordBuilderActivityInput {
  taskId?: string;
  threadId?: string;
  milestoneId?: string;
  phase: BuilderActivityPhase;
  activity: string;
  targetFile?: string;
  tool?: string;
  bankedCommitCount?: number;
  lastBankedAt?: string;
  nowMs?: number;
}

const g = globalThis as {
  __sandboxBuilderActivityMap?: Map<string, BuilderActivityHeartbeat>;
};

const builderActivityMap: Map<string, BuilderActivityHeartbeat> =
  g.__sandboxBuilderActivityMap ||
  (g.__sandboxBuilderActivityMap = new Map<string, BuilderActivityHeartbeat>());

/**
 * Records a genuine builder activity heartbeat indexed by both threadId and taskId
 * (when provided) so liveness, stall detection, and API reads share one truth.
 */
export function recordBuilderActivity(input: RecordBuilderActivityInput): BuilderActivityHeartbeat {
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const existing =
    (input.threadId ? builderActivityMap.get(input.threadId) : undefined) ||
    (input.taskId ? builderActivityMap.get(input.taskId) : undefined);

  const heartbeat: BuilderActivityHeartbeat = {
    ...(input.taskId
      ? { taskId: input.taskId }
      : existing?.taskId
        ? { taskId: existing.taskId }
        : {}),
    ...(input.threadId
      ? { threadId: input.threadId }
      : existing?.threadId
        ? { threadId: existing.threadId }
        : {}),
    ...(input.milestoneId
      ? { milestoneId: input.milestoneId }
      : existing?.milestoneId
        ? { milestoneId: existing.milestoneId }
        : {}),
    phase: input.phase,
    activity: input.activity,
    ...(input.targetFile ? { targetFile: input.targetFile } : {}),
    ...(input.tool ? { tool: input.tool } : {}),
    lastActivityAt: new Date(nowMs).toISOString(),
    lastActivityAtMs: nowMs,
    ...(input.bankedCommitCount !== undefined
      ? { bankedCommitCount: input.bankedCommitCount }
      : existing?.bankedCommitCount !== undefined
        ? { bankedCommitCount: existing.bankedCommitCount }
        : {}),
    ...(input.lastBankedAt
      ? { lastBankedAt: input.lastBankedAt }
      : existing?.lastBankedAt
        ? { lastBankedAt: existing.lastBankedAt }
        : {}),
  };

  if (heartbeat.threadId) {
    builderActivityMap.set(heartbeat.threadId, heartbeat);
  }
  if (heartbeat.taskId) {
    builderActivityMap.set(heartbeat.taskId, heartbeat);
  }
  return heartbeat;
}

export function getBuilderActivity(id: string | undefined | null): BuilderActivityHeartbeat | null {
  if (!id) return null;
  return builderActivityMap.get(id) ?? null;
}

export function clearBuilderActivity(id: string | undefined | null): void {
  if (!id) return;
  const existing = builderActivityMap.get(id);
  builderActivityMap.delete(id);
  if (existing?.threadId && existing.threadId !== id) {
    builderActivityMap.delete(existing.threadId);
  }
  if (existing?.taskId && existing.taskId !== id) {
    builderActivityMap.delete(existing.taskId);
  }
}

export function isBuilderActivityFresh(
  heartbeat: BuilderActivityHeartbeat | null | undefined,
  nowMs: number = Date.now(),
  windowMs: number = BUILDER_BANK_INTERVAL_MS
): boolean {
  if (!heartbeat) return false;
  const ts =
    typeof heartbeat.lastActivityAtMs === "number" && Number.isFinite(heartbeat.lastActivityAtMs)
      ? heartbeat.lastActivityAtMs
      : Date.parse(heartbeat.lastActivityAt || "");
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts <= windowMs;
}

/**
 * Ensures any milestone that already has banked commits or landed files never
 * reports status "pending" (defense-in-depth for progress signal reality).
 */
export function normalizeMilestoneProgressStates<
  T extends {
    status: string;
    bankedCommits?: BankCommitRecord[];
    modifiedFiles?: string[];
    commitSha?: string;
  },
>(milestones: T[] | undefined | null): boolean {
  if (!Array.isArray(milestones)) return false;
  let changed = false;
  for (const m of milestones) {
    if (m.status !== "pending") continue;
    const hasBankedCommit =
      (Array.isArray(m.bankedCommits) && m.bankedCommits.length > 0) ||
      Boolean(m.commitSha && m.commitSha !== "HEAD");
    const hasFiles = Array.isArray(m.modifiedFiles) && m.modifiedFiles.length > 0;
    if (hasBankedCommit || hasFiles) {
      m.status = "in_progress";
      changed = true;
    }
  }
  return changed;
}

/**
 * Safely lists uncommitted (modified or untracked) files in a git worktree.
 * Never throws; returns [] if repoRoot is not a git repo or git fails.
 */
export function listUncommittedWorktreeFiles(repoRoot: string | undefined): string[] {
  if (!repoRoot) return [];
  try {
    if (!fs.existsSync(path.join(repoRoot, ".git"))) {
      return [];
    }
    const out = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(repoRoot)),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length >= 4)
      .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function normalizeGitStatPath(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function capUnifiedDiffLines(rawDiff: string, maxLines = MAX_DIFF_LINES_CAP): string | undefined {
  const normalized = rawDiff.replace(/\r\n/g, "\n").trimEnd();
  if (!normalized) return undefined;
  const allLines = normalized.split("\n");
  const startIdx = allLines.findIndex(
    (l) => l.startsWith("--- ") || l.startsWith("@@ ") || l.startsWith("diff --git ")
  );
  const diffLines = startIdx >= 0 ? allLines.slice(startIdx) : allLines;
  const headerIdx = diffLines.findIndex((l) => l.startsWith("--- ") || l.startsWith("@@ "));
  const bodyLines = headerIdx >= 0 ? diffLines.slice(headerIdx) : diffLines;
  if (bodyLines.length === 0) return undefined;
  if (bodyLines.length > maxLines) {
    const omitted = bodyLines.length - maxLines;
    return [
      ...bodyLines.slice(0, maxLines),
      `# ... truncated (${omitted} of ${bodyLines.length} diff lines omitted)`,
    ].join("\n");
  }
  return bodyLines.join("\n");
}

/**
 * Deterministically reads per-file git numstat and bounded unified diff (120-line cap)
 * for a commit. Root-commit safe (`git diff-tree --root`). Never throws; returns [] on error.
 */
export function readCommitFileStats(
  repoRoot: string | undefined,
  commitSha: string | undefined,
  filterFiles?: string[]
): BankCommitFileStat[] {
  if (!repoRoot || !commitSha || !commitSha.trim()) return [];
  try {
    if (!fs.existsSync(path.join(repoRoot, ".git"))) {
      return [];
    }
    const gitEnv = {
      ...process.env,
      GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(repoRoot)),
    };
    const numstatOut = execFileSync(
      "git",
      [
        "-c",
        "core.quotepath=false",
        "diff-tree",
        "--root",
        "--no-commit-id",
        "-r",
        "--numstat",
        commitSha,
      ],
      {
        cwd: repoRoot,
        env: gitEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }
    );

    const parsed: BankCommitFileStat[] = [];
    for (const rawLine of numstatOut.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (!line) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const addedRaw = parts[0].trim();
      const removedRaw = parts[1].trim();
      const filePath = normalizeGitStatPath(parts.slice(2).join("\t"));
      if (!filePath) continue;

      if (addedRaw === "-" || removedRaw === "-") {
        parsed.push({
          path: filePath,
          addedLines: 0,
          removedLines: 0,
          binary: true,
        });
        continue;
      }

      const addedLines = Number.parseInt(addedRaw, 10);
      const removedLines = Number.parseInt(removedRaw, 10);
      if (!Number.isFinite(addedLines) || !Number.isFinite(removedLines)) continue;

      parsed.push({
        path: filePath,
        addedLines,
        removedLines,
      });
    }

    if (parsed.length === 0) return [];

    let selected = parsed;
    if (Array.isArray(filterFiles) && filterFiles.length > 0) {
      const filterSet = new Set(filterFiles.map(normalizeGitStatPath).filter(Boolean));
      const matched = parsed.filter((s) => filterSet.has(normalizeGitStatPath(s.path)));
      if (matched.length > 0) {
        selected = matched;
      }
    }

    for (const stat of selected) {
      if (stat.binary) continue;
      try {
        const showOut = execFileSync(
          "git",
          [
            "-c",
            "core.quotepath=false",
            "show",
            "--format=",
            "--unified=3",
            commitSha,
            "--",
            stat.path,
          ],
          {
            cwd: repoRoot,
            env: gitEnv,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }
        );
        const bounded = capUnifiedDiffLines(showOut, MAX_DIFF_LINES_CAP);
        if (bounded) {
          stat.diff = bounded;
        }
      } catch {
        // Non-fatal: numstat counts remain intact even if unified diff capture fails
      }
    }

    return selected;
  } catch {
    return [];
  }
}

/**
 * Safely reads up to 5 recent git commits from a worktree.
 * Never throws; returns [] if repoRoot is not a git repo or git fails.
 */
export function readRecentWorktreeCommits(
  repoRoot: string | undefined
): Array<{ sha: string; message?: string }> {
  if (!repoRoot) return [];
  try {
    if (!fs.existsSync(path.join(repoRoot, ".git"))) {
      return [];
    }
    const out = execFileSync("git", ["log", "-n", "5", "--format=%H%x1f%s"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(repoRoot)),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [sha, ...rest] = line.split("\x1f");
        return { sha: sha.trim(), message: rest.join(" ").trim() || undefined };
      })
      .filter((c) => Boolean(c.sha));
  } catch {
    return [];
  }
}

export interface BankWatchdogCheckResult {
  lapsed: boolean;
  elapsedMs: number;
  intervalMs: number;
  noBankCount: number;
  steeringMessage?: string;
}

/**
 * Tracks the bank-or-report bound for an in-progress milestone.
 * If `intervalMs` lapses without either a banked commit or a concrete blocker,
 * `check()` flags a visible "no-bank" lapse and produces a steering directive
 * instructing the builder to commit what exists before continuing.
 */
export class BankOrReportWatchdog {
  readonly milestoneId: string;
  readonly intervalMs: number;
  private lastBankOrBlockerAtMs: number;
  private noBankCount = 0;
  private bankedCommits: BankCommitRecord[] = [];
  private blockers: Array<{ timestamp: string; reason: string }> = [];
  private steeringDirectives: string[] = [];

  constructor(options: { milestoneId: string; intervalMs?: number; startMs?: number }) {
    this.milestoneId = options.milestoneId;
    this.intervalMs =
      typeof options.intervalMs === "number" && options.intervalMs > 0
        ? options.intervalMs
        : BUILDER_BANK_INTERVAL_MS;
    this.lastBankOrBlockerAtMs = options.startMs ?? Date.now();
  }

  recordBank(commit: BankCommitRecord, nowMs: number = Date.now()): void {
    this.lastBankOrBlockerAtMs = nowMs;
    this.noBankCount = 0;
    this.bankedCommits.push(commit);
  }

  recordBlocker(reason: string, nowMs: number = Date.now()): void {
    this.lastBankOrBlockerAtMs = nowMs;
    this.noBankCount = 0;
    this.blockers.push({ timestamp: new Date(nowMs).toISOString(), reason });
  }

  check(nowMs: number = Date.now(), uncommittedFiles: string[] = []): BankWatchdogCheckResult {
    const elapsedMs = Math.max(0, nowMs - this.lastBankOrBlockerAtMs);
    if (elapsedMs < this.intervalMs) {
      return {
        lapsed: false,
        elapsedMs,
        intervalMs: this.intervalMs,
        noBankCount: this.noBankCount,
      };
    }

    this.noBankCount += 1;
    this.lastBankOrBlockerAtMs = nowMs;

    const boundLabel =
      this.intervalMs >= 60_000
        ? `${Math.round(this.intervalMs / 60_000)}m`
        : `${Math.max(1, Math.round(this.intervalMs / 1000))}s`;
    const filesHint =
      uncommittedFiles.length > 0
        ? ` Uncommitted worktree files ready to bank: ${uncommittedFiles.slice(0, 8).join(", ")}.`
        : "";
    const steeringMessage =
      `[SUPERVISOR NO-BANK STEER #${this.noBankCount}] Milestone ${this.milestoneId} has gone ${boundLabel} ` +
      `without a banked commit or concrete blocker.${filesHint} ` +
      `Commit what currently exists in the worktree as a small per-file patch or journal a concrete blocker before continuing.`;

    this.steeringDirectives.push(steeringMessage);

    return {
      lapsed: true,
      elapsedMs,
      intervalMs: this.intervalMs,
      noBankCount: this.noBankCount,
      steeringMessage,
    };
  }

  getSteeringDirectives(): string[] {
    return [...this.steeringDirectives];
  }

  consumeSteeringDirectives(): string[] {
    return this.steeringDirectives.splice(0, this.steeringDirectives.length);
  }

  getBankedCommits(): BankCommitRecord[] {
    return [...this.bankedCommits];
  }

  getBlockers(): Array<{ timestamp: string; reason: string }> {
    return [...this.blockers];
  }

  getNoBankCount(): number {
    return this.noBankCount;
  }
}
