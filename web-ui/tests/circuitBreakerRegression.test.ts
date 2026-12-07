import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import {
  OvernightSupervisor,
  MAX_MILESTONE_ATTEMPTS,
  MAX_MILESTONE_BANK_COMMITS,
  type CircuitBreakerBlockerRecord,
} from "../lib/subagents/supervisor";
import { buildStructuredDiagnosticVerdict } from "../lib/subagents/diagnosticVerdict";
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

  it("preserves attempts across a simulated supervisor restart and trips to blocked on the 2nd identical signature with zero further resumes", async () => {
    const repoDir = makeTempGitRepo("breaker-repo-");
    const chkDir = makeTempDir("breaker-chk-");
    const threadsDir = makeTempDir("breaker-threads-");

    // Seed a modified file so git diff --stat has concrete evidence
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Init\nmodified line\n", "utf8");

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
              command: "npx tsx --test tests/jobs.test.ts",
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

    const failingOutput = [
      "not ok 1 - jobs queue creates pending entry",
      "  AssertionError [ERR_ASSERTION]: Expected 'done' to equal 'queued'",
      "    at tests/jobs.test.ts:18:12",
    ].join("\n");
    const deterministicVerdict = buildStructuredDiagnosticVerdict({
      command: "npx tsx --test tests/jobs.test.ts",
      exitCode: 1,
      output: failingOutput,
      repoRoot: repoDir,
    });

    // --- Supervisor #1: runs attempt 1, hits failing gate once, then simulates process kill/restart ---
    const sup1 = new OvernightSupervisor({
      checkpointDirectory: chkDir,
      threadsDirectory: threadsDir,
    });
    const abortCtrl = new AbortController();
    let sup1Calls = 0;
    const afterSup1 = await sup1.executeTaskWithRecovery(initialTask, {
      repoRoot: repoDir,
      threadsDirectory: threadsDir,
      signal: abortCtrl.signal,
      stepExecutor: async (m, _attempt, ctx) => {
        sup1Calls++;
        const breakerRes = ctx?.recordFailureVerdict?.({
          milestoneId: m.id,
          verdict: deterministicVerdict,
        });
        assert.equal(
          breakerRes?.tripped,
          false,
          "1st signature occurrence must not trip K=2 breaker yet"
        );
        // Simulate supervisor kill/restart right after attempt 1 is persisted
        sup1.pauseTask(initialTask, "Simulated supervisor restart");
        return {
          status: "failed",
          diagnostics: deterministicVerdict,
          reason: "Gate failed on attempt 1",
        };
      },
    });
    assert.equal(sup1Calls, 1);
    assert.equal(afterSup1.milestone_attempts?.["M1"], 1, "attempt 1 persisted");
    assert.deepEqual(afterSup1.milestone_failure_signatures?.["M1"], [
      deterministicVerdict.failure_signature,
    ]);

    // --- Supervisor #2 (fresh instance after restart): reloads from disk checkpoint ---
    const sup2 = new OvernightSupervisor({
      checkpointDirectory: chkDir,
      threadsDirectory: threadsDir,
    });
    sup2.resumeTask(taskId);
    const reloaded = await sup2.resumeTaskFromCheckpoint(taskId);
    assert.ok(reloaded, "checkpoint must exist on disk after restart");
    reloaded.status = "active";
    assert.equal(
      reloaded.milestone_attempts?.["M1"],
      1,
      "attempts MUST NOT reset on supervisor restart"
    );

    let sup2Calls = 0;
    const afterSup2 = await sup2.executeTaskWithRecovery(reloaded, {
      repoRoot: repoDir,
      threadsDirectory: threadsDir,
      stepExecutor: async (m, cumulativeAttempt, ctx) => {
        sup2Calls++;
        assert.equal(
          cumulativeAttempt,
          2,
          "attempt counter must continue cumulatively at 2 after restart"
        );
        const breakerRes = ctx?.recordFailureVerdict?.({
          milestoneId: m.id,
          verdict: deterministicVerdict,
        });
        assert.equal(
          breakerRes?.tripped,
          true,
          "2nd consecutive identical signature must trip breaker"
        );
        return {
          status: "failed",
          circuitBreakerTripped: true,
          circuitBreakerTrigger: breakerRes?.trigger,
          diagnostics: deterministicVerdict,
          reason: breakerRes?.reason,
        };
      },
    });

    assert.equal(sup2Calls, 1, "must stop immediately after 2nd identical signature");
    assert.equal(afterSup2.status, "blocked", "task must transition atomically to blocked");
    assert.equal(afterSup2.autoResumeBlocked, true, "auto-resume must be hard-blocked");
    assert.equal(afterSup2.milestone_attempts?.["M1"], 2, "cumulative attempts persisted as 2");
    assert.ok(
      (afterSup2.task_resume_count ?? 0) >= 1,
      "task_resume_count must increment on restart"
    );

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
    assert.equal(rec.signature, deterministicVerdict.failure_signature);
    assert.equal(rec.command, "npx tsx --test tests/jobs.test.ts");
    assert.ok(rec.stderr_excerpt.includes("AssertionError"));
    assert.ok(
      rec.git_diff_stat.includes("README.md"),
      `expected git diff --stat, got: ${rec.git_diff_stat}`
    );

    // Verify ZERO further attempts if executeTaskWithRecovery is called again
    let sup3Calls = 0;
    const afterSup3 = await sup2.executeTaskWithRecovery(afterSup2, {
      repoRoot: repoDir,
      threadsDirectory: threadsDir,
      stepExecutor: async () => {
        sup3Calls++;
        return { status: "completed", gitSha: "should-not-run" };
      },
    });
    assert.equal(sup3Calls, 0, "blocked task must execute 0 further attempts");
    assert.equal(afterSup3.status, "blocked");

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

  it("enforces max 4 cumulative milestone attempts and max 12 bank commits caps", async () => {
    const chkDir = makeTempDir("breaker-caps-chk-");
    const sup = new OvernightSupervisor({ checkpointDirectory: chkDir });
    const nowIso = new Date().toISOString();

    // 1. Cumulative attempts cap (4) with distinct signatures each time
    const attemptTask: TaskManifest = {
      taskId: `task-attempt-cap-${Date.now()}`,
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
          acceptanceCriteria: [],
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

    let attemptExecCalls = 0;
    const attemptRes = await sup.executeTaskWithRecovery(attemptTask, {
      stepExecutor: async (_m, cumulativeAttempt) => {
        attemptExecCalls++;
        const v = buildStructuredDiagnosticVerdict({
          command: "npm test",
          exitCode: 1,
          output: `AssertionError: unique failure #${cumulativeAttempt} at src/a.ts:${cumulativeAttempt}:1`,
        });
        return { status: "failed", diagnostics: v, reason: `fail ${cumulativeAttempt}` };
      },
    });

    assert.equal(attemptExecCalls, MAX_MILESTONE_ATTEMPTS);
    assert.equal(attemptRes.status, "blocked");
    assert.equal(attemptRes.milestone_attempts?.["M1"], MAX_MILESTONE_ATTEMPTS);
    assert.equal(attemptRes.blockedRecord?.trigger, "max_milestone_attempts");

    // 2. Max 12 bank commits cap
    const bankTask: TaskManifest = {
      ...attemptTask,
      taskId: `task-bank-cap-${Date.now()}`,
      status: "active",
      milestones: [
        {
          id: "M1",
          title: "High bank churn",
          description: "Banks too many commits without passing",
          acceptanceCriteria: [],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      journal: [],
      milestone_attempts: undefined,
      milestone_bank_commits: undefined,
      milestone_failure_signatures: undefined,
      autoResumeBlocked: undefined,
      blockedRecord: undefined,
    };

    const bankRes = await sup.executeTaskWithRecovery(bankTask, {
      stepExecutor: async (m, _attempt, ctx) => {
        for (let i = 1; i <= MAX_MILESTONE_BANK_COMMITS; i++) {
          ctx?.recordBank?.({
            milestoneId: m.id,
            files: ["src/churn.ts"],
            commitSha: `sha-${i}-${"0".repeat(36)}`.slice(0, 40),
            message: `wip: churn ${i}`,
          });
        }
        const gate = ctx?.canBankCommit?.(m.id);
        assert.equal(gate?.allowed, false, "13th bank commit must be denied by max 12 cap");
        return {
          status: "failed",
          circuitBreakerTripped: true,
          circuitBreakerTrigger: "max_bank_commits",
          reason: gate?.reason,
        };
      },
    });

    assert.equal(bankRes.status, "blocked");
    assert.equal(bankRes.milestone_bank_commits?.["M1"], MAX_MILESTONE_BANK_COMMITS);
    assert.equal(bankRes.blockedRecord?.trigger, "max_bank_commits");
  });
});
