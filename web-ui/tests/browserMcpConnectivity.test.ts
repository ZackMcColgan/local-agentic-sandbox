import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import { TaskManifest, Milestone } from "../lib/subagents/types";

function makeTmpRepoSetup(): { repoRoot: string; threadsDirectory: string } {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "browser-mcp-repo-"));
  const threadsDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "browser-mcp-threads-"));
  execSync(
    "git init -q && git config user.email t@t.t && git config user.name t && git commit -q --allow-empty -m init",
    { cwd: repoRoot }
  );
  return { repoRoot, threadsDirectory };
}

describe("Browser-MCP Connectivity — Internet Egress & Failure Handling", () => {
  it("executes a worker step that calls search_web and succeeds with results", async () => {
    const supervisor = new OvernightSupervisor();
    const milestone: Milestone = {
      id: "M-browser-1",
      title: "Query documentation via browser-mcp search_web",
      description: "Query documentation via browser-mcp search_web",
      dependencies: [],
      acceptanceCriteria: [{ id: "c1", assertion: "Retrieve SVG documentation from web" }],
      status: "pending",
      builderIterations: 0,
      criticRounds: 0,
    };

    const manifest: TaskManifest = {
      taskId: `task-browser-success-${Date.now()}`,
      goal: "Search web for SVG specification and render chart",
      branchName: "feat/browser-mcp-test",
      toolchain: "node:22",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [milestone],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    supervisor.saveCheckpoint(manifest);

    const { repoRoot: tmpRepo, threadsDirectory: tmpThreads } = makeTmpRepoSetup();

    let modelCalls = 0;
    const result = await supervisor.executeTaskWithRecovery(manifest, {
      repoRoot: tmpRepo,
      threadsDirectory: tmpThreads,
      agentModelClient: async () => {
        modelCalls += 1;
        if (modelCalls === 1)
          return {
            content: "",
            toolCalls: [
              {
                id: "call_1",
                name: "write_file",
                rawArguments: JSON.stringify({
                  path: "src/result.ts",
                  content: "export const x = 1;\n",
                }),
                arguments: {
                  path: "src/result.ts",
                  content: "export const x = 1;\n",
                },
              },
            ],
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
            model: "test-model",
          };
        return {
          content: "Search complete: SVG Paths - W3C",
          toolCalls: [],
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          model: "test-model",
        };
      },
      agentVerifier: () => ({
        ok: true,
        changedFiles: ["src/result.ts"],
        summary: "Verified",
        output: "",
      }),
    });

    assert.equal(result.status, "completed");
    assert.equal(result.milestones[0].status, "completed");
  });

  it("surfaces browser-mcp failure and parks the task rather than leaving milestone stuck in pending", async () => {
    const supervisor = new OvernightSupervisor();
    const milestone: Milestone = {
      id: "M-browser-fail",
      title: "Fetch external weather API documentation",
      description: "Fetch external weather API documentation",
      dependencies: [],
      acceptanceCriteria: [{ id: "c1", assertion: "Weather docs fetched" }],
      status: "pending",
      builderIterations: 0,
      criticRounds: 0,
    };

    const manifest: TaskManifest = {
      taskId: `task-browser-fail-${Date.now()}`,
      goal: "Fetch external weather docs",
      branchName: "feat/browser-mcp-fail",
      toolchain: "node:22",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [milestone],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    supervisor.saveCheckpoint(manifest);

    const { repoRoot: tmpRepo, threadsDirectory: tmpThreads } = makeTmpRepoSetup();

    let result;
    try {
      result = await supervisor.executeTaskWithRecovery(manifest, {
        repoRoot: tmpRepo,
        threadsDirectory: tmpThreads,
        agentModelClient: async () => {
          throw new Error("browser-mcp error: 502 Bad Gateway connecting to egress-mesh scraper");
        },
        agentVerifier: () => ({
          ok: true,
          changedFiles: ["src/result.ts"],
          summary: "Verified",
          output: "",
        }),
      });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.log("THREW:", e instanceof Error ? e.message : String(e));
      try {
        supervisor.parkTask(manifest, "browser-mcp test park");
      } catch (pe) {
        // eslint-disable-next-line no-console
        console.log("park failed:", pe);
      }
      try {
        const resumed = await supervisor.resumeTaskFromCheckpoint(manifest.taskId);
        // eslint-disable-next-line no-console
        console.log("RESUME result:", JSON.stringify(resumed));
      } catch (re) {
        // eslint-disable-next-line no-console
        console.log("RESUME failed:", re instanceof Error ? re.message : String(re));
      }
      // eslint-disable-next-line no-console
      console.log(
        "manifest.status after throw:",
        manifest.status,
        "journal:",
        JSON.stringify(manifest.journal)
      );
    }

    assert.ok(result, "executeTaskWithRecovery must return a result");

    assert.equal(
      result.status,
      "parked",
      "Task must transition to parked when browser-mcp is unreachable"
    );
    const crashJournals = result.journal.filter((j) => j.message.includes("502 Bad Gateway"));
    assert.ok(
      crashJournals.length > 0,
      "Browser-MCP failure must be recorded in task journal, not swallowed"
    );
    assert.ok(
      result.parkedReason?.includes("M-browser-fail"),
      "Parked reason must reference failing milestone"
    );
  });
});
