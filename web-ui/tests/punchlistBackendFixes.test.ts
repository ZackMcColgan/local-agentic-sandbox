import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";

function findRepoRoot(): string {
  const candidates = [
    process.cwd(),
    path.resolve(process.cwd(), ".."),
    path.resolve(process.cwd(), "../.."),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "package.json")) && fs.existsSync(path.join(dir, "web-ui"))) {
      return dir;
    }
  }
  return process.cwd();
}

describe("Flash 3.8 Backend Shakeout — Fix 1: B-P0-1 Dockerfile Surgical Patch", () => {
  it("web-ui/Dockerfile copies workspace package.json files in Stage 1", () => {
    const dockerfileContent = fs.readFileSync(
      path.resolve(findRepoRoot(), "web-ui/Dockerfile"),
      "utf8"
    );
    assert.match(
      dockerfileContent,
      /COPY mcp-server\/package\*\.json \.\/mcp-server\//,
      "Dockerfile Stage 1 must copy mcp-server/package*.json"
    );
    assert.match(
      dockerfileContent,
      /COPY browser-mcp\/package\*\.json \.\/browser-mcp\//,
      "Dockerfile Stage 1 must copy browser-mcp/package*.json"
    );
  });

});

describe("Flash 3.8 Backend Shakeout — Fix 3: B-P0-3 stripCodeFence", () => {
  it("stripCodeFence cleanly strips fences with trailing spaces", async () => {
    const { stripCodeFence } = await import("../lib/subagents/llmClient.js");
    const input = "```typescript   \nconst x = 1;\n```";
    assert.equal(stripCodeFence(input), "const x = 1;");
  });

  it("stripCodeFence strips conversational preamble and closing remarks around code fences", async () => {
    const { stripCodeFence } = await import("../lib/subagents/llmClient.js");
    const input = "Here is the fix:\n```typescript\nconst y = 2;\n```\nHope this helps!";
    assert.equal(stripCodeFence(input), "const y = 2;");
  });

  it("stripCodeFence handles CRLF cleanly", async () => {
    const { stripCodeFence } = await import("../lib/subagents/llmClient.js");
    const input = "```\r\nconst z = 3;\r\n```";
    assert.equal(stripCodeFence(input), "const z = 3;");
  });
});

