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
import { createHostServer } from "../../host-bridge/server";
import { cancelHostBridgeOwnerJobs, executeHostTool } from "../lib/hostMode";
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
                  rawArguments: JSON.stringify({ summary: "done", no_changes_needed: true }),
                  arguments: { summary: "done", no_changes_needed: true },
                },
              ],
              usage: { promptTokens: 110, completionTokens: 10, totalTokens: 120 },
            };
          },
        });
        // finish passes no_changes_needed: true so verification succeeds after transient retries.
        assert.equal(res.status, "finished");
        assert.ok(attempts >= 4);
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

  it(
    "cancels an in-flight direct /execute host_run_powershell command tree and executor via ownerKey",
    {
      skip: process.platform !== "win32" ? "Windows PowerShell test" : false,
    },
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-watchdog-cancel-"));
      const cpDir = path.join(tmpDir, "cp");
      const threadsDir = path.join(tmpDir, "threads");
      const jobsDir = path.join(tmpDir, "jobs");
      const pidFile = path.join(tmpDir, "child.pid");
      fs.mkdirSync(cpDir, { recursive: true });
      fs.mkdirSync(threadsDir, { recursive: true });
      fs.mkdirSync(jobsDir, { recursive: true });

      const secret = "watchdog-owner-cancel-test-secret-key-32chars-min";
      const hostServer = createHostServer({
        port: 0,
        sharedSecret: secret,
        jobsDir,
        allowUnattendedGit: false,
      });
      const prevRunnerUrl = process.env.HOST_RUNNER_URL;
      const prevRunnerSecret = process.env.HOST_RUNNER_SHARED_SECRET;
      const prevSettings = getHostSettings();
      const abortController = new AbortController();

      const isPidAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (err: unknown) {
          return (err as { code?: string })?.code === "EPERM";
        }
      };

      try {
        await hostServer.start();
        const addr = hostServer.server.address();
        assert.ok(addr && typeof addr === "object");
        process.env.HOST_RUNNER_URL = `http://127.0.0.1:${addr.port}`;
        process.env.HOST_RUNNER_SHARED_SECRET = secret;
        setHostSettings({ ...prevSettings, hostAccessEnabled: true });

        const taskId = "task-watchdog-owner-cancel-1";
        const staleIso = new Date(Date.now() - 900_000).toISOString();
        const store = new ThreadStore(threadsDir);
        const thread = store.createThread({
          model: "swift-qwen4",
          initialPrompt: "Run long command",
          scope: "HOST",
          hostAccess: true,
        });
        const threadPath = path.join(threadsDir, `${thread.id}.json`);
        const threadJson = JSON.parse(fs.readFileSync(threadPath, "utf8")) as Record<
          string,
          unknown
        >;
        threadJson.updatedAt = staleIso;
        threadJson.createdAt = staleIso;
        fs.writeFileSync(threadPath, JSON.stringify(threadJson), "utf8");
        const task = makeBaseTask({
          taskId,
          threadId: thread.id,
          status: "active",
          updatedAt: staleIso,
          startedAt: staleIso,
        });
        fs.writeFileSync(
          path.join(cpDir, `${taskId}-checkpoint.json`),
          JSON.stringify(task),
          "utf8"
        );
        saveAgentRecoveryState(
          cpDir,
          makeBaseState({
            taskId,
            threadId: thread.id,
            lastActivityAt: staleIso,
          })
        );

        // Start an in-flight synchronous /execute host_run_powershell command with ownerKey=taskId
        // that spawns a child node sleeper and records its PID to disk.
        const escapedPidFile = pidFile.replace(/'/g, "''");
        const escapedNode = process.execPath.replace(/'/g, "''");
        const execPromise = executeHostTool(
          "host_run_powershell",
          {
            command: `$p = Start-Process -FilePath '${escapedNode}' -ArgumentList '-e','setTimeout(()=>{},60000)' -PassThru -WindowStyle Hidden; [IO.File]::WriteAllText('${escapedPidFile}', [string]$p.Id); Start-Sleep -Seconds 60`,
            timeoutSeconds: 90,
          },
          undefined,
          undefined,
          undefined,
          {
            ownerKey: taskId,
            signal: abortController.signal,
          }
        );

        // Wait up to 15s for the child node process PID file to appear and confirm it's alive.
        const waitDeadline = Date.now() + 15_000;
        let childPid = 0;
        while (Date.now() < waitDeadline) {
          if (fs.existsSync(pidFile)) {
            const parsed = Number(fs.readFileSync(pidFile, "utf8").trim());
            if (Number.isInteger(parsed) && parsed > 0) {
              childPid = parsed;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.ok(childPid > 0, "Expected child node process PID file to be created");
        assert.equal(
          isPidAlive(childPid),
          true,
          "Expected child node process to be alive before cancel"
        );

        let executorAborted = false;
        let cancelledCount = 0;
        let resumedAfterCancel = false;
        const watchdog = new DirectTaskWatchdog({
          checkpointDir: cpDir,
          threadsDir,
          stallWindowMs: 60_000,
          isTaskActive: () => true,
          abortTask: () => {
            executorAborted = true;
            abortController.abort();
          },
          cancelHostOwnerJobs: async (ownerKey) => {
            const count = await cancelHostBridgeOwnerJobs(ownerKey);
            cancelledCount = count;
            return count;
          },
          getHostSettingsEnabled: () => true,
          launchDirectResume: async () => {
            resumedAfterCancel = true;
          },
        });

        const acted = await watchdog.sweepStalledTasks();
        const execResult = await execPromise;

        assert.equal(acted, 1, "Watchdog sweep should act on the stalled task");
        assert.equal(executorAborted, true, "Watchdog must abort the active executor");
        assert.equal(
          resumedAfterCancel,
          true,
          "Watchdog should schedule recovery after cancelling"
        );
        assert.equal(execResult.success, false, "Cancelled host command must not report success");
        assert.equal(execResult.cancelled, true, "Cancelled host command must set cancelled: true");
        assert.ok(cancelledCount >= 0, "cancelHostBridgeOwnerJobs should succeed without throwing");

        // Wait briefly for Windows taskkill /T /F teardown to finish reaping the child tree.
        const reapDeadline = Date.now() + 5_000;
        while (Date.now() < reapDeadline && isPidAlive(childPid)) {
          await new Promise((r) => setTimeout(r, 100));
        }
        const aliveAfter = isPidAlive(childPid);
        if (aliveAfter) {
          try {
            process.kill(childPid, "SIGKILL");
          } catch {}
        }
        assert.equal(
          aliveAfter,
          false,
          `Expected child node process (PID ${childPid}) to be terminated by ownerKey cancel`
        );
      } finally {
        await hostServer.stop();
        if (prevRunnerUrl !== undefined) process.env.HOST_RUNNER_URL = prevRunnerUrl;
        else delete process.env.HOST_RUNNER_URL;
        if (prevRunnerSecret !== undefined)
          process.env.HOST_RUNNER_SHARED_SECRET = prevRunnerSecret;
        else delete process.env.HOST_RUNNER_SHARED_SECRET;
        setHostSettings(prevSettings);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it(
    "direct POST /jobs/cancel-owner cancels an active synchronous /execute host_run_powershell command",
    {
      skip: process.platform !== "win32" ? "Windows PowerShell test" : false,
    },
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-sync-cancel-owner-"));
      const jobsDir = path.join(tmpDir, "jobs");
      const markerFile = path.join(tmpDir, "started.txt");
      fs.mkdirSync(jobsDir, { recursive: true });

      const secret = "sync-cancel-owner-direct-test-secret-32chars-min";
      const hostServer = createHostServer({
        port: 0,
        sharedSecret: secret,
        jobsDir,
        allowUnattendedGit: false,
      });
      const prevRunnerUrl = process.env.HOST_RUNNER_URL;
      const prevRunnerSecret = process.env.HOST_RUNNER_SHARED_SECRET;
      const prevSettings = getHostSettings();
      try {
        await hostServer.start();
        const addr = hostServer.server.address();
        assert.ok(addr && typeof addr === "object");
        process.env.HOST_RUNNER_URL = `http://127.0.0.1:${addr.port}`;
        process.env.HOST_RUNNER_SHARED_SECRET = secret;
        setHostSettings({ ...prevSettings, hostAccessEnabled: true });

        const ownerKey = "task-sync-direct-cancel-1";
        const escapedMarker = markerFile.replace(/'/g, "''");
        const execPromise = executeHostTool(
          "host_run_powershell",
          {
            command: `[IO.File]::WriteAllText('${escapedMarker}', 'ready'); Start-Sleep -Seconds 60`,
            timeoutSeconds: 90,
          },
          undefined,
          undefined,
          undefined,
          { ownerKey }
        );

        const waitDeadline = Date.now() + 15_000;
        while (Date.now() < waitDeadline && !fs.existsSync(markerFile)) {
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(fs.existsSync(markerFile), true, "Expected PowerShell command to start");

        const cancelledCount = await cancelHostBridgeOwnerJobs(ownerKey);
        const execResult = await execPromise;
        assert.equal(
          cancelledCount,
          1,
          "POST /jobs/cancel-owner must report 1 cancelled sync exec"
        );
        assert.equal(execResult.success, false);
        assert.equal(execResult.cancelled, true);
      } finally {
        await hostServer.stop();
        if (prevRunnerUrl !== undefined) process.env.HOST_RUNNER_URL = prevRunnerUrl;
        else delete process.env.HOST_RUNNER_URL;
        if (prevRunnerSecret !== undefined)
          process.env.HOST_RUNNER_SHARED_SECRET = prevRunnerSecret;
        else delete process.env.HOST_RUNNER_SHARED_SECRET;
        setHostSettings(prevSettings);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );
});
