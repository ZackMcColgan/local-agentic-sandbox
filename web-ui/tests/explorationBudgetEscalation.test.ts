import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHostServer } from "../../host-bridge/server";
import {
  DEFAULT_AGENT_EXPLORATION_DIRECTIVE_TURNS,
  DEFAULT_AGENT_EXPLORATION_NUDGE_TURNS,
  DEFAULT_AGENT_IDLE_BLOCK_TURNS,
  DEFAULT_AGENT_PROGRESS_NUDGE_TURNS,
  runAgentLoop,
} from "../lib/agent/loop";
import { loadAgentRecoveryState } from "../lib/agent/recoveryState";
import {
  capLongLines,
  executeAgentHostTool,
  HOST_RUN_COMMAND_CAP_CHARS,
  MAX_HOST_LINE_CHARS,
  READ_FILE_CAP_CHARS,
} from "../lib/agent/tools";
import { getHostSettings, setHostSettings } from "../lib/hostSettings";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import { ThreadStore } from "../lib/threads/threadStore";
import type { TaskManifest } from "../lib/subagents/types";

const BRIDGE_SECRET = "exploration-budget-escalation-test-secret-32c";

function withHostAccessEnabled<T>(fn: () => Promise<T>): Promise<T> {
  const prev = getHostSettings();
  setHostSettings({ ...prev, hostAccessEnabled: true });
  return fn().finally(() => {
    setHostSettings(prev);
  });
}

