import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildColdRecoveryCapsule,
  getAgentStatePath,
  loadAgentRecoveryState,
  repairCrashedMessageTail,
  saveAgentRecoveryState,
  type AgentRecoveryState,
} from "../lib/agent/recoveryState";
import { DirectTaskWatchdog, MAX_CONSECUTIVE_UNPROGRESSED_RESUMES } from "../lib/agent/watchdog";
import { runAgentLoop } from "../lib/agent/loop";
import { getHostSettings, setHostSettings } from "../lib/hostSettings";
import { ThreadStore } from "../lib/threads/threadStore";
import type { TaskManifest } from "../lib/subagents/types";

function makeBaseState(overrides: Partial<AgentRecoveryState> = {}): AgentRecoveryState {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    taskId: "task-rec-1",
    goal: "Build candy feature",
    scope: "HOST",
    hostAccess: true,
    worktreeRoot: os.tmpdir(),
    progressFile: "docs/progress.md",
    turn: 5,
    resumeGeneration: 0,
    consecutiveResumesWithoutProgress: 0,
    startedAt: now,
    lastActivityAt: now,
    lastProgressTurn: 4,
    lastSnapshotHash: "snap-1",
    staleTurns: 1,
    nudgeSentForCurrentIdleWindow: false,
    hostMutatedPaths: ["C:\\repo\\index.html"],
    hostMutationDigests: { "C:\\repo\\index.html": "abc" },
    hostEvidence: ["docs/progress.md"],
    recentActions: [],
    compactionRearmFloorChars: 0,
    compactions: 0,
    usage: {
      promptTokens: 5000,
      cachedTokens: 4500,
      completionTokens: 200,
      reasoningTokens: 40,
      totalTokens: 5200,
      roundPromptTokens: [5000],
    },
    ...overrides,
  };
}

