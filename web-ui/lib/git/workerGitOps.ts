import { execFile, execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { RunLedger, getSharedRunLedger } from "../ledger/runLedger";
import { linkGateToolchainIntoWorktree } from "../worktree";
import { resolveDeployedCommitSha } from "../deploy/selfDeployVerified";
import { readDeployRecord } from "../deploy/deployRecordStore";

const execFileAsync = promisify(execFile);

export interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type GitCommandRunner = (file: string, args: string[]) => Promise<GitCommandResult>;

export interface GitAuditLogEntry {
  timestamp: string;
  runId: string;
  command: string;
  exitCode: number;
  output: string;
}

export interface WorkerGitOpsOptions {
  runId: string;
  repoDir?: string;
  ledger?: RunLedger;
  commandRunner?: GitCommandRunner;
  pushConfigured?: boolean;
  bootstrapFromOriginDevelop?: boolean;
}

const PROTECTED_BRANCHES = new Set(["main", "master", "develop", "production"]);

export interface IsolatedWorktreeOptions {
  baseRepoDir: string;
  taskId: string;
  branchName: string;
  /** Optional explicit running build SHA override (otherwise resolved from env / build-info / deploy-record). */
  runningBuildSha?: string;
  /** Optional env override for build SHA resolution in tests. */
  env?: Record<string, string | undefined>;
}

export interface IsolatedWorktreeResult {
  worktreePath: string;
  branchName: string;
  baseSha?: string;
  reused: boolean;
}

export class StaleWorktreeBaseError extends Error {
  readonly baseSha: string;
  readonly runningBuildSha: string;

  constructor(baseSha: string, runningBuildSha: string, detail?: string) {
    super(
      `Worktree base blocked: freshest resolvable base commit ${baseSha.slice(0, 12)} is older than running build SHA ${runningBuildSha.slice(0, 12)}${detail ? ` (${detail})` : ""}. Update the workspace checkout/bundle before launching tasks.`
    );
    this.name = "StaleWorktreeBaseError";
    this.baseSha = baseSha;
    this.runningBuildSha = runningBuildSha;
  }
}

/**
 * Extracts a commit SHA from a deployed image reference/tag such as
 * `local-agentic-sandbox-web-ui:v-5a216a14-ml9x0q` or `v-d63c477`.
 */
export function extractCommitShaFromImageTag(imageRef?: string): string | null {
  if (typeof imageRef !== "string" || !imageRef.trim()) return null;
  const tagPart = imageRef.trim().split(":").pop() ?? "";
  const vPrefixed = /(?:^|[-_])v-([0-9a-f]{7,40})(?:[-_]|$)/i.exec(tagPart);
  if (vPrefixed) return vPrefixed[1].toLowerCase();
  const trailing = /(?:^|[-_])([0-9a-f]{7,40})$/i.exec(tagPart);
  return trailing ? trailing[1].toLowerCase() : null;
}

/**
 * Resolves the source commit SHA that the running process was built from.
 * Checks explicit override, existing `resolveDeployedCommitSha` (DEPLOYED_COMMIT_SHA /
 * BUILD_COMMIT_SHA / GIT_SHA / build-info.json), image tag env vars, and the persisted
 * deploy record (`<baseRepoDir>/.agent/deploy-record.json`).
 */
export function resolveRunningBuildSha(options?: {
  runningBuildSha?: string;
  env?: Record<string, string | undefined>;
  baseRepoDir?: string;
  buildInfoPath?: string;
}): string | null {
  const explicit = options?.runningBuildSha?.trim() || "";
  if (/^[0-9a-f]{7,40}$/i.test(explicit)) {
    return explicit.toLowerCase();
  }
  const env = options?.env ?? process.env;
  const fromDeployed = resolveDeployedCommitSha(env, options?.buildInfoPath);
  if (fromDeployed) {
    return fromDeployed;
  }
  const fromImageEnv =
    extractCommitShaFromImageTag(env.DEPLOYED_IMAGE) ||
    extractCommitShaFromImageTag(env.WEB_UI_IMAGE) ||
    extractCommitShaFromImageTag(env.IMAGE_TAG);
  if (fromImageEnv) {
    return fromImageEnv;
  }
  if (options?.baseRepoDir) {
    const recordPath = path.join(options.baseRepoDir, ".agent", "deploy-record.json");
    const record = readDeployRecord(recordPath);
    if (
      record?.targetImage &&
      record.status !== "failed" &&
      record.status !== "rolled_back_suspended"
    ) {
      const fromRecord = extractCommitShaFromImageTag(record.targetImage);
      if (fromRecord) {
        return fromRecord;
      }
    }
  }
  return null;
}

/**
 * Enforces the Deliverable 4 worktree base invariant: a task worktree's base commit
 * must not be older than the source commit the running code was built from.
 * Throws `StaleWorktreeBaseError` if `runningBuildSha` is known and is not an ancestor
 * of (or equal to) `baseSha` in `repoDir`.
 */
export function assertWorktreeBaseNotOlderThanBuild(
  repoDir: string,
  baseSha: string | undefined,
  runningBuildSha: string | null
): void {
  if (!runningBuildSha) return;
  const normBuild = runningBuildSha.trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(normBuild)) return;

  const normBase = (baseSha || "").trim().toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(normBase)) {
    throw new StaleWorktreeBaseError(
      baseSha || "unknown",
      normBuild,
      "could not resolve worktree base commit SHA"
    );
  }

  const minLen = Math.min(normBase.length, normBuild.length);
  if (minLen >= 7 && normBase.slice(0, minLen) === normBuild.slice(0, minLen)) {
    return;
  }

  try {
    execFileSync("git", ["merge-base", "--is-ancestor", normBuild, normBase], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err: unknown) {
    const e = err as { status?: number };
    const detail =
      e?.status === 1
        ? "running build commit is not an ancestor of base commit"
        : "running build commit is absent from workspace git history";
    throw new StaleWorktreeBaseError(normBase, normBuild, detail);
  }
}

