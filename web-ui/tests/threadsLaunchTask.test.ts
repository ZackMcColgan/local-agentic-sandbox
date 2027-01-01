import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { POST } from "../app/api/threads/route";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import { TaskManifest } from "../lib/subagents/types";

// Weather SVG scenario behavioral test suite for threads launchTask
// Regression test for 2026-10-06 bug: tasks were created and planned but
// executeTaskWithRecovery was never called, so no workers ever spawned.
describe("Threads API — launchTask Behavioral Test Suite (Weather SVG Scenario)", () => {
  it("Case 1: POST /api/threads triggers execution and calls executeTaskWithRecovery with manifest", async () => {
    let executeCalled = false;
    let receivedManifest = null as TaskManifest | null;

    const originalExecute = OvernightSupervisor.prototype.executeTaskWithRecovery;
    OvernightSupervisor.prototype.executeTaskWithRecovery = async function (
      task: TaskManifest,
      _options?: Parameters<OvernightSupervisor["executeTaskWithRecovery"]>[1]
    ) {
      executeCalled = true;
      receivedManifest = task;
      return task;
    };

    try {
      const req = new Request("http://localhost:3000/api/threads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Create a svg of the weather tomorrow",
          action: "launchTask",
        }),
      });

      const res = await POST(req);
      assert.ok(res.status === 200 || res.status === 201, `Expected 200/201 but got ${res.status}`);
      const data = await res.json();
      assert.ok(data.taskId || (data.task && data.task.taskId), "Response must include a task ID");

      // Give fire-and-forget a moment to trigger (within 10s budget)
      const startTime = Date.now();
      while (!executeCalled && Date.now() - startTime < 10000) {
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.ok(executeCalled, "executeTaskWithRecovery must be called within 10s");
      assert.ok(
        receivedManifest !== null,
        "executeTaskWithRecovery must receive a generated manifest"
      );
      // Direct mode: the whole goal runs in one agent loop, so the manifest
      // carries no planned milestones.
      assert.deepEqual(receivedManifest.milestones, []);
      assert.equal(receivedManifest.status, "active");
      assert.ok(receivedManifest.goal.includes("weather"));
      assert.equal(
        receivedManifest.evidenceRequired,
        true,
        "launchTask defaults evidenceRequired to true for code tasks"
      );
    } finally {
      OvernightSupervisor.prototype.executeTaskWithRecovery = originalExecute;
    }
  });

  it("Case 1b: evidenceRequired defaults on unless explicitly disabled", async () => {
    let receivedManifest = null as TaskManifest | null;
    const originalExecute = OvernightSupervisor.prototype.executeTaskWithRecovery;
    OvernightSupervisor.prototype.executeTaskWithRecovery = async function (
      task: TaskManifest
    ) {
      receivedManifest = task;
      return task;
    };

    try {
      const req = new Request("http://localhost:3000/api/threads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Refactor the parser",
          action: "launchTask",
          evidenceRequired: false,
        }),
      });

      const res = await POST(req);
      assert.ok(res.status === 200 || res.status === 201, `Expected 200/201 but got ${res.status}`);
      const data = await res.json();
      const task = data.task as TaskManifest;
      assert.notEqual(
        task.evidenceRequired,
        true,
        "Explicit evidenceRequired=false must disable the default"
      );
      if (receivedManifest) {
        assert.notEqual(receivedManifest.evidenceRequired, true);
      }
    } finally {
      OvernightSupervisor.prototype.executeTaskWithRecovery = originalExecute;
    }
  });

  it("Case 2: Direct run progresses milestones (M1 leaves pending, builderIterations > 0)", async () => {
    const supervisor = new OvernightSupervisor();
    const manifest: TaskManifest = {
      taskId: `test-weather-progress-${Date.now()}`,
      goal: "Create a svg of the weather tomorrow",
      branchName: "feat/weather-svg",
      toolchain: "node:22",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Scaffold weather SVG component",
          description: "Scaffold weather SVG component",
          dependencies: [],
          acceptanceCriteria: [{ id: "c1", assertion: "SVG layout defined" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
        {
          id: "M2",
          title: "Render dynamic sun and cloud elements",
          description: "Render dynamic sun and cloud elements",
          dependencies: ["M1"],
          acceptanceCriteria: [{ id: "c2", assertion: "Weather glyphs present" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
        {
          id: "M3",
          title: "Style SVG with forecast metadata text",
          description: "Style SVG with forecast metadata text",
          dependencies: ["M2"],
          acceptanceCriteria: [{ id: "c3", assertion: "Forecast metadata included" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    supervisor.saveCheckpoint(manifest);

    const completedTask = await supervisor.executeTaskWithRecovery(manifest, {
      agentModelClient: async () => ({
        content: "Done.",
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        model: "test-model",
      }),
      agentVerifier: () =>
        ({
          ok: true,
          changedFiles: [],
          summary: "Verified",
          output: "",
        }) as never,
    } as Parameters<OvernightSupervisor["executeTaskWithRecovery"]>[1]);

    assert.equal(
      completedTask.milestones[0].status,
      "completed",
      "M1 must leave pending and transition to completed"
    );
    assert.ok(
      (completedTask.milestones[0].builderIterations ?? 0) > 0,
      "M1 builderIterations must be > 0"
    );
  });

  it("Case 3: Does not stall with all milestones pending and zero builder iterations", async () => {
    const supervisor = new OvernightSupervisor();
    const manifest: TaskManifest = {
      taskId: `test-weather-nostall-${Date.now()}`,
      goal: "Create a svg of the weather tomorrow",
      branchName: "feat/weather-nostall",
      toolchain: "node:22",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Create weather SVG markup",
          description: "Create weather SVG markup",
          dependencies: [],
          acceptanceCriteria: [{ id: "c1", assertion: "SVG exists" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    supervisor.saveCheckpoint(manifest);

    const result = await supervisor.executeTaskWithRecovery(manifest, {
      agentModelClient: async () => ({
        content: "Done.",
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        model: "test-model",
      }),
      agentVerifier: () =>
        ({
          ok: true,
          changedFiles: [],
          summary: "Verified",
          output: "",
        }) as never,
    } as Parameters<OvernightSupervisor["executeTaskWithRecovery"]>[1]);

    const allPending = result.milestones.every((m) => m.status === "pending");
    const zeroIterations = result.milestones.every((m) => (m.builderIterations ?? 0) === 0);

    assert.ok(!allPending, "Task must not remain with all milestones pending");
    assert.ok(!zeroIterations, "Task must not have zero builder iterations");
  });

  it("Case 4: Executor failure parks the task with ambiguity flag set", async () => {
    const supervisor = new OvernightSupervisor();
    const manifest: TaskManifest = {
      taskId: `test-weather-park-${Date.now()}`,
      goal: "Create a svg of the weather tomorrow",
      branchName: "feat/weather-park",
      toolchain: "node:22",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Scaffold weather SVG",
          description: "Scaffold weather SVG",
          dependencies: [],
          acceptanceCriteria: [{ id: "c1", assertion: "SVG canvas defined" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    supervisor.saveCheckpoint(manifest);

    const parkedTask = await supervisor.executeTaskWithRecovery(manifest, {
      agentModelClient: async () => {
        throw new Error("Unrecoverable worker execution failure");
      },
    } as Parameters<OvernightSupervisor["executeTaskWithRecovery"]>[1]);

    assert.equal(
      parkedTask.status,
      "parked",
      "Task must transition to parked on repeated failures"
    );
    assert.ok(
      parkedTask.parkedReason && parkedTask.parkedReason.includes("M1"),
      "Parked reason must identify failing milestone"
    );
    assert.ok(
      parkedTask.ambiguityFlags.length > 0,
      "Ambiguity flag must be recorded for human review"
    );
    assert.equal(parkedTask.ambiguityFlags[0].milestoneId, "M1");
  });
});
