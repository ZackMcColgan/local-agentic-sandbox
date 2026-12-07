import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import React from "react";
import { renderToString } from "react-dom/server";
import { readCommitFileStats } from "../lib/subagents/builderActivity";
import { OvernightSupervisor, createProductionStepExecutor } from "../lib/subagents/supervisor";
import { WorkerPool } from "../lib/subagents/workerPool";
import type { TaskManifest } from "../lib/subagents/types";
import { ThreadStore } from "../lib/threads/threadStore";
import { projectTaskToTimeline } from "../lib/taskTimelineProjection";
import { buildActivityTimeline } from "../lib/activityTimeline";
import { ActivityTimeline } from "../components/ActivityTimeline";
import { MAX_DIFF_LINES_CAP } from "../lib/chatDiffs";

function initGitRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local.sandbox"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Sandbox Test"], { cwd: dir, stdio: "ignore" });
}

describe("Deterministic git diff stats at bank time & honest absence", () => {
  it("readCommitFileStats handles root commits, modified files, bounded diffs, and binary files", () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "commit-stats-unit-"));
    try {
      initGitRepo(tmpRepo);

      // 1. Root commit (10 lines)
      const rootLines = Array.from({ length: 10 }, (_, i) => `export const r${i} = ${i};`).join(
        "\n"
      );
      fs.writeFileSync(path.join(tmpRepo, "root.ts"), `${rootLines}\n`, "utf8");
      execFileSync("git", ["add", "root.ts"], { cwd: tmpRepo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "root commit"], { cwd: tmpRepo, stdio: "ignore" });
      const rootSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: tmpRepo,
        encoding: "utf8",
      }).trim();

      const rootStats = readCommitFileStats(tmpRepo, rootSha, ["root.ts"]);
      assert.equal(rootStats.length, 1);
      assert.equal(rootStats[0].path, "root.ts");
      assert.equal(rootStats[0].addedLines, 10);
      assert.equal(rootStats[0].removedLines, 0);
      assert.ok(rootStats[0].diff && rootStats[0].diff.includes("+export const r0 = 0;"));

      // 2. Oversized file (> 120 lines): exact numstat + bounded diff cap
      const bigLines = Array.from({ length: 160 }, (_, i) => `export const b${i} = ${i};`).join(
        "\n"
      );
      fs.writeFileSync(path.join(tmpRepo, "big.ts"), `${bigLines}\n`, "utf8");
      execFileSync("git", ["add", "big.ts"], { cwd: tmpRepo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "add big file"], { cwd: tmpRepo, stdio: "ignore" });
      const bigSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: tmpRepo,
        encoding: "utf8",
      }).trim();

      const bigStats = readCommitFileStats(tmpRepo, bigSha, ["big.ts"]);
      assert.equal(bigStats[0].addedLines, 160);
      assert.equal(bigStats[0].removedLines, 0);
      assert.ok(bigStats[0].diff);
      const diffLineCount = bigStats[0].diff!.split("\n").length;
      assert.ok(
        diffLineCount <= MAX_DIFF_LINES_CAP + 1,
        `diff must be bounded to <= ${MAX_DIFF_LINES_CAP + 1} lines (got ${diffLineCount})`
      );
      assert.ok(bigStats[0].diff!.includes("truncated"));

      // 3. Binary file
      fs.writeFileSync(
        path.join(tmpRepo, "icon.bin"),
        Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00, 0x10])
      );
      execFileSync("git", ["add", "icon.bin"], { cwd: tmpRepo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "add binary"], { cwd: tmpRepo, stdio: "ignore" });
      const binSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: tmpRepo,
        encoding: "utf8",
      }).trim();

      const binStats = readCommitFileStats(tmpRepo, binSha, ["icon.bin"]);
      assert.equal(binStats.length, 1);
      assert.equal(binStats[0].binary, true);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("banking a modified file (+12/-3) and new file (+25/-0) persists exact stats across manifest, thread diffs, and timeline rows", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "bank-diff-stats-"));
    const tmpThreads = path.join(tmpBase, "threads");
    const tmpCheckpoints = path.join(tmpBase, "checkpoints");
    const tmpRepo = path.join(tmpBase, "repo");
    fs.mkdirSync(tmpThreads, { recursive: true });
    fs.mkdirSync(tmpCheckpoints, { recursive: true });
    initGitRepo(tmpRepo);

    // Seed an existing 10-line file in git
    fs.mkdirSync(path.join(tmpRepo, "src"), { recursive: true });
    const initialExisting = [
      "export const keep1 = 1;",
      "export const keep2 = 2;",
      "export const drop1 = 3;",
      "export const drop2 = 4;",
      "export const drop3 = 5;",
      "export const keep3 = 6;",
      "export const keep4 = 7;",
      "export const keep5 = 8;",
      "export const keep6 = 9;",
      "export const keep7 = 10;",
    ].join("\n");
    fs.writeFileSync(path.join(tmpRepo, "src/existing.ts"), `${initialExisting}\n`, "utf8");
    execFileSync("git", ["add", "src/existing.ts"], { cwd: tmpRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: seed existing.ts"], {
      cwd: tmpRepo,
      stdio: "ignore",
    });

    const prevThreadsDir = process.env.THREADS_DIR;
    const prevFast = process.env.FAST_GRAPH_TEST;
    process.env.THREADS_DIR = tmpThreads;
    delete process.env.FAST_GRAPH_TEST;

    try {
      const store = new ThreadStore(tmpThreads);
      const supervisor = new OvernightSupervisor({ checkpointDirectory: tmpCheckpoints });
      const taskId = `task-bank-stats-${Date.now()}`;
      const thread = store.createThread({
        id: `thread-bank-stats-${Date.now()}`,
        title: "Bank diff stats test",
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

      const addedTwelve = Array.from(
        { length: 12 },
        (_, i) => `export const added${i + 1} = ${i + 1};`
      ).join("\n");
      const newTwentyFive = Array.from(
        { length: 25 },
        (_, i) => `export const fresh${i + 1} = ${i + 1};`
      ).join("\n");

      let genCall = 0;
      const pool = new WorkerPool({
        maxConcurrency: 1,
        modelRoster: {
          planner: "test-model",
          builder: "test-model",
          critic: "test-model",
          explorer: "test-model",
          recorder: "test-model",
        },
        generate: async () => {
          genCall += 1;
          if (genCall === 1) {
            // Surgical patch on src/existing.ts: removes 3 lines, adds 12 lines (+12 / -3)
            return {
              model: "test-model",
              promptTokens: 1000,
              outputTokens: 100,
              text: JSON.stringify({
                patches: [
                  {
                    search:
                      "export const drop1 = 3;\nexport const drop2 = 4;\nexport const drop3 = 5;",
                    replace: addedTwelve,
                  },
                ],
              }),
            };
          }
          if (genCall === 2) {
            // New file src/created.ts: 25 lines (+25 / -0)
            return {
              model: "test-model",
              promptTokens: 1200,
              outputTokens: 150,
              text: `\`\`\`ts\n${newTwentyFive}\n\`\`\``,
            };
          }
          return {
            model: "test-model",
            promptTokens: 1400,
            outputTokens: 40,
            text: JSON.stringify({ approved: true, feedback: [], analysis: "exact stats" }),
          };
        },
      });

      const stepExecutor = createProductionStepExecutor({
        workerPool: pool,
        repoRoot: tmpRepo,
        model: "test-model",
        testRunner: async () => ({ exitCode: 0, passed: 1, failed: 0, testsRun: 1, output: "ok" }),
      });

      const task: TaskManifest = {
        taskId,
        threadId: thread.id,
        goal: "Modify existing.ts and create created.ts",
        toolchain: "node:22",
        branchName: "feat/bank-stats",
        enableGitOps: false,
        status: "active",
        milestones: [
          {
            id: "M1",
            title: "Modify existing and add created",
            description: "Update existing.ts (+12/-3) and add created.ts (+25/-0)",
            plannedFiles: ["src/existing.ts", "src/created.ts"],
            acceptanceCriteria: [
              { id: "AC-1", assertion: "existing.ts modified", fileMatch: "src/existing.ts" },
              { id: "AC-2", assertion: "created.ts created", fileMatch: "src/created.ts" },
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

      const finished = await supervisor.executeTaskWithRecovery(task, {
        stepExecutor,
        repoRoot: tmpRepo,
      });
      assert.equal(finished.status, "completed");

      // 1. Manifest banked commits carry exact per-file numstat
      const commits = finished.milestones[0].bankedCommits || [];
      assert.ok(commits.length >= 2, "must record banked commits for both files");
      const allFileStats = commits.flatMap((c) => c.fileStats || []);
      const existingStat = allFileStats.find((s) => s.path === "src/existing.ts");
      const createdStat = allFileStats.find((s) => s.path === "src/created.ts");
      assert.ok(existingStat, "manifest bank record must carry fileStats for src/existing.ts");
      assert.equal(existingStat!.addedLines, 12);
      assert.equal(existingStat!.removedLines, 3);
      assert.ok(createdStat, "manifest bank record must carry fileStats for src/created.ts");
      assert.equal(createdStat!.addedLines, 25);
      assert.equal(createdStat!.removedLines, 0);

      // 2. Journal bank entries carry fileStats
      const bankJournal = finished.journal.filter((j) => j.action === "bank");
      assert.ok(bankJournal.length >= 2);
      assert.ok(
        bankJournal.some((j) => {
          const data = j.data as
            | { fileStats?: Array<{ path: string; addedLines: number; removedLines: number }> }
            | undefined;
          return data?.fileStats?.some(
            (s) => s.path === "src/existing.ts" && s.addedLines === 12 && s.removedLines === 3
          );
        })
      );

      // 3. Thread message diffs carry coalesced exact stats
      const persistedThread = await store.getThread(thread.id);
      const taskMsg = persistedThread?.messages.find((m) => m.taskId === taskId);
      assert.ok(
        taskMsg?.diffs && taskMsg.diffs.length === 2,
        "thread message must store both file diffs"
      );
      const existingDiff = taskMsg!.diffs!.find((d) => d.path === "src/existing.ts");
      const createdDiff = taskMsg!.diffs!.find((d) => d.path === "src/created.ts");
      assert.equal(existingDiff?.addedLines, 12);
      assert.equal(existingDiff?.removedLines, 3);
      assert.equal(createdDiff?.addedLines, 25);
      assert.equal(createdDiff?.removedLines, 0);

      // 4. Projected timeline rows carry exact per-file stats with hasStats=true
      const projection = projectTaskToTimeline({ task: finished });
      const rows = buildActivityTimeline(projection.traces);
      const existingRow = rows.find((r) => r.writeDiff?.filePath === "src/existing.ts");
      const createdRow = rows.find((r) => r.writeDiff?.filePath === "src/created.ts");
      assert.equal(existingRow?.writeDiff?.hasStats, true);
      assert.equal(existingRow?.writeDiff?.addedLines, 12);
      assert.equal(existingRow?.writeDiff?.removedLines, 3);
      assert.equal(createdRow?.writeDiff?.hasStats, true);
      assert.equal(createdRow?.writeDiff?.addedLines, 25);
      assert.equal(createdRow?.writeDiff?.removedLines, 0);

      // 5. ActivityTimeline renders both badges
      const html = renderToString(
        React.createElement(ActivityTimeline, {
          traces: projection.traces,
          persistedDiffs: taskMsg?.diffs,
        })
      );
      assert.ok(html.includes("+12"));
      assert.ok(html.includes("−3"));
      assert.ok(html.includes("+25"));
      assert.ok(html.includes("−0"));
    } finally {
      if (prevThreadsDir === undefined) delete process.env.THREADS_DIR;
      else process.env.THREADS_DIR = prevThreadsDir;
      if (prevFast === undefined) delete process.env.FAST_GRAPH_TEST;
      else process.env.FAST_GRAPH_TEST = prevFast;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("projects legacy bank records without fileStats as hasStats=false and renders NO +0 -0 badge", () => {
    const legacyTask: TaskManifest = {
      taskId: "task-legacy-1",
      goal: "Historical run without diff stats",
      toolchain: "node:22",
      branchName: "feat/legacy",
      status: "completed",
      currentMilestoneIndex: 1,
      milestones: [
        {
          id: "M1",
          title: "Legacy banked work",
          description: "Historical milestone",
          acceptanceCriteria: [],
          status: "completed",
          builderIterations: 1,
          criticRounds: 1,
          modifiedFiles: ["src/a.ts", "src/b.ts"],
          // Even if a milestone-wide diffSummary is present, it must NEVER be broadcast onto individual files
          diffSummary: "@@ -1,1 +1,2 @@\n-old\n+new1\n+new2\n",
          bankedCommits: [
            {
              sha: "deadbeef1234",
              files: ["src/a.ts"],
              message: "wip(M1): bank src/a.ts",
              timestamp: new Date().toISOString(),
            },
          ],
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [],
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const projection = projectTaskToTimeline({ task: legacyTask });
    const rows = buildActivityTimeline(projection.traces);
    const rowA = rows.find((r) => r.writeDiff?.filePath === "src/a.ts");
    const rowB = rows.find((r) => r.writeDiff?.filePath === "src/b.ts");

    assert.ok(rowA?.writeDiff, "banked file row must exist");
    assert.equal(
      rowA!.writeDiff!.hasStats,
      false,
      "legacy banked commit without fileStats must project hasStats=false"
    );
    assert.equal(
      rowA!.writeDiff!.addedLines,
      undefined,
      "missing stats must never be coerced to 0"
    );
    assert.equal(
      rowA!.writeDiff!.removedLines,
      undefined,
      "missing stats must never be coerced to 0"
    );

    assert.ok(rowB?.writeDiff, "fallback modified file row must exist");
    assert.equal(rowB!.writeDiff!.hasStats, false, "stat-less file must project hasStats=false");
    assert.equal(rowB!.writeDiff!.addedLines, undefined);
    assert.equal(rowB!.writeDiff!.removedLines, undefined);

    const html = renderToString(
      React.createElement(ActivityTimeline, {
        traces: projection.traces,
      })
    );
    assert.equal(
      html.includes('data-testid="timeline-write-stats"'),
      false,
      "rows with hasStats=false must render NO +N -M badge"
    );
    assert.equal(html.includes("+0"), false, "must never render fabricated +0");
    assert.equal(html.includes("−0"), false, "must never render fabricated -0");
  });
});
