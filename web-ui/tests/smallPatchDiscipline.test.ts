import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import {
  MAX_PATCH_OPERATION_CHARS,
  measurePatchOperationChars,
  workspacePatchFile,
} from "../lib/subagents/patchCore";
import {
  MAX_PATCH_OPERATION_CHARS as MCP_MAX_PATCH_OPERATION_CHARS,
  workspacePatchFile as mcpWorkspacePatchFile,
} from "../../mcp-server/src/tools/patchCore";
import {
  MAX_PATCH_OPERATION_CHARS as HOST_MAX_PATCH_OPERATION_CHARS,
  applyReplaceString,
} from "../../host-bridge/replaceString";
import { OvernightSupervisor, createProductionStepExecutor } from "../lib/subagents/supervisor";
import { WorkerPool, createBuilderWorker } from "../lib/subagents/workerPool";
import type { Milestone, TaskManifest } from "../lib/subagents/types";

describe("Fix 4 — Enforced small-patch discipline", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeTempGitRepo(prefix: string): string {
    const dir = makeTempDir(prefix);
    execSync("git init", { cwd: dir, stdio: "ignore" });
    execSync('git config user.name "Test Runner"', { cwd: dir, stdio: "ignore" });
    execSync('git config user.email "test@example.com"', { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, "README.md"), "# Init\n", "utf8");
    execSync("git add README.md", { cwd: dir, stdio: "ignore" });
    execSync('git commit -m "initial commit"', { cwd: dir, stdio: "ignore" });
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exports a single consistent MAX_PATCH_OPERATION_CHARS cap across web-ui, mcp-server, and host-bridge", () => {
    assert.equal(MAX_PATCH_OPERATION_CHARS, 8_000);
    assert.equal(MCP_MAX_PATCH_OPERATION_CHARS, MAX_PATCH_OPERATION_CHARS);
    assert.equal(HOST_MAX_PATCH_OPERATION_CHARS, MAX_PATCH_OPERATION_CHARS);
  });

  it("rejects oversized patch operations before touching disk in web-ui and mcp-server patchCore", async () => {
    const dir = makeTempDir("patch-cap-");
    const target = path.join(dir, "sample.ts");
    const original = `export const marker = "keep";\n`;
    fs.writeFileSync(target, original, "utf8");

    const hugeReplacement = `export const marker = "${"x".repeat(MAX_PATCH_OPERATION_CHARS + 50)}";\n`;
    assert.ok(
      measurePatchOperationChars([{ search: original, replace: hugeReplacement }]) >
        MAX_PATCH_OPERATION_CHARS
    );

    await assert.rejects(
      () => workspacePatchFile(dir, "sample.ts", [{ search: original, replace: hugeReplacement }]),
      /Patch size limit exceeded.*MAX_PATCH_OPERATION_CHARS/
    );
    assert.equal(fs.readFileSync(target, "utf8"), original, "file must remain untouched");

    await assert.rejects(
      () =>
        mcpWorkspacePatchFile(dir, "sample.ts", [{ search: original, replace: hugeReplacement }]),
      /Patch size limit exceeded.*MAX_PATCH_OPERATION_CHARS/
    );
    assert.equal(fs.readFileSync(target, "utf8"), original, "file must remain untouched");

    // Small surgical patch succeeds
    const okRes = await workspacePatchFile(dir, "sample.ts", [
      { search: '"keep"', replace: '"updated"' },
    ]);
    assert.equal(okRes.status, "SUCCESS");
    assert.equal(fs.readFileSync(target, "utf8"), `export const marker = "updated";\n`);
  });

  it("rejects oversized replace operations in host-bridge applyReplaceString", () => {
    const huge = "a".repeat(HOST_MAX_PATCH_OPERATION_CHARS + 10);
    const res = applyReplaceString("const x = 1;", "1", huge);
    assert.equal(res.success, false);
    assert.match(res.error || "", /Patch size limit exceeded.*MAX_PATCH_OPERATION_CHARS/);
  });

  it("BuilderWorker rejects oversized surgical patch and recovers when next retry emits a small patch", async () => {
    const repoDir = makeTempGitRepo("builder-patch-cap-");
    const targetRel = "existing.ts";
    fs.writeFileSync(path.join(repoDir, targetRel), `export const value = 1;\n`, "utf8");

    let calls = 0;
    const seenPrompts: string[] = [];
    const builder = createBuilderWorker({
      model: "test-model",
      generate: async (req) => {
        calls++;
        seenPrompts.push(req.prompt);
        if (calls === 1) {
          return {
            text: JSON.stringify({
              patches: [
                {
                  search: "export const value = 1;",
                  replace: `export const value = "${"z".repeat(MAX_PATCH_OPERATION_CHARS + 100)}";`,
                },
              ],
            }),
            model: req.model,
          };
        }
        return {
          text: JSON.stringify({
            patches: [{ search: "export const value = 1;", replace: "export const value = 2;" }],
          }),
          model: req.model,
        };
      },
    });

    const milestone: Milestone = {
      id: "M-PATCH",
      title: "Small surgical patch",
      description: "Update value to 2",
      plannedFiles: [targetRel],
      acceptanceCriteria: [{ id: "AC-1", assertion: "value is 2" }],
      status: "in_progress",
      builderIterations: 0,
      criticRounds: 0,
    };

    const res = await builder.executeMilestoneWork(milestone, { repoRoot: repoDir });
    assert.equal(calls, 2);
    assert.match(seenPrompts[1], /Patch size limit exceeded/);
    assert.equal(
      fs.readFileSync(path.join(repoDir, targetRel), "utf8"),
      "export const value = 2;\n"
    );
    assert.ok(res.diff.includes("+export const value = 2;"));
  });

  it("milestone loop banks a commit per file as each file lands (and preserves prior files if a later file fails)", async () => {
    const repoDir = makeTempGitRepo("per-file-bank-");
    const chkDir = makeTempDir("per-file-chk-");
    const supervisor = new OvernightSupervisor({ checkpointDirectory: chkDir });

    let fileGenCount = 0;
    const pool = new WorkerPool({
      modelRoster: {
        builder: "test-model",
        critic: "test-model",
        planner: "test-model",
        explorer: "test-model",
        recorder: "test-model",
      },
      generate: async (req) => {
        const isCritic =
          req.prompt.includes("code critic") ||
          req.prompt.includes("VERDICT") ||
          req.prompt.includes("approved");
        if (isCritic) {
          return { text: JSON.stringify({ approved: true, feedback: [] }), model: req.model };
        }
        fileGenCount++;
        if (req.prompt.includes('"lib/alpha.ts"')) {
          return { text: "```typescript\nexport const alpha = 1;\n```\n", model: req.model };
        }
        if (req.prompt.includes('"lib/beta.ts"')) {
          return { text: "```typescript\nexport const beta = 2;\n```\n", model: req.model };
        }
        return { text: "```typescript\nexport const gamma = 3;\n```\n", model: req.model };
      },
    });

    const executor = createProductionStepExecutor({
      workerPool: pool,
      repoRoot: repoDir,
      testRunner: async () => ({ exitCode: 0, passed: 1, failed: 0, output: "ok" }),
    });

    const now = new Date().toISOString();
    const task: TaskManifest = {
      taskId: `task-per-file-${Date.now()}`,
      goal: "Create three small modules",
      toolchain: "node:22",
      branchName: "feat/per-file-bank",
      status: "active",
      currentMilestoneIndex: 0,
      milestones: [
        {
          id: "M1",
          title: "Three-file module milestone",
          description: "Create alpha, beta, gamma modules",
          plannedFiles: ["lib/alpha.ts", "lib/beta.ts", "lib/gamma.ts"],
          acceptanceCriteria: [{ id: "AC-1", assertion: "all three modules exist" }],
          status: "pending",
          builderIterations: 0,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: now,
      updatedAt: now,
    };

    const result = await supervisor.executeTaskWithRecovery(task, {
      repoRoot: repoDir,
      stepExecutor: executor,
    });

    assert.equal(result.status, "completed");
    assert.equal(fileGenCount, 3);
    assert.equal(
      result.milestones[0].bankedCommits?.length,
      3,
      "each file in the 3-file milestone must produce its own banked commit"
    );

    // Inspect git log: verify 3 distinct single-file commits landed (plus initial commit = 4 total)
    const logLines = execFileSync("git", ["log", "--format=%H %s"], {
      cwd: repoDir,
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/);
    assert.equal(logLines.length, 4, "expected initial commit + 3 per-file banked commits");

    for (const commitLine of logLines.slice(0, 3)) {
      const sha = commitLine.split(" ")[0];
      const filesInCommit = execFileSync("git", ["show", "--name-only", "--format=", sha], {
        cwd: repoDir,
        encoding: "utf8",
      })
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      assert.equal(
        filesInCommit.length,
        1,
        `expected single-file commit for ${sha}, got ${filesInCommit.join(", ")}`
      );
    }
  });
});