/**
 * Provisions an isolated per-job git worktree.
 *
 * Fresh-pull discipline (matching WorkerGitOps.createAndSwitchBranch):
 * - When an `origin` remote is configured, fetches `origin` `develop` first and
 *   branches from the freshly fetched `origin/develop` ref. If the fetch fails
 *   (e.g. offline, unreachable remote, missing ref), fails loudly rather than
 *   silently branching from a stale local ref.
 * - When no `origin` remote is configured (e.g. isolated local-only repos in
 *   tests), falls back to local `develop` or `HEAD`.
 * - Enforces that the resolved base commit is not older than the running build
 *   SHA (throws `StaleWorktreeBaseError` before creating the worktree if stale).
 * - Idempotent when resuming an existing task worktree (`reused: true`).
 */
export function ensureIsolatedWorktree(options: IsolatedWorktreeOptions): IsolatedWorktreeResult {
  const { baseRepoDir, taskId, branchName } = options;
  const runningBuildSha = resolveRunningBuildSha({
    runningBuildSha: options.runningBuildSha,
    env: options.env,
    baseRepoDir,
  });
  const safeId = taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const worktreesRoot = path.join(baseRepoDir, ".worktrees");
  const worktreePath = path.join(worktreesRoot, safeId);

  if (fs.existsSync(path.join(worktreePath, ".git"))) {
    let baseSha: string | undefined;
    try {
      baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: worktreePath,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch {}
    assertWorktreeBaseNotOlderThanBuild(worktreePath, baseSha, runningBuildSha);
    linkGateToolchainIntoWorktree(worktreePath, { baseRepoDir });
    return { worktreePath, branchName, baseSha, reused: true };
  }

  fs.mkdirSync(worktreesRoot, { recursive: true });
  try {
    execFileSync("git", ["worktree", "prune"], {
      cwd: baseRepoDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {}

  let localRef = "HEAD";
  let baseSha: string | undefined;

  let originUrl = "";
  try {
    originUrl = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: baseRepoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    originUrl = "";
  }

  if (originUrl) {
    try {
      execFileSync("git", ["fetch", "origin", "+refs/heads/develop:refs/remotes/origin/develop"], {
        cwd: baseRepoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      });
    } catch (err: unknown) {
      const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
      const detail = String(e?.stderr || e?.stdout || e?.message || err).trim();
      throw new Error(
        `Bootstrap failed: git fetch origin develop failed (refusing to branch worktree from stale ref): ${detail}`
      );
    }

    try {
      const sha = execFileSync("git", ["rev-parse", "--verify", "origin/develop"], {
        cwd: baseRepoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      if (!sha) {
        throw new Error("empty SHA returned for origin/develop");
      }
      localRef = "origin/develop";
      baseSha = sha;
    } catch (err: unknown) {
      const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
      const detail = String(e?.stderr || e?.stdout || e?.message || err).trim();
      throw new Error(`Bootstrap failed: cannot resolve origin/develop after fetch: ${detail}`);
    }
  } else {
    for (const candidate of ["develop", "HEAD"]) {
      try {
        const sha = execFileSync("git", ["rev-parse", "--verify", candidate], {
          cwd: baseRepoDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
        if (sha) {
          localRef = candidate;
          baseSha = sha;
          break;
        }
      } catch {}
    }
  }

  assertWorktreeBaseNotOlderThanBuild(baseRepoDir, baseSha, runningBuildSha);

  execFileSync("git", ["worktree", "add", "-B", branchName, worktreePath, localRef], {
    cwd: baseRepoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  linkGateToolchainIntoWorktree(worktreePath, { baseRepoDir });

  return { worktreePath, branchName, baseSha, reused: false };
}

export class WorkerGitOps {
  private runId: string;
  private repoDir: string;
  private ledger?: RunLedger;
  private commandRunner: GitCommandRunner;
  private auditLogs: GitAuditLogEntry[] = [];
  private currentBranch = "";
  private hasCustomCommandRunner: boolean;
  private hasExplicitRepoDir: boolean;
  private pushConfiguredExplicit?: boolean;
  private bootstrapFromOriginDevelop: boolean;

  constructor(options: WorkerGitOpsOptions) {
    this.runId = options.runId;
    this.hasExplicitRepoDir = Boolean(options.repoDir);
    this.repoDir = options.repoDir || process.cwd();
    this.ledger = options.ledger;
    this.hasCustomCommandRunner = Boolean(options.commandRunner);
    this.pushConfiguredExplicit = options.pushConfigured;
    this.bootstrapFromOriginDevelop = Boolean(options.bootstrapFromOriginDevelop);
    this.commandRunner =
      options.commandRunner ??
      (async (file: string, args: string[]) => {
        try {
          const { stdout, stderr } = await execFileAsync(file, args, {
            cwd: this.repoDir,
            env: {
              ...process.env,
              GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(this.repoDir)),
            },
            timeout: 120000,
          });
          return { exitCode: 0, stdout: stdout || "", stderr: stderr || "" };
        } catch (err: unknown) {
          const e = err as { code?: unknown; stdout?: string; stderr?: string; message?: string };
          return {
            exitCode: typeof e?.code === "number" ? e.code : 1,
            stdout: e?.stdout || "",
            stderr: e?.stderr || e?.message || String(err),
          };
        }
      });
  }

  private assertSafeGitMutationTarget(): void {
    if (this.hasCustomCommandRunner) return;
    const isTestEnv = Boolean(
      process.env.NODE_TEST_CONTEXT ||
      process.env.FAST_GRAPH_TEST === "1" ||
      process.env.FORCE_MOCK === "1"
    );
    if (isTestEnv && !this.hasExplicitRepoDir) {
      throw new Error(
        "WorkerGitOps: refusing to mutate git repository in test context without an explicit repoDir."
      );
    }
    if (!fs.existsSync(path.join(this.repoDir, ".git"))) {
      throw new Error(
        `WorkerGitOps: refusing to mutate non-repository directory '${this.repoDir}' (missing .git).`
      );
    }
  }

  private assertSafeBranchName(branchName: string): void {
    const normalized = branchName.trim().replace(/^refs\/heads\//, "");
    if (!normalized) {
      throw new Error("Branch name cannot be empty");
    }
    if (PROTECTED_BRANCHES.has(normalized.toLowerCase())) {
      throw new Error(`Cannot push directly to protected branch: ${normalized}`);
    }
    if (!/^(feat|feature|fix|chore|docs|refactor|test)\/[a-zA-Z0-9._-]+$/i.test(normalized)) {
      throw new Error(
        `Invalid worker branch name '${normalized}'. Must follow feat/<slug>, feature/<slug> or fix/<slug> convention.`
      );
    }
  }

  private recordAudit(command: string, res: GitCommandResult): void {
    const entry: GitAuditLogEntry = {
      timestamp: new Date().toISOString(),
      runId: this.runId,
      command,
      exitCode: res.exitCode,
      output: `${res.stdout}\n${res.stderr}`.trim(),
    };
    this.auditLogs.push(entry);
  }

  public getAuditLogs(): GitAuditLogEntry[] {
    return [...this.auditLogs];
  }

  public async createAndSwitchBranch(branchName: string): Promise<{
    branchName: string;
    baseSha?: string;
    eventMarkdown: string;
  }> {
    this.assertSafeBranchName(branchName);
    this.assertSafeGitMutationTarget();
    let baseSha: string | undefined;

    // Workspace bootstrap safety check: ensure working tree is clean (no modified/staged tracked files)
    const statusRes = await this.commandRunner("git", ["status", "--porcelain", "-uno"]);
    this.recordAudit("git status --porcelain -uno", statusRes);
    const porcelainOut = statusRes.stdout.trim();
    if (statusRes.exitCode === 0 && porcelainOut.length > 0 && porcelainOut !== "ok") {
      throw new Error(`Bootstrap failed: dirty working tree in workspace:\n${porcelainOut}`);
    }

    if (!this.hasCustomCommandRunner || this.bootstrapFromOriginDevelop) {
      // Fresh-pull discipline: if origin remote exists, fetch origin/develop and branch from origin/develop
      const remoteRes = await this.commandRunner("git", ["remote", "get-url", "origin"]);
      this.recordAudit("git remote get-url origin", remoteRes);
      if (remoteRes.exitCode === 0 && remoteRes.stdout.trim()) {
        const fetchRes = await this.commandRunner("git", ["fetch", "origin", "develop"]);
        this.recordAudit("git fetch origin develop", fetchRes);
        if (fetchRes.exitCode !== 0) {
          throw new Error(
            `Bootstrap failed: git fetch origin develop failed: ${fetchRes.stderr || fetchRes.stdout}`
          );
        }
        const verifyOriginDev = await this.commandRunner("git", ["rev-parse", "origin/develop"]);
        this.recordAudit("git rev-parse origin/develop", verifyOriginDev);
        if (verifyOriginDev.exitCode !== 0 || !verifyOriginDev.stdout.trim()) {
          throw new Error(
            `Bootstrap failed: cannot resolve origin/develop: ${verifyOriginDev.stderr || verifyOriginDev.stdout}`
          );
        }
        baseSha = verifyOriginDev.stdout.trim();
        const checkoutOriginArgs = ["checkout", "-B", branchName, "origin/develop"];
        const coRes = await this.commandRunner("git", checkoutOriginArgs);
        this.recordAudit(["git", ...checkoutOriginArgs].join(" "), coRes);
        if (coRes.exitCode !== 0) {
          throw new Error(
            `Bootstrap failed: git checkout -B ${branchName} origin/develop failed: ${coRes.stderr || coRes.stdout}`
          );
        }
        this.currentBranch = branchName;
        return {
          branchName,
          baseSha,
          eventMarkdown: `Created and switched to branch \`${branchName}\` from \`origin/develop\` (\`${baseSha.slice(0, 7)}\`)`,
        };
      }
    }

    const args = ["checkout", "-B", branchName];
    const res = await this.commandRunner("git", args);
    this.recordAudit(["git", ...args].join(" "), res);

    if (res.exitCode !== 0) {
      throw new Error(
        `Bootstrap failed: checkout -B ${branchName} failed: ${res.stderr || res.stdout}`
      );
    }

    this.currentBranch = branchName;
    return {
      branchName,
      eventMarkdown: `Created and switched to branch \`${branchName}\``,
    };
  }

  public async isPushConfigured(): Promise<{ configured: boolean; reason?: string }> {
    if (this.pushConfiguredExplicit !== undefined) {
      return {
        configured: this.pushConfiguredExplicit,
        reason: this.pushConfiguredExplicit
          ? undefined
          : "Push explicitly disabled in configuration",
      };
    }
    try {
      const remoteRes = await this.commandRunner("git", ["remote", "get-url", "origin"]);
      if (remoteRes.exitCode !== 0 || !remoteRes.stdout.trim()) {
        return { configured: false, reason: "No origin remote configured" };
      }
      const remoteUrl = remoteRes.stdout.trim();
      if (
        remoteUrl.endsWith(".bundle") ||
        remoteUrl.startsWith("/") ||
        remoteUrl.startsWith("file://")
      ) {
        return {
          configured: false,
          reason: "origin remote is a local bundle archive (push not configured)",
        };
      }
      const hasAuth = Boolean(
        process.env.GITHUB_TOKEN ||
        process.env.GH_TOKEN ||
        process.env.GIT_CREDENTIALS ||
        process.env.ALLOW_GIT_PUSH === "1"
      );
      if (!hasAuth) {
        return {
          configured: false,
          reason: "Git push credentials (GITHUB_TOKEN / GH_TOKEN) not configured in environment",
        };
      }
      return { configured: true };
    } catch {
      return { configured: false, reason: "Unable to check git remote origin" };
    }
  }

  public async runGateTest(): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    passed: boolean;
  }> {
    const res = await this.commandRunner("npm", ["run", "test:gate"]);
    this.recordAudit("npm run test:gate", res);
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      passed: res.exitCode === 0,
    };
  }

  public async stageAndCommit(
    files: string[],
    commitMessage: string
  ): Promise<{
    commitSha: string;
    shortSha: string;
    eventMarkdown: string;
  }> {
    if (!commitMessage || !commitMessage.trim()) {
      throw new Error("Commit message is required");
    }
    this.assertSafeGitMutationTarget();

    if (this.currentBranch && PROTECTED_BRANCHES.has(this.currentBranch.toLowerCase())) {
      throw new Error(
        `WorkerGitOps cannot commit directly to protected branch: ${this.currentBranch}`
      );
    }

    const currentBranchRes = await this.commandRunner("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
    const activeBranch = currentBranchRes.stdout.trim().toLowerCase();
    if (activeBranch && PROTECTED_BRANCHES.has(activeBranch)) {
      throw new Error(`WorkerGitOps cannot commit directly to protected branch: ${activeBranch}`);
    }

    const addArgs = files.length > 0 ? ["add", ...files] : ["add", "-A"];
    const addRes = await this.commandRunner("git", addArgs);
    this.recordAudit(["git", ...addArgs].join(" "), addRes);
    if (addRes.exitCode !== 0) {
      throw new Error(`git add failed: ${addRes.stderr || addRes.stdout}`);
    }

    const commitArgs = ["commit", "-m", commitMessage];
    const commitRes = await this.commandRunner("git", commitArgs);
    this.recordAudit(["git", ...commitArgs].join(" "), commitRes);
    const combinedCommitOut = `${commitRes.stdout}\n${commitRes.stderr}`;
    if (
      commitRes.exitCode !== 0 &&
      !/nothing to commit|working tree clean/i.test(combinedCommitOut)
    ) {
      throw new Error(`git commit failed: ${commitRes.stderr || commitRes.stdout}`);
    }

    const shaArgs = ["rev-parse", "HEAD"];
    const shaRes = await this.commandRunner("git", shaArgs);
    this.recordAudit(["git", ...shaArgs].join(" "), shaRes);
    const commitSha = shaRes.stdout.trim() || "HEAD";
    const shortSha = commitSha.slice(0, 7);

    // Record commit SHA in RunLedger
    try {
      const ledgerToUse = this.ledger || getSharedRunLedger();
      const existing = ledgerToUse.getRun(this.runId);
      if (existing) {
        const nextShas = Array.from(new Set([...existing.gitShas, commitSha]));
        ledgerToUse.updateRunProgress(this.runId, { gitShas: nextShas });
      }
    } catch {
      // Non-fatal if runId is not registered in ledger
    }

    return {
      commitSha,
      shortSha,
      eventMarkdown: `Committed \`${shortSha}\` — ${commitMessage}`,
    };
  }

  public async pushBranch(
    branchName?: string,
    options?: { force?: boolean }
  ): Promise<{
    branchName: string;
    success: boolean;
    eventMarkdown: string;
  }> {
    if (options?.force) {
      throw new Error("Force-pushing is strictly prohibited by sandbox safety rails.");
    }

    const targetBranch = (branchName || this.currentBranch).trim();
    this.assertSafeBranchName(targetBranch);

    const pushArgs = ["push", "-u", "origin", targetBranch];
    const res = await this.commandRunner("git", pushArgs);
    this.recordAudit(["git", ...pushArgs].join(" "), res);

    if (res.exitCode !== 0) {
      throw new Error(`git push failed for ${targetBranch}: ${res.stderr || res.stdout}`);
    }

    return {
      branchName: targetBranch,
      success: true,
      eventMarkdown: `Pushed branch \`${targetBranch}\` to origin`,
    };
  }

  public async openPullRequest(input: {
    baseBranch?: string;
    headBranch?: string;
    title: string;
    body: string;
  }): Promise<{
    prNumber: number;
    prUrl: string;
    eventMarkdown: string;
  }> {
    const base = input.baseBranch || "develop";
    if (base.toLowerCase() === "main" || base.toLowerCase() === "master") {
      throw new Error("Worker PRs must target 'develop', never 'main' directly.");
    }

    const head = input.headBranch || this.currentBranch;
    this.assertSafeBranchName(head);

    const prArgs = [
      "pr",
      "create",
      "--base",
      base,
      "--head",
      head,
      "--title",
      input.title,
      "--body",
      input.body,
    ];
    const res = await this.commandRunner("gh", prArgs);
    this.recordAudit(["gh", ...prArgs].join(" "), res);

    if (res.exitCode !== 0) {
      throw new Error(`Failed to open PR: ${res.stderr || res.stdout}`);
    }

    const prUrl = res.stdout.trim().split(/\s+/).pop() || "";
    const match = prUrl.match(/\/pull\/(\d+)/);
    const prNumber = match ? parseInt(match[1], 10) : 1;

    return {
      prNumber,
      prUrl,
      eventMarkdown: `Opened [PR #${prNumber}](${prUrl}): ${input.title}`,
    };
  }

  public async deleteBranch(_branchName: string): Promise<never> {
    throw new Error("Branch deletion is strictly prohibited by sandbox safety rails.");
  }
}
