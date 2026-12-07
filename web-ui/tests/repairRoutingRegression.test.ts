import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { createProductionStepExecutor } from "../lib/subagents/stepExecutor";
import { WorkerPool } from "../lib/subagents/workerPool";
import {
  WriteGateError,
  gatewayPatchFile,
  gatewayRewriteFile,
} from "../lib/subagents/fileMutationGateway";
import type { Milestone } from "../lib/subagents/types";

describe("Layer 4 — Repair-routing & rewrite-cap regression tests", () => {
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

  it("after needs_fix, routes the next builder turn ONLY to the suspected file with live disk slice and never re-banks unrelated milestone files", async () => {
    const repoDir = makeTempGitRepo("repair-routing-");
    const builderPrompts: string[] = [];
    const bankedFilesPerCommit: string[][] = [];

    let testRunCount = 0;
    const pool = new WorkerPool({
      modelRoster: {
        builder: "test-model",
        critic: "test-model",
        planner: "test-model",
        explorer: "test-model",
        recorder: "test-model",
      },
      generate: async (req) => {
        const isCritic = req.prompt.includes("adversarial code review critic");
        if (isCritic) {
          return {
            text: JSON.stringify({ approved: true, feedback: [], analysis: "Verified fix." }),
            model: req.model,
          };
        }

        builderPrompts.push(req.prompt);

        // Iteration 1 create turns for alpha, beta (buggy), gamma
        if (req.prompt.includes('create the new file "src/alpha.ts"')) {
          return { text: "```typescript\nexport const alpha = 1;\n```\n", model: req.model };
        }
        if (req.prompt.includes('create the new file "src/beta.ts"')) {
          return {
            text: "```typescript\nexport function computeBeta(): number {\n  return 999;\n}\n```\n",
            model: req.model,
          };
        }
        if (req.prompt.includes('create the new file "src/gamma.ts"')) {
          return { text: "```typescript\nexport const gamma = 3;\n```\n", model: req.model };
        }

        // Iteration 2 targeted repair turn: must be ONLY for src/beta.ts!
        assert.ok(
          req.prompt.includes('existing file "src/beta.ts"'),
          `Repair turn must target ONLY src/beta.ts, got prompt: ${req.prompt.slice(0, 260)}`
        );
        assert.ok(
          req.prompt.includes("TARGETED REPAIR CONTEXT"),
          "Repair turn prompt must be pre-loaded with structured diagnostic verdict"
        );
        assert.ok(
          req.prompt.includes("LIVE DISK SLICE (src/beta.ts"),
          "Repair turn prompt must include live line-numbered slice read from disk"
        );
        assert.ok(
          req.prompt.includes("return 999;"),
          "Live disk slice must contain actual failing lines around suspected location"
        );

        return {
          text: JSON.stringify({
            patches: [{ search: "  return 999;", replace: "  return 2;" }],
          }),
          model: req.model,
        };
      },
    });

    const executor = createProductionStepExecutor({
      workerPool: pool,
      repoRoot: repoDir,
      onBankCommit: (info) => {
        bankedFilesPerCommit.push([...info.files]);
      },
      testRunner: async () => {
        testRunCount++;
        const betaContent = fs.readFileSync(path.join(repoDir, "src/beta.ts"), "utf8");
        if (betaContent.includes("return 2;")) {
          return {
            exitCode: 0,
            passed: 1,
            failed: 0,
            command: "npx tsx --test tests/beta.test.ts",
            output: "ok 1 - computeBeta returns 2",
          };
        }
        return {
          exitCode: 1,
          passed: 0,
          failed: 1,
          command: "npx tsx --test tests/beta.test.ts",
          output: [
            "not ok 1 - computeBeta returns 2",
            "  AssertionError [ERR_ASSERTION]: Expected 999 to equal 2",
            "    at computeBeta (src/beta.ts:2:3)",
          ].join("\n"),
        };
      },
    });

    const milestone: Milestone = {
      id: "M-REPAIR",
      title: "Three-file milestone with targeted repair",
      description: "Create alpha, beta, gamma modules",
      plannedFiles: ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"],
      acceptanceCriteria: [
        { id: "AC-1", assertion: "beta returns 2", command: "npx tsx --test tests/beta.test.ts" },
      ],
      status: "pending",
      builderIterations: 0,
      criticRounds: 0,
    };

    const result = await executor(milestone, 1);
    assert.equal(result.status, "completed");
    assert.equal(testRunCount, 2, "iteration 1 failed, iteration 2 repaired and passed");
    assert.equal(
      builderPrompts.length,
      4,
      "3 create turns on iter 1 + exactly 1 targeted repair turn for src/beta.ts on iter 2"
    );

    // Assert NO re-bank of unrelated milestone files (alpha.ts & gamma.ts banked ONCE each, beta.ts twice)
    const alphaBanks = bankedFilesPerCommit.filter((files) => files.includes("src/alpha.ts"));
    const gammaBanks = bankedFilesPerCommit.filter((files) => files.includes("src/gamma.ts"));
    const betaBanks = bankedFilesPerCommit.filter((files) => files.includes("src/beta.ts"));
    assert.equal(alphaBanks.length, 1, "src/alpha.ts must NEVER be re-banked on repair turn");
    assert.equal(gammaBanks.length, 1, "src/gamma.ts must NEVER be re-banked on repair turn");
    assert.equal(betaBanks.length, 2, "only src/beta.ts should receive a repair commit");

    // Verify git log agrees
    const alphaCommitCount = execFileSync("git", ["log", "--oneline", "--", "src/alpha.ts"], {
      cwd: repoDir,
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean).length;
    const gammaCommitCount = execFileSync("git", ["log", "--oneline", "--", "src/gamma.ts"], {
      cwd: repoDir,
      encoding: "utf8",
    })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean).length;
    assert.equal(alphaCommitCount, 1);
    assert.equal(gammaCommitCount, 1);
  });

  it("enforces the 40% rewrite cap and single-hunk rule on repair turns, exempts <40 lines and syntax_error, and caps rewrite_file(reason) at once per file per milestone", () => {
    const dir = makeTempDir("rewrite-cap-");
    const bigRel = "src/bigValid.ts";
    const bigLines = Array.from(
      { length: 60 },
      (_, i) => `export const value_${i + 1}: number = ${i + 1};`
    );
    const bigOriginal = bigLines.join("\n") + "\n";
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, bigRel), bigOriginal, "utf8");

    // 1. Multi-hunk edit on repair turn -> rejected
    assert.throws(
      () =>
        gatewayPatchFile(
          dir,
          bigRel,
          [
            {
              search: "export const value_1: number = 1;",
              replace: "export const value_1: number = 10;",
            },
            {
              search: "export const value_2: number = 2;",
              replace: "export const value_2: number = 20;",
            },
          ],
          { repairMode: true, failureClass: "test_assertion", iteration: 2 }
        ),
      (err: unknown) => {
        assert.ok(err instanceof WriteGateError);
        assert.equal(err.layer, "REWRITE_CAP");
        return true;
      }
    );

    // 2. Single edit replacing >40% (30 of 60 lines = 50%) of existing valid >=40-line file -> rejected
    const halfBlock = bigLines.slice(0, 30).join("\n");
    assert.throws(
      () =>
        gatewayPatchFile(
          dir,
          bigRel,
          [
            {
              search: halfBlock,
              replace: halfBlock.replace("value_1: number = 1;", "value_1: number = 99;"),
            },
          ],
          { repairMode: true, failureClass: "test_assertion", iteration: 2 }
        ),
      (err: unknown) => {
        assert.ok(err instanceof WriteGateError);
        assert.equal(err.layer, "REWRITE_CAP");
        assert.match(err.message, />40%/);
        return true;
      }
    );
    assert.equal(
      fs.readFileSync(path.join(dir, bigRel), "utf8"),
      bigOriginal,
      "file untouched after cap rejection"
    );

    // 3. Exempt when failureClass === "syntax_error"
    const syntaxExemptRes = gatewayPatchFile(
      dir,
      bigRel,
      [
        {
          search: halfBlock,
          replace: halfBlock.replace("value_1: number = 1;", "value_1: number = 101;"),
        },
      ],
      { repairMode: true, failureClass: "syntax_error", iteration: 2 }
    );
    assert.equal(syntaxExemptRes.ok, true);

    // 4. Small surgical single-hunk edit (<40%) succeeds on non-syntax_error repair turn
    const smallRes = gatewayPatchFile(
      dir,
      bigRel,
      [
        {
          search: "export const value_50: number = 50;",
          replace: "export const value_50: number = 500;",
        },
      ],
      { repairMode: true, failureClass: "test_assertion", iteration: 2 }
    );
    assert.equal(smallRes.ok, true);

    // 5. Exempt when file < 40 lines
    const smallRel = "src/smallFile.ts";
    const smallOrig = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n";
    fs.writeFileSync(path.join(dir, smallRel), smallOrig, "utf8");
    const exemptSmall = gatewayPatchFile(
      dir,
      smallRel,
      [
        {
          search: smallOrig,
          replace: "export const a = 10;\nexport const b = 20;\nexport const c = 30;\n",
        },
      ],
      { repairMode: true, failureClass: "test_assertion", iteration: 2 }
    );
    assert.equal(exemptSmall.ok, true);

    // 6. Explicit rewrite_file(reason): once per file per milestone
    const rewrittenFiles = new Set<string>();
    const rwOk = gatewayRewriteFile(
      dir,
      bigRel,
      "export const rewritten = true;\n",
      "Replace legacy module structure",
      { rewrittenFiles }
    );
    assert.equal(rwOk.ok, true);
    assert.throws(
      () =>
        gatewayRewriteFile(dir, bigRel, "export const rewrittenAgain = true;\n", "Try again", {
          rewrittenFiles,
        }),
      /at most once per file per milestone/
    );
  });
});
