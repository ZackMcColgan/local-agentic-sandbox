import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_AGENT_IDLE_BLOCK_TURNS,
  DEFAULT_AGENT_PROGRESS_NUDGE_TURNS,
  createAgentStreamEmitter,
  runAgentLoop,
} from "../lib/agent/loop";
import {
  compactAgentMessages,
  emergencyCompactAgentMessages,
  measureMessagesChars,
  resolveCompactionThresholdChars,
} from "../lib/agent/context";
import type { AgentMessage, AgentModelClient } from "../lib/agent/modelClient";
import { LlamaCppProvider } from "../lib/llm/provider";
import { buildJobTokenRollup, computeThreadTokenEconomics } from "../lib/tokenEconomics";
import { probeHostWorkspaceState } from "../lib/agent/hostProgress";
import { getHostSettings, setHostSettings } from "../lib/hostSettings";
import { POST as threadsPost } from "../app/api/threads/route";
import { activeExecutionSet } from "../lib/threads/threadStore";
import { NextRequest } from "next/server";

function withHostAccessEnabled<T>(fn: () => Promise<T>): Promise<T> {
  const prev = getHostSettings();
  setHostSettings({ ...prev, hostAccessEnabled: true });
  return fn().finally(() => {
    setHostSettings(prev);
  });
}