function makeBaseTask(overrides: Partial<TaskManifest> = {}): TaskManifest {
  const now = new Date().toISOString();
  return {
    taskId: "task-rec-1",
    goal: "Build candy feature",
    toolchain: "node:22",
    branchName: "feat/rec-1",
    scope: "HOST",
    hostAccess: true,
    status: "active",
    milestones: [],
    currentMilestoneIndex: 0,
    checkpoints: [],
    ambiguityFlags: [],
    journal: [],
    startedAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("Agent crash recovery state, watchdog restart/resume, and transient recovery", () => {
  it("round-trips atomic recovery state, repairs dangling mid-tool call, and quarantines corrupt JSON", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-rec-state-"));
    try {
      const state = makeBaseState({
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "goal" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_mid_crash",
                type: "function",
                function: { name: "host_read_file", arguments: '{"path":"C:\\\\a.txt"}' },
              },
            ],
          },
        ],
      });
      const filePath = saveAgentRecoveryState(tmpDir, state);
      assert.ok(fs.existsSync(filePath));

      const loaded = loadAgentRecoveryState(tmpDir, state.taskId);
      assert.ok(loaded);
      assert.equal(loaded.turn, 5);
      assert.deepEqual(loaded.hostMutatedPaths, ["C:\\repo\\index.html"]);
      assert.equal(loaded.usage.cachedTokens, 4500);

      const repaired = repairCrashedMessageTail(loaded.messages);
      assert.ok(repaired);
      assert.equal(repaired.length, 4);
      assert.equal(repaired[3].role, "tool");
      assert.ok(
        repaired[3].role === "tool" &&
          repaired[3].tool_call_id === "call_mid_crash" &&
          repaired[3].content.includes("Interrupted by crash/restart")
      );

      const capsule = buildColdRecoveryCapsule(
        makeBaseState({ resumeGeneration: 2, lastError: "pod restarted" }),
        "## Step 3 done"
      );
      assert.match(capsule, /RESUME #2/);
      assert.match(capsule, /pod restarted/);
      assert.match(capsule, /Step 3 done/);

      // Corrupt JSON is quarantined without throwing.
      const corruptId = "task-corrupt";
      fs.writeFileSync(getAgentStatePath(tmpDir, corruptId), "{not valid json", "utf8");
      const corruptLoaded = loadAgentRecoveryState(tmpDir, corruptId);
      assert.equal(corruptLoaded, null);
      const entries = fs.readdirSync(tmpDir);
      assert.ok(entries.some((e) => e.startsWith("task-corrupt-agent-state.json.corrupt-")));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("boot-time watchdog resumes interrupted active direct tasks and respects user-stopped/paused/completed/blocked", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-watchdog-boot-"));
    const cpDir = path.join(tmpDir, "cp");
    const threadsDir = path.join(tmpDir, "threads");
    fs.mkdirSync(cpDir, { recursive: true });
    fs.mkdirSync(threadsDir, { recursive: true });
    try {
      const writeTask = (task: TaskManifest) => {
        fs.writeFileSync(
          path.join(cpDir, `${task.taskId}-checkpoint.json`),
          JSON.stringify(task),
          "utf8"
        );
      };
      writeTask(makeBaseTask({ taskId: "task-active", status: "active" }));
      saveAgentRecoveryState(cpDir, makeBaseState({ taskId: "task-active" }));

      writeTask(makeBaseTask({ taskId: "task-stopped", status: "stopped" }));
      writeTask(makeBaseTask({ taskId: "task-paused", status: "paused" }));
      writeTask(makeBaseTask({ taskId: "task-completed", status: "completed" }));
      writeTask(makeBaseTask({ taskId: "task-blocked", status: "blocked" }));
      writeTask(makeBaseTask({ taskId: "task-needs-ev", status: "needs-evidence" }));

      const resumed: string[] = [];
      const watchdog = new DirectTaskWatchdog({
        checkpointDir: cpDir,
        threadsDir,
        isTaskActive: () => false,
        getHostSettingsEnabled: () => true,
        launchDirectResume: async (req) => {
          resumed.push(`${req.task.taskId}:gen=${req.recoveryState.resumeGeneration}`);
        },
      });
      const count = await watchdog.recoverInterruptedOnBoot();
      assert.equal(count, 1);
      assert.deepEqual(resumed, ["task-active:gen=1"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("stall sweep spares slow-but-active tasks and aborts+cancels+resumes genuinely stalled tasks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-watchdog-stall-"));
    const cpDir = path.join(tmpDir, "cp");
    const threadsDir = path.join(tmpDir, "threads");
    fs.mkdirSync(cpDir, { recursive: true });
    fs.mkdirSync(threadsDir, { recursive: true });
    try {
      const baseNow = 1_700_000_000_000;
      const slowTask = makeBaseTask({ taskId: "task-slow" });
      const stalledTask = makeBaseTask({ taskId: "task-stalled" });
      fs.writeFileSync(
        path.join(cpDir, "task-slow-checkpoint.json"),
        JSON.stringify(slowTask),
        "utf8"
      );
      fs.writeFileSync(
        path.join(cpDir, "task-stalled-checkpoint.json"),
        JSON.stringify(stalledTask),
        "utf8"
      );
      saveAgentRecoveryState(cpDir, makeBaseState({ taskId: "task-slow" }));
      saveAgentRecoveryState(cpDir, makeBaseState({ taskId: "task-stalled" }));

      const aborted: string[] = [];
      const cancelledOwner: string[] = [];
      const resumed: string[] = [];
      const watchdog = new DirectTaskWatchdog({
        checkpointDir: cpDir,
        threadsDir,
        stallWindowMs: 600_000,
        now: () => baseNow,
        isTaskActive: () => true,
        getLatestActivityMs: (task) =>
          task.taskId === "task-slow" ? baseNow - 590_000 : baseNow - 610_000,
        abortTask: (taskId) => {
          aborted.push(taskId);
        },
        cancelHostOwnerJobs: async (ownerKey) => {
          cancelledOwner.push(ownerKey);
          return 1;
        },
        getHostSettingsEnabled: () => true,
        launchDirectResume: async (req) => {
          resumed.push(req.task.taskId);
        },
      });
      const count = await watchdog.sweepStalledTasks();
      assert.equal(count, 1);
      assert.deepEqual(aborted, ["task-stalled"]);
      assert.deepEqual(cancelledOwner, ["task-stalled"]);
      assert.deepEqual(resumed, ["task-stalled"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("resets consecutiveResumesWithoutProgress on progress, and blocks fail-closed after 3 unprogressed resumes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-watchdog-cap-"));
    const cpDir = path.join(tmpDir, "cp");
    const threadsDir = path.join(tmpDir, "threads");
    fs.mkdirSync(cpDir, { recursive: true });
    fs.mkdirSync(threadsDir, { recursive: true });
    try {
      const task = makeBaseTask({ taskId: "task-cap" });
      fs.writeFileSync(path.join(cpDir, "task-cap-checkpoint.json"), JSON.stringify(task), "utf8");
      saveAgentRecoveryState(cpDir, makeBaseState({ taskId: "task-cap" }));

      let launches = 0;
      const watchdog = new DirectTaskWatchdog({
        checkpointDir: cpDir,
        threadsDir,
        maxUnprogressedResumes: MAX_CONSECUTIVE_UNPROGRESSED_RESUMES,
        isTaskActive: () => false,
        getHostSettingsEnabled: () => true,
        launchDirectResume: async () => {
          launches += 1;
        },
      });

      // 3 crashes with zero progress succeed in resuming; 4th transitions fail-closed to blocked.
      assert.equal(await watchdog.recoverInterruptedOnBoot(), 1);
      assert.equal(await watchdog.recoverInterruptedOnBoot(), 1);
      assert.equal(await watchdog.recoverInterruptedOnBoot(), 1);
      assert.equal(await watchdog.recoverInterruptedOnBoot(), 0);
      assert.equal(launches, 3);

      const finalTask = JSON.parse(
        fs.readFileSync(path.join(cpDir, "task-cap-checkpoint.json"), "utf8")
      ) as TaskManifest;
      assert.equal(finalTask.status, "blocked");
      assert.equal(finalTask.autoResumeBlocked, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("retries transient LLM errors in-place and resets recovery budget on forward progress", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-transient-"));
    const cpDir = path.join(tmpDir, "cp");
    fs.mkdirSync(cpDir, { recursive: true });
    try {
      const prev = getHostSettings();
      setHostSettings({ ...prev, hostAccessEnabled: true });
      try {
        let attempts = 0;
        let progressCalls = 0;
        const resumeState = makeBaseState({
          taskId: "task-transient",
          consecutiveResumesWithoutProgress: 2,
          resumeGeneration: 2,
          worktreeRoot: tmpDir,
          lastSnapshotHash: "old-hash",
        });
        const res = await runAgentLoop({
          worktreeRoot: tmpDir,
          taskGoal: "Recover from ECONNREFUSED",
          scope: "HOST",
          hostAccess: true,
          taskId: "task-transient",
          checkpointDir: cpDir,
          resumeState,
          retryBackoffMs: [5, 5],
          onProgress: () => {
            progressCalls += 1;
          },
          hostToolExecutor: async () => ({ success: true, path: "C:\\a.txt" }),
          modelClient: async () => {
            attempts += 1;
            if (attempts <= 2) {
              throw new Error("fetch failed: ECONNREFUSED 127.0.0.1:8080");
            }
            if (attempts === 3) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "hw_1",
                    name: "host_write_file",
                    rawArguments: JSON.stringify({ path: "C:\\a.txt", content: "ok" }),
                    arguments: { path: "C:\\a.txt", content: "ok" },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
              };
            }
            return {
              content: "",
              toolCalls: [
                {
                  id: "fin_1",
                  name: "finish",
                  rawArguments: JSON.stringify({ summary: "done" }),
                  arguments: { summary: "done" },
                },
              ],
              usage: { promptTokens: 110, completionTokens: 10, totalTokens: 120 },
            };
          },
        });
        assert.equal(res.status, "finished");
        assert.equal(attempts, 4);
        assert.ok(progressCalls >= 1);

        const persisted = loadAgentRecoveryState(cpDir, "task-transient");
        assert.ok(persisted);
        assert.equal(persisted.consecutiveResumesWithoutProgress, 0);
      } finally {
        setHostSettings(prev);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces monotonic host denial across tampered recovery state and disabled host settings", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-watchdog-sec-"));
    const cpDir = path.join(tmpDir, "cp");
    const threadsDir = path.join(tmpDir, "threads");
    fs.mkdirSync(cpDir, { recursive: true });
    fs.mkdirSync(threadsDir, { recursive: true });
    try {
      const store = new ThreadStore(threadsDir);
      const thread = store.createThread({
        model: "swift-qwen4",
        initialPrompt: "Scheduled task",
        isScheduled: true,
        scope: "HOST",
        hostAccess: false,
      });
      const task = makeBaseTask({
        taskId: "task-sec-sched",
        threadId: thread.id,
        isScheduled: false,
        hostAccess: true,
      });
      fs.writeFileSync(
        path.join(cpDir, "task-sec-sched-checkpoint.json"),
        JSON.stringify(task),
        "utf8"
      );
      // Tampered recovery state claims isScheduled: false and hostAccess: true.
      saveAgentRecoveryState(
        cpDir,
        makeBaseState({
          taskId: "task-sec-sched",
          threadId: thread.id,
          isScheduled: false,
          hostAccess: true,
        })
      );

      let seenHostAccess: boolean | undefined;
      let seenScheduled: boolean | undefined;
      const watchdog = new DirectTaskWatchdog({
        checkpointDir: cpDir,
        threadsDir,
        isTaskActive: () => false,
        getHostSettingsEnabled: () => true,
        launchDirectResume: async (req) => {
          seenHostAccess = req.effectiveHostAccess;
          seenScheduled = req.effectiveIsScheduled;
        },
      });
      await watchdog.recoverInterruptedOnBoot();
      assert.equal(seenScheduled, true);
      assert.equal(seenHostAccess, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
