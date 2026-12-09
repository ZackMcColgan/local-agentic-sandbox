import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import {
  OvernightSupervisor,
  createProductionStepExecutor,
  BUILDER_BANK_INTERVAL_MS,
} from "../lib/subagents/supervisor";
import { BankOrReportWatchdog } from "../lib/subagents/builderActivity";
import { WorkerPool } from "../lib/subagents/workerPool";
import type { Milestone, TaskManifest } from "../lib/subagents/types";

describe("Fix 1 — Bank-or-report heartbeat in the builder loop", () => {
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

  function makeTask(taskId: string, milestones: Milestone[]): TaskManifest {
    const now = new Date().toISOString();
    return {
      taskId,
      goal: "Test bank-or-report heartbeat",
      toolchain: "node:22",
      branchName: `feat/${taskId}`,
      status: "active",
      milestones,
      currentMilestoneIndex: 0,
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: now,
      updatedAt: now,
    };
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defines BUILDER_BANK_INTERVAL_MS as a single named 10-minute constant", () => {
    assert.equal(BUILDER_BANK_INTERVAL_MS, 10 * 60 * 1000);
  });

  it("BankOrReportWatchdog resets on bank or blocker and flags no-bank when interval lapses", () => {
    const start = 1_000_000;
    const wd = new BankOrReportWatchdog({
      milestoneId: "M1",
      intervalMs: 60_000,
      startMs: start,
    });

    assert.equal(wd.check(start + 59_000).lapsed, false);

    // Banking resets the interval
    wd.recordBank(
      {
        sha: "abc1234",
        files: ["a.ts"],
        message: "wip bank",
        timestamp: new Date(start + 59_500).toISOString(),
      },
      start + 59_500
    );
    assert.equal(wd.check(start + 100_000).lapsed, false);

    // Reporting a concrete blocker resets the interval
    wd.recordBlocker("Waiting on schema conflict in a.ts", start + 110_000);
    assert.equal(wd.check(start + 169_000).lapsed, false);

    // Letting the interval lapse triggers visible no-bank steering
    const lapsed = wd.check(start + 170_001, ["src/pending.ts"]);
    assert.equal(lapsed.lapsed, true);
    assert.equal(lapsed.noBankCount, 1);
    assert.match(lapsed.steeringMessage || "", /NO-BANK STEER/i);
    assert.match(lapsed.steeringMessage || "", /src\/pending\.ts/);
    assert.equal(wd.consumeSteeringDirectives().length, 1);
    assert.equal(wd.consumeSteeringDirectives().length, 0);
  });

  it("supervisor journals a visible no-bank event and steers builder when bankIntervalMs lapses", async () => {
    const checkpointDir = makeTempDir("bank-wd-chk-");
    const supervisor = new OvernightSupervisor({ checkpointDirectory: checkpointDir });
    const task = makeTask("task-no-bank-steer", [
      {
        id: "M1",
        title: "Slow un-banked milestone",
        description: "Takes longer than bankIntervalMs without banking",
        acceptanceCriteria: [{ id: "AC-1", assertion: "Done" }],
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
      },
    ]);

    let receivedSteers: string[] = [];
    const result = await supervisor.executeTaskWithRecovery(task, {
      bankIntervalMs: 40,
      stepExecutor: async (_m, _attempt, ctx) => {
        await new Promise((r) => setTimeout(r, 110));
        receivedSteers = ctx?.getSteeringDirectives?.() ?? [];
        return {
          status: "completed",
          gitSha: "sha-after-steer",
          diff: "+// banked after steer",
        };
      },
    });

    assert.equal(result.status, "completed");
    const noBankEntries = result.journal.filter((j) => j.action === "no-bank");
    assert.ok(noBankEntries.length >= 1, "expected at least one visible no-bank journal entry");
    assert.equal(noBankEntries[0].role, "supervisor");
    assert.match(noBankEntries[0].message, /NO-BANK STEER/i);
    assert.ok(receivedSteers.length >= 1, "expected builder to receive steering directive");
  });

  it("suppresses no-bank alerts when builder banks commits or journals a concrete blocker within bound", async () => {
    const checkpointDir = makeTempDir("bank-wd-ok-");
    const repoDir = makeTempDir("bank-wd-repo-");
    fs.mkdirSync(path.join(repoDir, "lib"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "lib", "step1.ts"), "export const step1 = true;\n", "utf8");
    const supervisor = new OvernightSupervisor({ checkpointDirectory: checkpointDir });
    const task = makeTask("task-banked-clean", [
      {
        id: "M1",
        title: "Active banked milestone",
        description: "Banks progress and reports blockers inside bound",
        acceptanceCriteria: [{ id: "AC-1", assertion: "Done" }],
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
      },
    ]);

    const result = await supervisor.executeTaskWithRecovery(task, {
      repoRoot: repoDir,
      bankIntervalMs: 120,
      stepExecutor: async (m, _attempt, ctx) => {
        await new Promise((r) => setTimeout(r, 40));
        ctx?.recordBank?.({
          milestoneId: m.id,
          files: ["lib/step1.ts"],
          commitSha: "1111111111111111111111111111111111111111",
          message: "wip(M1): bank lib/step1.ts",
        });
        await new Promise((r) => setTimeout(r, 40));
        ctx?.recordBlocker?.({
          milestoneId: m.id,
          reason: "Type mismatch on export helper, fixing before final commit",
        });
        await new Promise((r) => setTimeout(r, 40));
        return { status: "completed", gitSha: "2222222222222222222222222222222222222222" };
      },
    });

    assert.equal(result.status, "completed");
    assert.equal(result.journal.filter((j) => j.action === "no-bank").length, 0);
    assert.equal(result.journal.filter((j) => j.action === "bank").length, 1);
    assert.equal(result.journal.filter((j) => j.action === "blocker").length, 1);
    assert.equal(result.milestones[0].bankedCommits?.length, 1);
    assert.equal(result.milestones[0].blockers?.length, 1);
  });

  it("createProductionStepExecutor banks intermediate work and journals blocker on critic rejection", async () => {
    const repoDir = makeTempGitRepo("bank-step-exec-");
    const checkpointDir = makeTempDir("bank-step-chk-");
    const supervisor = new OvernightSupervisor({ checkpointDirectory: checkpointDir });

    let builderCall = 0;
    let criticCall = 0;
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
        if (!isCritic) {
          builderCall++;
          if (builderCall === 1) {
            return {
              text: "```typescript\nexport const step = 1;\n```\n",
              model: req.model,
            };
          }
          return {
            text: JSON.stringify({
              patches: [{ search: "export const step = 1;", replace: "export const step = 2;" }],
            }),
            model: req.model,
          };
        }
        criticCall++;
        if (criticCall === 1) {
          return {
            text: JSON.stringify({
              approved: false,
              feedback: ["Update step value from 1 to 2"],
            }),
            model: req.model,
          };
        }
        return {
          text: JSON.stringify({
            approved: true,
            feedback: [],
          }),
          model: req.model,
        };
      },
    });

    const executor = createProductionStepExecutor({
      workerPool: pool,
      repoRoot: repoDir,
      testRunner: async () => ({ exitCode: 0, passed: 1, failed: 0, output: "ok" }),
    });

    const task = makeTask("task-prod-bank", [
      {
        id: "M1",
        title: "Two-iteration milestone",
        description: "Write step.ts and refine after critic review",
        plannedFiles: ["step.ts"],
        acceptanceCriteria: [{ id: "AC-1", assertion: "step.ts exports step" }],
        status: "pending",
        builderIterations: 0,
        criticRounds: 0,
      },
    ]);

    const result = await supervisor.executeTaskWithRecovery(task, {
      repoRoot: repoDir,
      stepExecutor: executor,
      bankIntervalMs: 10_000,
    });

    assert.equal(result.status, "completed");
    assert.ok(
      (result.milestones[0].bankedCommits?.length ?? 0) >= 2,
      "expected both intermediate WIP bank commit and final commit"
    );
    assert.ok(
      result.journal.some((j) => j.action === "blocker"),
      "expected critic rejection to journal a concrete blocker"
    );
    const gitLog = execSync("git log --oneline", { cwd: repoDir, encoding: "utf8" });
    assert.match(gitLog, /wip\(M1\): bank step\.ts/);
  });
});
