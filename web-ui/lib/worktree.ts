import { execFileSync } from "child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "fs";
import { isAbsolute, join, resolve } from "path";

export const DEFAULT_GATE_TOOLCHAIN_PATH = "/opt/gate-toolchain/node_modules";

export interface LinkGateToolchainOptions {
  /** Base repository checkout root; if it has a real node_modules, real node_modules wins. */
  baseRepoDir?: string;
  /** Environment override for testing (defaults to process.env). */
  env?: Record<string, string | undefined>;
  /** Gate toolchain node_modules directory override for testing. */
  toolchainPath?: string;
}

export interface LinkGateToolchainResult {
  linked: boolean;
  reason:
    | "linked"
    | "already-linked"
    | "not-deployed"
    | "toolchain-missing"
    | "web-ui-missing"
    | "real-node-modules-present";
  webUiLinkPath?: string;
  rootLinkPath?: string;
}

function isRealDirectory(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function pathEntryExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function unlinkIfSymlink(p: string): void {
  try {
    if (lstatSync(p).isSymbolicLink()) unlinkSync(p);
  } catch {}
}

function ensureNodeModulesGitExcluded(worktreePath: string): void {
  try {
    execFileSync("git", ["check-ignore", "-q", "web-ui/node_modules"], {
      cwd: worktreePath,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
    });
    execFileSync("git", ["check-ignore", "-q", "node_modules"], {
      cwd: worktreePath,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
    });
    return;
  } catch {
    // Fallback for older branches or synthetic repos whose .gitignore has node_modules/ (dir-only)
  }
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: GIT_TIMEOUT_MS,
    }).trim();
    if (!commonDir) return;
    const resolvedCommon = isAbsolute(commonDir) ? commonDir : resolve(worktreePath, commonDir);
    const infoDir = join(resolvedCommon, "info");
    const excludePath = join(infoDir, "exclude");
    mkdirSync(infoDir, { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    if (!lines.has("node_modules")) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      appendFileSync(excludePath, `${prefix}node_modules\n`, "utf8");
    }
  } catch {
    // Best-effort defense-in-depth; root .gitignore ignores node_modules
  }
}

/**
 * In the deployed environment (NODE_ENV === "production", the existing deployed-vs-dev
 * discriminator), symlinks `<worktree>/web-ui/node_modules` (and `<worktree>/node_modules`
 * for cross-workspace imports during `tsc --noEmit`) to the image's pruned gate toolchain
 * at `/opt/gate-toolchain/node_modules`.
 *
 * A real `node_modules` directory on a dev machine (in the worktree or base checkout)
 * always wins; local/dev behavior is unchanged.
 */
export function linkGateToolchainIntoWorktree(
  worktreePath: string,
  options: LinkGateToolchainOptions = {}
): LinkGateToolchainResult {
  const env = options.env ?? process.env;
  if (env.NODE_ENV !== "production") {
    return { linked: false, reason: "not-deployed" };
  }

  const toolchainPath = options.toolchainPath ?? DEFAULT_GATE_TOOLCHAIN_PATH;
  if (!existsSync(toolchainPath)) {
    return { linked: false, reason: "toolchain-missing" };
  }

  const webUiDir = join(worktreePath, "web-ui");
  if (!isRealDirectory(webUiDir)) {
    return { linked: false, reason: "web-ui-missing" };
  }

  const webUiLinkPath = join(webUiDir, "node_modules");
  const rootLinkPath = join(worktreePath, "node_modules");

  // Real node_modules on a dev machine always wins over the toolchain path.
  if (
    isRealDirectory(webUiLinkPath) ||
    isRealDirectory(rootLinkPath) ||
    (options.baseRepoDir &&
      (isRealDirectory(join(options.baseRepoDir, "web-ui", "node_modules")) ||
        isRealDirectory(join(options.baseRepoDir, "node_modules"))))
  ) {
    return { linked: false, reason: "real-node-modules-present" };
  }

  const symlinkType: "dir" | "junction" = process.platform === "win32" ? "junction" : "dir";
  const alreadyLinked = pathEntryExists(webUiLinkPath);

  if (!alreadyLinked) {
    symlinkSync(toolchainPath, webUiLinkPath, symlinkType);
  }
  if (!pathEntryExists(rootLinkPath)) {
    symlinkSync(toolchainPath, rootLinkPath, symlinkType);
  }

  ensureNodeModulesGitExcluded(worktreePath);

  return {
    linked: true,
    reason: alreadyLinked ? "already-linked" : "linked",
    webUiLinkPath,
    rootLinkPath,
  };
}

