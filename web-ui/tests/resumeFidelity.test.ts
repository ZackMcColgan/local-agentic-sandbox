import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ThreadStore,
  activeExecutionSet,
  markTurnActive,
  clearTurnActive,
  type Thread,
} from "../lib/threads/threadStore";
import {
  STALL_WINDOW_MS,
  buildResumeStateCapsule,
  buildRegroundingBrief,
  detectStalledTurn,
} from "../lib/threads/inAppSupervisor";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import { recordBuilderActivity, clearBuilderActivity } from "../lib/subagents/builderActivity";
import { mergeThreadsIntoBoard } from "../lib/board/mergeThreadsIntoBoard";
import type { TaskManifest } from "../lib/subagents/types";

describe("Fix 2 — Resume fidelity (state capsule, live-activity guard, settled record truth)", () => {
  const tempDirs: string[] = [];
  const originalThreadsDir = process.env.THREADS_DIR;
  const originalCheckpointDir = process.env.AGENT_CHECKPOINT_DIR;

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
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

  it("buildResumeStateCapsule captures banked commits/files, in-flight tool/edit state, and exact next step", () => {
    const now = Date.now();
    const task: TaskManifest = {
      taskId: "task-capsule-1",
      goal: "Build async host jobs",
      toolchain: "node:22",
      branchName: "feat/task-capsule-1",
      status: "active",
      currentMilestoneIndex: 1,
      milestones: [
        {
          id: "M1",
          title: "Job queue schema",
          description: "Define queue types",
          acceptanceCriteria: [{ id: "AC-1", assertion: "types compile" }],
          status: "completed",
          commitSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
          modifiedFiles: ["lib/queueTypes.ts"],
          bankedCommits: [
            {
              sha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
              files: ["lib/queueTypes.ts"],
              message: "feat: complete M1",
              timestamp: new Date(now - 120_000).toISOString(),
            },
          ],
          builderIterations: 1,
          criticRounds: 1,
        },
        {
          id: "M2",
          title: "Worker runner",
          description: "Implement worker loop",
          plannedFiles: ["lib/runner.ts", "lib/runner.test.ts"],
          acceptanceCriteria: [{ id: "AC-2", assertion: "runner tests pass" }],
          status: "in_progress",
          modifiedFiles: ["lib/runner.ts"],
          bankedCommits: [
            {
              sha: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
              files: ["lib/runner.ts"],
              message: "wip(M2): bank lib/runner.ts",
              timestamp: new Date(now - 60_000).toISOString(),
            },
          ],
          builderIterations: 1,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [
        {
          timestamp: new Date(now - 50_000).toISOString(),
          role: "builder",
          action: "bank",
          message: "Banked commit bbbb222 for M2: lib/runner.ts",
        },
      ],
      builderActivity: {
        taskId: "task-capsule-1",
        milestoneId: "M2",
        phase: "patching",
        activity: "Patching lib/runner.test.ts",
        targetFile: "lib/runner.test.ts",
        tool: "workspace_patch_file",
        lastActivityAt: new Date(now - 30_000).toISOString(),
        lastActivityAtMs: now - 30_000,
      },
      startedAt: new Date(now - 300_000).toISOString(),
      updatedAt: new Date(now - 30_000).toISOString(),
    };

    const thread: Thread = {
      id: "thread-cap-1",
      title: "Async host jobs",
      status: "active",
      taskId: task.taskId,
      createdAt: new Date(now - 300_000).toISOString(),
      updatedAt: new Date(now - 30_000).toISOString(),
      model: "test-model",
      reasoningEffort: "high",
      messages: [],
    };

    const capsule = buildResumeStateCapsule({ jobId: task.taskId, thread, task, now });
    assert.equal(capsule.branchName, "feat/task-capsule-1");
    assert.deepEqual(capsule.banked.completedMilestones, ["M1: Job queue schema"]);
    assert.ok(capsule.banked.commits.some((c) => c.sha.startsWith("aaaa111")));
    assert.ok(capsule.banked.commits.some((c) => c.sha.startsWith("bbbb222")));
    assert.ok(capsule.banked.files.includes("lib/queueTypes.ts"));
    assert.ok(capsule.banked.files.includes("lib/runner.ts"));
    assert.equal(capsule.inFlight.milestoneId, "M2");
    assert.equal(capsule.inFlight.lastTool, "workspace_patch_file");
    assert.equal(capsule.inFlight.lastTargetFile, "lib/runner.test.ts");
    assert.match(capsule.nextStep, /lib\/runner\.test\.ts/);

    const brief = buildRegroundingBrief(task.taskId, 1, capsule);
    assert.match(brief, /\[STATE CAPSULE\]/);
    assert.match(brief, /aaaa111/);
    assert.match(brief, /bbbb222/);
    assert.match(brief, /lib\/runner\.ts/);
    assert.match(brief, /workspace_patch_file/);
    assert.match(brief, /Exact next step:.*lib\/runner\.test\.ts/);
    assert.doesNotMatch(brief, /read the job runlog and `git log`/i);
  });

  it("auto-resume does NOT fire while builder has fresh Fix 1 activity signal (slow is not dead)", async () => {
    const dir = makeTempDir("resume-live-guard-");
    const chkDir = makeTempDir("resume-live-chk-");
    process.env.THREADS_DIR = dir;
    process.env.AGENT_CHECKPOINT_DIR = chkDir;

    const store = new ThreadStore(dir);
    const supervisor = new OvernightSupervisor({ checkpointDirectory: chkDir });
    const now = Date.now();
    const staleIso = new Date(now - STALL_WINDOW_MS - 120_000).toISOString();
    const jobId = `task-slow-live-${now}`;
    const threadId = `thread-slow-live-${now}`;

    try {
      const task: TaskManifest = {
        taskId: jobId,
        threadId,
        goal: "Slow but healthy build",
        toolchain: "node:22",
        branchName: `feat/${jobId}`,
        status: "active",
        milestones: [
          {
            id: "M1",
            title: "Long step",
            description: "Slow reasoning",
            acceptanceCriteria: [],
            status: "in_progress",
            builderIterations: 1,
            criticRounds: 0,
          },
        ],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: staleIso,
        updatedAt: staleIso,
      };
      supervisor.saveCheckpoint(task);

      const thread: Thread = {
        id: threadId,
        title: "Slow healthy thread",
        status: "active",
        taskId: jobId,
        createdAt: staleIso,
        updatedAt: staleIso,
        model: "test-model",
        reasoningEffort: "high",
        messages: [
          { id: "m1", role: "user", content: "Build it", timestamp: staleIso },
          {
            id: "m2",
            role: "assistant",
            content: "Working...",
            status: "streaming",
            timestamp: staleIso,
          },
        ],
      };
      // Write stale updatedAt directly to disk to simulate long in-flight turn without thread JSON rewrites
      fs.writeFileSync(path.join(dir, `${threadId}.json`), JSON.stringify(thread, null, 2), "utf8");
      markTurnActive(threadId);
      activeExecutionSet.add(jobId);

      // Emit fresh builder activity heartbeat (15 seconds ago at `sweepNow`)
      const sweepNow = now + STALL_WINDOW_MS + 60_000;
      recordBuilderActivity({
        taskId: jobId,
        threadId,
        milestoneId: "M1",
        phase: "thinking",
        activity: "Analyzing import layout",
        nowMs: sweepNow - 15_000,
      });

      const directCheck = detectStalledTurn(thread, sweepNow, STALL_WINDOW_MS, {
        lastActivityAtMs: sweepNow - 15_000,
      });
      assert.equal(directCheck.stalled, false, "fresh activity must not be flagged as stalled");

      const dispatched: Array<{ threadId: string; prompt: string }> = [];
      store.setSupervisorDispatchTurn((tid, prompt) => dispatched.push({ threadId: tid, prompt }));

      const acted = await store.sweepStalledThreads(sweepNow);
      assert.equal(acted, 0, "sweepStalledThreads must NOT auto-resume a live active builder");
      assert.equal(dispatched.length, 0);

      const afterThread = await store.getThread(threadId);
      assert.equal(afterThread?.status, "active");
      assert.equal(afterThread?.resumedToThreadId, undefined);
    } finally {
      clearTurnActive(threadId);
      clearBuilderActivity(threadId);
      clearBuilderActivity(jobId);
      activeExecutionSet.delete(jobId);
      store.stopSupervisorSweep();
    }
  });

  it("when a stalled thread settles and auto-resumes, its task record stops claiming active and its board row stops showing working", async () => {
    const dir = makeTempDir("resume-settle-truth-");
    const chkDir = makeTempDir("resume-settle-chk-");
    process.env.THREADS_DIR = dir;
    process.env.AGENT_CHECKPOINT_DIR = chkDir;

    const store = new ThreadStore(dir);
    const supervisor = new OvernightSupervisor({ checkpointDirectory: chkDir });
    const now = Date.now();
    const staleIso = new Date(now - STALL_WINDOW_MS - 120_000).toISOString();
    const jobId = `task-settle-truth-${now}`;
    const threadId = `thread-settle-truth-${now}`;

    try {
      const task: TaskManifest = {
        taskId: jobId,
        threadId,
        goal: "Task whose thread stalls",
        toolchain: "node:22",
        branchName: `feat/${jobId}`,
        status: "active",
        milestones: [
          {
            id: "M1",
            title: "Scaffold module",
            description: "Write module",
            plannedFiles: ["lib/mod.ts", "lib/mod.test.ts"],
            acceptanceCriteria: [],
            status: "in_progress",
            modifiedFiles: ["lib/mod.ts"],
            bankedCommits: [
              {
                sha: "cccc3333cccc3333cccc3333cccc3333cccc3333",
                files: ["lib/mod.ts"],
                message: "wip(M1): bank lib/mod.ts",
                timestamp: staleIso,
              },
            ],
            builderIterations: 1,
            criticRounds: 0,
          },
        ],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [
          {
            timestamp: staleIso,
            role: "builder",
            action: "bank",
            message: "Banked commit cccc333 for M1: lib/mod.ts",
          },
        ],
        startedAt: staleIso,
        updatedAt: staleIso,
      };
      supervisor.saveCheckpoint(task);

      const thread: Thread = {
        id: threadId,
        title: "Stalled job thread",
        status: "active",
        taskId: jobId,
        createdAt: staleIso,
        updatedAt: staleIso,
        model: "test-model",
        reasoningEffort: "high",
        messages: [
          { id: "m1", role: "user", content: "Build mod", timestamp: staleIso },
          {
            id: "m2",
            role: "assistant",
            content: "Working...",
            status: "streaming",
            timestamp: staleIso,
          },
        ],
      };
      fs.writeFileSync(path.join(dir, `${threadId}.json`), JSON.stringify(thread, null, 2), "utf8");
      markTurnActive(threadId);
      activeExecutionSet.add(jobId);

      const dispatched: Array<{ threadId: string; prompt: string }> = [];
      store.setSupervisorDispatchTurn((tid, prompt) => dispatched.push({ threadId: tid, prompt }));

      const sweepNow = now + STALL_WINDOW_MS + 60_000;
      const acted = await store.sweepStalledThreads(sweepNow);
      assert.equal(acted, 1);
      assert.equal(dispatched.length, 1);

      // 1. Resumed prompt carries the compact settle-time state capsule with banked commit + next step
      assert.match(dispatched[0].prompt, /\[STATE CAPSULE\]/);
      assert.match(dispatched[0].prompt, /cccc333/);
      assert.match(dispatched[0].prompt, /lib\/mod\.ts/);
      assert.match(dispatched[0].prompt, /lib\/mod\.test\.ts/);

      // 2. Original thread record is settled (stopped), NOT active/running
      const settledThread = await store.getThread(threadId);
      assert.equal(settledThread?.status, "stopped");
      assert.ok(settledThread?.resumedToThreadId);
      assert.ok(settledThread?.resumeStateCapsule);

      // 3. Task record on disk stopped claiming "active"
      const diskTask = await supervisor.resumeTaskFromCheckpoint(jobId);
      assert.ok(diskTask);
      assert.notEqual(
        diskTask.status,
        "active",
        "settled thread's task record must stop claiming active"
      );
      assert.equal(diskTask.status, "stopped");
      assert.ok(diskTask.resumeStateCapsule, "task record must store settle-time state capsule");
      assert.ok(
        diskTask.journal.some((j) => j.action === "settle"),
        "task journal must record settlement"
      );

      // 4. Even if the new resumed thread re-adds jobId to activeExecutionSet,
      // the original settled thread's board row MUST NOT revert to "working"
      activeExecutionSet.add(jobId);
      const boardItems = await mergeThreadsIntoBoard([]);
      const originalBoardRow = boardItems.find((item) => item.id === threadId);
      assert.ok(originalBoardRow, "original thread row present on board");
      assert.notEqual(
        originalBoardRow.status,
        "working",
        "settled original thread board row must never keep showing working"
      );
    } finally {
      clearTurnActive(threadId);
      clearBuilderActivity(threadId);
      clearBuilderActivity(jobId);
      activeExecutionSet.delete(jobId);
      store.stopSupervisorSweep();
    }
  });
});
