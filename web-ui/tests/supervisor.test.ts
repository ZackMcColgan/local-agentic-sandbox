import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import {
  OvernightSupervisor,
  dispatchTaskExecutor,
  ZERO_EVIDENCE_COMPLETION_REASON,
} from "../lib/subagents/supervisor.js";
import { TaskManifest, Milestone } from "../lib/subagents/types.js";

describe("Phase 1 — Supervisor & LangGraph Checkpointing Suite", () => {
  const testCheckpointDir = path.resolve(process.cwd(), "temp-test-checkpoints");

  it("stall detection parks task after N minutes of no forward progress and flags ambiguity for morning", async () => {
    if (!fs.existsSync(testCheckpointDir)) fs.mkdirSync(testCheckpointDir, { recursive: true });

    try {
      // Test with short 100ms stall threshold to verify state snapshot & parking logic
      const supervisor = new OvernightSupervisor({
        checkpointDirectory: testCheckpointDir,
        stallTimeoutMs: 100,
      });

      const stalledTask: TaskManifest = {
        taskId: "task-stall-detection",
        goal: "Stalled task with zero forward progress",
        toolchain: "node:22",
        branchName: "task/stalled",
        status: "active",
        milestones: [
          {
            id: "M1",
            title: "Milestone that makes no progress",
            description: "Endless spin simulation",
            acceptanceCriteria: [{ id: "AC-1", assertion: "Never satisfied" }],
            status: "pending",
            builderIterations: 0,
            criticRounds: 0,
          },
        ],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date(Date.now() - 500).toISOString(),
        updatedAt: new Date(Date.now() - 500).toISOString(), // 500ms ago -> stalled relative to 100ms
      };

      const result = await supervisor.checkStallAndReconcile(stalledTask);
      assert.equal(result.status, "parked", "Task must be parked when stall threshold is exceeded");
      assert.ok(result.ambiguityFlags.length >= 1, "Must flag an ambiguity for the morning report");
      assert.ok(result.parkedReason, "Must record a parked reason");
      assert.ok(result.parkedReason?.includes("Stall detected"), "Reason must mention stall");
    } finally {
      if (fs.existsSync(testCheckpointDir)) {
        fs.rmSync(testCheckpointDir, { recursive: true, force: true });
      }
    }
  });

  it("asserts executor waits on slow Ollama response (2s delay) rather than timing out prematurely", async () => {
    const testDir = path.resolve(process.cwd(), "temp-test-slow-" + Date.now());
    if (!fs.existsSync(testDir)) fs.mkdirSync(testDir, { recursive: true });

    try {
      const supervisor = new OvernightSupervisor({
        checkpointDirectory: testDir,
        stallTimeoutMs: 60000,
      });

      const task: TaskManifest = {
        taskId: "task-slow-wait-test",
        goal: "Test slow generation wait",
        toolchain: "node:22",
        branchName: "task/slow-wait",
        status: "active",
        milestones: [
          {
            id: "M1",
            title: "Slow milestone",
            description: "Takes 2s to generate",
            acceptanceCriteria: [{ id: "AC-1", assertion: "Waits 2s" }],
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

      const result = await supervisor.executeTaskWithRecovery(task, {
        agentModelClient: async () => {
          // Simulate a 2s slow Ollama response
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return {
            content: "Done.",
            toolCalls: [],
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
            model: "test-model",
          };
        },
        agentVerifier: ({ repoRoot }: any) => ({ ok: true, changedFiles: [], summary: "Verified", output: "" }),
      });
      assert.equal(result.status, "completed", "Task must complete after slow executor completes");
      assert.equal(result.milestones[0].status, "completed");
    } finally {
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    }
  });

  it("records real per-call token usage into the thread token rollup and leaves unreported usage at 0", async () => {
    const { ThreadStore } = await import("../lib/threads/threadStore.js");
    const { latestRoundPromptTokens } = await import("../lib/tokenEconomics.js");
    const tmpBase = path.resolve(process.cwd(), "temp-test-tokens-" + Date.now());
    const tmpCheckpoints = path.join(tmpBase, "checkpoints");
    const tmpThreads = path.join(tmpBase, "threads");
    fs.mkdirSync(tmpCheckpoints, { recursive: true });
    fs.mkdirSync(tmpThreads, { recursive: true });
    const prevThreadsDir = process.env.THREADS_DIR;
    process.env.THREADS_DIR = tmpThreads;

    try {
      const store = new ThreadStore(tmpThreads);
      const supervisor = new OvernightSupervisor({ checkpointDirectory: tmpCheckpoints });

      // 1. Executor reports known token counts
      const threadWithUsage = store.createThread({
        id: `thread-usage-${Date.now()}`,
        title: "Token usage test",
        isTest: true,
      });
      const taskWithUsage: TaskManifest = {
        taskId: `task-usage-${Date.now()}`,
        threadId: threadWithUsage.id,
        goal: "Verify token rollup recording",
        toolchain: "node:22",
        branchName: "task/token-usage",
        status: "active",
        milestones: [
          {
            id: "M1",
            title: "Step 1",
            description: "First",
            acceptanceCriteria: [{ id: "AC-1", assertion: "ok" }],
            status: "pending",
            builderIterations: 0,
            criticRounds: 0,
          },
          {
            id: "M2",
            title: "Step 2",
            description: "Second",
            acceptanceCriteria: [{ id: "AC-2", assertion: "ok" }],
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

      const usageSchedule = [
        { promptTokens: 500, completionTokens: 200 },
        { promptTokens: 700, completionTokens: 150 },
        { promptTokens: 900, completionTokens: 150 },
      ];
      let usageCall = 0;
      const resWithUsage = await supervisor.executeTaskWithRecovery(taskWithUsage, {
        agentModelClient: async () => {
          const u = usageSchedule[Math.min(usageCall++, usageSchedule.length - 1)];
          return {
            content: "Done.",
            toolCalls: [],
            usage: { promptTokens: u.promptTokens, completionTokens: u.completionTokens, totalTokens: u.promptTokens + u.completionTokens },
            model: "test-model",
          };
        },
        agentVerifier: ({ repoRoot }: any) => ({ ok: true, changedFiles: [], summary: "Verified", output: "" }),
      });

      assert.equal(resWithUsage.status, "completed");
      const rollup = store.getTokenEconomics(threadWithUsage.id);
      assert.equal(rollup.rounds, 3, "Completed job rollup must sum rounds across milestones");
      assert.equal(
        rollup.promptTokens,
        2100,
        "Completed job rollup must sum promptTokens across milestones"
      );
      assert.equal(
        rollup.outputTokens,
        500,
        "Completed job rollup must sum outputTokens across milestones"
      );
      const loadedThread = await store.getThread(threadWithUsage.id);
      assert.equal(
        latestRoundPromptTokens(loadedThread?.messages),
        900,
        "Header context meter must see latest round prompt tokens"
      );

      // 2. Executor reports NO token usage -> rollup stays 0 (never fabricated)
      const threadNoUsage = store.createThread({
        id: `thread-no-usage-${Date.now()}`,
        title: "No token usage test",
        isTest: true,
      });
      const taskNoUsage: TaskManifest = {
        ...taskWithUsage,
        taskId: `task-no-usage-${Date.now()}`,
        threadId: threadNoUsage.id,
        milestones: [
          {
            id: "M1",
            title: "Step 1",
            description: "First",
            acceptanceCriteria: [{ id: "AC-1", assertion: "ok" }],
            status: "pending",
            builderIterations: 0,
            criticRounds: 0,
          },
        ],
        currentMilestoneIndex: 0,
        checkpoints: [],
        journal: [],
      };

      const resNoUsage = await supervisor.executeTaskWithRecovery(taskNoUsage, {
        agentModelClient: async () => ({
          content: "Done.",
          toolCalls: [],
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          model: "test-model",
        }),
        agentVerifier: ({ repoRoot }: any) => ({ ok: true, changedFiles: [], summary: "Verified", output: "" }),
      });
      // Adjusted for completion-truth guard: zero diff + zero tokens + zero justification must fail.
      assert.equal(resNoUsage.status, "failed");
      assert.equal(resNoUsage.errorSummary, ZERO_EVIDENCE_COMPLETION_REASON);
      const zeroRollup = store.getTokenEconomics(threadNoUsage.id);
      assert.deepEqual(zeroRollup, { rounds: 0, promptTokens: 0, outputTokens: 0, compactions: 0 });
    } finally {
      if (prevThreadsDir === undefined) delete process.env.THREADS_DIR;
      else process.env.THREADS_DIR = prevThreadsDir;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("dispatchTaskExecutor: TASK_EXECUTOR_MODE=direct selects the direct route", () => {
    const prevMode = process.env.TASK_EXECUTOR_MODE;
    process.env.TASK_EXECUTOR_MODE = "direct";
    try {
      const task: TaskManifest = {
        taskId: "task-dispatch-direct",
        goal: "Dispatch routing selects direct when the flag is set",
        toolchain: "node:22",
        branchName: "task/dispatch-direct",
        status: "active",
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const route = dispatchTaskExecutor(task);
      assert.equal(route.mode, "direct");
      assert.equal(route.isDirect, true);
      assert.equal(typeof route.runDirect, "function", "direct route must expose runDirect");
    } finally {
      if (prevMode !== undefined) process.env.TASK_EXECUTOR_MODE = prevMode;
      else delete process.env.TASK_EXECUTOR_MODE;
    }
  });

  it("behavioral (a): TASK_EXECUTOR_MODE=direct invokes clean-sheet agent loop once for whole task goal, writes changed file, emits unified stream events, and verifies", async () => {
    const { ThreadStore } = await import("../lib/threads/threadStore.js");
    const tmpBase = path.resolve(process.cwd(), `temp-test-direct-behav-a-${Date.now()}`);
    const tmpRepo = path.join(tmpBase, "repo");
    const tmpCheckpoints = path.join(tmpBase, "checkpoints");
    const tmpThreads = path.join(tmpBase, "threads");
    fs.mkdirSync(tmpRepo, { recursive: true });
    fs.mkdirSync(tmpCheckpoints, { recursive: true });
    fs.mkdirSync(tmpThreads, { recursive: true });
    execSync("git init", { cwd: tmpRepo, stdio: "ignore" });
    execSync('git config user.email "agent-test@example.com"', { cwd: tmpRepo, stdio: "ignore" });
    execSync('git config user.name "Agent Test"', { cwd: tmpRepo, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpRepo, "README.md"), "# test\n", "utf8");
    execSync("git add README.md", { cwd: tmpRepo, stdio: "ignore" });
    execSync('git commit -m "init"', { cwd: tmpRepo, stdio: "ignore" });

    const prevMode = process.env.TASK_EXECUTOR_MODE;
    const prevThreadsDir = process.env.THREADS_DIR;
    process.env.TASK_EXECUTOR_MODE = "direct";
    process.env.THREADS_DIR = tmpThreads;

    try {
      const store = new ThreadStore(tmpThreads);
      const thread = store.createThread({
        id: `thread-direct-a-${Date.now()}`,
        title: "Direct dispatch behavioral test",
        isTest: true,
      });

      const supervisor = new OvernightSupervisor({
        checkpointDirectory: tmpCheckpoints,
        threadsDirectory: tmpThreads,
      });

      const task: TaskManifest = {
        taskId: `task-direct-a-${Date.now()}`,
        threadId: thread.id,
        goal: "Create src/greeting.ts exporting greet(name)",
        toolchain: "node:22",
        branchName: "feat/direct-behav-a",
        status: "active",
        enableGitOps: false,
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      let towerCalls = 0;
      let modelCalls = 0;
      let seenUserGoal = "";
      let verifierRan = false;

      const result = await supervisor.executeTaskWithRecovery(task, {
        repoRoot: tmpRepo,
        threadsDirectory: tmpThreads,
        stepExecutor: async () => {
          towerCalls += 1;
          return { status: "completed", diff: "+tower should not run" };
        },
        agentModelClient: async (req) => {
          modelCalls += 1;
          if (modelCalls === 1) {
            const userMsg = req.messages[1];
            seenUserGoal = typeof userMsg?.content === "string" ? userMsg.content : "";
            return {
              content: "",
              toolCalls: [
                {
                  id: "call_1",
                  name: "write_file",
                  rawArguments: JSON.stringify({
                    path: "src/greeting.ts",
                    content:
                      "export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n",
                  }),
                  arguments: {
                    path: "src/greeting.ts",
                    content:
                      "export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n",
                  },
                },
              ],
              usage: { promptTokens: 200, completionTokens: 40, totalTokens: 240 },
              model: "test-model",
            };
          }
          return {
            content: "Created src/greeting.ts exporting greet(name).",
            toolCalls: [],
            usage: { promptTokens: 250, completionTokens: 60, totalTokens: 310 },
            model: "test-model",
          };
        },
        agentVerifier: ({ repoRoot }) => {
          verifierRan = true;
          const exists = fs.existsSync(path.join(repoRoot, "src", "greeting.ts"));
          return {
            ok: exists,
            changedFiles: exists ? ["src/greeting.ts"] : [],
            summary: exists ? "Verified src/greeting.ts" : "Missing file",
            output: "",
          };
        },
      });

      assert.equal(
        towerCalls,
        0,
        "tower stepExecutor must be skipped when TASK_EXECUTOR_MODE=direct"
      );
      assert.equal(
        result.status,
        "completed",
        `expected completed, got ${result.status}: ${result.errorSummary}`
      );
      assert.equal(modelCalls, 2, "agent loop must run write turn then finish turn");
      assert.equal(
        seenUserGoal,
        "Create src/greeting.ts exporting greet(name)",
        "whole task goal must reach the agent loop as messages[1]"
      );

      const writtenPath = path.join(tmpRepo, "src", "greeting.ts");
      assert.equal(
        fs.existsSync(writtenPath),
        true,
        "agent loop must write src/greeting.ts on disk"
      );
      assert.match(fs.readFileSync(writtenPath, "utf8"), /export function greet/);
      assert.equal(verifierRan, true, "agent verifier must have executed");

      assert.ok(
        (result.tokenEconomics?.promptTokens ?? 0) > 0,
        "real prompt tokens must be recorded"
      );
      assert.ok(
        (result.tokenEconomics?.outputTokens ?? 0) > 0,
        "real output tokens must be recorded"
      );
      assert.equal(
        result.journal.some((j) => j.action === "agent:tool_result"),
        false,
        "per-turn tool strings must not clutter task.journal (they populate ChatMessage.traces[])"
      );
      assert.ok(
        result.journal.some((j) => j.action === "agent:finished"),
        "agent loop finish event must emit into the unified task journal stream"
      );
      const persistedThread = await store.getThread(thread.id);
      assert.ok(persistedThread, "direct task thread must exist");
      const assistantMsg = persistedThread.messages.find(
        (m) => m.role === "assistant" && m.taskId === task.taskId
      );
      assert.ok(assistantMsg, "direct run must upsert an assistant ChatMessage on the thread");
      assert.equal(assistantMsg.status, "completed");
      assert.ok(
        assistantMsg.traces?.some((t) => t.tool === "write_file"),
        "assistant ChatMessage.traces[] must record write_file execution"
      );
    } finally {
      if (prevMode !== undefined) process.env.TASK_EXECUTOR_MODE = prevMode;
      else delete process.env.TASK_EXECUTOR_MODE;
      if (prevThreadsDir !== undefined) process.env.THREADS_DIR = prevThreadsDir;
      else delete process.env.THREADS_DIR;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("behavioral (c): zero-evidence finish fails with completion-truth guard reason on both tower and direct routes", async () => {
    const tmpBase = path.resolve(process.cwd(), `temp-test-truth-guard-${Date.now()}`);
    const tmpRepo = path.join(tmpBase, "repo");
    const tmpCheckpoints = path.join(tmpBase, "checkpoints");
    fs.mkdirSync(tmpRepo, { recursive: true });
    fs.mkdirSync(tmpCheckpoints, { recursive: true });
    const prevMode = process.env.TASK_EXECUTOR_MODE;

    const makeTask = (taskId: string): TaskManifest => ({
      taskId,
      goal: "Verify completion-truth guard rejects hollow runs",
      toolchain: "node:22",
      branchName: `feat/${taskId}`,
      status: "active",
      enableGitOps: false,
      milestones: [
        {
          id: "M1",
          title: "Step 1",
          description: "Zero-evidence test step",
          acceptanceCriteria: [{ id: "AC-1", assertion: "ok" }],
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
    });

    try {
      const supervisor = new OvernightSupervisor({ checkpointDirectory: tmpCheckpoints });

      // 1. Tower route zero-evidence finish -> fails with exact guard reason
      delete process.env.TASK_EXECUTOR_MODE;
      const towerRes = await supervisor.executeTaskWithRecovery(makeTask("task-hollow-tower"), {
        repoRoot: tmpRepo,
        stepExecutor: async () => ({ status: "completed" }),
      });
      assert.equal(towerRes.status, "failed", "zero-evidence tower run must fail");
      assert.equal(towerRes.errorSummary, ZERO_EVIDENCE_COMPLETION_REASON);
      assert.equal(towerRes.milestones[0].status, "failed");
      assert.equal(towerRes.milestones[0].lastError, ZERO_EVIDENCE_COMPLETION_REASON);

      // 2. Direct route zero-evidence finish (no files, no tokens, no justification) -> fails with exact guard reason
      process.env.TASK_EXECUTOR_MODE = "direct";
      const directRes = await supervisor.executeTaskWithRecovery(makeTask("task-hollow-direct"), {
        repoRoot: tmpRepo,
        stepExecutor: async () => ({ status: "completed", diff: "+unused" }),
        agentModelClient: async () => ({
          content: "Done.",
          toolCalls: [],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        }),
        agentVerifier: () => ({
          ok: true,
          changedFiles: [],
          summary: "stub",
          output: "",
        }),
      });
      assert.equal(directRes.status, "failed", "zero-evidence direct run must fail");
      assert.equal(directRes.errorSummary, ZERO_EVIDENCE_COMPLETION_REASON);
      assert.equal(directRes.milestones[0].status, "failed");
      assert.equal(directRes.milestones[0].lastError, ZERO_EVIDENCE_COMPLETION_REASON);

      // 3. Explicit no-change justification allows legitimate completion
      delete process.env.TASK_EXECUTOR_MODE;
      const justifiedRes = await supervisor.executeTaskWithRecovery(
        makeTask("task-justified-nochange"),
        {
          repoRoot: tmpRepo,
          stepExecutor: async () => ({
            status: "completed",
            noChangeReason: "Target behavior already present and verified by tests.",
          }),
        }
      );
      assert.equal(
        justifiedRes.status,
        "completed",
        "explicit noChangeReason must allow completion"
      );
    } finally {
      if (prevMode !== undefined) process.env.TASK_EXECUTOR_MODE = prevMode;
      else delete process.env.TASK_EXECUTOR_MODE;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("direct mode runs agent loop ONCE for the whole task goal without per-milestone decomposition or retries", async () => {
    const tmpBase = path.resolve(process.cwd(), `temp-test-direct-once-${Date.now()}`);
    const tmpRepo = path.join(tmpBase, "repo");
    const tmpCheckpoints = path.join(tmpBase, "checkpoints");
    fs.mkdirSync(tmpRepo, { recursive: true });
    fs.mkdirSync(tmpCheckpoints, { recursive: true });
    const prevMode = process.env.TASK_EXECUTOR_MODE;
    process.env.TASK_EXECUTOR_MODE = "direct";

    try {
      const supervisor = new OvernightSupervisor({ checkpointDirectory: tmpCheckpoints });
      const task: TaskManifest = {
        taskId: `task-direct-once-${Date.now()}`,
        goal: "Write both src/step1.ts and src/step2.ts in one agent run",
        toolchain: "node:22",
        branchName: "feat/direct-once",
        status: "active",
        enableGitOps: false,
        milestones: [
          {
            id: "M1",
            title: "First step",
            description: "Write src/step1.ts",
            plannedFiles: ["src/step1.ts"],
            acceptanceCriteria: [{ id: "AC-1", assertion: "step1 written" }],
            status: "pending",
            builderIterations: 0,
            criticRounds: 0,
          },
          {
            id: "M2",
            title: "Second step",
            description: "Write src/step2.ts",
            plannedFiles: ["src/step2.ts"],
            acceptanceCriteria: [{ id: "AC-2", assertion: "step2 written" }],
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

      let runStarts = 0;
      let turnCount = 0;

      const result = await supervisor.executeTaskWithRecovery(task, {
        repoRoot: tmpRepo,
        stepExecutor: async () => {
          throw new Error("Tower stepExecutor must not run in direct mode");
        },
        agentModelClient: async (req) => {
          turnCount += 1;
          if (req.messages.length === 2) {
            runStarts += 1;
          }
          if (turnCount === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "c1",
                  name: "write_file",
                  rawArguments: JSON.stringify({
                    path: "src/step1.ts",
                    content: "export const step1 = 1;\n",
                  }),
                  arguments: { path: "src/step1.ts", content: "export const step1 = 1;\n" },
                },
              ],
              usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
            };
          }
          if (turnCount === 2) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "c2",
                  name: "write_file",
                  rawArguments: JSON.stringify({
                    path: "src/step2.ts",
                    content: "export const step2 = 2;\n",
                  }),
                  arguments: { path: "src/step2.ts", content: "export const step2 = 2;\n" },
                },
              ],
              usage: { promptTokens: 120, completionTokens: 20, totalTokens: 140 },
            };
          }
          return {
            content: "Wrote both src/step1.ts and src/step2.ts.",
            toolCalls: [],
            usage: { promptTokens: 140, completionTokens: 20, totalTokens: 160 },
          };
        },
        agentVerifier: () => ({
          ok: true,
          changedFiles: ["src/step1.ts", "src/step2.ts"],
          summary: "Verified both files",
          output: "",
        }),
      });

      assert.equal(result.status, "completed");
      assert.equal(runStarts, 1, "direct mode must run runAgentLoop ONCE for the whole task");
      assert.equal(fs.existsSync(path.join(tmpRepo, "src", "step1.ts")), true);
      assert.equal(fs.existsSync(path.join(tmpRepo, "src", "step2.ts")), true);
    } finally {
      if (prevMode !== undefined) process.env.TASK_EXECUTOR_MODE = prevMode;
      else delete process.env.TASK_EXECUTOR_MODE;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("direct mode parks loudly when end-of-task gitOps commit fails and HEAD did not advance", async () => {
    const { WorkerGitOps } = await import("../lib/git/workerGitOps.js");
    const tmpBase = path.resolve(process.cwd(), `temp-test-direct-commit-fail-${Date.now()}`);
    const tmpRepo = path.join(tmpBase, "repo");
    const tmpCheckpoints = path.join(tmpBase, "checkpoints");
    fs.mkdirSync(tmpRepo, { recursive: true });
    fs.mkdirSync(tmpCheckpoints, { recursive: true });
    execSync("git init", { cwd: tmpRepo, stdio: "ignore" });
    execSync('git config user.email "agent-test@example.com"', { cwd: tmpRepo, stdio: "ignore" });
    execSync('git config user.name "Agent Test"', { cwd: tmpRepo, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpRepo, "README.md"), "# init\n", "utf8");
    execSync("git add README.md", { cwd: tmpRepo, stdio: "ignore" });
    execSync('git commit -m "init"', { cwd: tmpRepo, stdio: "ignore" });

    const prevMode = process.env.TASK_EXECUTOR_MODE;
    process.env.TASK_EXECUTOR_MODE = "direct";

    try {
      const supervisor = new OvernightSupervisor({ checkpointDirectory: tmpCheckpoints });
      const task: TaskManifest = {
        taskId: `task-direct-commit-fail-${Date.now()}`,
        goal: "Write src/fail-commit.ts",
        toolchain: "node:22",
        branchName: "feat/direct-commit-fail",
        status: "active",
        enableGitOps: true,
        gitOpsBranchCreated: true,
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const failingGitOps = new WorkerGitOps({
        runId: task.taskId,
        repoDir: tmpRepo,
        pushConfigured: false,
        commandRunner: async (_file, args) => {
          if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
            return { exitCode: 0, stdout: "feat/direct-commit-fail\n", stderr: "" };
          }
          if (args[0] === "add") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "commit") {
            return { exitCode: 1, stdout: "", stderr: "simulated commit hook failure" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });

      let turn = 0;
      const result = await supervisor.executeTaskWithRecovery(task, {
        repoRoot: tmpRepo,
        gitOps: failingGitOps,
        agentModelClient: async () => {
          turn += 1;
          if (turn === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "c_write",
                  name: "write_file",
                  rawArguments: JSON.stringify({
                    path: "src/fail-commit.ts",
                    content: "export const ok = true;\n",
                  }),
                  arguments: { path: "src/fail-commit.ts", content: "export const ok = true;\n" },
                },
              ],
              usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
            };
          }
          return {
            content: "Wrote src/fail-commit.ts.",
            toolCalls: [],
            usage: { promptTokens: 120, completionTokens: 15, totalTokens: 135 },
          };
        },
        agentVerifier: () => ({
          ok: true,
          changedFiles: ["src/fail-commit.ts"],
          summary: "Verified src/fail-commit.ts",
          output: "",
          testGatePassed: true,
        }),
      });

      assert.equal(result.status, "parked", "failed end-of-task commit must park, not complete");
      assert.match(
        result.parkedReason || "",
        /simulated commit hook failure/,
        "parkedReason must include the commit error details"
      );
      assert.ok(
        result.journal.some((j) => j.action === "commit-failed"),
        "journal must record the commit failure"
      );
    } finally {
      if (prevMode !== undefined) process.env.TASK_EXECUTOR_MODE = prevMode;
      else delete process.env.TASK_EXECUTOR_MODE;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("direct mode captures advanced HEAD SHA if model committed itself and skips duplicate gitOps.runGateTest when verifier already passed runTestGate", async () => {
    const { WorkerGitOps } = await import("../lib/git/workerGitOps.js");
    const tmpBase = path.resolve(process.cwd(), `temp-test-direct-dedup-gate-${Date.now()}`);
    const tmpRepo = path.join(tmpBase, "repo");
    const tmpCheckpoints = path.join(tmpBase, "checkpoints");
    fs.mkdirSync(tmpRepo, { recursive: true });
    fs.mkdirSync(tmpCheckpoints, { recursive: true });
    execSync("git init", { cwd: tmpRepo, stdio: "ignore" });
    execSync('git config user.email "agent-test@example.com"', { cwd: tmpRepo, stdio: "ignore" });
    execSync('git config user.name "Agent Test"', { cwd: tmpRepo, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpRepo, "README.md"), "# init\n", "utf8");
    execSync("git add README.md", { cwd: tmpRepo, stdio: "ignore" });
    execSync('git commit -m "init"', { cwd: tmpRepo, stdio: "ignore" });

    const prevMode = process.env.TASK_EXECUTOR_MODE;
    process.env.TASK_EXECUTOR_MODE = "direct";

    try {
      const supervisor = new OvernightSupervisor({ checkpointDirectory: tmpCheckpoints });
      const task: TaskManifest = {
        taskId: `task-direct-dedup-gate-${Date.now()}`,
        goal: "Write src/dedup.ts and finish",
        toolchain: "node:22",
        branchName: "feat/direct-dedup-gate",
        status: "active",
        enableGitOps: true,
        gitOpsBranchCreated: true,
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      let runGateTestCalls = 0;
      const scriptedGitOps = new WorkerGitOps({
        runId: task.taskId,
        repoDir: tmpRepo,
        pushConfigured: false,
        commandRunner: async (_file, args) => {
          if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
            return { exitCode: 0, stdout: "feat/direct-dedup-gate\n", stderr: "" };
          }
          if (args[0] === "add") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (args[0] === "commit") {
            // Simulate stageAndCommit failing/returning no SHA after model already committed
            return { exitCode: 1, stdout: "", stderr: "nothing to commit" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      scriptedGitOps.stageAndCommit = async () => ({
        commitSha: "",
        shortSha: "",
        eventMarkdown: "nothing staged",
      });
      scriptedGitOps.runGateTest = async () => {
        runGateTestCalls += 1;
        throw new Error("gitOps.runGateTest must not run twice on direct completion");
      };

      let turn = 0;
      const result = await supervisor.executeTaskWithRecovery(task, {
        repoRoot: tmpRepo,
        gitOps: scriptedGitOps,
        agentModelClient: async () => {
          turn += 1;
          if (turn === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "c_write",
                  name: "write_file",
                  rawArguments: JSON.stringify({
                    path: "src/dedup.ts",
                    content: "export const dedup = 1;\n",
                  }),
                  arguments: { path: "src/dedup.ts", content: "export const dedup = 1;\n" },
                },
              ],
              usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
            };
          }
          if (turn === 2) {
            // Simulate the model committing via run_command
            execSync("git add src/dedup.ts", { cwd: tmpRepo, stdio: "ignore" });
            execSync('git commit -m "in-loop commit"', { cwd: tmpRepo, stdio: "ignore" });
          }
          return {
            content: "Wrote src/dedup.ts.",
            toolCalls: [],
            usage: { promptTokens: 120, completionTokens: 15, totalTokens: 135 },
          };
        },
        agentVerifier: () => ({
          ok: true,
          changedFiles: ["src/dedup.ts"],
          summary: "Verified 1 changed file(s) (1 passed, 0 failed).",
          output: "",
          testGatePassed: true,
        }),
      });

      const expectedHead = execSync("git rev-parse HEAD", {
        cwd: tmpRepo,
        encoding: "utf8",
      }).trim();

      assert.equal(
        result.status,
        "completed",
        `expected completed, got ${result.status}: ${result.errorSummary}`
      );
      assert.equal(
        runGateTestCalls,
        0,
        "gitOps.runGateTest must not run a second time when direct verifier passed runTestGate"
      );
      assert.equal(result.gatePassed, true);
      assert.ok(
        result.journal.some(
          (j) =>
            j.action === "commit" &&
            (j.data as { commitSha?: string } | undefined)?.commitSha === expectedHead
        ),
        "supervisor must capture advanced HEAD SHA when model committed itself"
      );
    } finally {
      if (prevMode !== undefined) process.env.TASK_EXECUTOR_MODE = prevMode;
      else delete process.env.TASK_EXECUTOR_MODE;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