describe("Flash 3.8 Backend Shakeout — Fix 4: B-P1-1 Task Cancellation & AbortController", () => {
  it("cancelTask aborts the registered AbortController for a taskId", async () => {
    const { cancelTask, OvernightSupervisor } = await import("../lib/subagents/supervisor.js");
    assert.equal(typeof cancelTask, "function", "cancelTask must be exported");

    const supervisor = new OvernightSupervisor();
    const taskId = "task-cancel-test-1";
    const controller = new AbortController();
    supervisor.setAbortController(taskId, controller);

    assert.equal(controller.signal.aborted, false, "Signal should not be aborted initially");
    const cancelled = cancelTask(taskId);
    assert.equal(cancelled, true, "cancelTask should return true for registered task");
    assert.equal(controller.signal.aborted, true, "Signal must be aborted after cancelTask");
    assert.equal(
      supervisor.getAbortController(taskId),
      undefined,
      "Controller must be removed after cancellation"
    );
  });

  it("executeTaskWithRecovery halts between milestone steps when signal is aborted", async () => {
    const { OvernightSupervisor } = await import("../lib/subagents/supervisor.js");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-abort-"));
    const supervisor = new OvernightSupervisor({ checkpointDirectory: tmpDir });
    const controller = new AbortController();

    let stepsExecuted = 0;
    const mockStepExecutor = async () => {
      stepsExecuted++;
      // Abort after first milestone
      controller.abort();
      return { status: "completed", targetFile: "file.ts", diff: "diff" };
    };

    const task = {
      taskId: "task-abort-loop-test",
      status: "active",
      currentMilestoneIndex: 0,
      journal: [],
      checkpoints: [],
      milestones: [
        {
          id: "M1",
          title: "M1",
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
          acceptanceCriteria: [],
        },
        {
          id: "M2",
          title: "M2",
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
          acceptanceCriteria: [],
        },
      ],
    } as unknown as Parameters<typeof supervisor.executeTaskWithRecovery>[0];

    try {
      const res = await supervisor.executeTaskWithRecovery(task, {
        stepExecutor: mockStepExecutor as unknown as NonNullable<
          Parameters<typeof supervisor.executeTaskWithRecovery>[1]
        >["stepExecutor"],
        signal: controller.signal,
      });

      assert.equal(stepsExecuted, 1, "Only first milestone should execute before abort halts loop");
      assert.equal(res.status, "cancelled", "Task status must be marked cancelled");
      assert.equal(res.milestones[1].status, "pending", "Second milestone must remain pending");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Flash 3.8 Backend Shakeout — Fix 5: B-P1-2 SelfDeployPipeline Branch Merge to develop", () => {
  it("executeDeploy rejects main or master branch deployment", async () => {
    const { SelfDeployPipeline } = await import("../lib/deploy/selfDeploy.js");
    const pipeline = new SelfDeployPipeline({
      enabled: true,
      commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      healthChecker: async () => ({ status: 200, ok: true }),
    });

    await assert.rejects(async () => {
      await pipeline.executeDeploy({
        branchName: "main",
        previousSha: "sha1",
        newSha: "sha2",
      });
    }, /strictly blocked by safety rails/i);
  });

  it("executeDeploy runs git checkout develop and git merge --no-ff when branchName is feat/task-*", async () => {
    const { SelfDeployPipeline } = await import("../lib/deploy/selfDeploy.js");
    const executedCommands: { file: string; args: string[] }[] = [];

    const pipeline = new SelfDeployPipeline({
      enabled: true,
      commandRunner: async (file: string, args: string[]) => {
        executedCommands.push({ file, args });
        const fullCmd = [file, ...args].join(" ");
        if (fullCmd.includes("ctr") && fullCmd.includes("images ls")) {
          // A real `ctr images ls name==<image>` listing names the image.
          return { exitCode: 0, stdout: `${fullCmd}\n`, stderr: "" };
        }
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      },
      healthChecker: async () => ({ status: 200, ok: true }),
    });

    const result = await pipeline.executeDeploy({
      branchName: "feat/task-abc123456789",
      previousSha: "sha1",
      newSha: "sha2",
      deploymentName: "web-ui",
      namespace: "local-agentic-sandbox",
    });

    assert.equal(result.status, "deployed");

    const checkoutCmd = executedCommands.find(
      (c) => c.file === "git" && c.args[0] === "checkout" && c.args[1] === "develop"
    );
    assert.ok(checkoutCmd, "executeDeploy must run git checkout develop");

    const mergeCmd = executedCommands.find(
      (c) => c.file === "git" && c.args[0] === "merge" && c.args.includes("feat/task-abc123456789")
    );
    assert.ok(mergeCmd, "executeDeploy must run git merge --no-ff <branchName>");
    assert.ok(mergeCmd.args.includes("--no-ff"), "git merge must use --no-ff flag");

    const mergeIndex = executedCommands.indexOf(mergeCmd);
    const buildIndex = executedCommands.findIndex(
      (c) => c.file === "docker" && c.args[0] === "build"
    );
    assert.ok(buildIndex > mergeIndex, "git merge must happen before docker build");
  });

  it("executeDeploy throws and aborts rollout if git merge fails", async () => {
    const { SelfDeployPipeline } = await import("../lib/deploy/selfDeploy.js");
    const executedCommands: { file: string; args: string[] }[] = [];

    const pipeline = new SelfDeployPipeline({
      enabled: true,
      commandRunner: async (file: string, args: string[]) => {
        executedCommands.push({ file, args });
        if (file === "git" && args[0] === "merge") {
          return { exitCode: 1, stdout: "", stderr: "CONFLICT: Merge conflict in package.json" };
        }
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      },
      healthChecker: async () => ({ status: 200, ok: true }),
    });

    await assert.rejects(async () => {
      await pipeline.executeDeploy({
        branchName: "feat/task-conflict-123",
        previousSha: "sha1",
        newSha: "sha2",
      });
    }, /Git merge .* failed/i);

    const buildCmd = executedCommands.find((c) => c.file === "docker" && c.args[0] === "build");
    assert.equal(buildCmd, undefined, "Docker build must not execute when git merge fails");
  });
});

describe("Flash 3.8 Backend Shakeout — Fix 6: B-P1-3 & B-P2-1 Isolated Branch Default, autoDeployOnGreen, & Workspace File Alias", () => {
  it("POST /api/tasks sets isolated branch name default and preserves autoDeployOnGreen", async () => {
    const { POST } = await import("../app/api/tasks/route.js");
    const req = new Request("http://localhost:3000/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        goal: "Test feature for isolated branch",
        scope: "SNIPPET",
        autoDeployOnGreen: true,
        autoExecute: false,
      }),
    });

    const res = await POST(req);
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.ok(body.taskId, "Must return taskId");
    assert.notEqual(
      body.manifest.branchName,
      "feat/v2.5-overnight",
      "Must not hardcode feat/v2.5-overnight"
    );
    assert.match(
      body.manifest.branchName,
      /^feat\/task-/,
      "branchName must default to feat/task-*"
    );
    assert.equal(
      body.manifest.autoDeployOnGreen,
      true,
      "autoDeployOnGreen must be preserved on manifest"
    );
  });

  it("GET /api/workspace/file route exists and returns 403 on path traversal", async () => {
    const { NextRequest } = await import("next/server");
    const { GET } = await import("../app/api/workspace/file/route.js");
    assert.equal(typeof GET, "function", "GET handler must be exported");

    const reqTraversal = new NextRequest(
      "http://localhost:3000/api/workspace/file?path=../package.json"
    );
    const resTraversal = await GET(reqTraversal);
    assert.equal(resTraversal.status, 403, "Must return 403 on path traversal");

    const reqMissing = new NextRequest("http://localhost:3000/api/workspace/file");
    const resMissing = await GET(reqMissing);
    assert.equal(resMissing.status, 400, "Must return 400 when path is missing");

    const reqValid = new NextRequest("http://localhost:3000/api/workspace/file?path=package.json");
    const resValid = await GET(reqValid);
    assert.equal(resValid.status, 200, "Must return 200 for valid file");
  });
});