describe("Exploration budget escalation and host long-line output cap", () => {
  it("exports expected tunable default thresholds (16 nudge / 20 progress / 32 directive / 48 block)", () => {
    assert.equal(DEFAULT_AGENT_EXPLORATION_NUDGE_TURNS, 16);
    assert.equal(DEFAULT_AGENT_PROGRESS_NUDGE_TURNS, 20);
    assert.equal(DEFAULT_AGENT_EXPLORATION_DIRECTIVE_TURNS, 32);
    assert.equal(DEFAULT_AGENT_IDLE_BLOCK_TURNS, 48);
    assert.equal(MAX_HOST_LINE_CHARS, 2_000);
  });

  it("escalates at streak 16 (nudge), 20 (progress check), 32 (directive), and blocks at 48 with append-only prefix stability", async () => {
    await withHostAccessEnabled(async () => {
      const prevRunnerUrl = process.env.HOST_RUNNER_URL;
      const prevRunnerSecret = process.env.HOST_RUNNER_SHARED_SECRET;
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "exp-budget-48-"));
      const cpDir = path.join(tmpRoot, "checkpoints");
      const threadsDir = path.join(tmpRoot, "threads");
      fs.mkdirSync(cpDir, { recursive: true });
      fs.mkdirSync(threadsDir, { recursive: true });

      // Real local HTTP host-bridge endpoint so the full supervisor -> loop -> executeHostTool -> formatHostToolResult path runs.
      const stubServer = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const parsed = JSON.parse(raw || "{}") as {
            tool?: string;
            args?: Record<string, unknown>;
          };
          const tool = String(parsed.tool || "");
          const cmd = String(parsed.args?.command || "");
          let body: Record<string, unknown>;
          if (tool === "host_run_powershell" && cmd.includes("ConvertTo-Json")) {
            body = {
              success: true,
              exitCode: 0,
              output: JSON.stringify({
                workspaceRoot: "C:\\fake\\minified-game",
                gitHead: "deadbeef",
                gitChangedFiles: [],
                progressFilePath: "C:\\fake\\minified-game\\progress.md",
                progressFileExists: false,
                progressFileSha256: "",
                progressFileBytes: 0,
              }),
            };
          } else if (tool === "host_run_powershell" && cmd.includes("explore_3")) {
            body = {
              success: true,
              exitCode: 0,
              output: `HEADER_SHORT\n${"x".repeat(6500)}\nFOOTER_SHORT`,
            };
          } else {
            body = { success: true, exitCode: 0, output: `ok ${cmd}` };
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(body));
        });
      });
      await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
      const addr = stubServer.address();
      assert.ok(addr && typeof addr === "object");
      process.env.HOST_RUNNER_URL = `http://127.0.0.1:${addr.port}`;
      process.env.HOST_RUNNER_SHARED_SECRET = BRIDGE_SECRET;

      try {
        const taskId = "task-exp-budget-48";
        const threadStore = new ThreadStore(threadsDir);
        const thread = threadStore.createThread({
          model: "test-model",
          initialPrompt: "Workspace C:\\fake\\minified-game build feature",
          taskId,
          scope: "HOST",
          hostAccess: true,
        });
        const task: TaskManifest = {
          taskId,
          threadId: thread.id,
          goal: "Workspace C:\\fake\\minified-game build feature",
          toolchain: "node:22",
          branchName: "feat/exp-budget",
          scope: "HOST",
          hostAccess: true,
          status: "active",
          milestones: [],
          currentMilestoneIndex: 0,
          checkpoints: [],
          ambiguityFlags: [],
          journal: [],
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        const supervisor = new OvernightSupervisor({
          checkpointDirectory: cpDir,
          threadsDirectory: threadsDir,
        });

        let turn = 0;
        let explorationNudgeFirstTurn: number | undefined;
        let progressCheckFirstTurn: number | undefined;
        let explorationDirectiveFirstTurn: number | undefined;
        let sawTruncatedMinifiedLine = false;
        let prevSerializedPrefix: string[] = [];
        let prefixMutated = false;

        const result = await supervisor.executeTaskWithRecovery(task, {
          repoRoot: tmpRoot,
          threadsDirectory: threadsDir,
          agentModelClient: async (req) => {
            turn += 1;
            const serialized = req.messages.map((m) => JSON.stringify(m));
            // Verify append-only prefix stability across turns (no compaction occurs here).
            for (let i = 0; i < prevSerializedPrefix.length; i++) {
              if (serialized[i] !== prevSerializedPrefix[i]) {
                prefixMutated = true;
              }
            }
            prevSerializedPrefix = serialized;

            if (
              explorationNudgeFirstTurn === undefined &&
              req.messages.some(
                (m) => m.role === "user" && m.content.includes("[EXPLORATION BUDGET]:")
              )
            ) {
              explorationNudgeFirstTurn = turn;
            }
            if (
              progressCheckFirstTurn === undefined &&
              req.messages.some((m) => m.role === "user" && m.content.includes("[PROGRESS CHECK]:"))
            ) {
              progressCheckFirstTurn = turn;
            }
            if (
              explorationDirectiveFirstTurn === undefined &&
              req.messages.some(
                (m) => m.role === "user" && m.content.includes("[EXPLORATION BUDGET EXCEEDED]:")
              )
            ) {
              explorationDirectiveFirstTurn = turn;
            }
            if (turn === 4) {
              const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
              if (
                lastTool?.role === "tool" &&
                lastTool.content.includes("HEADER_SHORT") &&
                lastTool.content.includes("FOOTER_SHORT") &&
                lastTool.content.includes("[line truncated; original length 6500 chars]")
              ) {
                sawTruncatedMinifiedLine = true;
              }
            }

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
              usage: { promptTokens: 200, completionTokens: 20, totalTokens: 220 },
            };
          },
        });

        assert.equal(result.status, "blocked");
        assert.equal(turn, 48, "48-turn blocked kill backstop must still fire on turn 48");
        assert.equal(
          explorationNudgeFirstTurn,
          17,
          "streak 16 nudge must be injected entering turn 17"
        );
        assert.equal(
          progressCheckFirstTurn,
          21,
          "existing progress check at staleTurns 20 must still fire entering turn 21"
        );
        assert.equal(
          explorationDirectiveFirstTurn,
          33,
          "streak 32 directive must be injected entering turn 33"
        );
        assert.equal(sawTruncatedMinifiedLine, true, "long minified line must be capped at 2000");
        assert.equal(prefixMutated, false, "escalation nudges must be strictly append-only");
      } finally {
        if (prevRunnerUrl !== undefined) process.env.HOST_RUNNER_URL = prevRunnerUrl;
        else delete process.env.HOST_RUNNER_URL;
        if (prevRunnerSecret !== undefined)
          process.env.HOST_RUNNER_SHARED_SECRET = prevRunnerSecret;
        else delete process.env.HOST_RUNNER_SHARED_SECRET;
        await new Promise<void>((resolve) => stubServer.close(() => resolve()));
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  it("resets readOnlyStreak on host_write_file, host_replace_string, and progress-file changes", async () => {
    await withHostAccessEnabled(async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "exp-budget-reset-"));
      try {
        let progressVersion = 0;
        let turn = 0;
        let _directiveSeen = false;
        let nudgeCount = 0;
        let prevNudgePresent = false;
        let sawResetAfterWrite = false;
        let sawResetAfterReplace = false;
        let sawResetAfterProgressProbe = false;

        const cpDir = path.join(tmpDir, "cp");
        const taskId = "task-exp-reset";
        fs.mkdirSync(cpDir, { recursive: true });

        const res = await runAgentLoop({
          worktreeRoot: tmpDir,
          checkpointDir: cpDir,
          taskId,
          taskGoal: "Workspace C:\\fake\\game write feature",
          scope: "HOST",
          hostAccess: true,
          explorationNudgeTurns: 3,
          explorationDirectiveTurns: 6,
          progressNudgeTurns: 20,
          idleBlockTurns: 48,
          hostToolExecutor: async (tool, args) => {
            const cmd = String(args.command || "");
            if (tool === "host_run_powershell" && cmd.includes("ConvertTo-Json")) {
              return {
                success: true,
                exitCode: 0,
                output: JSON.stringify({
                  workspaceRoot: "C:\\fake\\game",
                  gitHead: "abc123",
                  gitChangedFiles: [],
                  progressFilePath: "C:\\fake\\game\\progress.md",
                  progressFileExists: progressVersion > 0,
                  progressFileSha256: progressVersion > 0 ? `prog-sha-${progressVersion}` : "",
                  progressFileBytes: progressVersion > 0 ? 50 + progressVersion : 0,
                }),
              };
            }
            if (tool === "host_run_powershell" && cmd.includes("touch-progress")) {
              progressVersion += 1;
              return { success: true, exitCode: 0, output: "updated progress.md" };
            }
            if (tool === "host_write_file") {
              return { success: true, path: String(args.path) };
            }
            if (tool === "host_replace_string") {
              return { success: true, path: String(args.path), replacements: 1 };
            }
            return { success: true, exitCode: 0, output: `read ${cmd}` };
          },
          modelClient: async (req) => {
            turn += 1;
            const userMsgs = req.messages.filter((m) => m.role === "user");
            const curNudgeCount = userMsgs.filter((m) =>
              m.content.includes("[EXPLORATION BUDGET]:")
            ).length;
            if (curNudgeCount > nudgeCount) {
              nudgeCount = curNudgeCount;
            }
            const hasDir = userMsgs.some((m) =>
              m.content.includes("[EXPLORATION BUDGET EXCEEDED]:")
            );
            if (hasDir) _directiveSeen = true;

            const state = loadAgentRecoveryState(cpDir, taskId);
            if (turn === 5) sawResetAfterWrite = state?.readOnlyStreak === 0;
            if (turn === 9) sawResetAfterReplace = state?.readOnlyStreak === 0;
            if (turn === 13) sawResetAfterProgressProbe = state?.readOnlyStreak === 0;

            if (curNudgeCount > 0 && !prevNudgePresent) {
              prevNudgePresent = true;
            }

            // Turns 1-3: read-only -> nudge enters on turn 4
            // Turn 4: host_write_file -> resets streak
            if (turn === 4) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "w_4",
                    name: "host_write_file",
                    rawArguments: JSON.stringify({
                      path: "C:\\fake\\game\\a.js",
                      content: "console.log('a');\n",
                    }),
                    arguments: {
                      path: "C:\\fake\\game\\a.js",
                      content: "console.log('a');\n",
                    },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
              };
            }
            // Turns 5-7: read-only -> nudge fires again entering turn 8
            // Turn 8: host_replace_string -> resets streak
            if (turn === 8) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "r_8",
                    name: "host_replace_string",
                    rawArguments: JSON.stringify({
                      path: "C:\\fake\\game\\a.js",
                      oldString: "'a'",
                      newString: "'b'",
                    }),
                    arguments: {
                      path: "C:\\fake\\game\\a.js",
                      oldString: "'a'",
                      newString: "'b'",
                    },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
              };
            }
            // Turns 9-11: read-only -> nudge fires again entering turn 12
            // Turn 12: PowerShell updates progress.md (detected by probe) -> resets streak
            if (turn === 12) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "p_12",
                    name: "host_run_powershell",
                    rawArguments: JSON.stringify({ command: "echo touch-progress" }),
                    arguments: { command: "echo touch-progress" },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
              };
            }
            // Turn 13: finish
            if (turn === 13) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "fin_1",
                    name: "finish",
                    rawArguments: JSON.stringify({ summary: "Completed feature cleanly." }),
                    arguments: { summary: "Completed feature cleanly." },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
              };
            }

            return {
              content: "",
              toolCalls: [
                {
                  id: `ro_${turn}`,
                  name: "host_run_powershell",
                  rawArguments: JSON.stringify({ command: `Write-Output "ro_${turn}"` }),
                  arguments: { command: `Write-Output "ro_${turn}"` },
                },
              ],
              usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
            };
          },
        });

        // Gate now runs on HOST: 0 git worktree changes without no_changes_needed fails verification.
        assert.equal(res.status, "blocked", `expected blocked, got ${res.status}`);
        assert.equal(sawResetAfterWrite, true, "host_write_file must reset readOnlyStreak");
        assert.equal(sawResetAfterReplace, true, "host_replace_string must reset readOnlyStreak");
        assert.equal(
          sawResetAfterProgressProbe,
          true,
          "progress.md update detected via probe must reset readOnlyStreak"
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  it(
    "caps long lines via real host-bridge PowerShell execution and resets streak on real file write",
    {
      skip: process.platform !== "win32" ? "Windows PowerShell test" : false,
    },
    async () => {
      const prevHostSettings = getHostSettings();
      const prevRunnerUrl = process.env.HOST_RUNNER_URL;
      const prevRunnerSecret = process.env.HOST_RUNNER_SHARED_SECRET;
      setHostSettings({ ...prevHostSettings, hostAccessEnabled: true });

      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sup-exp-budget-ps-"));
      const wsDir = path.join(tmpRoot, "ws");
      const cpDir = path.join(tmpRoot, "checkpoints");
      const threadsDir = path.join(tmpRoot, "threads");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(cpDir, { recursive: true });
      fs.mkdirSync(threadsDir, { recursive: true });

      const { server } = createHostServer({
        port: 0,
        sharedSecret: BRIDGE_SECRET,
        host: "127.0.0.1",
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");

      process.env.HOST_RUNNER_URL = `http://127.0.0.1:${addr.port}`;
      process.env.HOST_RUNNER_SHARED_SECRET = BRIDGE_SECRET;

      try {
        const taskId = "task-sup-exp-ps";
        const goal = `Workspace ${wsDir} inspect minified output and write summary.txt.`;
        const threadStore = new ThreadStore(threadsDir);
        const thread = threadStore.createThread({
          model: "test-model",
          initialPrompt: goal,
          taskId,
          scope: "HOST",
          hostAccess: true,
        });
        const task: TaskManifest = {
          taskId,
          threadId: thread.id,
          goal,
          toolchain: "node:22",
          branchName: "feat/exp-ps",
          scope: "HOST",
          hostAccess: true,
          status: "active",
          milestones: [],
          currentMilestoneIndex: 0,
          checkpoints: [],
          ambiguityFlags: [],
          journal: [],
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        const supervisor = new OvernightSupervisor({
          checkpointDirectory: cpDir,
          threadsDirectory: threadsDir,
        });

        let turn = 0;
        let sawTruncatedFromPs = false;
        let nudgeTurn: number | undefined;
        let streakAfterRealWrite: number | undefined;

        // NO mock hostToolExecutor: exercises real supervisor -> loop -> executeHostTool -> host-bridge -> PowerShell.
        const res = await supervisor.executeTaskWithRecovery(task, {
          repoRoot: tmpRoot,
          threadsDirectory: threadsDir,
          agentModelClient: async (req) => {
            turn += 1;
            if (turn === 2) {
              const lastTool = [...req.messages].reverse().find((m) => m.role === "tool");
              if (
                lastTool?.role === "tool" &&
                lastTool.content.includes("SHORT_BEFORE") &&
                lastTool.content.includes("SHORT_AFTER") &&
                lastTool.content.includes("[line truncated; original length 5500 chars]")
              ) {
                sawTruncatedFromPs = true;
              }
            }
            if (
              nudgeTurn === undefined &&
              req.messages.some(
                (m) => m.role === "user" && m.content.includes("[EXPLORATION BUDGET]:")
              )
            ) {
              nudgeTurn = turn;
            }
            if (turn === 18) {
              streakAfterRealWrite = loadAgentRecoveryState(cpDir, taskId)?.readOnlyStreak;
              return {
                content: "",
                toolCalls: [
                  {
                    id: "fin_ps",
                    name: "finish",
                    rawArguments: JSON.stringify({ summary: "Wrote summary.txt after nudge." }),
                    arguments: { summary: "Wrote summary.txt after nudge." },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
              };
            }
            if (turn === 1) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "ps_long_1",
                    name: "host_run_powershell",
                    rawArguments: JSON.stringify({
                      command:
                        "Write-Output 'SHORT_BEFORE'; Write-Output ('m' * 5500); Write-Output 'SHORT_AFTER'",
                      cwd: wsDir,
                    }),
                    arguments: {
                      command:
                        "Write-Output 'SHORT_BEFORE'; Write-Output ('m' * 5500); Write-Output 'SHORT_AFTER'",
                      cwd: wsDir,
                    },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
              };
            }
            if (turn === 17) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "write_17",
                    name: "host_write_file",
                    rawArguments: JSON.stringify({
                      path: path.join(wsDir, "summary.txt"),
                      content: "Artifact created after exploration nudge.\n",
                    }),
                    arguments: {
                      path: path.join(wsDir, "summary.txt"),
                      content: "Artifact created after exploration nudge.\n",
                    },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
              };
            }
            return {
              content: "",
              toolCalls: [
                {
                  id: `ps_ro_${turn}`,
                  name: "host_run_powershell",
                  rawArguments: JSON.stringify({
                    command: `Write-Output "ro_${turn}"`,
                    cwd: wsDir,
                  }),
                  arguments: {
                    command: `Write-Output "ro_${turn}"`,
                    cwd: wsDir,
                  },
                },
              ],
              usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 },
            };
          },
        });

        // Gate now runs on HOST: 0 git worktree changes without no_changes_needed fails verification.
        assert.equal(res.status, "blocked", `expected blocked, got ${res.status}`);
        assert.equal(
          sawTruncatedFromPs,
          true,
          "real PowerShell output must preserve short lines and mark the 5500-char line"
        );
        assert.equal(nudgeTurn, 17, "16 read-only PowerShell turns must trigger nudge on turn 17");
        assert.equal(
          streakAfterRealWrite,
          0,
          "real host_write_file must reset readOnlyStreak to 0"
        );
      } finally {
        if (prevRunnerUrl !== undefined) process.env.HOST_RUNNER_URL = prevRunnerUrl;
        else delete process.env.HOST_RUNNER_URL;
        if (prevRunnerSecret !== undefined)
          process.env.HOST_RUNNER_SHARED_SECRET = prevRunnerSecret;
        else delete process.env.HOST_RUNNER_SHARED_SECRET;
        setHostSettings(prevHostSettings);
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }
  );

  it("capLongLines preserves short lines, marks long lines, preserves CRLF/surrogates, and keeps total output caps across all host tools", async () => {
    // Exact boundary: 2000 chars unchanged, 2001 chars truncated.
    const exact = "a".repeat(2000);
    assert.equal(capLongLines(exact), exact);

    const over = "b".repeat(2001);
    const cappedOver = capLongLines(over);
    assert.equal(
      cappedOver,
      `${"b".repeat(2000)} ... [line truncated; original length 2001 chars]`
    );

    // Mixed CRLF short + long + short lines.
    const mixed = `top\r\n${"z".repeat(4500)}\r\nbottom`;
    const mixedOut = capLongLines(mixed);
    assert.equal(
      mixedOut,
      `top\r\n${"z".repeat(2000)} ... [line truncated; original length 4500 chars]\r\nbottom`
    );

    // Surrogate pair sitting across the 2000-char boundary must not be split.
    const withEmoji = `${"p".repeat(1999)}\u{1F600}tail`;
    const emojiOut = capLongLines(withEmoji);
    assert.ok(emojiOut.startsWith("p".repeat(1999) + " ... [line truncated;"));
    assert.ok(!emojiOut.includes("\uFFFD"));

    // host_read_file shapes long lines and keeps total cap when many long lines exist.
    const manyLongLines = Array.from({ length: 10 }, (_, i) => `L${i}:${"q".repeat(3000)}`).join(
      "\n"
    );
    const readRes = await executeAgentHostTool(
      {
        id: "hr_1",
        name: "host_read_file",
        rawArguments: JSON.stringify({ path: "C:\\fake\\bundle.min.js" }),
        arguments: { path: "C:\\fake\\bundle.min.js" },
      },
      {
        hostToolsEnabled: true,
        hostToolExecutor: async () => ({ success: true, content: manyLongLines }),
      }
    );
    assert.equal(readRes.ok, true);
    assert.ok(readRes.output.includes("[line truncated; original length 3003 chars]"));
    assert.ok(readRes.output.length <= READ_FILE_CAP_CHARS + 120);

    // host_run_powershell shapes long lines and preserves HOST_RUN_COMMAND_CAP_CHARS.
    const psRes = await executeAgentHostTool(
      {
        id: "hp_1",
        name: "host_run_powershell",
        rawArguments: JSON.stringify({ command: "Select-String foo game.html" }),
        arguments: { command: "Select-String foo game.html" },
      },
      {
        hostToolsEnabled: true,
        hostToolExecutor: async () => ({
          success: true,
          exitCode: 0,
          output: `match-header\n${manyLongLines}\nmatch-footer`,
        }),
      }
    );
    assert.equal(psRes.ok, true);
    assert.ok(psRes.output.includes("match-header"));
    assert.ok(psRes.output.includes("match-footer"));
    assert.ok(psRes.output.includes("[line truncated; original length 3003 chars]"));
    assert.ok(psRes.output.length <= HOST_RUN_COMMAND_CAP_CHARS + 120);

    // host_list_dir generic JSON output also gets long-line protection.
    const listRes = await executeAgentHostTool(
      {
        id: "hl_1",
        name: "host_list_dir",
        rawArguments: JSON.stringify({ path: "C:\\fake" }),
        arguments: { path: "C:\\fake" },
      },
      {
        hostToolsEnabled: true,
        hostToolExecutor: async () => ({
          success: true,
          items: Array.from({ length: 100 }, (_, i) => `very-long-filename-${i}-${"x".repeat(40)}`),
        }),
      }
    );
    assert.equal(listRes.ok, true);
    assert.ok(listRes.output.includes("[line truncated; original length"));

    // host_read_image base64 payload must NOT be truncated.
    const fakeBase64 = "A".repeat(4000);
    const imgRes = await executeAgentHostTool(
      {
        id: "hi_1",
        name: "host_read_image",
        rawArguments: JSON.stringify({ path: "C:\\fake\\shot.png" }),
        arguments: { path: "C:\\fake\\shot.png" },
      },
      {
        hostToolsEnabled: true,
        hostToolExecutor: async () => ({
          success: true,
          path: "C:\\fake\\shot.png",
          mimeType: "image/png",
          bytes: 3000,
          width: 100,
          height: 100,
          base64: fakeBase64,
        }),
      }
    );
    assert.equal(imgRes.ok, true);
    const imgPart = imgRes.contentParts?.find((p) => p.type === "image_url");
    assert.ok(imgPart && imgPart.type === "image_url");
    assert.equal(imgPart.image_url.url, `data:image/png;base64,${fakeBase64}`);
  });
});
