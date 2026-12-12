import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";

describe("Sprint 12 Phase 8 — Worker Git Operations (workerGitOps.test.ts)", () => {
  it("Worker creates a branch, commits, pushes, and opens PR with valid events and ledger logging", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gitops-test-"));
    const dbPath = path.join(tmpDir, "runs.db");

    try {
      const { WorkerGitOps } = await import("../lib/git/workerGitOps.js");
      const { RunLedger } = await import("../lib/ledger/runLedger.js");

      const ledger = new RunLedger(dbPath);
      ledger.recordRunStart({
        runId: "run-git-1",
        threadId: "thread-git-1",
        prompt: "Add weather endpoint",
        status: "running",
        startedAt: new Date().toISOString(),
        model: "swift-27b-mtp",
        gitShas: [],
        milestoneSummary: [],
        deploymentRef: "none",
      });

      const executedCommands: string[] = [];
      const gitOps = new WorkerGitOps({
        runId: "run-git-1",
        ledger,
        commandRunner: async (file: string, args: string[]) => {
          const cmd = [file, ...args].join(" ");
          executedCommands.push(cmd);
          if (cmd.includes("rev-parse HEAD")) {
            return { exitCode: 0, stdout: "abc1234567890\n", stderr: "" };
          }
          if (cmd.includes("gh pr create") || cmd.includes("pr create")) {
            return {
              exitCode: 0,
              stdout: "https://github.com/ZackMcColgan/local-agentic-sandbox/pull/99\n",
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        },
      });

      const branchRes = await gitOps.createAndSwitchBranch("feature/weather-endpoint");
      assert.equal(branchRes.branchName, "feature/weather-endpoint");
      assert.equal(
        branchRes.eventMarkdown,
        "Created and switched to branch `feature/weather-endpoint`"
      );

      const commitRes = await gitOps.stageAndCommit(
        ["web-ui/api/weather.ts"],
        "feat(api): add weather forecast endpoint"
      );
      assert.equal(commitRes.commitSha, "abc1234567890");
      assert.ok(commitRes.eventMarkdown.includes("Committed `abc1234`"));

      const pushRes = await gitOps.pushBranch("feature/weather-endpoint");
      assert.equal(pushRes.success, true);
      assert.ok(
        pushRes.eventMarkdown.includes("Pushed branch `feature/weather-endpoint` to origin")
      );

      const prRes = await gitOps.openPullRequest({
        baseBranch: "develop",
        title: "feat(api): add weather forecast endpoint",
        body: "Automated PR from worker run-git-1",
      });
      assert.equal(prRes.prNumber, 99);
      assert.equal(prRes.prUrl, "https://github.com/ZackMcColgan/local-agentic-sandbox/pull/99");
      assert.ok(
        prRes.eventMarkdown.includes(
          "[PR #99](https://github.com/ZackMcColgan/local-agentic-sandbox/pull/99)"
        )
      );

      // Verify that all git operations updated the run ledger gitShas and history
      const updatedRun = ledger.getRun("run-git-1");
      assert.ok(updatedRun);
      assert.ok(updatedRun.gitShas.includes("abc1234567890"), "Ledger must record commitSha");

      ledger.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Direct push to main or develop is strictly blocked with a descriptive error", async () => {
    const { WorkerGitOps } = await import("../lib/git/workerGitOps.js");
    const gitOps = new WorkerGitOps({ runId: "run-git-block-1" });

    await assert.rejects(
      async () => {
        await gitOps.pushBranch("main");
      },
      /Cannot push directly to protected branch: main/i,
      "Pushing to main must be strictly blocked"
    );

    await assert.rejects(
      async () => {
        await gitOps.pushBranch("develop");
      },
      /Cannot push directly to protected branch: develop/i,
      "Pushing to develop must be strictly blocked"
    );
  });

  it("Force-push is strictly blocked with a descriptive error", async () => {
    const { WorkerGitOps } = await import("../lib/git/workerGitOps.js");
    const gitOps = new WorkerGitOps({ runId: "run-git-block-2" });

    await assert.rejects(
      async () => {
        await gitOps.pushBranch("feature/my-feat", { force: true });
      },
      /Force-pushing is strictly prohibited/i,
      "Force-push must be blocked"
    );
  });

  it("Deleting branches is strictly prohibited", async () => {
    const { WorkerGitOps } = await import("../lib/git/workerGitOps.js");
    const gitOps = new WorkerGitOps({ runId: "run-git-block-3" });

    await assert.rejects(
      async () => {
        await gitOps.deleteBranch("feature/old-feat");
      },
      /Branch deletion is strictly prohibited/i,
      "Branch deletion must be blocked"
    );
  });

  it("Fix 5.1: stageAndCommit and openPullRequest prevent command injection via execFile array arguments", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gitops-inject-test-"));
    const pwnedFile = path.join(tmpDir, "pwned.txt");

    try {
      const { WorkerGitOps } = await import("../lib/git/workerGitOps.js");

      const executedArgs: { file: string; args: string[] }[] = [];
      const gitOps = new WorkerGitOps({
        runId: "run-inject-test",
        repoDir: tmpDir,
        commandRunner: async (file: string, args: string[]) => {
          executedArgs.push({ file, args });
          if (args.includes("rev-parse")) {
            return { exitCode: 0, stdout: "commit123456789\n", stderr: "" };
          }
          if (args.includes("create")) {
            return {
              exitCode: 0,
              stdout: "https://github.com/ZackMcColgan/local-agentic-sandbox/pull/101\n",
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        },
      });

      // 1. Filename with command injection payload
      const maliciousFilename = `evil"; touch "${pwnedFile}"; echo "`;
      await gitOps.stageAndCommit([maliciousFilename], "normal commit");

      assert.equal(fs.existsSync(pwnedFile), false, "Command in filename must NEVER execute");
      const addCall = executedArgs.find((e) => e.file === "git" && e.args[0] === "add");
      assert.ok(addCall, "git add must have been called");
      assert.deepEqual(
        addCall.args,
        ["add", maliciousFilename],
        "Filename passed literally as array element"
      );

      // 2. Commit message with $(...) injection payload
      const maliciousMessage = `fix: $(touch "${pwnedFile}")`;
      await gitOps.stageAndCommit(["file.txt"], maliciousMessage);

      assert.equal(fs.existsSync(pwnedFile), false, "Command in commit message must NEVER execute");
      const commitCalls = executedArgs.filter((e) => e.file === "git" && e.args[0] === "commit");
      const commitCall = commitCalls[commitCalls.length - 1];
      assert.ok(commitCall, "git commit must have been called");
      assert.equal(
        commitCall.args[2],
        maliciousMessage,
        "Commit message passed literally without shell expansion"
      );

      // 3. PR title with backticks injection payload
      await gitOps.createAndSwitchBranch("feature/test-pr-title");
      await gitOps.openPullRequest({
        title: `feat: \`touch "${pwnedFile}"\``,
        body: "Automated PR body",
      });

      assert.equal(fs.existsSync(pwnedFile), false, "Backticks in PR title must NEVER execute");
      const prCall = executedArgs.find((e) => e.file === "gh" && e.args[0] === "pr");
      assert.ok(prCall, "gh pr create must have been called");
      assert.equal(prCall.args[7], `feat: \`touch "${pwnedFile}"\``, "PR title passed literally");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("ensureIsolatedWorktree leaves dev worktrees unlinked and supports linking gate toolchain on create + reuse", async () => {
    const { execFileSync } = await import("child_process");
    const { ensureIsolatedWorktree } = await import("../lib/git/workerGitOps.js");
    const { linkGateToolchainIntoWorktree } = await import("../lib/worktree.js");

    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "gitops-wt-tc-"));
    const tcDir = fs.mkdtempSync(path.join(os.tmpdir(), "gitops-tc-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "t@t.io"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "t"], { cwd: repoDir });
      execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repoDir });
      fs.mkdirSync(path.join(repoDir, "web-ui"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, "web-ui", "package.json"), '{"name":"web-ui"}\n');
      fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules\n.worktrees/\n");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
      fs.writeFileSync(path.join(tcDir, "ok.txt"), "ok\n");

      // In dev env (NODE_ENV !== "production"), ensureIsolatedWorktree must not link
      const envMap = process.env as Record<string, string | undefined>;
      const prevNodeEnv = envMap.NODE_ENV;
      let created: ReturnType<typeof ensureIsolatedWorktree>;
      try {
        envMap.NODE_ENV = "development";
        created = ensureIsolatedWorktree({
          baseRepoDir: repoDir,
          taskId: "task-tc-1",
          branchName: "feat/task-tc-1",
        });
      } finally {
        if (prevNodeEnv === undefined) delete envMap.NODE_ENV;
        else envMap.NODE_ENV = prevNodeEnv;
      }
      assert.equal(created.reused, false);
      assert.equal(fs.existsSync(path.join(created.worktreePath, "web-ui", "node_modules")), false);

      // Linking with production signal + toolchainPath makes web-ui/node_modules resolve and stay git-ignored
      const linked = linkGateToolchainIntoWorktree(created.worktreePath, {
        baseRepoDir: repoDir,
        env: { NODE_ENV: "production" },
        toolchainPath: tcDir,
      });
      assert.equal(linked.linked, true);
      assert.equal(
        fs.readFileSync(
          path.join(created.worktreePath, "web-ui", "node_modules", "ok.txt"),
          "utf8"
        ),
        "ok\n"
      );

      // Reusing an existing worktree preserves the link cleanly
      const reused = ensureIsolatedWorktree({
        baseRepoDir: repoDir,
        taskId: "task-tc-1",
        branchName: "feat/task-tc-1",
      });
      assert.equal(reused.reused, true);
      assert.equal(
        fs.lstatSync(path.join(reused.worktreePath, "web-ui", "node_modules")).isSymbolicLink(),
        true
      );

      const status = execFileSync("git", ["status", "--porcelain", "-uall"], {
        cwd: reused.worktreePath,
        encoding: "utf8",
      }).trim();
      assert.equal(status, "");
    } finally {
      try {
        const wtPath = path.join(repoDir, ".worktrees", "task-tc-1");
        for (const rel of ["web-ui/node_modules", "node_modules"]) {
          const p = path.join(wtPath, rel);
          try {
            if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p);
          } catch {}
        }
      } catch {}
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(tcDir, { recursive: true, force: true });
    }
  });

  it("ensureIsolatedWorktree fetches current origin/develop before branching instead of using a stale local ref", async () => {
    const { execFileSync } = await import("child_process");
    const { ensureIsolatedWorktree } = await import("../lib/git/workerGitOps.js");

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "gitops-wt-fresh-"));
    const originDir = path.join(tmpBase, "origin.git");
    const seedDir = path.join(tmpBase, "seed");
    const localRepo = path.join(tmpBase, "local");
    try {
      execFileSync("git", ["init", "--bare", "-q", originDir]);
      execFileSync("git", ["clone", "-q", originDir, seedDir]);
      execFileSync("git", ["config", "user.email", "t@t.io"], { cwd: seedDir });
      execFileSync("git", ["config", "user.name", "t"], { cwd: seedDir });
      execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: seedDir });
      execFileSync("git", ["checkout", "-q", "-b", "develop"], { cwd: seedDir });
      fs.writeFileSync(path.join(seedDir, "README.md"), "v1\n");
      execFileSync("git", ["add", "."], { cwd: seedDir });
      execFileSync("git", ["commit", "-q", "-m", "v1"], { cwd: seedDir });
      execFileSync("git", ["push", "-q", "-u", "origin", "develop"], { cwd: seedDir });
      const staleSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: seedDir,
        encoding: "utf8",
      }).trim();

      // Clone localRepo while origin/develop is still at v1 (staleSha).
      execFileSync("git", ["clone", "-q", "-b", "develop", originDir, localRepo]);
      execFileSync("git", ["config", "user.email", "t@t.io"], { cwd: localRepo });
      execFileSync("git", ["config", "user.name", "t"], { cwd: localRepo });
      execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: localRepo });

      // Advance origin/develop via seedDir to v2 (freshSha) while localRepo stays stale.
      fs.writeFileSync(path.join(seedDir, "fresh.txt"), "from-origin-develop\n");
      execFileSync("git", ["add", "fresh.txt"], { cwd: seedDir });
      execFileSync("git", ["commit", "-q", "-m", "v2"], { cwd: seedDir });
      execFileSync("git", ["push", "-q", "origin", "develop"], { cwd: seedDir });
      const freshSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: seedDir,
        encoding: "utf8",
      }).trim();
      assert.notEqual(freshSha, staleSha);

      const preFetchSha = execFileSync("git", ["rev-parse", "origin/develop"], {
        cwd: localRepo,
        encoding: "utf8",
      }).trim();
      assert.equal(preFetchSha, staleSha, "local origin/develop must start stale before call");

      const created = ensureIsolatedWorktree({
        baseRepoDir: localRepo,
        taskId: "task-fresh-base",
        branchName: "feat/task-fresh-base",
      });

      assert.equal(created.reused, false);
      assert.equal(
        created.baseSha,
        freshSha,
        "ensureIsolatedWorktree must fetch and resolve the latest origin/develop SHA"
      );
      const wtHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: created.worktreePath,
        encoding: "utf8",
      }).trim();
      assert.equal(wtHead, freshSha, "worktree HEAD must match fetched origin/develop");
      assert.equal(
        fs.readFileSync(path.join(created.worktreePath, "fresh.txt"), "utf8"),
        "from-origin-develop\n",
        "worktree must contain commits pushed to origin/develop after local clone"
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("ensureIsolatedWorktree fails loudly when origin fetch fails instead of silently branching from a stale ref", async () => {
    const { execFileSync } = await import("child_process");
    const { ensureIsolatedWorktree } = await import("../lib/git/workerGitOps.js");

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "gitops-wt-offline-"));
    const originDir = path.join(tmpBase, "origin.git");
    const seedDir = path.join(tmpBase, "seed");
    const localRepo = path.join(tmpBase, "local");
    try {
      execFileSync("git", ["init", "--bare", "-q", originDir]);
      execFileSync("git", ["clone", "-q", originDir, seedDir]);
      execFileSync("git", ["config", "user.email", "t@t.io"], { cwd: seedDir });
      execFileSync("git", ["config", "user.name", "t"], { cwd: seedDir });
      execFileSync("git", ["checkout", "-q", "-b", "develop"], { cwd: seedDir });
      fs.writeFileSync(path.join(seedDir, "README.md"), "v1\n");
      execFileSync("git", ["add", "."], { cwd: seedDir });
      execFileSync("git", ["commit", "-q", "-m", "v1"], { cwd: seedDir });
      execFileSync("git", ["push", "-q", "-u", "origin", "develop"], { cwd: seedDir });

      execFileSync("git", ["clone", "-q", "-b", "develop", originDir, localRepo]);
      // Point origin at an unreachable path to simulate offline / broken remote fetch.
      execFileSync(
        "git",
        ["remote", "set-url", "origin", path.join(tmpBase, "unreachable-origin.git")],
        { cwd: localRepo }
      );

      assert.throws(
        () =>
          ensureIsolatedWorktree({
            baseRepoDir: localRepo,
            taskId: "task-offline-fail",
            branchName: "feat/task-offline-fail",
          }),
        /Bootstrap failed: git fetch origin develop failed/i,
        "offline fetch failure must fail loudly rather than silently branching from stale ref"
      );
      assert.equal(
        fs.existsSync(path.join(localRepo, ".worktrees", "task-offline-fail")),
        false,
        "no worktree should be created when origin fetch fails"
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("Test 8: worktree base invariant fails loudly when freshest base is older than running build SHA and parks supervisor blocked", async () => {
    const { execFileSync } = await import("child_process");
    const { ensureIsolatedWorktree, StaleWorktreeBaseError } =
      await import("../lib/git/workerGitOps.js");
    const { OvernightSupervisor } = await import("../lib/subagents/supervisor.js");

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "gitops-wt-stale-base-"));
    const originDir = path.join(tmpBase, "origin.git");
    const seedDir = path.join(tmpBase, "seed");
    const localRepo = path.join(tmpBase, "local");
    const checkpointsDir = path.join(tmpBase, "checkpoints");
    fs.mkdirSync(checkpointsDir, { recursive: true });

    const prevDeployedSha = process.env.DEPLOYED_COMMIT_SHA;
    try {
      execFileSync("git", ["init", "--bare", "-q", originDir]);
      execFileSync("git", ["clone", "-q", originDir, seedDir]);
      execFileSync("git", ["config", "user.email", "t@t.io"], { cwd: seedDir });
      execFileSync("git", ["config", "user.name", "t"], { cwd: seedDir });
      execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: seedDir });
      execFileSync("git", ["checkout", "-q", "-b", "develop"], { cwd: seedDir });
      fs.writeFileSync(path.join(seedDir, "README.md"), "v1\n");
      execFileSync("git", ["add", "."], { cwd: seedDir });
      execFileSync("git", ["commit", "-q", "-m", "v1"], { cwd: seedDir });
      execFileSync("git", ["push", "-q", "-u", "origin", "develop"], { cwd: seedDir });
      const v1Sha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: seedDir,
        encoding: "utf8",
      }).trim();

      // Clone localRepo while origin/develop is at v1Sha (simulates stale PVC + local bundle origin).
      execFileSync("git", ["clone", "-q", "-b", "develop", originDir, localRepo]);
      execFileSync("git", ["config", "user.email", "t@t.io"], { cwd: localRepo });
      execFileSync("git", ["config", "user.name", "t"], { cwd: localRepo });
      execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: localRepo });

      // Create v2Sha (the newer commit the running image was built from) on a separate branch,
      // leaving origin/develop stuck at v1Sha.
      fs.writeFileSync(path.join(seedDir, "feature.txt"), "v2\n");
      execFileSync("git", ["add", "feature.txt"], { cwd: seedDir });
      execFileSync("git", ["commit", "-q", "-m", "v2"], { cwd: seedDir });
      const v2Sha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: seedDir,
        encoding: "utf8",
      }).trim();

      // 1. Freshest origin/develop (v1Sha) is older than running build SHA (v2Sha via env) -> throws StaleWorktreeBaseError.
      assert.throws(
        () =>
          ensureIsolatedWorktree({
            baseRepoDir: localRepo,
            taskId: "task-stale-env",
            branchName: "feat/task-stale-env",
            env: { DEPLOYED_COMMIT_SHA: v2Sha },
          }),
        (err: unknown) =>
          err instanceof StaleWorktreeBaseError &&
          err.message.includes(v1Sha.slice(0, 12)) &&
          err.message.includes(v2Sha.slice(0, 12)),
        "ensureIsolatedWorktree must throw StaleWorktreeBaseError when base is older than DEPLOYED_COMMIT_SHA"
      );
      assert.equal(
        fs.existsSync(path.join(localRepo, ".worktrees", "task-stale-env")),
        false,
        "stale base failure must not create a worktree on disk"
      );

      // 2. Also enforced via persisted deploy-record.json image tag `v-<shortSha>-<ts>` (proof run 2 scenario).
      const agentDir = path.join(localRepo, ".agent");
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(
        path.join(agentDir, "deploy-record.json"),
        JSON.stringify({
          status: "deployed",
          targetImage: `local-agentic-sandbox-web-ui:v-${v2Sha.slice(0, 8)}-ml9x0q`,
          suspended: false,
          updatedAt: new Date().toISOString(),
        }),
        "utf8"
      );
      assert.throws(
        () =>
          ensureIsolatedWorktree({
            baseRepoDir: localRepo,
            taskId: "task-stale-record",
            branchName: "feat/task-stale-record",
            env: {},
          }),
        (err: unknown) => err instanceof StaleWorktreeBaseError,
        "ensureIsolatedWorktree must enforce invariant from deploy-record.json v-<sha> tag"
      );

      // 3. Supervisor integration: stale worktree base parks the task as blocked with the exact reason.
      process.env.DEPLOYED_COMMIT_SHA = v2Sha;
      const supervisor = new OvernightSupervisor({ checkpointDirectory: checkpointsDir });
      let stepRan = false;
      const supResult = await supervisor.executeTaskWithRecovery(
        {
          taskId: "task-stale-sup",
          goal: "Should park blocked before running",
          toolchain: "node:22",
          branchName: "feat/task-stale-sup",
          status: "active",
          enableGitOps: true,
          milestones: [
            {
              id: "M1",
              title: "Step 1",
              description: "Never runs",
              acceptanceCriteria: [{ id: "AC-1", assertion: "ok" }],
              status: "pending",
              builderIterations: 0,
              criticRounds: 0,
            },
          ],
          currentMilestoneIndex: 0,
          checkpoints: [],
          ambiguityFlags: [],
          journal: [],
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        {
          repoRoot: localRepo,
          agentModelClient: async () => {
            stepRan = true;
            return {
              content: "Done.",
              toolCalls: [],
              usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
              model: "test-model",
            };
          },
          agentVerifier: ({ repoRoot: _repoRoot }) => ({
            ok: true,
            changedFiles: [],
            summary: "Verified",
            output: "",
          }),
        }
      );
      assert.equal(stepRan, false, "stepExecutor must never run when worktree base is stale");
      assert.equal(supResult.status, "blocked");
      assert.equal(supResult.autoResumeBlocked, true);
      assert.match(supResult.parkedReason || "", /Worktree base blocked:/);

      // 4. Advance origin/develop to v2Sha and v3Sha (equal and descendant of build SHA) -> succeeds!
      execFileSync("git", ["push", "-q", "origin", "develop"], { cwd: seedDir });
      const atBuild = ensureIsolatedWorktree({
        baseRepoDir: localRepo,
        taskId: "task-at-build",
        branchName: "feat/task-at-build",
        env: { DEPLOYED_COMMIT_SHA: v2Sha },
      });
      assert.equal(atBuild.baseSha, v2Sha);

      fs.writeFileSync(path.join(seedDir, "newer.txt"), "v3\n");
      execFileSync("git", ["add", "newer.txt"], { cwd: seedDir });
      execFileSync("git", ["commit", "-q", "-m", "v3"], { cwd: seedDir });
      execFileSync("git", ["push", "-q", "origin", "develop"], { cwd: seedDir });
      const v3Sha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: seedDir,
        encoding: "utf8",
      }).trim();

      const aheadOfBuild = ensureIsolatedWorktree({
        baseRepoDir: localRepo,
        taskId: "task-ahead-of-build",
        branchName: "feat/task-ahead-of-build",
        env: { DEPLOYED_COMMIT_SHA: v2Sha },
      });
      assert.equal(aheadOfBuild.baseSha, v3Sha);
    } finally {
      if (prevDeployedSha === undefined) delete process.env.DEPLOYED_COMMIT_SHA;
      else process.env.DEPLOYED_COMMIT_SHA = prevDeployedSha;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
