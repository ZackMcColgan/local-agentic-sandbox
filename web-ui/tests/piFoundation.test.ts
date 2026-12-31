import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_HARNESS_ENGINE,
  isPiEngineEnabled,
  resolveHarnessEngine,
} from "../../host-bridge/harness/engineConfig";
import {
  createHarnessEvent,
  HARNESS_EVENT_TYPES,
  isNormalizedHarnessEvent,
  type NormalizedHarnessEvent,
} from "../../host-bridge/harness/events";
import {
  BuilderLeaseManager,
  resolveDefaultBuilderLeasePath,
} from "../../host-bridge/harness/builderLease";
import {
  acquireWorktreeLock,
  readWorktreeLock,
  releaseWorktreeLock,
  withWorktreeLock,
} from "../../host-bridge/harness/worktreeLock";
import { PiWorkerSupervisor } from "../../host-bridge/harness/piWorker";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("HARNESS_ENGINE config", () => {
  it("defaults to legacy when unset or blank", () => {
    assert.equal(DEFAULT_HARNESS_ENGINE, "legacy");
    assert.equal(resolveHarnessEngine({}), "legacy");
    assert.equal(resolveHarnessEngine({ HARNESS_ENGINE: "   " }), "legacy");
    assert.equal(isPiEngineEnabled({}), false);
  });

  it("accepts legacy and pi case-insensitively", () => {
    assert.equal(resolveHarnessEngine({ HARNESS_ENGINE: "LEGACY" }), "legacy");
    assert.equal(resolveHarnessEngine({ HARNESS_ENGINE: " Pi " }), "pi");
    assert.equal(isPiEngineEnabled({ HARNESS_ENGINE: "pi" }), true);
  });

  it("throws on invalid HARNESS_ENGINE values", () => {
    assert.throws(
      () => resolveHarnessEngine({ HARNESS_ENGINE: "invalid-engine" }),
      /Invalid HARNESS_ENGINE/,
    );
  });
});

describe("Normalized harness events", () => {
  it("defines all required event types", () => {
    assert.deepEqual([...HARNESS_EVENT_TYPES], [
      "run.started",
      "delta",
      "tool",
      "approval",
      "usage",
      "run.settled",
    ]);
  });

  it("constructs and validates every normalized event variant", () => {
    const events: NormalizedHarnessEvent[] = [
      createHarnessEvent({ type: "run.started", runId: "r1", threadId: "t1", engine: "pi" }),
      createHarnessEvent({ type: "delta", runId: "r1", threadId: "t1", text: "hello" }),
      createHarnessEvent({
        type: "tool",
        runId: "r1",
        threadId: "t1",
        phase: "start",
        toolCallId: "tc1",
        toolName: "read",
        args: { path: "README.md" },
      }),
      createHarnessEvent({
        type: "approval",
        runId: "r1",
        threadId: "t1",
        approvalId: "ap1",
        status: "requested",
        summary: "Approve edit",
      }),
      createHarnessEvent({
        type: "usage",
        runId: "r1",
        threadId: "t1",
        inputTokens: 100,
        outputTokens: 25,
        cacheReadTokens: 954,
      }),
      createHarnessEvent({
        type: "run.settled",
        runId: "r1",
        threadId: "t1",
        status: "completed",
      }),
    ];

    for (const ev of events) {
      assert.equal(isNormalizedHarnessEvent(ev), true, `Expected valid event: ${ev.type}`);
    }
    assert.equal(isNormalizedHarnessEvent({ type: "unknown", runId: "r1", threadId: "t1" }), false);
    assert.equal(isNormalizedHarnessEvent({ type: "delta", runId: "r1", threadId: "t1" }), false);
  });
});

