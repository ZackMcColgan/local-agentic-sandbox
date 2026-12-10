import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import {
  OvernightSupervisor,
  MAX_MILESTONE_ATTEMPTS,
  type CircuitBreakerBlockerRecord,
} from "../lib/subagents/supervisor";
import { superviseStalledThread, STALL_WINDOW_MS } from "../lib/threads/inAppSupervisor";
import { ThreadStore } from "../lib/threads/threadStore";
import type { TaskManifest } from "../lib/subagents/types";

describe("Layer 4 — Persistent attempt accounting & circuit breaker regression tests", () => {
  const tempDirs: string[] = [];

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
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Deterministic stubs that drive task execution through the real pipeline.
  let modelCalls = 0;
  const agentModelClient = async () => {
    modelCalls++;
    return {
      content: "Done.",
      toolCalls: [],
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      model: "test-model",
    };
  };
  const agentVerifier = async () => ({
    ok: true,
    changedFiles: [],
    summary: "Verified",
    output: "",
  });

  it("preserves attempts across a simulated supervisor restart and trips to blocked on the 2nd identical signature with zero further resumes", async () => {
    const repoDir = makeTempGitRepo("breaker-repo-");
    const chkDir = makeTempDir("breaker-chk-");
    const threadsDir = makeTempDir("breaker-threads-");

    // Seed a modified file so git diff --stat has concrete evidence
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Init\nmodified line\n", "utf8");

    // Deterministic always-failing acceptance gate (identical output every run).
    const failGateCmd = "node failing-gate.js";
    fs.writeFileSync(
      path.join(repoDir, "failing-gate.js"),
      'process.stderr.write("AssertionError [ERR_ASSERTION]: Expected \'done\' to equal \'queued\'");\nprocess.exit(1);\n',
      "utf8"
    );

    const threadStore = new ThreadStore(threadsDir);
    const taskId = `task-breaker-${Date.now()}`;
    const thread = threadStore.createThread({
      title: "Breaker Regression Thread",
      taskId,
    });
    thread.status = "active";
    threadStore.saveThread(thread);

    const nowIso = new Date().toISOString();
    const initialTask: TaskManifest = {
      taskId,
      threadId: thread.id,
      goal: "Verify circuit breaker across supervisor restart",
      toolchain: "node:22",
      branchName: "feat/breaker-test",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Failing milestone gate",
          description: "Always hits identical test failure",
          plannedFiles: ["src/jobs.ts"],
          acceptanceCriteria: [
            {
              id: "AC-1",
              assertion: "jobs test passes",
              command: failGateCmd,
            },
          ],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: nowIso,
      updatedAt: nowIso,
    };

    // --- Run the task, simulating supervisor kill/restart between calls by
    // always driving subsequent attempts through a FRESH supervisor instance
    // that reloads persistent state from the on-disk checkpoint directory. ---
    type RecoveryOutcome = Awaited<ReturnType<OvernightSupervisor["executeTaskWithRecovery"]>>;
    let tripResult: RecoveryOutcome | undefined;
    for (let i = 0; i <= MAX_MILESTONE_ATTEMPTS + 1 && !tripResult; i++) {
      const sup = new OvernightSupervisor({
        checkpointDirectory: chkDir,
        threadsDirectory: threadsDir,
      });
      let taskArg = initialTask;
      if (i > 0) {
        sup.resumeTask(taskId);
        const reloaded = await sup.resumeTaskFromCheckpoint(taskId);
        assert.ok(reloaded, "checkpoint must exist on disk after restart");
        taskArg = reloaded;
        taskArg.status = "active";
      }
      const outcome = await sup.executeTaskWithRecovery(taskArg, {
        repoRoot: repoDir,
        threadsDirectory: threadsDir,
        agentModelClient,
        agentVerifier,
      });
      if (outcome.status === "blocked") {
        tripResult = outcome;
      }
    }

    const afterSup2 = tripResult;
    assert.ok(afterSup2, "task must eventually transition to blocked");
    assert.equal(afterSup2.status, "blocked", "task must transition atomically to blocked");
    assert.equal(afterSup2.autoResumeBlocked, true, "auto-resume must be hard-blocked");
    assert.equal(afterSup2.milestone_attempts?.["M1"], 2, "cumulative attempts persisted as 2");

    // Verify linked thread ALSO transitioned atomically to blocked (never left active)
    const threadAfter = await threadStore.getThread(thread.id);
    assert.ok(threadAfter, "linked thread must exist");
    assert.equal(
      threadAfter.status,
      "blocked",
      "linked thread must transition atomically to blocked"
    );
    assert.equal(threadAfter.autoResumeBlocked, true);

    // Verify EXACTLY ONE structured blocker record landed in task.journal
    const blockerEntries = afterSup2.journal.filter((j) => j.action === "circuit_breaker_blocked");
    assert.equal(
      blockerEntries.length,
      1,
      "must land exactly one structured blocker record in journal"
    );
    const rec = blockerEntries[0].data as CircuitBreakerBlockerRecord;
    assert.equal(rec.milestone, "M1");
    assert.equal(rec.cumulative_attempts, 2);
    assert.ok(rec.signature, "blocker record must carry a failure signature");
    assert.equal(rec.command, failGateCmd);
    assert.ok(rec.stderr_excerpt.includes("AssertionError"));
    assert.ok(
      rec.git_diff_stat.includes("README.md"),
      `expected git diff --stat, got: ${rec.git_diff_stat}`
    );

    // Verify ZERO further attempts after a supervisor restart on the blocked task
    const sup3 = new OvernightSupervisor({
      checkpointDirectory: chkDir,
      threadsDirectory: threadsDir,
    });
    sup3.resumeTask(taskId);
    const reloadedBlocked = await sup3.resumeTaskFromCheckpoint(taskId);
    assert.ok(reloadedBlocked, "checkpoint must exist on disk after restart");
    assert.equal(
      reloadedBlocked.milestone_attempts?.["M1"],
      2,
      "attempts MUST NOT reset on supervisor restart"
    );

    const modelCallsAtBlock = modelCalls;
    const afterSup3 = await sup3.executeTaskWithRecovery(reloadedBlocked, {
      repoRoot: repoDir,
      threadsDirectory: threadsDir,
      agentModelClient,
      agentVerifier,
    });
    assert.equal(afterSup3.status, "blocked", "blocked task stays blocked");
    assert.equal(
      modelCalls,
      modelCallsAtBlock,
      "blocked task must execute 0 further attempts"
    );

    // Verify ZERO further auto-resumes from inAppSupervisor
    let dispatchedResumes = 0;
    const staleBlockedThread = {
      ...threadAfter,
      updatedAt: new Date(Date.now() - STALL_WINDOW_MS - 60_000).toISOString(),
    };
    const supOutcome = superviseStalledThread(staleBlockedThread, {
      now: Date.now(),
      threadAdapter: {
        saveThread: () => {},
        createFreshThread: () => {
          throw new Error("must never create fresh resume thread for blocked task");
        },
        dispatchTurn: () => {
          dispatchedResumes++;
        },
      },
      jobStore: {
        hasBankedState: () => true,
        getAutoResumeCount: () => 0,
        incrementAutoResumeCount: () => 1,
        markNeedsAttention: () => {},
        isAutoResumeBlocked: () => true,
      },
    });
    assert.equal(supOutcome.action, "needs_attention");
    assert.equal(dispatchedResumes, 0, "blocked task must trigger 0 auto-resumes");
  });

  it("enforces max cumulative milestone attempts cap with distinct failure signatures", async () => {
    const repoDir = makeTempGitRepo("breaker-caps-repo-");
    const chkDir = makeTempDir("breaker-caps-chk-");
    const threadsDir = makeTempDir("breaker-caps-threads-");

    // Each gate run fails with a UNIQUE signature (counter changes the output),
    // so only the max-attempts cap — not the repeat-signature breaker — fires.
    const failGateCmd = "node caps-counter.js";
    fs.writeFileSync(
      path.join(repoDir, "caps-counter.js"),
      [
        'const fs = require("fs");',
        'const file = ".attempt-count";',
        'const prev = fs.existsSync(file) ? parseInt(fs.readFileSync(file, "utf8"), 10) : 0;',
        'const n = (Number.isNaN(prev) ? 0 : prev) + 1;',
        'fs.writeFileSync(file, String(n));',
        'process.stderr.write("AssertionError: unique failure #" + n);',
        'process.exit(1);',
      ].join("\n"),
      "utf8"
    );

    const taskId = `task-attempt-cap-${Date.now()}`;
    const attemptTask: TaskManifest = {
      taskId,
      goal: "Verify max 4 attempts cap",
      toolchain: "node:22",
      branchName: "feat/attempt-cap",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Distinct failures",
          description: "Each attempt fails differently",
          acceptanceCriteria: [
            {
              id: "AC-1",
              assertion: "gate always fails uniquely",
              command: failGateCmd,
            },
          ],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    type RecoveryOutcome = Awaited<ReturnType<OvernightSupervisor["executeTaskWithRecovery"]>>;
    let attemptRes: RecoveryOutcome | undefined;
    for (let i = 0; i <= MAX_MILESTONE_ATTEMPTS + 1 && !attemptRes; i++) {
      const sup = new OvernightSupervisor({ checkpointDirectory: chkDir });
      let taskArg = attemptTask;
      if (i > 0) {
        sup.resumeTask(taskId);
        const reloaded = await sup.resumeTaskFromCheckpoint(taskId);
        assert.ok(reloaded, "checkpoint must exist on disk after each attempt");
        taskArg = reloaded;
        taskArg.status = "active";
      }
      const outcome = await sup.executeTaskWithRecovery(taskArg, {
        repoRoot: repoDir,
        threadsDirectory: threadsDir,
        agentModelClient,
        agentVerifier,
      });
      if (outcome.status === "blocked") {
        attemptRes = outcome;
      }
    }

    assert.ok(attemptRes, "task must eventually transition to blocked");
    assert.equal(attemptRes.status, "blocked");
    assert.equal(attemptRes.milestone_attempts?.["M1"], MAX_MILESTONE_ATTEMPTS);
    assert.equal(attemptRes.blockedRecord?.trigger, "max_milestone_attempts");
  });
});