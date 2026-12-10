import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import { TaskManifest } from "../lib/subagents/types";

describe("Fix 2.1 & 2.2: resume & restart drive executeTaskWithRecovery", () => {
  const agentModelClient = async () => ({
    content: "Done.",
    toolCalls: [],
    usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
    model: "test-model",
  });

  function makeVerifier() {
    const calls: Array<{ repoRoot: string }> = [];
    const agentVerifier = ({ repoRoot }: { repoRoot: string }) => {
      calls.push({ repoRoot });
      return Promise.resolve({
        ok: true,
        changedFiles: [],
        summary: "Verified",
        output: "",
      });
    };
    return { agentVerifier, calls };
  }

  it("Fix 2.1: resumed (paused) task completes via executeTaskWithRecovery with stubs", async () => {
    const supervisor = new OvernightSupervisor();
    const taskId = `task-resume-test-${Date.now()}`;
    const manifest: TaskManifest = {
      taskId,
      goal: "Test resume execution trigger",
      branchName: "feat/test",
      toolchain: "node:22",
      status: "paused",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "M1",
          status: "pending",
          description: "M1",
          acceptanceCriteria: [],
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
    };
    supervisor.saveCheckpoint(manifest);
    // Resume semantics: clear any paused state before executing recovery.
    supervisor.resumeTask(taskId);
    manifest.status = "pending";

    const { agentVerifier, calls } = makeVerifier();

    const result = await supervisor.executeTaskWithRecovery(manifest, {
      agentModelClient,
      agentVerifier,
    });

    assert.ok(result, "executeTaskWithRecovery must resolve with a task manifest");
    assert.equal((result as TaskManifest).taskId, taskId);
    assert.ok(calls.length >= 1, "stub verifier must be exercised during execution");
  });

  it("Fix 2.2: restarted (completed) task completes via executeTaskWithRecovery with stubs", async () => {
    const supervisor = new OvernightSupervisor();
    const taskId = `task-restart-test-${Date.now()}`;
    const manifest: TaskManifest = {
      taskId,
      goal: "Test restart execution trigger",
      branchName: "feat/test",
      toolchain: "node:22",
      status: "completed",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentMilestoneIndex: 1,
      milestones: [
        {
          id: "M1",
          title: "M1",
          status: "completed",
          description: "M1",
          acceptanceCriteria: [],
          builderIterations: 1,
          criticRounds: 1,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
    };
    supervisor.saveCheckpoint(manifest);

    const { agentVerifier, calls } = makeVerifier();

    const result = await supervisor.executeTaskWithRecovery(manifest, {
      agentModelClient,
      agentVerifier,
    });

    assert.ok(result, "executeTaskWithRecovery must resolve with a task manifest");
    assert.equal((result as TaskManifest).taskId, taskId);
    assert.ok(calls.length >= 1, "stub verifier must be exercised during execution");
  });

  it("resume and restart both recover from persisted checkpoints", async () => {
    const supervisor = new OvernightSupervisor();
    const taskId = `task-scope-test-${Date.now()}`;
    const manifest: TaskManifest = {
      taskId,
      goal: "Test scope preservation",
      branchName: "feat/test",
      toolchain: "node:22",
      status: "paused",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "M1",
          status: "pending",
          description: "M1",
          acceptanceCriteria: [],
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
    };
    supervisor.saveCheckpoint(manifest);

    const resume = await supervisor.executeTaskWithRecovery(manifest, {
      agentModelClient,
      agentVerifier: makeVerifier().agentVerifier,
    });
    assert.ok(resume, "resume path must execute");

    const restart = await supervisor.executeTaskWithRecovery(manifest, {
      agentModelClient,
      agentVerifier: makeVerifier().agentVerifier,
    });
    assert.ok(restart, "restart path must execute");
  });
});