export interface WorktreeHandle {
  jobId: string;
  path: string;
  branch: string;
}
// A git spawn must never wait forever: under parallel test churn, `worktree
// add` can queue behind index/worktree locks indefinitely (CI run 43737566475
// went silent 24 min on exactly this). Bound every spawn to 30s and retry a
// bounded number of times after clearing a stale lock; worst case we throw
// instead of hanging, so the queue drain always settles.
const GIT_TIMEOUT_MS = 30_000;
const GIT_LOCK_RETRIES = 3;
function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function errorText(err: unknown): string {
  const e = err as { message?: unknown; stderr?: unknown; stdout?: unknown } | null | undefined;
  return [e?.message, e?.stderr, e?.stdout].filter(Boolean).map(String).join("\n");
}
const LOCK_OR_RACE_RE =
  /\.lock\b|unable to create|could not lock|cannot lock ref|already exists|is not a working tree/i;

function clearStaleLock(repoRoot: string): void {
  try {
    const lock = join(repoRoot, ".git", "index.lock");
    if (existsSync(lock)) rmSync(lock);
  } catch {}
  try {
    execFileSync("git", ["worktree", "prune"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {}
}
function git(args: string[], cwd: string): string {
  let attempt = 0;
  for (;;) {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch (err: unknown) {
      const text = errorText(err);
      const code = (err as { code?: string } | null)?.code;
      const timedOut = code === "ETIMEDOUT" || /timed out/i.test(text);
      const lockOrRace = LOCK_OR_RACE_RE.test(text);
      if ((!timedOut && !lockOrRace) || attempt >= GIT_LOCK_RETRIES) throw err;
      attempt += 1;
      if (timedOut) clearStaleLock(cwd);
      sleep(150 * attempt + (process.pid % 97));
    }
  }
}
export function createJobWorktree(repoRoot: string, jobId: string): WorktreeHandle {
  const branch = `job/${jobId}`;
  const path = `${repoRoot}/.worktrees/${jobId}`;
  // Job branches are ephemeral per-turn scratch: force-remove any leftover
  // worktree (dir + registration) BEFORE deleting the branch, then prune
  // stale registrations, retrying across concurrent git lock races.
  for (let attempt = 0; ; attempt++) {
    if (existsSync(path)) {
      unlinkIfSymlink(join(path, "web-ui", "node_modules"));
      unlinkIfSymlink(join(path, "node_modules"));
      try {
        git(["worktree", "remove", "--force", path], repoRoot);
      } catch {}
    }
    try {
      git(["branch", "-D", branch], repoRoot);
    } catch {}
    try {
      git(["worktree", "prune"], repoRoot);
    } catch {}
    try {
      git(["worktree", "add", "-b", branch, path, "HEAD"], repoRoot);
      linkGateToolchainIntoWorktree(path, { baseRepoDir: repoRoot });
      return { jobId, path, branch };
    } catch (err: unknown) {
      const text = errorText(err);
      const code = (err as { code?: string } | null)?.code;
      const retryable =
        code === "ETIMEDOUT" || /timed out/i.test(text) || LOCK_OR_RACE_RE.test(text);
      if (!retryable || attempt >= GIT_LOCK_RETRIES) throw err;
      sleep(150 * (attempt + 1) + (process.pid % 97));
    }
  }
}
export function removeJobWorktree(repoRoot: string, handle: WorktreeHandle): void {
  unlinkIfSymlink(join(handle.path, "web-ui", "node_modules"));
  unlinkIfSymlink(join(handle.path, "node_modules"));
  try {
    git(["worktree", "remove", "--force", handle.path], repoRoot);
  } catch {
    try {
      if (existsSync(handle.path)) rmSync(handle.path, { recursive: true, force: true });
    } catch {}
    try {
      git(["worktree", "prune"], repoRoot);
    } catch {}
  }
  try {
    git(["branch", "-D", handle.branch], repoRoot);
  } catch {}
}
