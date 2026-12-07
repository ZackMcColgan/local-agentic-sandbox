import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { OvernightSupervisor, createProductionStepExecutor } from "../lib/subagents/supervisor";
import { WorkerPool, createBuilderWorker } from "../lib/subagents/workerPool";
import type { TaskManifest } from "../lib/subagents/types";
import { ThreadStore } from "../lib/threads/threadStore";
import { latestRoundPromptTokens } from "../lib/tokenEconomics";

function mockLlamaSse(content: string, promptTokens: number, completionTokens: number): Response {
  const encoder = new TextEncoder();
  const lines = [
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
    `data: ${JSON.stringify({
      choices: [],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function initTempGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local.sandbox"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Sandbox Test"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# temp repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "chore: initial commit"], { cwd: dir, stdio: "ignore" });
}

describe("Live task token economics persistence (production WorkerPool wiring)", () => {
  it("persists per-round tokenEconomics to the thread record mid-run with WorkerPool.generate undefined", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "task-econ-live-"));
    const tmpThreads = path.join(tmpBase, "threads");
    const tmpCheckpoints = path.join(tmpBase, "checkpoints");
    const tmpRepo = path.join(tmpBase, "repo");
    fs.mkdirSync(tmpThreads, { recursive: true });
    fs.mkdirSync(tmpCheckpoints, { recursive: true });
    initTempGitRepo(tmpRepo);

    const prevThreadsDir = process.env.THREADS_DIR;
    const prevEngine = process.env.LLM_ENGINE;
    const prevFast = process.env.FAST_GRAPH_TEST;
    const prevForceMock = process.env.FORCE_MOCK;
    const prevBaseUrl = process.env.LLAMACPP_BASE_URL;
    const originalFetch = globalThis.fetch;

    process.env.THREADS_DIR = tmpThreads;
    process.env.LLM_ENGINE = "llamacpp";
    process.env.LLAMACPP_BASE_URL = "http://127.0.0.1:8089";
    delete process.env.FAST_GRAPH_TEST;
    delete process.env.FORCE_MOCK;

    let resolveM2Entered!: () => void;
    const m2Entered = new Promise<void>((r) => {
      resolveM2Entered = r;
    });
    let releaseM2!: () => void;
    const m2Gate = new Promise<void>((r) => {
      releaseM2 = r;
    });

    let callIndex = 0;
    globalThis.fetch = async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return mockLlamaSse("```ts\nexport const alpha = 1;\n```", 18400, 320);
      }
      if (callIndex === 2) {
        return mockLlamaSse(
          JSON.stringify({ approved: true, feedback: [], analysis: "looks good" }),
          19200,
          95
        );
      }
      if (callIndex === 3) {
        resolveM2Entered();
        await m2Gate;
        return mockLlamaSse("```ts\nexport const beta = 2;\n```", 21000, 400);
      }
      return mockLlamaSse(
        JSON.stringify({ approved: true, feedback: [], analysis: "looks good" }),
        22000,
        80
      );
    };

    try {
      const store = new ThreadStore(tmpThreads);
      const supervisor = new OvernightSupervisor({ checkpointDirectory: tmpCheckpoints });
      const taskId = `task-live-econ-${Date.now()}`;
      const thread = store.createThread({
        id: `thread-live-econ-${Date.now()}`,
        title: "Live token economics",
        taskId,
        isTest: true,
      });
      thread.messages.push({
        id: `msg-${Date.now()}-a`,
        role: "assistant",
        content: "Started autonomous engineering run.",
        taskId,
        timestamp: new Date().toISOString(),
      });
      store.saveThread(thread);

      const task: TaskManifest = {
        taskId,
        threadId: thread.id,
        goal: "Build alpha and beta modules",
        toolchain: "node:22",
        branchName: "feat/live-econ",
        enableGitOps: false,
        status: "active",
        milestones: [
          {
            id: "M1",
            title: "Create alpha.ts",
            description: "Write alpha module",
            plannedFiles: ["src/alpha.ts"],
            acceptanceCriteria: [
              { id: "AC-1", assertion: "alpha.ts exists", fileMatch: "src/alpha.ts" },
            ],
            status: "pending",
            builderIterations: 0,
            criticRounds: 0,
          },
          {
            id: "M2",
            title: "Create beta.ts",
            description: "Write beta module",
            plannedFiles: ["src/beta.ts"],
            acceptanceCriteria: [
              { id: "AC-2", assertion: "beta.ts exists", fileMatch: "src/beta.ts" },
            ],
            status: "pending",
            builderIterations: 0,
            criticRounds: 0,
          },
        ],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      // Production wiring: WorkerPool with generate left undefined
      const pool = new WorkerPool({
        maxConcurrency: 1,
        modelRoster: {
          planner: "test-model",
          builder: "test-model",
          critic: "test-model",
          explorer: "test-model",
          recorder: "test-model",
        },
      });
      assert.equal(pool.generate, undefined, "production WorkerPool must leave generate undefined");

      const stepExecutor = createProductionStepExecutor({
        workerPool: pool,
        repoRoot: tmpRepo,
        model: "test-model",
        testRunner: async () => ({ exitCode: 0, passed: 1, failed: 0, testsRun: 1, output: "ok" }),
      });

      const runPromise = supervisor.executeTaskWithRecovery(task, {
        stepExecutor,
        repoRoot: tmpRepo,
      });

      // Wait until M2 builder has started (M1 builder + critic have resolved)
      await m2Entered;

      // Mid-run assertion: persisted thread and manifest already carry exact M1 totals
      const midThread = await store.getThread(thread.id);
      assert.ok(midThread, "thread must exist mid-run");
      assert.ok(
        (midThread!.tokenEconomics?.rounds ?? 0) >= 1,
        "mid-run persisted thread must have rounds >= 1"
      );
      assert.equal(midThread!.tokenEconomics?.rounds, 2);
      assert.equal(midThread!.tokenEconomics?.promptTokens, 18400 + 19200);
      assert.equal(midThread!.tokenEconomics?.outputTokens, 320 + 95);
      assert.equal(latestRoundPromptTokens(midThread!.messages), 19200);

      const midManifest = await supervisor.resumeTaskFromCheckpoint(taskId);
      assert.equal(midManifest?.tokenEconomics?.rounds, 2);
      assert.equal(midManifest?.tokenEconomics?.promptTokens, 18400 + 19200);
      assert.equal(midManifest?.tokenEconomics?.outputTokens, 320 + 95);
      assert.deepEqual(midManifest?.roundPromptTokens, [18400, 19200]);

      // Unblock M2 and let the task complete
      releaseM2();
      const finished = await runPromise;
      assert.equal(finished.status, "completed");

      const finalThread = await store.getThread(thread.id);
      assert.equal(finalThread?.tokenEconomics?.rounds, 4);
      assert.equal(finalThread?.tokenEconomics?.promptTokens, 18400 + 19200 + 21000 + 22000);
      assert.equal(finalThread?.tokenEconomics?.outputTokens, 320 + 95 + 400 + 80);
      assert.equal(latestRoundPromptTokens(finalThread?.messages), 22000);
    } finally {
      globalThis.fetch = originalFetch;
      if (prevThreadsDir === undefined) delete process.env.THREADS_DIR;
      else process.env.THREADS_DIR = prevThreadsDir;
      if (prevEngine === undefined) delete process.env.LLM_ENGINE;
      else process.env.LLM_ENGINE = prevEngine;
      if (prevFast === undefined) delete process.env.FAST_GRAPH_TEST;
      else process.env.FAST_GRAPH_TEST = prevFast;
      if (prevForceMock === undefined) delete process.env.FORCE_MOCK;
      else process.env.FORCE_MOCK = prevForceMock;
      if (prevBaseUrl === undefined) delete process.env.LLAMACPP_BASE_URL;
      else process.env.LLAMACPP_BASE_URL = prevBaseUrl;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("still records burned tokens when a milestone fails (stuck / critic rejection)", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "task-econ-fail-"));
    const tmpThreads = path.join(tmpBase, "threads");
    const tmpCheckpoints = path.join(tmpBase, "checkpoints");
    const tmpRepo = path.join(tmpBase, "repo");
    fs.mkdirSync(tmpThreads, { recursive: true });
    fs.mkdirSync(tmpCheckpoints, { recursive: true });
    initTempGitRepo(tmpRepo);

    const prevThreadsDir = process.env.THREADS_DIR;
    const prevEngine = process.env.LLM_ENGINE;
    const prevFast = process.env.FAST_GRAPH_TEST;
    const prevForceMock = process.env.FORCE_MOCK;
    const prevBaseUrl = process.env.LLAMACPP_BASE_URL;
    const originalFetch = globalThis.fetch;

    process.env.THREADS_DIR = tmpThreads;
    process.env.LLM_ENGINE = "llamacpp";
    process.env.LLAMACPP_BASE_URL = "http://127.0.0.1:8089";
    delete process.env.FAST_GRAPH_TEST;
    delete process.env.FORCE_MOCK;

    let totalCalls = 0;
    // Return broken TypeScript syntax every time so AST validation triggers stuck exit on 3 consecutive identical errors
    globalThis.fetch = async () => {
      totalCalls += 1;
      return mockLlamaSse("```ts\nexport const broken = (((\n```", 1000, 50);
    };

    try {
      const store = new ThreadStore(tmpThreads);
      const supervisor = new OvernightSupervisor({ checkpointDirectory: tmpCheckpoints });
      const taskId = `task-fail-econ-${Date.now()}`;
      const thread = store.createThread({
        id: `thread-fail-econ-${Date.now()}`,
        title: "Failed milestone tokens",
        taskId,
        isTest: true,
      });

      const task: TaskManifest = {
        taskId,
        threadId: thread.id,
        goal: "Fail on syntax error",
        toolchain: "node:22",
        branchName: "feat/fail-econ",
        enableGitOps: false,
        status: "active",
        milestones: [
          {
            id: "M1",
            title: "Broken file",
            description: "Will fail AST validation",
            plannedFiles: ["src/broken.ts"],
            acceptanceCriteria: [{ id: "AC-1", assertion: "broken.ts valid" }],
            status: "pending",
            builderIterations: 0,
            criticRounds: 0,
          },
        ],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const pool = new WorkerPool({
        maxConcurrency: 1,
        modelRoster: {
          planner: "test-model",
          builder: "test-model",
          critic: "test-model",
          explorer: "test-model",
          recorder: "test-model",
        },
      });
      const stepExecutor = createProductionStepExecutor({
        workerPool: pool,
        repoRoot: tmpRepo,
        model: "test-model",
      });

      const result = await supervisor.executeTaskWithRecovery(task, {
        stepExecutor,
        repoRoot: tmpRepo,
      });

      assert.equal(result.status, "blocked");
      assert.ok(totalCalls >= 3, "builder must have invoked the model before getting stuck");

      const persistedThread = await store.getThread(thread.id);
      assert.equal(persistedThread?.tokenEconomics?.rounds, totalCalls);
      assert.equal(persistedThread?.tokenEconomics?.promptTokens, totalCalls * 1000);
      assert.equal(persistedThread?.tokenEconomics?.outputTokens, totalCalls * 50);
      assert.equal(latestRoundPromptTokens(persistedThread?.messages), 1000);
    } finally {
      globalThis.fetch = originalFetch;
      if (prevThreadsDir === undefined) delete process.env.THREADS_DIR;
      else process.env.THREADS_DIR = prevThreadsDir;
      if (prevEngine === undefined) delete process.env.LLM_ENGINE;
      else process.env.LLM_ENGINE = prevEngine;
      if (prevFast === undefined) delete process.env.FAST_GRAPH_TEST;
      else process.env.FAST_GRAPH_TEST = prevFast;
      if (prevForceMock === undefined) delete process.env.FORCE_MOCK;
      else process.env.FORCE_MOCK = prevForceMock;
      if (prevBaseUrl === undefined) delete process.env.LLAMACPP_BASE_URL;
      else process.env.LLAMACPP_BASE_URL = prevBaseUrl;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("preserves FAST_GRAPH_TEST synthetic semantics when WorkerPool.generate is undefined and onUsage is set", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "fast-graph-guard-"));
    const prevFast = process.env.FAST_GRAPH_TEST;
    process.env.FAST_GRAPH_TEST = "1";
    try {
      let usageCount = 0;
      const pool = new WorkerPool({
        onUsage: () => {
          usageCount += 1;
        },
      });
      assert.equal(pool.generate, undefined);
      const builder = createBuilderWorker(pool.workerOptionsFor("builder"));
      const res = await builder.executeMilestoneWork(
        {
          id: "M1",
          title: "Synthetic guard",
          description: "Verify synthetic fallback remains active",
          plannedFiles: ["src/synth.ts"],
          acceptanceCriteria: [{ id: "AC-1", assertion: "synth exists" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
        { repoRoot: tmpRepo }
      );
      assert.equal(
        res.synthetic,
        true,
        "FAST_GRAPH_TEST must remain synthetic when generate is undefined"
      );
      assert.equal(usageCount, 0, "synthetic path does not emit LLM usage");
    } finally {
      if (prevFast === undefined) delete process.env.FAST_GRAPH_TEST;
      else process.env.FAST_GRAPH_TEST = prevFast;
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
