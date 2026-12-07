import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { OvernightSupervisor, createProductionStepExecutor } from "../lib/subagents/supervisor";
import { WorkerPool } from "../lib/subagents/workerPool";
import { clearBuilderActivity, recordBuilderActivity } from "../lib/subagents/builderActivity";
import {
  ThreadStore,
  activeExecutionSet,
  computeTurnLiveness,
  markTurnActive,
  clearTurnActive,
  type Thread,
} from "../lib/threads/threadStore";
import { STALL_WINDOW_MS } from "../lib/threads/inAppSupervisor";
import type { TaskManifest } from "../lib/subagents/types";

describe("Acceptance — Builder Harness Fixup Behavioral Suite", () => {
  const tempDirs: string[] = [];
  const originalThreadsDir = process.env.THREADS_DIR;
  const originalCheckpointDir = process.env.AGENT_CHECKPOINT_DIR;

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeTempGitRepo(prefix: string): string {
    const dir = makeTempDir(prefix);
    execSync("git init", { cwd: dir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: dir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, "README.md"), "# Init\n", "utf8");
    execSync("git add README.md", { cwd: dir, stdio: "ignore" });
    execSync('git commit -m "initial commit"', { cwd: dir, stdio: "ignore" });
    return dir;
  }

  afterEach(() => {
    if (originalThreadsDir === undefined) delete process.env.THREADS_DIR;
    else process.env.THREADS_DIR = originalThreadsDir;
    if (originalCheckpointDir === undefined) delete process.env.AGENT_CHECKPOINT_DIR;
    else process.env.AGENT_CHECKPOINT_DIR = originalCheckpointDir;
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Acceptance 1: multi-step first milestone banks commits within bound and shows in_progress once files land", async () => {
    const repoDir = makeTempGitRepo("acc-1-repo-");
    const chkDir = makeTempDir("acc-1-chk-");
    const supervisor = new OvernightSupervisor({ checkpointDirectory: chkDir });
    let observedMidMilestoneStatus: string | undefined;
    let observedMidMilestoneCommits = 0;

    const pool = new WorkerPool({
      modelRoster: {
        builder: "test-model",
        critic: "test-model",
        planner: "test-model",
        explorer: "test-model",
        recorder: "test-model",
      },
      generate: async (req) => {
        const isCritic =
          req.prompt.includes("code critic") ||
          req.prompt.includes("VERDICT") ||
          req.prompt.includes("approved");
        if (isCritic) {
          return { text: JSON.stringify({ approved: true, feedback: [] }), model: req.model };
        }
        if (req.prompt.includes('"src/part1.ts"')) {
          return { text: "```typescript\nexport const part1 = 1;\n```\n", model: req.model };
        }
        // Before generating part2, inspect persisted checkpoint: part1 must already be banked & M1 in_progress!
        const disk = await supervisor.resumeTaskFromCheckpoint(task.taskId);
        observedMidMilestoneStatus = disk?.milestones[0].status;
        observedMidMilestoneCommits = disk?.milestones[0].bankedCommits?.length ?? 0;
        return { text: "```typescript\nexport const part2 = 2;\n```\n", model: req.model };
      },
    });

    const executor = createProductionStepExecutor({
      workerPool: pool,
      repoRoot: repoDir,
      testRunner: async () => ({ exitCode: 0, passed: 1, failed: 0, output: "ok" }),
    });

    const now = new Date().toISOString();
    const task: TaskManifest = {
      taskId: `task-acc-1-${Date.now()}`,
      goal: "Multi-step first milestone acceptance",
      toolchain: "node:22",
      branchName: "feat/acc-1",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Multi-step scaffold",
          description: "Create part1 and part2",
          plannedFiles: ["src/part1.ts", "src/part2.ts"],
          acceptanceCriteria: [{ id: "AC-1", assertion: "parts exist" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: now,
      updatedAt: now,
    };

    const result = await supervisor.executeTaskWithRecovery(task, {
      repoRoot: repoDir,
      stepExecutor: executor,
      bankIntervalMs: 5_000,
    });

    assert.equal(
      observedMidMilestoneStatus,
      "in_progress",
      "M1 must show in_progress once file 1 lands"
    );
    assert.ok(
      observedMidMilestoneCommits >= 1,
      "at least one banked commit must exist mid-milestone"
    );
    assert.equal(result.status, "completed");
    assert.equal(result.journal.filter((j) => j.action === "no-bank").length, 0);
    assert.ok(result.journal.filter((j) => j.action === "bank").length >= 2);
  });

  it("Acceptance 2: killing a builder mid-milestone lets auto-resume use the state capsule and original thread/task no longer claim active", async () => {
    const dir = makeTempDir("acc-2-threads-");
    const chkDir = makeTempDir("acc-2-chk-");
    const repoDir = makeTempGitRepo("acc-2-repo-");
    process.env.THREADS_DIR = dir;
    process.env.AGENT_CHECKPOINT_DIR = chkDir;

    const store = new ThreadStore(dir);
    const supervisor = new OvernightSupervisor({ checkpointDirectory: chkDir });
    const now = Date.now();
    const taskId = `task-acc-2-${now}`;
    const threadId = `thread-acc-2-${now}`;

    const abortController = new AbortController();
    supervisor.setAbortController(taskId, abortController);

    try {
      const pool = new WorkerPool({
        modelRoster: {
          builder: "test-model",
          critic: "test-model",
          planner: "test-model",
          explorer: "test-model",
          recorder: "test-model",
        },
        generate: async (req) => {
          if (req.prompt.includes('"src/first.ts"')) {
            return { text: "```typescript\nexport const first = true;\n```\n", model: req.model };
          }
          // Kill the builder mid-milestone while working on second file!
          abortController.abort();
          const abortErr = new Error("Engine request killed mid-milestone");
          abortErr.name = "AbortError";
          throw abortErr;
        },
      });

      const executor = createProductionStepExecutor({
        workerPool: pool,
        repoRoot: repoDir,
        signal: abortController.signal,
        testRunner: async () => ({ exitCode: 0, passed: 1, failed: 0, output: "ok" }),
      });

      const startIso = new Date(now - STALL_WINDOW_MS - 120_000).toISOString();
      const task: TaskManifest & { worktreePath?: string } = {
        taskId,
        threadId,
        worktreePath: repoDir,
        goal: "Kill mid-milestone and auto-resume from state capsule",
        toolchain: "node:22",
        branchName: `feat/${taskId}`,
        status: "active",
        currentMilestoneIndex: 0,
        milestones: [
          {
            id: "M1",
            title: "Two-file milestone interrupted mid-way",
            description: "Build first.ts then second.ts",
            plannedFiles: ["src/first.ts", "src/second.ts"],
            acceptanceCriteria: [{ id: "AC-1", assertion: "both files exist" }],
            status: "pending",
            builderIterations: 0,
            criticRounds: 0,
          },
        ],
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: startIso,
        updatedAt: startIso,
      };
      supervisor.saveCheckpoint(task);

      const interrupted = await supervisor.executeTaskWithRecovery(task, {
        repoRoot: repoDir,
        stepExecutor: executor,
        signal: abortController.signal,
      });

      // Verify first.ts was ALREADY banked before the kill!
      assert.equal(interrupted.milestones[0].bankedCommits?.length, 1);
      const bankedSha = interrupted.milestones[0].bankedCommits![0].sha;
      assert.equal(interrupted.milestones[0].status, "in_progress");

      // Simulate the pre-fix stale active thread + task record scenario so sweepStalledThreads auto-resumes it
      interrupted.status = "active";
      interrupted.updatedAt = startIso;
      supervisor.saveCheckpoint(interrupted);

      const thread: Thread = {
        id: threadId,
        title: "Mid-milestone killed job",
        status: "active",
        taskId,
        createdAt: startIso,
        updatedAt: startIso,
        model: "test-model",
        reasoningEffort: "high",
        messages: [
          { id: "m1", role: "user", content: task.goal, timestamp: startIso },
          {
            id: "m2",
            role: "assistant",
            content: "Working on M1...",
            status: "streaming",
            timestamp: startIso,
          },
        ],
      };
      fs.writeFileSync(path.join(dir, `${threadId}.json`), JSON.stringify(thread, null, 2), "utf8");
      markTurnActive(threadId);

      const dispatched: Array<{ threadId: string; prompt: string }> = [];
      store.setSupervisorDispatchTurn((tid, prompt) => dispatched.push({ threadId: tid, prompt }));

      const acted = await store.sweepStalledThreads(now + STALL_WINDOW_MS + 60_000);
      assert.equal(acted, 1);
      assert.equal(dispatched.length, 1);

      // Resumed builder receives compact state capsule referencing banked commit & exact next step (no full re-plan)
      assert.match(dispatched[0].prompt, /\[STATE CAPSULE\]/);
      assert.ok(dispatched[0].prompt.includes(bankedSha.slice(0, 7)));
      assert.match(dispatched[0].prompt, /src\/first\.ts/);
      assert.match(dispatched[0].prompt, /src\/second\.ts/);
      assert.doesNotMatch(dispatched[0].prompt, /read the job runlog and `git log`/i);

      // Original thread and task record no longer claim active
      const origThread = await store.getThread(threadId);
      assert.equal(origThread?.status, "stopped");
      const settledTask = await supervisor.resumeTaskFromCheckpoint(taskId);
      assert.equal(settledTask?.status, "stopped");
      assert.ok(
        settledTask?.journal.some(
          (j) => j.action === "settle" && j.message.includes("src/second.ts")
        ),
        "settled journal must reference banked state and next step"
      );
    } finally {
      clearTurnActive(threadId);
      clearBuilderActivity(threadId);
      clearBuilderActivity(taskId);
      activeExecutionSet.delete(taskId);
      store.stopSupervisorSweep();
    }
  });

  it("Acceptance 3: stall truth — fresh builder activity never reads stalled; genuinely idle one does", () => {
    const now = Date.now();
    const staleIso = new Date(now - STALL_WINDOW_MS - 60_000).toISOString();
    const threadId = `thread-acc-stall-${now}`;
    const taskId = `task-acc-stall-${now}`;
    const thread: Thread = {
      id: threadId,
      title: "Stall truth thread",
      status: "active",
      taskId,
      createdAt: staleIso,
      updatedAt: staleIso,
      model: "test-model",
      reasoningEffort: "high",
      messages: [],
    };

    try {
      recordBuilderActivity({
        taskId,
        threadId,
        milestoneId: "M1",
        phase: "patching",
        activity: "Patching lib/foo.ts",
        nowMs: now - 10_000,
      });
      assert.equal(computeTurnLiveness(thread, now), "alive");

      clearBuilderActivity(threadId);
      clearBuilderActivity(taskId);
      assert.equal(computeTurnLiveness(thread, now), "stalled");
    } finally {
      clearBuilderActivity(threadId);
      clearBuilderActivity(taskId);
    }
  });

  it("Acceptance 4: normal short task completes with same behavior as before plus banked commits", async () => {
    const repoDir = makeTempGitRepo("acc-4-repo-");
    const chkDir = makeTempDir("acc-4-chk-");
    const supervisor = new OvernightSupervisor({ checkpointDirectory: chkDir });

    const pool = new WorkerPool({
      modelRoster: {
        builder: "test-model",
        critic: "test-model",
        planner: "test-model",
        explorer: "test-model",
        recorder: "test-model",
      },
      generate: async (req) => {
        const isCritic =
          req.prompt.includes("code critic") ||
          req.prompt.includes("VERDICT") ||
          req.prompt.includes("approved");
        if (isCritic) {
          return { text: JSON.stringify({ approved: true, feedback: [] }), model: req.model };
        }
        return { text: "```typescript\nexport const answer = 42;\n```\n", model: req.model };
      },
    });

    const executor = createProductionStepExecutor({
      workerPool: pool,
      repoRoot: repoDir,
      testRunner: async () => ({ exitCode: 0, passed: 1, failed: 0, output: "ok" }),
    });

    const now = new Date().toISOString();
    const task: TaskManifest = {
      taskId: `task-acc-short-${Date.now()}`,
      goal: "Write a short utility module",
      toolchain: "node:22",
      branchName: "feat/acc-short",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Write answer.ts",
          description: "Export answer = 42",
          plannedFiles: ["answer.ts"],
          acceptanceCriteria: [{ id: "AC-1", assertion: "answer.ts exports 42" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: now,
      updatedAt: now,
    };

    const result = await supervisor.executeTaskWithRecovery(task, {
      repoRoot: repoDir,
      stepExecutor: executor,
    });

    assert.equal(result.status, "completed");
    assert.equal(result.milestones[0].status, "completed");
    assert.ok((result.milestones[0].bankedCommits?.length ?? 0) >= 1);
    const committedFiles = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(committedFiles, ["answer.ts"]);
  });
});