describe("BuilderLeaseManager", () => {
  it("resolves default lease path under LOCALAPPDATA on win32", () => {
    const p = resolveDefaultBuilderLeasePath({ LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" });
    if (process.platform === "win32") {
      assert.equal(
        p,
        path.join("C:\\Users\\test\\AppData\\Local", "local-agentic-sandbox", "builder.lease.json"),
      );
    } else {
      assert.ok(p.endsWith("builder.lease.json"));
    }
  });

  it("acquires, refreshes heartbeat, rejects concurrent caller with 409, and releases", async () => {
    const dir = makeTempDir("pi-lease-");
    const leasePath = path.join(dir, "builder.lease.json");
    let nowMs = 1_000_000;
    const mgr = new BuilderLeaseManager({
      leasePath,
      staleAfterMs: 30_000,
      isPidAlive: () => true,
      now: () => nowMs,
    });

    try {
      const r1 = await mgr.acquire({ runId: "run-1", threadId: "thr-1", pid: 101 });
      assert.equal(r1.acquired, true);
      assert.equal(r1.statusCode, 200);

      const r2 = await mgr.acquire({ runId: "run-2", threadId: "thr-2", pid: 102, mode: "reject" });
      assert.equal(r2.acquired, false);
      assert.equal(r2.statusCode, 409);
      assert.equal(r2.reason, "lease_held");

      nowMs += 10_000;
      const hb = mgr.heartbeat("run-1");
      assert.ok(hb);
      assert.equal(hb.heartbeat, new Date(nowMs).toISOString());

      assert.equal(mgr.release("run-2"), false);
      assert.equal(mgr.release("run-1"), true);
      assert.equal(mgr.read(), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes over stale PID leases and supports queue mode", async () => {
    const dir = makeTempDir("pi-lease-stale-");
    const leasePath = path.join(dir, "builder.lease.json");
    const alive = new Set<number>([202]);
    const mgr = new BuilderLeaseManager({
      leasePath,
      staleAfterMs: 30_000,
      pollIntervalMs: 15,
      isPidAlive: (pid) => alive.has(pid),
    });

    try {
      const deadFirst = await mgr.acquire({ runId: "dead-run", threadId: "t0", pid: 999 });
      assert.equal(deadFirst.acquired, true);

      const takeover = await mgr.acquire({ runId: "live-run", threadId: "t1", pid: 202 });
      assert.equal(takeover.acquired, true);
      assert.equal(takeover.tookOverStale, true);

      setTimeout(() => mgr.release("live-run"), 40);
      const queued = await mgr.acquire({
        runId: "queued-run",
        threadId: "t2",
        pid: 202,
        mode: "queue",
        queueTimeoutMs: 1_000,
      });
      assert.equal(queued.acquired, true);
      assert.equal(queued.lease.runId, "queued-run");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("worktreeLock", () => {
  it("prevents concurrent owners with 409 and releases on error", async () => {
    const dir = makeTempDir("pi-wtlock-");
    const lockDir = path.join(dir, "locks");
    const wt = path.join(dir, "wt-a");

    try {
      const opts = { lockDir, isPidAlive: () => true };
      const first = acquireWorktreeLock({ worktreePath: wt, runId: "r1", threadId: "t1" }, opts);
      assert.equal(first.acquired, true);

      const conflict = acquireWorktreeLock(
        { worktreePath: wt, runId: "r2", threadId: "t2" },
        opts,
      );
      assert.equal(conflict.acquired, false);
      assert.equal(conflict.statusCode, 409);

      assert.equal(releaseWorktreeLock(wt, "r2", opts), false);
      assert.equal(releaseWorktreeLock(wt, "r1", opts), true);
      assert.equal(readWorktreeLock(wt, opts), null);

      await assert.rejects(
        () =>
          withWorktreeLock(
            { worktreePath: wt, runId: "r3", threadId: "t3" },
            async () => {
              throw new Error("boom");
            },
            opts,
          ),
        /boom/,
      );
      assert.equal(readWorktreeLock(wt, opts), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PiWorkerSupervisor crash isolation", () => {
  it("isolates worker crash and emits normalized run.settled(crashed)", async () => {
    const workerPath = path.resolve(__dirname, "../../host-bridge/harness/piWorker.ts");
    const events: NormalizedHarnessEvent[] = [];
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null; crashed: boolean } | null =
      null;

    const exited = new Promise<void>((resolve) => {
      const { pathToFileURL } = require("node:url") as typeof import("node:url");
      const tsxLoader = pathToFileURL(require.resolve("tsx")).href;
      const supervisor = new PiWorkerSupervisor({
        command: process.execPath,
        args: ["--import", tsxLoader, workerPath],
        env: { PI_WORKER_ALLOW_TEST_HOOKS: "1" },
        onEvent: (ev) => events.push(ev),
        onExit: (info) => {
          exitInfo = info;
          resolve();
        },
      });

      void supervisor.start().then((pid) => {
        assert.ok(pid > 0);
        supervisor.send({
          kind: "start",
          runId: "crash-run",
          threadId: "thr-crash",
          prompt: "hello",
        });
        setTimeout(() => {
          supervisor.send({ kind: "simulate_crash", exitCode: 42 });
        }, 120);
      });
    });

    await exited;
    assert.ok(exitInfo);
    assert.equal(exitInfo.crashed, true);
    assert.equal(exitInfo.code, 42);
    const settled = events.find((e) => e.type === "run.settled");
    assert.ok(settled);
    assert.ok(settled.status === "crashed" || settled.status === "failed");
  });
});
