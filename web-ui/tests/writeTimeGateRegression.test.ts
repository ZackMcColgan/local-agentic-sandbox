import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import {
  WriteGateError,
  gatewayCreateFile,
  gatewayPatchFile,
  gatewayRewriteFile,
  validateFilePayload,
} from "../lib/subagents/fileMutationGateway";
import { BuilderWorker } from "../lib/subagents/workerPool";
import { executeHostTool } from "../lib/hostMode";
import type { Milestone } from "../lib/subagents/types";

describe("Layer 4 — Corrupted-write & shared write-time gate regression tests", () => {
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

  function countGitCommits(repoDir: string): number {
    const out = execFileSync("git", ["rev-list", "--count", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    return Number.parseInt(out, 10);
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects the Dec 6 patch-envelope payload targeting a .ts file with 0 bytes written and 0 commits banked", () => {
    const repoDir = makeTempGitRepo("write-gate-envelope-");
    const commitsBefore = countGitCommits(repoDir);
    const targetRel = "src/host/jobs.ts";
    const fullPath = path.join(repoDir, targetRel);

    const dec6EnvelopePayload = JSON.stringify({
      patches: [
        {
          search: "child_process';",
          replace:
            "child_process';\nexport interface HostJob { id: string; status: 'queued' | 'done'; }\nexport function createHostJob(id: string): HostJob { return { id, status: 'queued' }; }\n",
        },
      ],
    });

    assert.throws(
      () => gatewayCreateFile(repoDir, targetRel, dec6EnvelopePayload),
      (err: unknown) => {
        assert.ok(err instanceof WriteGateError, "must throw WriteGateError");
        assert.equal(err.layer, "L1");
        assert.equal(err.code, "PROTOCOL_ENVELOPE_LEAK");
        assert.equal(err.bytesWritten, 0);
        assert.match(err.message, /src\/host\/jobs\.ts:1:1/);
        return true;
      }
    );

    assert.equal(fs.existsSync(fullPath), false, "0 bytes written: target file must not exist");
    assert.equal(countGitCommits(repoDir), commitsBefore, "0 commits banked");
  });

  it("rejects whole-file markdown code-fence payload targeting a .ts file with 0 bytes written", () => {
    const repoDir = makeTempGitRepo("write-gate-fence-");
    const targetRel = "src/host/fenced.ts";
    const fullPath = path.join(repoDir, targetRel);

    const fencedPayload = "```typescript\nexport const ok = true;\n```";

    assert.throws(
      () => gatewayCreateFile(repoDir, targetRel, fencedPayload),
      (err: unknown) => {
        assert.ok(err instanceof WriteGateError);
        assert.equal(err.layer, "L1");
        assert.equal(err.code, "MARKDOWN_CODE_FENCE_LEAK");
        assert.equal(err.bytesWritten, 0);
        return true;
      }
    );

    assert.equal(fs.existsSync(fullPath), false, "0 bytes written on code-fence rejection");
  });

  it("rejects single-line escaped-newline payload >200 bytes targeting a .ts file", () => {
    const repoDir = makeTempDir("write-gate-singleline-");
    const targetRel = "src/single.ts";
    const singleLinePayload =
      `const payload = "import fs from 'fs';\\nexport function run() {\\n  const a = 1;\\n  const b = 2;\\n  const c = 3;\\n  const d = 4;\\n  const e = 5;\\n  return a + b + c + d + e;\\n}\\n";` +
      ` // ${"x".repeat(80)}`;

    assert.throws(
      () => gatewayCreateFile(repoDir, targetRel, singleLinePayload),
      (err: unknown) => {
        assert.ok(err instanceof WriteGateError);
        assert.equal(err.layer, "L1");
        assert.equal(err.code, "SINGLE_LINE_ESCAPED_NEWLINE");
        return true;
      }
    );
    assert.equal(fs.existsSync(path.join(repoDir, targetRel)), false);
  });

  it("rejects valid JSON (non-envelope) targeting a .ts file at L2 TS parser with file:line:col", () => {
    const repoDir = makeTempDir("write-gate-json-as-ts-");
    const targetRel = "src/notTs.ts";
    // Valid JSON that does NOT match L1 envelope keys — must still fail L2 TypeScript parse!
    const validJsonNotTs = '{"status": "ok", "items": [1, 2, 3]}';

    assert.throws(
      () => gatewayCreateFile(repoDir, targetRel, validJsonNotTs),
      (err: unknown) => {
        assert.ok(err instanceof WriteGateError);
        assert.equal(err.layer, "L2");
        assert.equal(err.code, "TS_PARSE_ERROR");
        assert.match(err.message, /src\/notTs\.ts:1:/);
        return true;
      }
    );
    assert.equal(fs.existsSync(path.join(repoDir, targetRel)), false);
  });

  it("rejects envelope-only JSON top-level keys for .json files unless whitelisted", () => {
    const res = validateFilePayload(
      "config.json",
      '{"patches": [{"search": "a", "replace": "b"}]}'
    );
    assert.equal(res.valid, false);
    assert.equal(res.layer, "L2");
    assert.equal(res.code, "JSON_ENVELOPE_REJECTED");

    const whitelisted = validateFilePayload(
      "patch-fixture.json",
      '{"patches": [{"search": "a", "replace": "b"}]}',
      { whitelistedJsonFiles: ["patch-fixture.json"] }
    );
    assert.equal(whitelisted.valid, true);
  });

  it("rejects a missed-anchor patch in gatewayPatchFile and BuilderWorker with 0 bytes written and NO raw fallback", async () => {
    const repoDir = makeTempGitRepo("write-gate-missed-anchor-");
    const targetRel = "src/host/jobs.ts";
    const fullPath = path.join(repoDir, targetRel);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const original = "export const version = 1;\n";
    fs.writeFileSync(fullPath, original, "utf8");
    execSync("git add src/host/jobs.ts", { cwd: repoDir, stdio: "ignore" });
    execSync('git commit -m "seed jobs.ts"', { cwd: repoDir, stdio: "ignore" });
    const commitsBefore = countGitCommits(repoDir);

    // 1. Direct gatewayPatchFile call
    assert.throws(
      () =>
        gatewayPatchFile(repoDir, targetRel, [
          { search: "nonexistent anchor text", replace: "export const version = 2;\n" },
        ]),
      (err: unknown) => {
        assert.ok(err instanceof WriteGateError);
        assert.equal(err.layer, "ANCHOR");
        assert.equal(err.code, "ANCHOR_NOT_FOUND");
        return true;
      }
    );
    assert.equal(
      fs.readFileSync(fullPath, "utf8"),
      original,
      "original file must remain untouched"
    );

    // 2. BuilderWorker surgical loop with persistently missing anchor — must NEVER fall back to writing envelope!
    const envelopeWithMissedAnchor = JSON.stringify({
      patches: [
        {
          search: "child_process';",
          replace: "child_process';\nexport const version = 2;\n",
        },
      ],
    });
    const builder = new BuilderWorker({
      workspaceRoot: repoDir,
      generate: async (req) => ({
        text: envelopeWithMissedAnchor,
        model: req.model,
      }),
    });
    const milestone: Milestone = {
      id: "M1",
      title: "Update host jobs",
      description: "Patch src/host/jobs.ts",
      plannedFiles: [targetRel],
      acceptanceCriteria: [{ id: "AC-1", assertion: "jobs.ts updated" }],
      status: "in_progress",
      builderIterations: 0,
      criticRounds: 0,
    };

    await assert.rejects(
      () => builder.executeMilestoneWork(milestone, { repoRoot: repoDir, targetFile: targetRel }),
      /Surgical patch loop exhausted.*0 bytes written/
    );

    assert.equal(
      fs.readFileSync(fullPath, "utf8"),
      original,
      "BuilderWorker must NOT overwrite existing file with raw patch envelope on missed anchor"
    );
    assert.equal(countGitCommits(repoDir), commitsBefore, "0 commits banked after missed anchor");
  });

  it("enforces the write-time gate on chat host_write_file before touching host daemon", async () => {
    const res = await executeHostTool("host_write_file", {
      path: "src/host/jobs.ts",
      content: '{"patches": [{"search": "a", "replace": "b"}]}',
    });
    assert.equal(res.ok, false);
    assert.equal(res.bytesWritten, 0);
    assert.equal(res.writeGateLayer, "L1");
    assert.match(res.error || "", /Write gate L1 rejected/);
  });

  it("performs atomic L3 write + readback for valid TypeScript and tracks once-per-file rewrite_file(reason)", () => {
    const dir = makeTempDir("write-gate-valid-l3-");
    const targetRel = "src/clean.ts";
    const validTs = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";

    const createRes = gatewayCreateFile(dir, targetRel, validTs);
    assert.equal(createRes.ok, true);
    assert.equal(createRes.bytesWritten, Buffer.byteLength(validTs, "utf8"));
    assert.equal(fs.readFileSync(path.join(dir, targetRel), "utf8"), validTs);

    // Explicit rewrite_file(reason): allowed once per file per milestone
    const rewrittenFiles = new Set<string>();
    const rw1 = gatewayRewriteFile(
      dir,
      targetRel,
      "export function add(a: number, b: number): number {\n  return a + b + 0;\n}\n",
      "Schema contract changed signature",
      { rewrittenFiles }
    );
    assert.equal(rw1.ok, true);
    assert.equal(rw1.rewritten, true);

    assert.throws(
      () =>
        gatewayRewriteFile(dir, targetRel, validTs, "Second rewrite attempt", { rewrittenFiles }),
      (err: unknown) => {
        assert.ok(err instanceof WriteGateError);
        assert.equal(err.code, "REWRITE_LIMIT_EXCEEDED");
        return true;
      }
    );
  });
});
