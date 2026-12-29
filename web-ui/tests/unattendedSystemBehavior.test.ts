import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHostServer } from "../../host-bridge/server";
import { runAgentLoop } from "../lib/agent/loop";
import { loadAgentRecoveryState, saveAgentRecoveryState } from "../lib/agent/recoveryState";
import { DirectTaskWatchdog } from "../lib/agent/watchdog";
import { probeHostWorkspaceState } from "../lib/agent/hostProgress";
import { getHostSettings, setHostSettings } from "../lib/hostSettings";
import { ThreadStore } from "../lib/threads/threadStore";
import type { HostToolExecutor } from "../lib/agent/tools";
import type { TaskManifest } from "../lib/subagents/types";

const BRIDGE_SECRET = "unattended-behavior-test-secret-key-32-chars-min";

function createBridgeExecutor(port: number): HostToolExecutor {
  return (tool, args) =>
    new Promise((resolve, reject) => {
      const payload = JSON.stringify({ tool, args });
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/execute",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
            "X-Host-Runner-Secret": BRIDGE_SECRET,
          },
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk.toString("utf8");
          });
          res.on("end", () => {
            try {
              resolve(JSON.parse(body) as Record<string, unknown>);
            } catch (err) {
              reject(err);
            }
          });
        }
      );
      req.on("error", reject);
      req.write(payload);
      req.end();
    });
}

