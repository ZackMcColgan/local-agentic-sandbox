import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import React from "react";
import { renderToString } from "react-dom/server";
import { readCommitFileStats } from "../lib/subagents/builderActivity";
import type { TaskManifest } from "../lib/subagents/types";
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