describe("Flash 3.8 Backend Shakeout — Fix 7: Writable Fallback in getSkillsBasePath", () => {
  const originalEnv = { ...process.env };
  const fallbackDir = path.join(os.tmpdir(), "local-agentic-sandbox-skills");

  it("getSkillsBasePath falls back to os.tmpdir()/local-agentic-sandbox-skills when primary directory is unwritable", async () => {
    const {
      getSkillsBasePath,
      recordObservedPattern,
      loadPendingQueue,
      approveSkillCandidate,
      listActiveSkills,
    } = await import("../lib/subagents/skillGate.js");

    const blockingFile = path.join(os.tmpdir(), `blocking-skills-file-${Date.now()}`);
    try {
      if (fs.existsSync(fallbackDir)) {
        fs.rmSync(fallbackDir, { recursive: true, force: true });
      }
      // Point SKILLS_DIR to an unwritable / non-creatable path by nesting inside a regular file (ENOTDIR)
      fs.writeFileSync(blockingFile, "block");
      const unwritablePath = path.join(blockingFile, "nested", "skills");
      process.env.SKILLS_DIR = unwritablePath;

      // Call getSkillsBasePath without customPath
      const resolvedPath = getSkillsBasePath();
      assert.equal(
        resolvedPath,
        fallbackDir,
        "Must fall back to os.tmpdir()/local-agentic-sandbox-skills when preferred path is unwritable"
      );
      assert.ok(fs.existsSync(resolvedPath), "Fallback directory must exist and be created");

      // Verify propose -> load -> approve -> list succeeds without throwing EACCES
      const recordRes = recordObservedPattern(
        "test-fallback-pattern",
        {
          title: "Test Fallback Skill",
          solutionSummary: "Ensure fallback works cleanly",
        },
        { minOccurrences: 1 }
      );
      assert.ok(recordRes.candidate);

      const queue = loadPendingQueue();
      assert.ok(queue.candidates["test-fallback-pattern"]);

      const approveRes = approveSkillCandidate("test-fallback-pattern");
      assert.equal(approveRes.promoted, true);
      assert.ok(approveRes.skillPath && fs.existsSync(approveRes.skillPath));

      const active = listActiveSkills();
      assert.ok(active.some((f: string) => f.includes("test-fallback-pattern")));
    } finally {
      process.env = { ...originalEnv };
      try {
        if (fs.existsSync(fallbackDir)) {
          fs.rmSync(fallbackDir, { recursive: true, force: true });
        }
      } catch {}
      try {
        if (fs.existsSync(blockingFile)) {
          fs.rmSync(blockingFile, { force: true });
        }
      } catch {}
    }
  });
});

