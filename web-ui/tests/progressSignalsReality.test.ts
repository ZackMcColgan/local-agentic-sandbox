import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import {
  clearBuilderActivity,
  getBuilderActivity,
  normalizeMilestoneProgressStates,
  recordBuilderActivity,
} from "../lib/subagents/builderActivity";
import {
  ThreadStore,
  activeExecutionSet,
  computeTurnLiveness,
  markTurnActive,
  clearTurnActive,
  type Thread,
} from "../lib/threads/threadStore";
import { STALL_WINDOW_MS } from "../lib/threads/inAppSupervisor";
import { GET as getThreadById } from "../app/api/threads/[id]/route";
import { GET as getTasks } from "../app/api/tasks/route";
import type { TaskManifest } from "../lib/subagents/types";

describe("Fix 3 — Progress signals that reflect reality", () => {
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

  it("milestone moves from pending to in_progress as work lands and stays in_progress across retry", async () => {
    const chkDir = makeTempDir("prog-ms-chk-");
    const repoDir = makeTempGitRepo("prog-ms-repo-");
    const supervisor = new OvernightSupervisor({ checkpointDirectory: chkDir });
    const now = new Date().toISOString();
    const taskId = `task-ms-prog-${Date.now()}`;
    const task: TaskManifest = {
      taskId,
      goal: "Multi-step milestone progress visibility",
      toolchain: "node:22",
      branchName: `feat/${taskId}`,
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "First milestone",
          description: "Land file 1 then file 2",
          plannedFiles: ["a.ts", "b.ts"],
          acceptanceCriteria: [{ id: "AC-1", assertion: "files exist" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
        {
          id: "M2",
          title: "Second milestone",
          description: "Follow-up",
          acceptanceCriteria: [{ id: "AC-2", assertion: "done" }],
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

    let observedStatusMidRun: string | undefined;
    let observedStatusAfterBank: string | undefined;
    let observedStatusOnAttempt2: string | undefined;
    let observedLiveActivityMidRun: string | undefined;

    const result = await supervisor.executeTaskWithRecovery(task, {
      repoRoot: repoDir,
      stepExecutor: async (m, attempt, ctx) => {
        if (m.id === "M1" && attempt === 1) {
          const midDisk = await supervisor.resumeTaskFromCheckpoint(taskId);
          observedStatusMidRun = midDisk?.milestones[0].status;
          observedLiveActivityMidRun = getBuilderActivity(taskId)?.activity;

          fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 1;\n", "utf8");
          ctx?.recordBank?.({
            milestoneId: m.id,
            files: ["a.ts"],
            commitSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
            message: "wip(M1): bank a.ts",
          });
          const afterBankDisk = await supervisor.resumeTaskFromCheckpoint(taskId);
          observedStatusAfterBank = afterBankDisk?.milestones[0].status;

          // Simulate worker crash after banking file 1
          throw new Error("Simulated transient crash after banking a.ts");
        }
        if (m.id === "M1" && attempt === 2) {
          observedStatusOnAttempt2 = m.status;
          fs.writeFileSync(path.join(repoDir, "b.ts"), "export const b = 2;\n", "utf8");
          ctx?.recordBank?.({
            milestoneId: m.id,
            files: ["b.ts"],
            commitSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
            message: "wip(M1): bank b.ts",
          });
          return {
            status: "completed",
            gitSha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
            modifiedFiles: ["a.ts", "b.ts"],
          };
        }
        return {
          status: "completed",
          gitSha: "cccc3333cccc3333cccc3333cccc3333cccc3333",
          diff: "+// follow-up milestone",
        };
      },
    });

    assert.equal(observedStatusMidRun, "in_progress", "M1 must be in_progress once started");
    assert.equal(
      observedStatusAfterBank,
      "in_progress",
      "M1 with banked commit/file must visibly show in_progress"
    );
    assert.equal(
      observedStatusOnAttempt2,
      "in_progress",
      "M1 with landed work must NOT regress to pending after transient crash"
    );
    assert.ok(observedLiveActivityMidRun && observedLiveActivityMidRun.includes("M1"));
    assert.equal(result.status, "completed");
    assert.equal(result.milestones[0].status, "completed");
  });

  it("builder-activity heartbeat API surface exposes last-activity timestamp + what it is doing and drives stall truth", async () => {
    const dir = makeTempDir("prog-api-threads-");
    const chkDir = makeTempDir("prog-api-chk-");
    process.env.THREADS_DIR = dir;
    process.env.AGENT_CHECKPOINT_DIR = chkDir;

    const store = new ThreadStore(dir);
    const supervisor = new OvernightSupervisor({ checkpointDirectory: chkDir });
    const now = Date.now();
    const staleIso = new Date(now - STALL_WINDOW_MS - 120_000).toISOString();
    const taskId = `task-hb-api-${now}`;
    const threadId = `thread-hb-api-${now}`;

    try {
      const task: TaskManifest = {
        taskId,
        threadId,
        goal: "Heartbeat API check",
        toolchain: "node:22",
        branchName: `feat/${taskId}`,
        status: "active",
        currentMilestoneIndex: 0,
        milestones: [
          {
            id: "M1",
            title: "Build API",
            description: "Build API",
            acceptanceCriteria: [],
            status: "pending", // intentionally stale pending with banked file to verify read normalization
            modifiedFiles: ["app/api/demo/route.ts"],
            builderIterations: 1,
            criticRounds: 0,
          },
        ],
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: staleIso,
        updatedAt: staleIso,
      };
      supervisor.saveCheckpoint(task);

      const thread: Thread = {
        id: threadId,
        title: "Heartbeat API thread",
        status: "active",
        taskId,
        createdAt: staleIso,
        updatedAt: staleIso,
        model: "test-model",
        reasoningEffort: "high",
        messages: [
          { id: "m1", role: "user", content: "Build API", timestamp: staleIso },
          {
            id: "m2",
            role: "assistant",
            content: "Working",
            status: "streaming",
            timestamp: staleIso,
          },
        ],
      };
      fs.writeFileSync(path.join(dir, `${threadId}.json`), JSON.stringify(thread, null, 2), "utf8");
      markTurnActive(threadId);
      activeExecutionSet.add(taskId);

      // 1. Fresh activity -> reads as alive (never stalled) and surfaced on API routes
      recordBuilderActivity({
        taskId,
        threadId,
        milestoneId: "M1",
        phase: "patching",
        activity: "Patching app/api/demo/route.ts",
        targetFile: "app/api/demo/route.ts",
        tool: "workspace_patch_file",
        nowMs: now - 5_000,
      });

      assert.equal(
        computeTurnLiveness(thread, now),
        "alive",
        "builder with fresh activity must NEVER read as stalled"
      );

      const threadRes = await getThreadById(
        new Request(`http://localhost:3000/api/threads/${threadId}`),
        { params: Promise.resolve({ id: threadId }) }
      );
      assert.equal(threadRes.status, 200);
      const threadJson = await threadRes.json();
      assert.equal(threadJson.builderActivity?.activity, "Patching app/api/demo/route.ts");
      assert.equal(threadJson.builderActivity?.phase, "patching");
      assert.equal(threadJson.thread?.liveness, "alive");
      assert.equal(
        threadJson.task?.milestones?.[0]?.status,
        "in_progress",
        "milestone with modifiedFiles must normalize from pending to in_progress"
      );

      const taskRes = await getTasks(
        new Request(`http://localhost:3000/api/tasks?taskId=${taskId}`)
      );
      assert.equal(taskRes.status, 200);
      const taskJson = await taskRes.json();
      assert.equal(taskJson.builderActivity?.activity, "Patching app/api/demo/route.ts");

      // Supervisor stall check must NOT park a task with fresh builder activity
      const checkedAlive = await supervisor.checkStallAndReconcile({
        ...task,
        updatedAt: staleIso,
      });
      assert.equal(checkedAlive.status, "active");

      // 2. Genuinely idle builder -> reads as stalled
      clearBuilderActivity(threadId);
      clearBuilderActivity(taskId);
      const idleLiveness = computeTurnLiveness(thread, now);
      assert.equal(
        idleLiveness,
        "stalled",
        "genuinely idle builder past STALL_WINDOW_MS must read as stalled"
      );

      const checkedIdle = await supervisor.checkStallAndReconcile({
        ...task,
        updatedAt: staleIso,
        builderActivity: undefined,
      });
      assert.ok(
        checkedIdle.journal.some((j) => /Stall detected/i.test(j.message)),
        "genuinely idle task must trigger stall detection"
      );
      const parkedIdle = await supervisor.checkStallAndReconcile({
        ...checkedIdle,
        updatedAt: staleIso,
        builderActivity: undefined,
      });
      assert.equal(parkedIdle.status, "parked", "repeated idle stall must park the task");
    } finally {
      clearTurnActive(threadId);
      clearBuilderActivity(threadId);
      clearBuilderActivity(taskId);
      activeExecutionSet.delete(taskId);
      store.stopSupervisorSweep();
    }
  });

  it("normalizeMilestoneProgressStates leaves truly unstarted milestones pending", () => {
    const ms = [
      { status: "pending", modifiedFiles: [] },
      {
        status: "pending",
        bankedCommits: [{ sha: "abc1234", files: ["x.ts"], message: "wip", timestamp: "" }],
      },
    ];
    const changed = normalizeMilestoneProgressStates(ms);
    assert.equal(changed, true);
    assert.equal(ms[0].status, "pending");
    assert.equal(ms[1].status, "in_progress");
  });
});
