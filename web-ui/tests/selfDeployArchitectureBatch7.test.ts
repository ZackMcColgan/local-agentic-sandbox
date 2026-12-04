import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  buildDetachedRolloutCommand,
  clearDeploySuspension,
  isDeploySuspended,
  readDeployRecord,
  writeDeployRecord,
} from "../lib/deploy/deployRecordStore";
import { GET as deployGet, POST as deployPost } from "../app/api/deploy/route";
import { closeSharedRunLedger } from "../lib/ledger/runLedger";
import { NextRequest } from "next/server";

const requireModule = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(process.cwd(), fs.existsSync("deploy/k8s/web-ui.yaml") ? "." : "..");

describe("Batch 7 — Self-Deploy Architecture (HO-1, SYS-1, DUR-2)", () => {
  it("DUR-2: deploy/k8s/web-ui.yaml declares strategy.type: Recreate", () => {
    const manifest = fs.readFileSync(path.join(REPO_ROOT, "deploy/k8s/web-ui.yaml"), "utf8");
    assert.match(manifest, /strategy:\s*\r?\n\s*type:\s*Recreate/);
  });

  it("HO-1/SYS-1: build-import-image.js executes zero kubectl commands and rollout-deploy.js rolls back & persists suspension on S4 failure", async () => {
    const { buildAndImportService } = requireModule(
      path.join(REPO_ROOT, "scripts/build-import-image.js")
    ) as {
      buildAndImportService: (
        service: string,
        opts: { run: (cmd: string) => string; shortSha: string; fullSha: string; timestamp: string }
      ) => { imageName: string };
    };
    const buildCmds: string[] = [];
    const built = buildAndImportService("web-ui", {
      run: (cmd) => {
        buildCmds.push(cmd);
        return "ok";
      },
      shortSha: "abc1234",
      fullSha: "abc1234567890abcdef1234567890abcdef12345",
      timestamp: "ts1",
    });
    assert.ok(built.imageName.includes("local-agentic-sandbox-web-ui:v-abc1234-ts1"));
    assert.ok(
      buildCmds.every((c) => !/\bkubectl\b/i.test(c)),
      "build-import-image must never call kubectl"
    );

    const { rolloutService } = requireModule(path.join(REPO_ROOT, "scripts/rollout-deploy.js")) as {
      rolloutService: (
        params: Record<string, string>,
        opts?: {
          runCmd?: (cmd: string) => string;
          probeUrl?: (url: string) => Promise<number>;
          probeRetryIntervalMs?: number;
          probeWarmupDeadlineMs?: number;
        }
      ) => Promise<Record<string, unknown>>;
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "b7-rollout-"));
    const recordPath = path.join(tmpDir, ".agent", "deploy-record.json");
    try {
      const cmds: string[] = [];
      let rollbackApplied = false;
      const record = await rolloutService(
        {
          service: "web-ui",
          image: "local-agentic-sandbox-web-ui:v-bad1234",
          rollbackImage: "local-agentic-sandbox-web-ui:v-good111",
          recordPath,
          gatewayUrl: "http://127.0.0.1:3001",
        },
        {
          runCmd: (cmd) => {
            cmds.push(cmd);
            if (cmd.includes("set image") && cmd.includes("v-good111")) rollbackApplied = true;
            return "ok";
          },
          probeUrl: async () => {
            // The new image's gateway never answers (persistent 502 across the
            // whole S4 warmup window) until the rollback image is applied;
            // rollback verification then succeeds 200.
            return rollbackApplied ? 200 : 502;
          },
          // Shrink the probe warmup window so the persistent-failure path
          // exhausts in milliseconds instead of the production 120s.
          probeRetryIntervalMs: 5,
          probeWarmupDeadlineMs: 60,
        }
      );

      assert.equal(record.status, "rolled_back_suspended");
      assert.equal(record.suspended, true);
      assert.equal(record.rollbackVerified, true);
      assert.ok(cmds.some((c) => c.includes("v-bad1234")));
      assert.ok(cmds.some((c) => c.includes("v-good111")));

      // Verify persisted record on disk survives restart
      assert.equal(isDeploySuspended(recordPath), true);
      const persisted = readDeployRecord(recordPath);
      assert.equal(persisted?.status, "rolled_back_suspended");
      assert.equal(persisted?.suspended, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("HO-1: persisted deploy suspension is surfaced by GET /api/deploy and cleared only by explicit owner clearSuspension action", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "b7-suspend-"));
    const prevWs = process.env.WORKSPACE_DIR;
    process.env.WORKSPACE_DIR = tmpDir;
    try {
      writeDeployRecord({
        status: "rolled_back_suspended",
        targetImage: "local-agentic-sandbox-web-ui:v-bad",
        rollbackTarget: "local-agentic-sandbox-web-ui:v-prev",
        suspended: true,
        suspendedReason: "S4 failed",
        updatedAt: new Date().toISOString(),
      });

      const getRes1 = await deployGet(new NextRequest("http://localhost:3000/api/deploy"));
      const data1 = (await getRes1.json()) as {
        deploySuspended: boolean;
        deployRecord: { status: string };
      };
      assert.equal(data1.deploySuspended, true);
      assert.equal(data1.deployRecord.status, "rolled_back_suspended");

      const clearReq = new NextRequest("http://localhost:3000/api/deploy", {
        method: "POST",
        headers: { "Content-Type": "application/json", host: "localhost:3000" },
        body: JSON.stringify({ action: "clearSuspension" }),
      });
      const clearRes = await deployPost(clearReq);
      assert.equal(clearRes.status, 200);
      const clearData = (await clearRes.json()) as { deploySuspended: boolean };
      assert.equal(clearData.deploySuspended, false);
      assert.equal(isDeploySuspended(), false);

      // Verify clearDeploySuspension helper directly and detached command builder
      clearDeploySuspension();
      const cmd = buildDetachedRolloutCommand({
        image: "local-agentic-sandbox-web-ui:v-abc1234",
        rollbackImage: "local-agentic-sandbox-web-ui:v-prev",
      });
      assert.ok(cmd.includes("scripts/rollout-deploy.js --detached"));
    } finally {
      closeSharedRunLedger();
      if (prevWs === undefined) delete process.env.WORKSPACE_DIR;
      else process.env.WORKSPACE_DIR = prevWs;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("S4 probe warmup — rollout-deploy.js gateway probes retry until the pod answers", () => {
  const loadRollout = () =>
    requireModule(path.join(REPO_ROOT, "scripts/rollout-deploy.js")) as {
      rolloutService: (
        params: Record<string, string>,
        opts?: {
          runCmd?: (cmd: string) => string;
          probeUrl?: (url: string) => Promise<number>;
          probeRetryIntervalMs?: number;
          probeWarmupDeadlineMs?: number;
        }
      ) => Promise<Record<string, unknown>>;
      verifyS4: (
        deploymentName: string,
        gatewayUrl: string,
        opts?: {
          runCmd?: (cmd: string) => string;
          probeUrl?: (url: string) => Promise<number>;
          probeRetryIntervalMs?: number;
          probeWarmupDeadlineMs?: number;
        }
      ) => Promise<{
        ok: boolean;
        gatewayStatus: number;
        threadsStatus: number;
        failedStep?: string;
        probes?: { path: string; attempts: number; status: number; elapsedMs: number }[];
      }>;
    };

  it("verifyS4 passes when the gateway answers 502 twice and then 200 (cold-pod warmup)", async () => {
    let statusCalls = 0;
    const verdict = await loadRollout().verifyS4("web-ui", "http://127.0.0.1:3001", {
      runCmd: () => "ok",
      probeUrl: async (url) => {
        if (url.endsWith("/api/sandbox-status")) {
          statusCalls++;
          return statusCalls < 3 ? 502 : 200;
        }
        return 200;
      },
      probeRetryIntervalMs: 5,
      probeWarmupDeadlineMs: 5_000,
    });

    assert.equal(verdict.ok, true);
    assert.equal(verdict.gatewayStatus, 200);
    assert.equal(verdict.threadsStatus, 200);
    const statusProbe = verdict.probes?.find((p) => p.path === "/api/sandbox-status");
    assert.equal(statusProbe?.attempts, 3);
  });

  it("verifyS4 still fails with the same failedStep when the gateway never answers within the warmup window", async () => {
    let calls = 0;
    const verdict = await loadRollout().verifyS4("web-ui", "http://127.0.0.1:3001", {
      runCmd: () => "ok",
      probeUrl: async () => {
        calls++;
        return 502;
      },
      probeRetryIntervalMs: 5,
      probeWarmupDeadlineMs: 40,
    });

    assert.equal(verdict.ok, false);
    assert.equal(verdict.failedStep, "gateway_200");
    assert.equal(verdict.gatewayStatus, 502);
    assert.ok(calls > 1, "gateway probe must be retried inside the window, not single-shot");
  });

  it("rolloutService deploys (no rollback) when the gateway only answers after warmup retries", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "s4-warmup-"));
    const recordPath = path.join(tmpDir, ".agent", "deploy-record.json");
    try {
      const cmds: string[] = [];
      let statusCalls = 0;
      const record = await loadRollout().rolloutService(
        {
          service: "web-ui",
          image: "local-agentic-sandbox-web-ui:v-new2222",
          rollbackImage: "local-agentic-sandbox-web-ui:v-good111",
          recordPath,
          gatewayUrl: "http://127.0.0.1:3001",
        },
        {
          runCmd: (cmd) => {
            cmds.push(cmd);
            return "ok";
          },
          probeUrl: async (url) => {
            if (url.endsWith("/api/sandbox-status")) {
              statusCalls++;
              return statusCalls < 3 ? 502 : 200;
            }
            return 200;
          },
          probeRetryIntervalMs: 5,
          probeWarmupDeadlineMs: 5_000,
        }
      );

      assert.equal(record.status, "deployed");
      assert.equal(record.suspended, false);
      assert.ok(
        !cmds.some((c) => c.includes("v-good111")),
        "no rollback set-image may run when S4 passes after warmup"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
