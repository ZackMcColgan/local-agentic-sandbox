import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import { TaskManifest, Milestone } from "../lib/subagents/types";

describe("Task Completion — End-to-End Autonomous Lifecycle", () => {
  it("reaches 'completed' end-to-end with completedAt set and artifacts retrievable", async () => {
    const supervisor = new OvernightSupervisor();

    const milestones: Milestone[] = [
      {
        id: "M1",
        title: "Implement core CSV parsing algorithm",
        description: "Implement core CSV parsing algorithm",
        dependencies: [],
        acceptanceCriteria: [{ id: "c1", assertion: "parseCsv function handles quoted commas" }],
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
      },
      {
        id: "M2",
        title: "Implement streaming buffer support for large CSVs",
        description: "Implement streaming buffer support for large CSVs",
        dependencies: ["M1"],
        acceptanceCriteria: [{ id: "c2", assertion: "createCsvStream processes chunks" }],
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
      },
    ];

    const manifest: TaskManifest = {
      taskId: `task-e2e-complete-${Date.now()}`,
      goal: "Build a robust CSV parsing and streaming utility",
      branchName: "feat/csv-streaming",
      toolchain: "node:22",
      status: "active",
      currentMilestoneIndex: 0,
      milestones,
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    supervisor.saveCheckpoint(manifest);

    // Stub agent execution: model returns a completion and verifier approves
    const agentModelClient = async () => ({
      content: "Done.",
      toolCalls: [],
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      model: "test-model",
    });

    const agentVerifier = ({ repoRoot: _repoRoot }: { repoRoot: string }) => ({
      ok: true as const,
      changedFiles: [] as string[],
      summary: "Verified",
      output: "",
    });

    const completedTask = await supervisor.executeTaskWithRecovery(manifest, {
      agentModelClient,
      agentVerifier,
    });

    // 1. Assert task status transitions to completed
    assert.equal(completedTask.status, "completed", "Task status must transition to 'completed'");

    // 2. Assert completedAt timestamp is set
    assert.ok(completedTask.completedAt, "completedAt timestamp must be defined");
    assert.ok(
      !isNaN(Date.parse(completedTask.completedAt)),
      "completedAt must be a valid ISO date string"
    );

    // 3. Assert all milestones are completed with completion metadata recorded
    assert.equal(completedTask.milestones.length, 2);
    for (const m of completedTask.milestones) {
      assert.equal(m.status, "completed");
      assert.ok(m.completedAt, `Milestone ${m.id} completedAt missing`);
    }

    // 4. Assert final outputs/artifacts are retrievable from the supervisor checkpoint
    const reloaded = await supervisor.resumeTaskFromCheckpoint(manifest.taskId);
    assert.ok(reloaded !== null, "Persisted checkpoint must be retrievable");
    assert.equal(reloaded.status, "completed");
    assert.equal(reloaded.currentMilestoneIndex, 2);
    assert.equal(
      reloaded.milestones[0].commitSha ?? "",
      completedTask.milestones[0].commitSha ?? ""
    );
    assert.equal(
      reloaded.milestones[1].commitSha ?? "",
      completedTask.milestones[1].commitSha ?? ""
    );
  });
});