describe("AUD-08 Fix 1: POST /api/tasks survives planner artifact-resolution failure", () => {
  it("returns 201 with milestones: [] and verbatim planner error in journal when goal has no resolvable artifact file", async () => {
    const { POST } = await import("../app/api/tasks/route.js");
    const req = new Request("http://localhost:3000/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        goal: "Build a Node.js utility for parsing logs",
        scope: "SNIPPET",
        autoExecute: false,
      }),
    });

    const res = await POST(req);
    assert.equal(
      res.status,
      201,
      "POST /api/tasks must return 201 when planner cannot resolve an artifact target"
    );
    const body = await res.json();
    assert.ok(body.taskId, "Must return taskId");
    assert.deepEqual(
      body.manifest.milestones,
      [],
      "Manifest must have empty milestones when planning fails"
    );
    const plannerEntries = (body.manifest.journal || []).filter(
      (j: { role?: string; message?: unknown }) => j.role === "planner"
    );
    assert.ok(plannerEntries.length >= 1, "Journal must contain a planner entry");
    assert.ok(
      plannerEntries.some((j: { role?: string; message?: unknown }) =>
        String(j.message).includes("Planner could not resolve a valid artifact file target")
      ),
      `Planner journal entry must record the planner error verbatim, got: ${JSON.stringify(plannerEntries)}`
    );
  });

  it("does not launch execution or complete task when autoExecute is true and planning fails", async () => {
    const { POST, GET } = await import("../app/api/tasks/route.js");
    const { activeExecutionSet } = await import("../lib/threads/threadStore.js");
    const req = new Request("http://localhost:3000/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        goal: "Build a Node.js utility for parsing logs",
        scope: "SNIPPET",
        autoExecute: true,
      }),
    });

    const res = await POST(req);
    assert.equal(res.status, 201, "POST /api/tasks must return 201 even with autoExecute: true");
    const body = await res.json();
    assert.ok(body.taskId, "Must return taskId");
    assert.deepEqual(body.manifest.milestones, [], "Manifest must have empty milestones");
    assert.notEqual(body.manifest.status, "completed", "Task must not be marked completed");
    assert.equal(
      activeExecutionSet.has(body.taskId),
      false,
      "Task must not be in activeExecutionSet"
    );

    const journalMessages = (body.manifest.journal || []).map((j: { message?: unknown }) =>
      String(j.message)
    );
    assert.ok(
      journalMessages.some((m: string) =>
        m.includes("Planner could not resolve a valid artifact file target")
      ),
      "Journal must include verbatim planner error"
    );
    assert.ok(
      journalMessages.some((m: string) => /execution was not started|not started/i.test(m)),
      `Journal must record that execution was not started, got: ${JSON.stringify(journalMessages)}`
    );

    // Yield briefly and verify via GET that no background execution completed the task
    await new Promise((r) => setTimeout(r, 50));
    const getRes = await GET(
      new Request(`http://localhost:3000/api/tasks?taskId=${encodeURIComponent(body.taskId)}`)
    );
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.notEqual(
      getBody.task.status,
      "completed",
      "Task must never stamp completed after planning failure"
    );
    assert.equal(getBody.activeWorkers, 0, "No active workers should be running");
  });
});