async function withHostBridge(fn: (executor: HostToolExecutor) => Promise<void>): Promise<void> {
  const { server } = createHostServer({ port: 0, sharedSecret: BRIDGE_SECRET, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await fn(createBridgeExecutor(address.port));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("Unattended never-stop system behavioral suite", () => {
  it(
    "Scenario A: 65-turn game feature run survives exploration nudge, PS edit probe, timeout, mid-run crash, compaction rollover, and evidence gate",
    {
      skip: process.platform !== "win32" ? "Windows PowerShell test" : false,
    },
    async () => {
      const prevHostSettings = getHostSettings();
      setHostSettings({ ...prevHostSettings, hostAccessEnabled: true });

      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "unattended-e2e-"));
      const gameDir = path.join(tmpRoot, "game");
      const cpDir = path.join(tmpRoot, "checkpoints");
      const threadsDir = path.join(tmpRoot, "threads");
      fs.mkdirSync(gameDir, { recursive: true });
      fs.mkdirSync(cpDir, { recursive: true });
      fs.mkdirSync(threadsDir, { recursive: true });
      fs.writeFileSync(path.join(gameDir, "index.html"), "<html><body>v0</body></html>\n", "utf8");
      const tokenLogPath = path.join(cpDir, "task-e2e-tokens.jsonl");
      const progressFile = "docs/progress-feature.md";

      try {
        await withHostBridge(async (hostToolExecutor) => {
          const taskId = "task-e2e-game";
          let sawNudge = false;
          let sawTimeout = false;
          let sawEvidenceFeedback = false;
          let firstRunTurn = 0;

          // Part 1 (Turns 1..22): explore past 12 (nudge, no kill), PS edit + UTF-8, hanging verify, then simulated crash.
          const firstRunGoal = `Workspace ${gameDir} build interactive candy brick feature.`;
          const taskManifest: TaskManifest = {
            taskId,
            goal: firstRunGoal,
            toolchain: "node:22",
            branchName: "feat/candy-bricks",
            scope: "HOST",
            hostAccess: true,
            evidenceRequired: true,
            status: "active",
            milestones: [],
            currentMilestoneIndex: 0,
            checkpoints: [],
            ambiguityFlags: [],
            journal: [],
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          fs.writeFileSync(
            path.join(cpDir, `${taskId}-checkpoint.json`),
            JSON.stringify(taskManifest),
            "utf8"
          );

          await assert.rejects(
            () =>
              runAgentLoop({
                worktreeRoot: tmpRoot,
                taskGoal: firstRunGoal,
                scope: "HOST",
                hostAccess: true,
                evidenceRequired: true,
                hostWorkspaceRoot: gameDir,
                progressFile,
                taskId,
                checkpointDir: cpDir,
                tokenLogPath,
                hostToolExecutor,
                progressNudgeTurns: 12,
                idleBlockTurns: 24,
                compactionThresholdChars: 2500,
                compactionKeepRecentTurns: 3,
                retryBackoffMs: [],
                modelClient: async (req) => {
                  firstRunTurn += 1;
                  if (
                    req.messages.some(
                      (m) => m.role === "user" && m.content.includes("[PROGRESS CHECK]:")
                    )
                  ) {
                    sawNudge = true;
                  }
                  if (
                    req.messages.some(
                      (m) =>
                        m.role === "tool" &&
                        m.content.includes("TIMEOUT after 2s") &&
                        m.content.includes("CASE_1_PASS")
                    )
                  ) {
                    sawTimeout = true;
                  }

                  // Turns 1-14: exploration with UTF-8 output (em-dash + emoji).
                  if (firstRunTurn <= 14) {
                    return {
                      content: "",
                      toolCalls: [
                        {
                          id: `exp_${firstRunTurn}`,
                          name: "host_run_powershell",
                          rawArguments: JSON.stringify({
                            command: `Write-Output "explore_${firstRunTurn} — \u{1F984}"`,
                            cwd: gameDir,
                          }),
                          arguments: {
                            command: `Write-Output "explore_${firstRunTurn} — \u{1F984}"`,
                            cwd: gameDir,
                          },
                        },
                      ],
                      usage: {
                        promptTokens: 4000,
                        cachedTokens: 3800,
                        completionTokens: 40,
                        reasoningTokens: 8,
                        totalTokens: 4040,
                      },
                    };
                  }

                  // Turn 15: edit game file + create progress file via PowerShell (not host_write_file).
                  if (firstRunTurn === 15) {
                    const progPath = path.join(gameDir, progressFile).replace(/'/g, "''");
                    const htmlPath = path.join(gameDir, "index.html").replace(/'/g, "''");
                    return {
                      content: "",
                      toolCalls: [
                        {
                          id: "ps_edit_15",
                          name: "host_run_powershell",
                          rawArguments: JSON.stringify({
                            command: `New-Item -ItemType Directory -Force -Path (Split-Path '${progPath}') | Out-Null; [IO.File]::WriteAllText('${progPath}', '## Progress t15', [Text.UTF8Encoding]::new($false)); [IO.File]::WriteAllText('${htmlPath}', '<html><body>v1 candy bricks</body></html>', [Text.UTF8Encoding]::new($false))`,
                            cwd: gameDir,
                          }),
                          arguments: {
                            command: `New-Item -ItemType Directory -Force -Path (Split-Path '${progPath}') | Out-Null; [IO.File]::WriteAllText('${progPath}', '## Progress t15', [Text.UTF8Encoding]::new($false)); [IO.File]::WriteAllText('${htmlPath}', '<html><body>v1 candy bricks</body></html>', [Text.UTF8Encoding]::new($false))`,
                            cwd: gameDir,
                          },
                        },
                      ],
                      usage: {
                        promptTokens: 4500,
                        cachedTokens: 4200,
                        completionTokens: 50,
                        reasoningTokens: 10,
                        totalTokens: 4550,
                      },
                    };
                  }

                  // Turn 18: deliberately hanging verify script with leaked stdout handle.
                  if (firstRunTurn === 18) {
                    return {
                      content: "",
                      toolCalls: [
                        {
                          id: "hang_18",
                          name: "host_run_powershell",
                          rawArguments: JSON.stringify({
                            command:
                              'Write-Output "CASE_1_PASS"; [Console]::Out.Flush(); Start-Process -FilePath "node" -ArgumentList "-e","setTimeout(()=>{},60000)" -NoNewWindow | Out-Null; Start-Sleep -Seconds 60',
                            cwd: gameDir,
                            timeoutSeconds: 2,
                          }),
                          arguments: {
                            command:
                              'Write-Output "CASE_1_PASS"; [Console]::Out.Flush(); Start-Process -FilePath "node" -ArgumentList "-e","setTimeout(()=>{},60000)" -NoNewWindow | Out-Null; Start-Sleep -Seconds 60',
                            cwd: gameDir,
                            timeoutSeconds: 2,
                          },
                        },
                      ],
                      usage: {
                        promptTokens: 4600,
                        cachedTokens: 4400,
                        completionTokens: 45,
                        reasoningTokens: 6,
                        totalTokens: 4645,
                      },
                    };
                  }

                  // Turn 22: simulate unrecoverable process crash -> caught by watchdog recovery.
                  if (firstRunTurn === 22) {
                    throw new Error("SIMULATED_POD_CRASH");
                  }

                  return {
                    content: "",
                    toolCalls: [
                      {
                        id: `p1_${firstRunTurn}`,
                        name: "host_run_powershell",
                        rawArguments: JSON.stringify({
                          command: `Write-Output "build_${firstRunTurn}_${"z".repeat(400)}"`,
                          cwd: gameDir,
                        }),
                        arguments: {
                          command: `Write-Output "build_${firstRunTurn}_${"z".repeat(400)}"`,
                          cwd: gameDir,
                        },
                      },
                    ],
                    usage: {
                      promptTokens: 4600,
                      cachedTokens: 4400,
                      completionTokens: 35,
                      reasoningTokens: 5,
                      totalTokens: 4635,
                    },
                  };
                },
              }),
            /SIMULATED_POD_CRASH/
          );

          assert.equal(sawNudge, true, "turn 12 progress nudge must fire without killing the run");
          assert.equal(sawTimeout, true, "hanging verify script must return TIMEOUT + CASE_1_PASS");

          // Part 2: DirectTaskWatchdog.recoverInterruptedOnBoot() picks up persisted state & resumes to turn 65!
          let resumedResult: Awaited<ReturnType<typeof runAgentLoop>> | undefined;
          let resumedGen = 0;
          const watchdog = new DirectTaskWatchdog({
            checkpointDir: cpDir,
            threadsDir,
            isTaskActive: () => false,
            getHostSettingsEnabled: () => true,
            launchDirectResume: async (req) => {
              resumedGen = req.recoveryState.resumeGeneration;
              let turn = req.recoveryState.turn;
              // Remove evidence files right before turn 63 premature finish to prove feedback loop.
              const reportPath = path.join(gameDir, "docs", "report.json");
              const shotPath = path.join(gameDir, "docs", "phone_light.png");
              resumedResult = await runAgentLoop({
                worktreeRoot: tmpRoot,
                taskGoal: firstRunGoal,
                scope: "HOST",
                hostAccess: true,
                evidenceRequired: true,
                hostWorkspaceRoot: gameDir,
                progressFile,
                taskId,
                checkpointDir: cpDir,
                tokenLogPath,
                resumeState: req.recoveryState,
                hostToolExecutor,
                progressNudgeTurns: 12,
                idleBlockTurns: 24,
                compactionThresholdChars: 2500,
                compactionKeepRecentTurns: 3,
                modelClient: async (modelReq) => {
                  turn += 1;
                  if (
                    modelReq.messages.some(
                      (m) => m.role === "tool" && m.content.includes("EVIDENCE REQUIRED")
                    )
                  ) {
                    sawEvidenceFeedback = true;
                  }
                  if (turn < 63) {
                    // Periodically touch progress file every 10 turns so staleTurns stays well below 24.
                    if (turn % 10 === 0) {
                      const p = path.join(gameDir, progressFile).replace(/'/g, "''");
                      return {
                        content: "",
                        toolCalls: [
                          {
                            id: `prog_${turn}`,
                            name: "host_run_powershell",
                            rawArguments: JSON.stringify({
                              command: `[IO.File]::WriteAllText('${p}', '## Progress t${turn}', [Text.UTF8Encoding]::new($false))`,
                              cwd: gameDir,
                            }),
                            arguments: {
                              command: `[IO.File]::WriteAllText('${p}', '## Progress t${turn}', [Text.UTF8Encoding]::new($false))`,
                              cwd: gameDir,
                            },
                          },
                        ],
                        usage: {
                          promptTokens: 5000,
                          cachedTokens: 4800,
                          completionTokens: 30,
                          reasoningTokens: 7,
                          totalTokens: 5030,
                        },
                      };
                    }
                    return {
                      content: "",
                      toolCalls: [
                        {
                          id: `p2_${turn}`,
                          name: "host_run_powershell",
                          rawArguments: JSON.stringify({
                            command: `Write-Output "step_${turn}_${"q".repeat(450)}"`,
                            cwd: gameDir,
                          }),
                          arguments: {
                            command: `Write-Output "step_${turn}_${"q".repeat(450)}"`,
                            cwd: gameDir,
                          },
                        },
                      ],
                      usage: {
                        promptTokens: 5200,
                        cachedTokens: 4950,
                        completionTokens: 30,
                        reasoningTokens: 6,
                        totalTokens: 5230,
                      },
                    };
                  }
                  if (turn === 63) {
                    // Simulate premature finish with missing progressFile to trigger EVIDENCE REQUIRED feedback.
                    fs.rmSync(path.join(gameDir, progressFile), { force: true });
                    return {
                      content: "",
                      toolCalls: [
                        {
                          id: "fin_premature",
                          name: "finish",
                          rawArguments: JSON.stringify({ summary: "Done early" }),
                          arguments: { summary: "Done early" },
                        },
                      ],
                      usage: {
                        promptTokens: 5300,
                        cachedTokens: 5100,
                        completionTokens: 20,
                        reasoningTokens: 4,
                        totalTokens: 5320,
                      },
                    };
                  }
                  if (turn === 64) {
                    return {
                      content: "",
                      toolCalls: [
                        {
                          id: "write_report",
                          name: "host_write_file",
                          rawArguments: JSON.stringify({
                            path: reportPath,
                            content: JSON.stringify({ PASS: true }),
                          }),
                          arguments: { path: reportPath, content: JSON.stringify({ PASS: true }) },
                        },
                        {
                          id: "write_shot",
                          name: "host_write_file",
                          rawArguments: JSON.stringify({
                            path: shotPath,
                            content: "PNG_PLACEHOLDER",
                          }),
                          arguments: { path: shotPath, content: "PNG_PLACEHOLDER" },
                        },
                      ],
                      usage: {
                        promptTokens: 5400,
                        cachedTokens: 5150,
                        completionTokens: 40,
                        reasoningTokens: 8,
                        totalTokens: 5440,
                      },
                    };
                  }
                  return {
                    content: "",
                    toolCalls: [
                      {
                        id: "fin_verified",
                        name: "finish",
                        rawArguments: JSON.stringify({
                          summary: `Verified complete: ${reportPath} and ${shotPath}`,
                        }),
                        arguments: { summary: `Verified complete: ${reportPath} and ${shotPath}` },
                      },
                    ],
                    usage: {
                      promptTokens: 5450,
                      cachedTokens: 5200,
                      completionTokens: 25,
                      reasoningTokens: 5,
                      totalTokens: 5475,
                    },
                  };
                },
              });
            },
          });

          const recovered = await watchdog.recoverInterruptedOnBoot();
          assert.equal(recovered, 1);
          assert.equal(resumedGen, 1);
          assert.ok(resumedResult);
          assert.equal(resumedResult.status, "finished", `got: ${resumedResult.reason}`);
          assert.equal(sawEvidenceFeedback, true);
          assert.ok(resumedResult.turns >= 65);
          assert.ok(resumedResult.usage.compactions >= 1);
          assert.ok((resumedResult.hostEvidence || []).length >= 2);

          const state = loadAgentRecoveryState(cpDir, taskId);
          assert.ok(state);
          assert.equal(state.consecutiveResumesWithoutProgress, 0);

          const logLines = fs.readFileSync(tokenLogPath, "utf8").trim().split(/\r?\n/);
          assert.ok(logLines.length >= 60);
          const lastLog = JSON.parse(logLines[logLines.length - 1]) as Record<string, unknown>;
          assert.ok(Number(lastLog.cachedTokens) > 0);
          assert.ok(Number(lastLog.reasoningTokens) > 0);
          assert.ok(Number(lastLog.compactionsTotal) >= 1);
        });
      } finally {
        setHostSettings(prevHostSettings);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }
  );

  it("Scenario B: kills genuine zero-mutation spin at 48 turns and A/B ping-pong cycle immediately", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unattended-spin-"));
    try {
      let spinTurn = 0;
      const spinRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Spin forever",
        modelClient: async () => {
          spinTurn += 1;
          return {
            content: "",
            toolCalls: [
              {
                id: `spin_${spinTurn}`,
                name: "run_command",
                rawArguments: JSON.stringify({ command: `echo spin_${spinTurn}` }),
                arguments: { command: `echo spin_${spinTurn}` },
              },
            ],
            usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
          };
        },
      });
      assert.equal(spinRes.status, "blocked");
      assert.equal(spinRes.turns, 48);

      let cycTurn = 0;
      const cycRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Cycle forever",
        modelClient: async () => {
          cycTurn += 1;
          const cmd = cycTurn % 2 === 1 ? "echo ping" : "echo pong";
          return {
            content: "",
            toolCalls: [
              {
                id: `cyc_${cycTurn}`,
                name: "run_command",
                rawArguments: JSON.stringify({ command: cmd }),
                arguments: { command: cmd },
              },
            ],
            usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
          };
        },
      });
      assert.equal(cycRes.status, "blocked");
      assert.match(cycRes.reason || "", /cycle/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("Scenario C: scheduled & subagent tasks are denied host execution across loop, probe, tool, and watchdog resume", async () => {
    const prevHostSettings = getHostSettings();
    setHostSettings({ ...prevHostSettings, hostAccessEnabled: true });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "unattended-sec-"));
    const cpDir = path.join(tmpDir, "cp");
    const threadsDir = path.join(tmpDir, "threads");
    fs.mkdirSync(cpDir, { recursive: true });
    fs.mkdirSync(threadsDir, { recursive: true });
    try {
      let hostCalls = 0;
      const spyExecutor: HostToolExecutor = async () => {
        hostCalls += 1;
        return { success: true, output: "should-never-run" };
      };

      const deniedProbe = await probeHostWorkspaceState({
        hostToolsEnabled: false,
        hostWorkspaceRoot: "C:\\secret",
        progressFile: "progress.md",
        hostToolExecutor: spyExecutor,
      });
      assert.equal(deniedProbe, null);

      const store = new ThreadStore(threadsDir);
      const subThread = store.createThread({
        model: "swift-qwen4",
        initialPrompt: "Subagent task",
        isSubagent: true,
        scope: "HOST",
        hostAccess: false,
      });
      const subTask: TaskManifest = {
        taskId: "task-sub-sec",
        threadId: subThread.id,
        goal: "Subagent host attempt",
        toolchain: "node:22",
        branchName: "feat/sec",
        scope: "HOST",
        hostAccess: true,
        isSubagent: false,
        status: "active",
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(
        path.join(cpDir, "task-sub-sec-checkpoint.json"),
        JSON.stringify(subTask),
        "utf8"
      );
      saveAgentRecoveryState(cpDir, {
        schemaVersion: 1,
        taskId: "task-sub-sec",
        threadId: subThread.id,
        goal: subTask.goal,
        scope: "HOST",
        hostAccess: true,
        isSubagent: false,
        worktreeRoot: tmpDir,
        progressFile: "progress.md",
        turn: 1,
        resumeGeneration: 0,
        consecutiveResumesWithoutProgress: 0,
        startedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        lastProgressTurn: 0,
        lastSnapshotHash: "",
        staleTurns: 0,
        nudgeSentForCurrentIdleWindow: false,
        hostMutatedPaths: [],
        hostMutationDigests: {},
        hostEvidence: [],
        recentActions: [],
        compactionRearmFloorChars: 0,
        compactions: 0,
        usage: {
          promptTokens: 0,
          cachedTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          roundPromptTokens: [],
        },
      });

      let resumeSawHostAccess: boolean | undefined;
      const watchdog = new DirectTaskWatchdog({
        checkpointDir: cpDir,
        threadsDir,
        isTaskActive: () => false,
        getHostSettingsEnabled: () => true,
        launchDirectResume: async (req) => {
          resumeSawHostAccess = req.effectiveHostAccess;
          await runAgentLoop({
            worktreeRoot: tmpDir,
            taskGoal: subTask.goal,
            scope: "HOST",
            hostAccess: req.effectiveHostAccess,
            isSubagent: req.effectiveIsSubagent,
            hostToolExecutor: spyExecutor,
            modelClient: async () => ({
              content: "",
              toolCalls: [
                {
                  id: "h1",
                  name: "host_run_powershell",
                  rawArguments: JSON.stringify({ command: "whoami" }),
                  arguments: { command: "whoami" },
                },
                {
                  id: "f1",
                  name: "finish",
                  rawArguments: JSON.stringify({ summary: "done", no_changes_needed: true }),
                  arguments: { summary: "done", no_changes_needed: true },
                },
              ],
              usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
            }),
          });
        },
      });
      await watchdog.recoverInterruptedOnBoot();
      assert.equal(resumeSawHostAccess, false);
      assert.equal(hostCalls, 0, "zero host executions permitted for subagent tasks");
    } finally {
      setHostSettings(prevHostSettings);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
