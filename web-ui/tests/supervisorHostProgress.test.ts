import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHostServer } from "../../host-bridge/server";
import { resolveCompactionThresholdChars } from "../lib/agent/context";
import { loadAgentRecoveryState } from "../lib/agent/recoveryState";
import { HOST_RUN_COMMAND_CAP_CHARS, MINIMAL_HOST_AGENT_TOOL_NAMES } from "../lib/agent/tools";
import { getHostSettings, setHostSettings } from "../lib/hostSettings";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import { ThreadStore } from "../lib/threads/threadStore";
import type { TaskManifest } from "../lib/subagents/types";

const BRIDGE_SECRET = "supervisor-host-progress-test-secret-key-32-chars";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("Supervisor-path HOST progress probe integration (no mock hostToolExecutor)", () => {
  it(
    "runs real host probe via executeHostTool, records hostBaseSha, resets staleTurns on git + non-git PowerShell edits and progress-*.md, and allows quoted &&",
    {
      skip: process.platform !== "win32" ? "Windows PowerShell test" : false,
    },
    async () => {
      const prevHostSettings = getHostSettings();
      const prevRunnerUrl = process.env.HOST_RUNNER_URL;
      const prevRunnerSecret = process.env.HOST_RUNNER_SHARED_SECRET;
      setHostSettings({ ...prevHostSettings, hostAccessEnabled: true });

      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sup-host-prog-"));
      const gitRoot = path.join(tmpRoot, "git-repo");
      const nonGitRoot = path.join(tmpRoot, "build-out");
      const cpDir = path.join(tmpRoot, "checkpoints");
      const threadsDir = path.join(tmpRoot, "threads");
      fs.mkdirSync(gitRoot, { recursive: true });
      fs.mkdirSync(nonGitRoot, { recursive: true });
      fs.mkdirSync(cpDir, { recursive: true });
      fs.mkdirSync(threadsDir, { recursive: true });

      fs.writeFileSync(path.join(gitRoot, "app.txt"), "v1\n", "utf8");
      runGit(gitRoot, ["init"]);
      runGit(gitRoot, ["config", "user.email", "test@example.com"]);
      runGit(gitRoot, ["config", "user.name", "Test User"]);
      runGit(gitRoot, ["add", "app.txt"]);
      runGit(gitRoot, ["commit", "-m", "initial"]);
      const expectedGitHead = runGit(gitRoot, ["rev-parse", "HEAD"]);

      const nonGitIndex = path.join(nonGitRoot, "index.html");
      fs.writeFileSync(nonGitIndex, "<html><body>v1</body></html>\n", "utf8");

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
        const taskId = "task-sup-host-probe";
        const customProgressPath = path.join(gitRoot, "progress-custom-name.md");
        const gitAppPath = path.join(gitRoot, "app.txt");
        const goal = `Workspace ${gitRoot} update app.txt and mirror index.html in ${nonGitRoot}.`;

        const threadStore = new ThreadStore(threadsDir);
        const thread = threadStore.createThread({
          model: "swift-qwen4-35b-a3b-gsq-iq3_xxs",
          reasoningEffort: "high",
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
          branchName: "feat/host-probe",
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

        const supervisor = new OvernightSupervisor({
          checkpointDirectory: cpDir,
          threadsDirectory: threadsDir,
        });

        let turn = 0;
        let recordedBaseSha: string | undefined;
        let staleAfterGitEdit: number | undefined;
        let staleAfterNonGitEdit: number | undefined;
        let staleAfterCustomProgress: number | undefined;
        let quotedAndResult = "";
        let seenReasoningEffort: string | undefined;
        let seenToolNames: string[] = [];

        // Explicitly NO hostToolExecutor passed anywhere: exercises production supervisor -> loop -> executeHostTool path.
        const result = await supervisor.executeTaskWithRecovery(task, {
          repoRoot: tmpRoot,
          threadsDirectory: threadsDir,
          agentModelClient: async (req) => {
            turn += 1;
            if (turn === 1) {
              seenReasoningEffort = req.reasoningEffort;
              seenToolNames = req.tools.map((t) => t.function.name);
            }
            const state = loadAgentRecoveryState(cpDir, taskId);
            if (turn === 2) {
              recordedBaseSha = state?.hostBaseSha;
            }
            if (turn === 5) {
              staleAfterGitEdit = state?.staleTurns;
            }
            if (turn === 9) {
              staleAfterNonGitEdit = state?.staleTurns;
            }
            if (turn === 13) {
              staleAfterCustomProgress = state?.staleTurns;
              const lastToolMsg = [...req.messages].reverse().find((m) => m.role === "tool");
              quotedAndResult = lastToolMsg?.role === "tool" ? lastToolMsg.content : "";
            }

            if (turn <= 3 || (turn >= 5 && turn <= 7) || (turn >= 9 && turn <= 11)) {
              const cwd = turn >= 5 && turn <= 7 ? nonGitRoot : gitRoot;
              return {
                content: "",
                toolCalls: [
                  {
                    id: `noop_${turn}`,
                    name: "host_run_powershell",
                    rawArguments: JSON.stringify({
                      command: `Write-Output "explore_${turn}"`,
                      cwd,
                    }),
                    arguments: {
                      command: `Write-Output "explore_${turn}"`,
                      cwd,
                    },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 15, totalTokens: 115 },
              };
            }

            if (turn === 4) {
              const escaped = gitAppPath.replace(/'/g, "''");
              return {
                content: "",
                toolCalls: [
                  {
                    id: "edit_git",
                    name: "host_run_powershell",
                    rawArguments: JSON.stringify({
                      command: `[IO.File]::WriteAllText('${escaped}', "v2\`n", [Text.UTF8Encoding]::new($false))`,
                      cwd: gitRoot,
                    }),
                    arguments: {
                      command: `[IO.File]::WriteAllText('${escaped}', "v2\`n", [Text.UTF8Encoding]::new($false))`,
                      cwd: gitRoot,
                    },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
              };
            }

            if (turn === 8) {
              const escaped = nonGitIndex.replace(/'/g, "''");
              return {
                content: "",
                toolCalls: [
                  {
                    id: "edit_nongit",
                    name: "host_run_powershell",
                    rawArguments: JSON.stringify({
                      command: `[IO.File]::WriteAllText('${escaped}', "<html><body>v2</body></html>\`n", [Text.UTF8Encoding]::new($false))`,
                      cwd: nonGitRoot,
                    }),
                    arguments: {
                      command: `[IO.File]::WriteAllText('${escaped}', "<html><body>v2</body></html>\`n", [Text.UTF8Encoding]::new($false))`,
                      cwd: nonGitRoot,
                    },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
              };
            }

            if (turn === 12) {
              const escaped = customProgressPath.replace(/'/g, "''");
              return {
                content: "",
                toolCalls: [
                  {
                    id: "edit_custom_prog",
                    name: "host_run_powershell",
                    rawArguments: JSON.stringify({
                      command: `[IO.File]::WriteAllText('${escaped}', "# Progress\`nDone git and non-git edits.\`n", [Text.UTF8Encoding]::new($false)); Write-Output 'js && check ok'`,
                      cwd: gitRoot,
                    }),
                    arguments: {
                      command: `[IO.File]::WriteAllText('${escaped}', "# Progress\`nDone git and non-git edits.\`n", [Text.UTF8Encoding]::new($false)); Write-Output 'js && check ok'`,
                      cwd: gitRoot,
                    },
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
              };
            }

            return {
              content: "",
              toolCalls: [
                {
                  id: "fin_1",
                  name: "finish",
                  rawArguments: JSON.stringify({
                    summary: `Updated ${gitAppPath}, ${nonGitIndex}, and logged ${customProgressPath}.`,
                  }),
                  arguments: {
                    summary: `Updated ${gitAppPath}, ${nonGitIndex}, and logged ${customProgressPath}.`,
                  },
                },
              ],
              usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
            };
          },
        });

        assert.equal(
          recordedBaseSha,
          expectedGitHead,
          `checkpoint hostBaseSha must be populated from real git HEAD (${expectedGitHead}), got ${recordedBaseSha}`
        );
        assert.equal(
          staleAfterGitEdit,
          0,
          `PowerShell edit in git root must reset staleTurns to 0, got ${staleAfterGitEdit}`
        );
        assert.equal(
          staleAfterNonGitEdit,
          0,
          `PowerShell edit in non-git root must reset staleTurns to 0, got ${staleAfterNonGitEdit}`
        );
        assert.equal(
          staleAfterCustomProgress,
          0,
          `PowerShell write to progress-custom-name.md must reset staleTurns to 0, got ${staleAfterCustomProgress}`
        );
        assert.match(
          quotedAndResult,
          /^exit=0\b/,
          `quoted && inside PowerShell must not be rejected by dialectGuard; got: ${quotedAndResult}`
        );
        assert.equal(
          seenReasoningEffort,
          "high",
          "supervisor must forward thread reasoningEffort through runAgentLoop to modelClient"
        );
        assert.ok(
          seenToolNames.includes("host_replace_string") &&
            MINIMAL_HOST_AGENT_TOOL_NAMES.includes("host_replace_string"),
          "HOST tool set must include host_replace_string"
        );
        assert.equal(HOST_RUN_COMMAND_CAP_CHARS, 8_000);
        assert.equal(resolveCompactionThresholdChars(131072), Math.floor(131072 * 4 * 0.6));
        // Gate now runs on HOST: 0 git worktree changes without no_changes_needed fails verification.
        assert.equal(
          result.status,
          "blocked",
          `expected supervisor task status blocked, got ${result.status} (${result.errorSummary || result.parkedReason || ""})`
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
});
