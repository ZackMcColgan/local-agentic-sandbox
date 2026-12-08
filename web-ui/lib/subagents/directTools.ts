import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * Direct-loop toolbelt (TASK_EXECUTOR_MODE=direct).
 * Core tools operate pinned to the loop's worktree root; verification tools
 * always run in the correct directory with the repo's canonical commands.
 */

export interface DirectToolContext {
  /** Absolute path of the loop worktree root — every tool executes here. */
  cwd: string;
}

export interface GatewayLikeContext extends DirectToolContext {
  /** Alias accepted by gateway write helpers (same worktree root). */
  workspaceRoot: string;
}

export interface DirectToolResult {
  ok: boolean;
  output: string;
  exitCode?: number;
  hint?: string;
}

/** Canonical verification commands used by the pinned tools. */
export const CANONICAL_COMMANDS = {
  typecheck: "npx tsc --noEmit",
  tests: "npx tsx --test",
  format: "npx prettier --check",
} as const;

const VERIFICATION_INVOCATION_RE = /\b(tsc|vitest|tsx\s+--test|next)\b/;

/** Normalize a command for strike-key comparison (whitespace collapsed). */
export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

/** Extract the first non-empty line of stderr for strike-key purposes. */
export function firstStderrLine(stderr: string): string {
  return (
    stderr
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) || ""
  );
}

/** 3-strike guard: same normalized (command, exit code, first stderr line) failing 3 times. */
export class ThreeStrikeGuard {
  private strikes = new Map<string, number>();

  /** Record a failed command; returns 3 when this is the third identical strike. */
  recordFailure(command: string, exitCode: number, stderr: string): number {
    const key = `${normalizeCommand(command)}::${exitCode}::${firstStderrLine(stderr)}`;
    const count = (this.strikes.get(key) || 0) + 1;
    this.strikes.set(key, count);
    return count;
  }

  /** Hard nudge injected when the 3-strike threshold trips. */
  static nudgeFor(command: string): string {
    return (
      `STRIKE GUARD: command "${normalizeCommand(command)}" has failed 3 times with an identical ` +
      `signature. Stop repeating it. Change approach: fix the root cause, use the pinned ` +
      `verification tool (run_typecheck/run_tests/run_format), or edit different code before retrying.`
    );
  }

  reset(): void {
    this.strikes.clear();
  }
}

/** True when the command shell-invokes tsc/vitest/next directly (instead of a pinned tool). */
export function isVerificationCommand(command: string): boolean {
  return VERIFICATION_INVOCATION_RE.test(command);
}

/** One-line hint for generic verification invocations in a directory without project files. */
export function wrongDirectoryHint(command: string, cwd: string): string {
  if (/\btsc\b/.test(command)) {
    return `Hint: tsc invoked in ${cwd} without project files — use run_typecheck (runs "npx tsc --noEmit" in the project root).`;
  }
  if (/vitest|tsx --test/.test(command)) {
    return `Hint: test runner invoked in ${cwd} without project files — use run_tests (runs "npx tsx --test" in the project root).`;
  }
  return `Hint: build/dev invocation in ${cwd} without project files — use the pinned verification tools in the project root worktree.`;
}

function runInCwd(ctx: DirectToolContext, command: string, args: string[]): DirectToolResult {
  const res = spawnSync(command, args, {
    cwd: ctx.cwd,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
    shell: process.platform === "win32",
  });
  const output = `${res.stdout || ""}${res.stderr || ""}`.trimEnd();
  return { ok: res.status === 0, output, exitCode: res.status ?? 1 };
}

function resolveInsideRoot(ctx: DirectToolContext, userPath: string): string {
  const normalized = path.normalize(userPath).replace(/^(\/|\\)/, "");
  const resolved = path.resolve(ctx.cwd, normalized);
  const rel = path.relative(path.resolve(ctx.cwd), resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path traversal outside worktree root is forbidden: ${userPath}`);
  }
  return resolved;
}

export function directReadFile(
  ctx: DirectToolContext,
  filePath: string,
  start?: number,
  end?: number
): DirectToolResult {
  const resolved = resolveInsideRoot(ctx, filePath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, output: `File not found: ${filePath}` };
  }
  const lines = fs.readFileSync(resolved, "utf8").split(/\r?\n/);
  const from = Math.max(1, start ?? 1);
  const to = Math.min(lines.length, end ?? lines.length);
  const numbered = lines
    .slice(from - 1, to)
    .map((l, i) => `${from + i}: ${l}`)
    .join("\n");
  return { ok: true, output: numbered };
}

export function directSearch(ctx: DirectToolContext, query: string): DirectToolResult {
  const res = spawnSync("git", ["grep", "-n", "--fixed-strings", query], {
    cwd: ctx.cwd,
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    shell: process.platform === "win32",
  });
  if (res.status !== 0 && res.status !== 1) {
    return { ok: false, output: (res.stderr || "").trim(), exitCode: res.status ?? 1 };
  }
  return { ok: true, output: (res.stdout || "").trim() || "No matches." };
}

export function directRunCommand(
  ctx: DirectToolContext,
  command: string,
  guard?: ThreeStrikeGuard
): DirectToolResult {
  // Wrong-directory guard: generic verification invocations only work in the project root.
  if (isVerificationCommand(command)) {
    const hasProjectMarker =
      fs.existsSync(path.join(ctx.cwd, "package.json")) &&
      (fs.existsSync(path.join(ctx.cwd, "tsconfig.json")) ||
        fs.existsSync(path.join(ctx.cwd, "web-ui")));
    if (!hasProjectMarker) {
      return {
        ok: false,
        output: `Command refused in ${ctx.cwd} (no project files here).`,
        exitCode: 127,
      };
    }
  }
  const res = spawnSync(command, {
    cwd: ctx.cwd,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
    shell: process.platform === "win32",
  });
  const output = `${res.stdout || ""}${res.stderr || ""}`.trimEnd();
  const exitCode = res.status ?? 1;
  const result: DirectToolResult = { ok: exitCode === 0, output, exitCode };
  if (exitCode !== 0 && guard) {
    const strikes = guard.recordFailure(command, exitCode, res.stderr || "");
    if (strikes >= 3) {
      result.hint = ThreeStrikeGuard.nudgeFor(command);
      result.output = `${output}\n${ThreeStrikeGuard.nudgeFor(command)}`;
    }
  }
  return result;
}

/** Pinned verification tools: always execute in the project directory with canonical commands. */
export function directRunTypecheck(ctx: DirectToolContext): DirectToolResult {
  return runInCwd(ctx, "npx", ["tsc", "--noEmit"]);
}

export function directRunTests(ctx: DirectToolContext, target?: string): DirectToolResult {
  const args = target ? ["--test", target] : ["--test"];
  return runInCwd(ctx, "npx", ["tsx", ...args]);
}

export function directRunFormat(ctx: DirectToolContext, files: string[] = ["."]): DirectToolResult {
  return runInCwd(ctx, "npx", ["prettier", "--check", ...files]);
}