describe("Agent progress, compaction, tokens, and HOST GitOps fixes", () => {
  it("PR #324 regression: 16 exploration turns receive nudge at 12 (not kill), PowerShell edit resets staleTurns, and run completes", async () => {
    await withHostAccessEnabled(async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-prog-reg-"));
      try {
        let probeVersion = 0;
        let sawNudgeMessage = false;
        let turn = 0;

        const hostToolExecutor = async (tool: string, args: Record<string, unknown>) => {
          const cmd = String(args.command || "");
          if (tool === "host_run_powershell" && cmd.includes("ConvertTo-Json")) {
            if (cmd.includes("verified")) {
              return {
                success: true,
                exitCode: 0,
                output: JSON.stringify({
                  verified: ["docs/progress-feature.md", "index.html"],
                }),
              };
            }
            return {
              success: true,
              exitCode: 0,
              output: JSON.stringify({
                workspaceRoot: "C:\\fake\\unicorn-repo",
                gitHead: probeVersion >= 2 ? "abc123def456" : "000000000000",
                gitChangedFiles: probeVersion >= 1 ? ["index.html:100:1"] : [],
                progressFilePath: "C:\\fake\\unicorn-repo\\docs\\progress-feature.md",
                progressFileExists: probeVersion >= 1,
                progressFileSha256: probeVersion >= 1 ? `sha-${probeVersion}` : "",
                progressFileBytes: probeVersion >= 1 ? 42 + probeVersion : 0,
              }),
            };
          }
          if (tool === "host_run_powershell" && cmd.includes("edit-game")) {
            probeVersion += 1;
            return { success: true, exitCode: 0, output: "edited index.html via PowerShell" };
          }
          return { success: true, exitCode: 0, output: `read ok ${cmd || args.path || ""}` };
        };

        const modelClient: AgentModelClient = async (req) => {
          turn += 1;
          if (
            req.messages.some((m) => m.role === "user" && m.content.includes("[PROGRESS CHECK]:"))
          ) {
            sawNudgeMessage = true;
          }
          if (turn <= 15) {
            return {
              content: "",
              toolCalls: [
                {
                  id: `exp_${turn}`,
                  name: "host_run_powershell",
                  rawArguments: JSON.stringify({ command: `Write-Output "explore_${turn}"` }),
                  arguments: { command: `Write-Output "explore_${turn}"` },
                },
              ],
              usage: { promptTokens: 2000, completionTokens: 20, totalTokens: 2020 },
            };
          }
          if (turn === 16 || turn === 28 || turn === 40) {
            return {
              content: "",
              toolCalls: [
                {
                  id: `edit_${turn}`,
                  name: "host_run_powershell",
                  rawArguments: JSON.stringify({ command: `echo edit-game ${turn}` }),
                  arguments: { command: `echo edit-game ${turn}` },
                },
              ],
              usage: { promptTokens: 2500, completionTokens: 30, totalTokens: 2530 },
            };
          }
          if (turn < 45) {
            return {
              content: "",
              toolCalls: [
                {
                  id: `work_${turn}`,
                  name: "host_run_powershell",
                  rawArguments: JSON.stringify({ command: `Write-Output "step_${turn}"` }),
                  arguments: { command: `Write-Output "step_${turn}"` },
                },
              ],
              usage: { promptTokens: 2500, completionTokens: 20, totalTokens: 2520 },
            };
          }
          return {
            content: "",
            toolCalls: [
              {
                id: "fin_1",
                name: "finish",
                rawArguments: JSON.stringify({
                  summary: "Shipped feature; evidence in docs/progress-feature.md and index.html.",
                }),
                arguments: {
                  summary: "Shipped feature; evidence in docs/progress-feature.md and index.html.",
                },
              },
            ],
            usage: { promptTokens: 2600, completionTokens: 25, totalTokens: 2625 },
          };
        };

        assert.equal(DEFAULT_AGENT_PROGRESS_NUDGE_TURNS, 12);
        assert.equal(DEFAULT_AGENT_IDLE_BLOCK_TURNS, 24);

        const res = await runAgentLoop({
          worktreeRoot: tmpDir,
          taskGoal: "Workspace C:\\fake\\unicorn-repo build feature",
          scope: "HOST",
          hostAccess: true,
          evidenceRequired: true,
          progressFile: "docs/progress-feature.md",
          hostToolExecutor,
          modelClient,
        });

        assert.equal(res.status, "finished", `expected finished, got: ${res.reason}`);
        assert.equal(res.turns, 45);
        assert.equal(sawNudgeMessage, true, "progress check nudge must fire at turn 12");
        assert.ok(
          (res.hostEvidence || []).length > 0,
          "verified host evidence must be populated from workspace probe"
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  it("blocks alternating 2-turn ping-pong cycles and 4 consecutive identical failing errors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cycle-"));
    try {
      let step = 0;
      const cycleRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Ping pong test",
        modelClient: async () => {
          step += 1;
          const cmd = step % 2 === 1 ? "echo A" : "echo B";
          return {
            content: "",
            toolCalls: [
              {
                id: `cyc_${step}`,
                name: "run_command",
                rawArguments: JSON.stringify({ command: cmd }),
                arguments: { command: cmd },
              },
            ],
            usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
          };
        },
      });
      assert.equal(cycleRes.status, "blocked");
      assert.match(cycleRes.reason || "", /cycle/i);

      await withHostAccessEnabled(async () => {
        let errStep = 0;
        const errRes = await runAgentLoop({
          worktreeRoot: tmpDir,
          taskGoal: "Repeated error test",
          scope: "HOST",
          hostAccess: true,
          maxIdenticalRepeats: 10,
          hostToolExecutor: async () => ({
            success: false,
            exitCode: 1,
            output: "BOOM_SAME_ERROR",
          }),
          modelClient: async () => {
            errStep += 1;
            return {
              content: "",
              toolCalls: [
                {
                  id: `err_${errStep}`,
                  name: "host_run_powershell",
                  rawArguments: JSON.stringify({ command: "fail-cmd" }),
                  arguments: { command: "fail-cmd" },
                },
              ],
              usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
            };
          },
        });
        assert.equal(errRes.status, "blocked");
        assert.match(errRes.reason || "", /identical failing/i);
        assert.equal(errRes.turns, 4);
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("feeds EVIDENCE REQUIRED back into loop on premature finish and completes once evidence exists", async () => {
    await withHostAccessEnabled(async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-ev-loop-"));
      try {
        let hasArtifact = false;
        let turn = 0;
        let sawFeedback = false;

        const res = await runAgentLoop({
          worktreeRoot: tmpDir,
          taskGoal: "Workspace C:\\fake\\ev-repo update doc",
          scope: "HOST",
          hostAccess: true,
          evidenceRequired: true,
          hostToolExecutor: async (tool, args) => {
            if (tool === "host_write_file") {
              hasArtifact = true;
              return { success: true, path: String(args.path) };
            }
            if (String(args.command || "").includes("ConvertTo-Json")) {
              return {
                success: true,
                exitCode: 0,
                output: JSON.stringify({
                  workspaceRoot: "C:\\fake\\ev-repo",
                  gitHead: "abc",
                  gitChangedFiles: hasArtifact ? ["progress.md:10:1"] : [],
                  progressFileExists: hasArtifact,
                  progressFileSha256: hasArtifact ? "deadbeef" : "",
                  progressFileBytes: hasArtifact ? 10 : 0,
                }),
              };
            }
            return { success: true, exitCode: 0, output: "ok" };
          },
          modelClient: async (req) => {
            turn += 1;
            if (
              req.messages.some((m) => m.role === "tool" && m.content.includes("EVIDENCE REQUIRED"))
            ) {
              sawFeedback = true;
            }
            if (turn === 1) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "f1",
                    name: "finish",
                    rawArguments: JSON.stringify({ summary: "Done without proof" }),
                    arguments: { summary: "Done without proof" },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
              };
            }
            if (turn === 2) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "w1",
                    name: "host_write_file",
                    rawArguments: JSON.stringify({
                      path: "C:\\fake\\ev-repo\\progress.md",
                      content: "verified",
                    }),
                    arguments: {
                      path: "C:\\fake\\ev-repo\\progress.md",
                      content: "verified",
                    },
                  },
                ],
                usage: { promptTokens: 120, completionTokens: 10, totalTokens: 130 },
              };
            }
            return {
              content: "",
              toolCalls: [
                {
                  id: "f2",
                  name: "finish",
                  rawArguments: JSON.stringify({ summary: "Done with progress.md" }),
                  arguments: { summary: "Done with progress.md" },
                },
              ],
              usage: { promptTokens: 130, completionTokens: 10, totalTokens: 140 },
            };
          },
        });
        assert.equal(res.status, "finished");
        assert.equal(sawFeedback, true);
        assert.ok((res.hostEvidence || []).length > 0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  it("extracts cached_tokens & reasoning_tokens, writes JSONL token log, and records real compactions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tokens-"));
    try {
      const ssePayload = [
        `data: ${JSON.stringify({ model: "swift-qwen4", choices: [{ delta: { content: "hi" } }] })}`,
        "",
        `data: ${JSON.stringify({
          model: "swift-qwen4",
          choices: [],
          usage: {
            prompt_tokens: 29192,
            completion_tokens: 240,
            prompt_tokens_details: { cached_tokens: 29177 },
            completion_tokens_details: { reasoning_tokens: 28 },
          },
        })}`,
        "",
        "data: [DONE]",
        "",
      ].join("\n");
      const provider = new LlamaCppProvider("strata", {
        useExplicitBaseUrl: true,
        fetchImpl: (async () =>
          new Response(ssePayload, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          })) as typeof fetch,
      });
      let cached = 0;
      let reasoning = 0;
      for await (const chunk of provider.streamChat("http://127.0.0.1:9999", {
        model: "swift-qwen4",
        messages: [{ role: "user", content: "hello" }],
      })) {
        if (typeof chunk.cachedTokens === "number") cached = chunk.cachedTokens;
        if (typeof chunk.reasoningTokens === "number") reasoning = chunk.reasoningTokens;
      }
      assert.equal(cached, 29177);
      assert.equal(reasoning, 28);

      const rollup = buildJobTokenRollup({
        rounds: 2,
        promptTokens: 2000,
        outputTokens: 300,
        compactions: 1,
        cachedTokens: 1800,
        reasoningTokens: 40,
      });
      const agg = computeThreadTokenEconomics({
        messages: [{ role: "assistant", tokenEconomics: rollup }],
      });
      assert.equal(agg.cachedTokens, 1800);
      assert.equal(agg.reasoningTokens, 40);
      assert.equal(agg.compactions, 1);

      const tokenLogPath = path.join(tmpDir, "task-tokens.jsonl");
      let turn = 0;
      const loopRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Token log check",
        tokenLogPath,
        compactionThresholdChars: 1200,
        compactionKeepRecentTurns: 2,
        modelClient: async () => {
          turn += 1;
          if (turn <= 4) {
            return {
              content: "",
              toolCalls: [
                {
                  id: `t_${turn}`,
                  name: "run_command",
                  rawArguments: JSON.stringify({ command: `echo ${"x".repeat(400)}_${turn}` }),
                  arguments: { command: `echo ${"x".repeat(400)}_${turn}` },
                },
              ],
              usage: {
                promptTokens: 1000,
                cachedTokens: 950,
                completionTokens: 50,
                reasoningTokens: 12,
                totalTokens: 1050,
                durationMs: 500,
              },
            };
          }
          return {
            content: "NO_CHANGES_NEEDED: test complete",
            toolCalls: [],
            usage: {
              promptTokens: 1100,
              cachedTokens: 1050,
              completionTokens: 20,
              reasoningTokens: 5,
              totalTokens: 1120,
              durationMs: 250,
            },
          };
        },
      });
      assert.equal(loopRes.status, "finished");
      assert.ok(loopRes.usage.compactions >= 1);
      const lines = fs.readFileSync(tokenLogPath, "utf8").trim().split(/\r?\n/);
      assert.equal(lines.length, 5);
      const lastEntry = JSON.parse(lines[4]) as Record<string, unknown>;
      assert.equal(lastEntry.cachedTokens, 1050);
      assert.equal(lastEntry.reasoningTokens, 5);
      assert.ok(Number(lastEntry.cacheHitPct) > 90);
      assert.ok(Number(lastEntry.compactionsTotal) >= 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("scales compaction threshold for 131K window, compacts host_* args, and supports Tier 2 emergency rollover", () => {
    const threshold131k = resolveCompactionThresholdChars(131072);
    assert.ok(
      threshold131k > 250_000,
      `expected >250k chars for 131K window, got ${threshold131k}`
    );

    const hugeContent = "a".repeat(2000);
    const hugeCmd = `Write-Output "${"b".repeat(1500)}"`;
    const messages: AgentMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "goal" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "hw1",
            type: "function",
            function: {
              name: "host_write_file",
              arguments: JSON.stringify({ path: "C:\\a.js", content: hugeContent }),
            },
          },
          {
            id: "hp1",
            type: "function",
            function: {
              name: "host_run_powershell",
              arguments: JSON.stringify({ command: hugeCmd }),
            },
          },
        ],
      },
      { role: "tool", tool_call_id: "hw1", name: "host_write_file", content: "ok" },
      {
        role: "tool",
        tool_call_id: "hp1",
        name: "host_run_powershell",
        content: "exit=0\n" + "z".repeat(3000),
      },
      { role: "assistant", content: "t2" },
      { role: "assistant", content: "t3" },
      { role: "assistant", content: "t4" },
      { role: "assistant", content: "t5" },
      { role: "assistant", content: "t6" },
      { role: "assistant", content: "t7" },
      { role: "assistant", content: "t8" },
    ];

    // Default 131K threshold must NOT compact prematurely (~13K chars).
    const noCompact = compactAgentMessages(messages, { thresholdChars: threshold131k });
    assert.equal(noCompact.compactedCount, 0);

    // Explicit small sweep compacts host_write_file and huge host_run_powershell args.
    const swept = compactAgentMessages(messages, { thresholdChars: 1000, keepRecentTurns: 2 });
    assert.ok(swept.compactedCount >= 2);
    const assistantMsg = swept.messages[2];
    assert.equal(assistantMsg.role, "assistant");
    assert.ok(
      assistantMsg.role === "assistant" &&
        assistantMsg.tool_calls?.[0].function.arguments.includes("[compacted: host_write_file")
    );
    assert.ok(
      assistantMsg.role === "assistant" &&
        assistantMsg.tool_calls?.[1].function.arguments.includes("[compacted: host_run_powershell")
    );

    // Tier 2 emergency rollover folds old turns into deterministic digest.
    const emergency = emergencyCompactAgentMessages(messages, {
      progressFile: "docs/progress.md",
      targetMaxChars: 500,
      mutatedPaths: ["C:\\a.js"],
    });
    assert.ok(emergency.totalChars < measureMessagesChars(messages));
    assert.ok(
      emergency.messages.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("[COMPACTED HISTORY DIGEST]") &&
          m.content.includes("docs/progress.md")
      )
    );
  });

  it("records commandPreview in traces and denies host progress probe when hostToolsEnabled is false", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-trace-"));
    try {
      const { ThreadStore } = await import("../lib/threads/threadStore");
      const store = new ThreadStore(tmpDir);
      const thread = store.createThread({ model: "swift-qwen4", initialPrompt: "Check traces" });
      const task = {
        taskId: "task-trace-1",
        threadId: thread.id,
        goal: "Check traces",
        toolchain: "node:22" as const,
        branchName: "feat/trace",
        status: "active" as const,
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const emit = createAgentStreamEmitter({
        task,
        threadId: thread.id,
        threadsDirectory: tmpDir,
      });
      emit({
        type: "tool_start",
        turn: 1,
        toolName: "host_run_powershell",
        commandPreview: "git status --short",
        cwd: "C:\\repo",
        message: "Running host_run_powershell",
      });
      emit({
        type: "tool_result",
        turn: 1,
        toolName: "host_run_powershell",
        commandPreview: "git status --short",
        cwd: "C:\\repo",
        ok: true,
        message: "exit=0 M index.html",
      });
      const updated = await store.getThread(thread.id);
      const assistant = updated?.messages.find(
        (m) => m.role === "assistant" && m.taskId === "task-trace-1"
      );
      assert.ok(assistant && assistant.traces && assistant.traces.length === 1);
      assert.equal(assistant.traces[0].args?.command, "git status --short");
      assert.equal(assistant.traces[0].args?.cwd, "C:\\repo");
      assert.equal(assistant.traces[0].result, "exit=0 M index.html");
      activeExecutionSet.delete(thread.id);

      let executorCalled = false;
      const probeDenied = await probeHostWorkspaceState({
        hostToolsEnabled: false,
        hostWorkspaceRoot: "C:\\repo",
        progressFile: "progress.md",
        hostToolExecutor: async () => {
          executorCalled = true;
          return { success: true, output: "{}" };
        },
      });
      assert.equal(probeDenied, null);
      assert.equal(
        executorCalled,
        false,
        "probeHostWorkspaceState must never invoke executor when denied"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("POST /api/threads defaults enableGitOps to false for HOST scope", async () => {
    const { OvernightSupervisor } = await import("../lib/subagents/supervisor");
    const { resetHostSettingsCache } = await import("../lib/hostSettings");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-host-gitops-"));
    const tmpThreadsDir = path.join(tmpDir, "threads");
    const tmpSettingsDir = path.join(tmpDir, "settings");
    fs.mkdirSync(tmpThreadsDir, { recursive: true });
    fs.mkdirSync(tmpSettingsDir, { recursive: true });
    const origThreadsDir = process.env.THREADS_DIR;
    const origSettingsDir = process.env.SETTINGS_DIR;
    const origExecute = OvernightSupervisor.prototype.executeTaskWithRecovery;
    process.env.THREADS_DIR = tmpThreadsDir;
    process.env.SETTINGS_DIR = tmpSettingsDir;
    resetHostSettingsCache();
    OvernightSupervisor.prototype.executeTaskWithRecovery = async function (task) {
      return task;
    };
    try {
      await withHostAccessEnabled(async () => {
        const req = new NextRequest("http://127.0.0.1:3000/api/threads", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "launchTask",
            scope: "HOST",
            hostAccess: true,
            goal: "Test default enableGitOps false",
          }),
        });
        const res = await threadsPost(req);
        assert.equal(res.status, 201);
        const body = (await res.json()) as { task?: { taskId: string; enableGitOps?: boolean } };
        assert.equal(body.task?.enableGitOps, false);
        if (body.task?.taskId) {
          activeExecutionSet.delete(body.task.taskId);
        }
      });
    } finally {
      OvernightSupervisor.prototype.executeTaskWithRecovery = origExecute;
      resetHostSettingsCache();
      if (origThreadsDir === undefined) delete process.env.THREADS_DIR;
      else process.env.THREADS_DIR = origThreadsDir;
      if (origSettingsDir === undefined) delete process.env.SETTINGS_DIR;
      else process.env.SETTINGS_DIR = origSettingsDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
