import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ThreadStore,
  activeExecutionSet,
  clearTurnActive,
  clearTurnQueued,
  markTurnActive,
  markTurnQueued,
} from "../lib/threads/threadStore";

describe("listThreadSummaries avoids re-reading full thread bodies", () => {
  let tmpDir: string;
  let store: ThreadStore;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-summaries-cache-"));
    store = new ThreadStore(tmpDir);
    const t = await store.createThread({
      title: "Cached summary test",
      model: "test-model",
    });
    store.addMessage(t.id, {
      id: "u1",
      role: "user",
      content: "Hello world",
      timestamp: new Date().toISOString(),
    });
    store.addMessage(t.id, {
      id: "a1",
      role: "assistant",
      content: "Hi there!",
      timestamp: new Date().toISOString(),
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns identical summary shape without reading full thread JSON on subsequent calls", async () => {
    const first = await store.listThreadSummaries();
    assert.equal(first.length, 1);
    assert.equal(first[0].title, "Cached summary test");

    let threadFileReads = 0;
    const origReadFile = fs.promises.readFile;
    const promisesMutable = fs.promises as unknown as { readFile: typeof fs.promises.readFile };
    promisesMutable.readFile = (async (
      p: Parameters<typeof fs.promises.readFile>[0],
      options?: Parameters<typeof fs.promises.readFile>[1]
    ) => {
      if (String(p).endsWith(".json") && !String(p).includes(".summaries-cache")) {
        threadFileReads++;
      }
      return origReadFile.call(fs.promises, p, options);
    }) as typeof fs.promises.readFile;

    try {
      const second = await store.listThreadSummaries();
      assert.deepEqual(second, first);
      assert.equal(
        threadFileReads,
        0,
        `Expected 0 full thread file reads on cached listThreadSummaries(), got ${threadFileReads}`
      );
    } finally {
      promisesMutable.readFile = origReadFile;
    }
  });

  it("FP1(a): sorts threads with different ISO updatedAt timestamps newest-first", async () => {
    const older = await store.createThread({
      title: "Older thread",
      model: "test-model",
    });
    store.addMessage(older.id, {
      id: "u1",
      role: "user",
      content: "old",
      timestamp: "2026-01-01T00:00:00.000Z",
    });
    const newer = await store.createThread({
      title: "Newer thread",
      model: "test-model",
    });
    store.addMessage(newer.id, {
      id: "u2",
      role: "user",
      content: "new",
      timestamp: "2026-01-02T00:00:00.000Z",
    });

    // Manually set distinct updatedAt timestamps in the thread files
    for (const [t, ts] of [
      [older, "2026-01-01T10:00:00.000Z"],
      [newer, "2026-01-02T10:00:00.000Z"],
    ] as const) {
      const fp = path.join(tmpDir, `${t.id}.json`);
      const data = JSON.parse(fs.readFileSync(fp, "utf8"));
      data.updatedAt = ts;
      fs.writeFileSync(fp, JSON.stringify(data));
    }

    const list = await store.listThreadSummaries();
    const titles = list.map((s) => s.title);
    assert.ok(
      titles.indexOf("Newer thread") < titles.indexOf("Older thread"),
      `Expected Newer before Older, got ${titles.join(", ")}`
    );
  });

  it("FP1(b): a fresh ThreadStore instance serves listThreadSummaries from .summaries-index.json with 0 full thread reads", async () => {
    const first = await store.listThreadSummaries();
    assert.equal(first.length, 1);
    assert.ok(
      fs.existsSync(path.join(tmpDir, ".summaries-index.json")),
      "Expected .summaries-index.json to be created"
    );

    const freshStore = new ThreadStore(tmpDir);
    let threadFileReads = 0;
    const origReadFile = fs.promises.readFile;
    const promisesMutable = fs.promises as unknown as { readFile: typeof fs.promises.readFile };
    promisesMutable.readFile = (async (
      p: Parameters<typeof fs.promises.readFile>[0],
      options?: Parameters<typeof fs.promises.readFile>[1]
    ) => {
      const s = String(p);
      if (
        s.endsWith(".json") &&
        !s.endsWith(".summaries-index.json") &&
        !s.includes(".summaries-cache")
      ) {
        threadFileReads++;
      }
      return origReadFile.call(fs.promises, p, options);
    }) as typeof fs.promises.readFile;

    try {
      const second = await freshStore.listThreadSummaries();
      assert.deepEqual(second, first);
      assert.equal(
        threadFileReads,
        0,
        `Expected 0 full thread reads on fresh store, got ${threadFileReads}`
      );
    } finally {
      promisesMutable.readFile = origReadFile;
    }
  });

  it("FP1(c): cached path still reconciles live status when activeExecutionSet changes without file mtime changing", async () => {
    const runningThread = await store.createThread({
      title: "Running thread",
      model: "test-model",
    });
    store.addMessage(runningThread.id, {
      id: "u1",
      role: "user",
      content: "run",
      timestamp: new Date().toISOString(),
    });

    activeExecutionSet.add(runningThread.id);
    try {
      const first = await store.listThreadSummaries();
      const found1 = first.find((s) => s.id === runningThread.id);
      assert.equal(found1?.status, "running");
    } finally {
      activeExecutionSet.delete(runningThread.id);
    }

    // Now activeExecutionSet no longer has runningThread.id, and file mtime did NOT change.
    const second = await store.listThreadSummaries();
    const found2 = second.find((s) => s.id === runningThread.id);
    assert.notEqual(
      found2?.status,
      "running",
      "Expected cached summary to reconcile status when execution is no longer active"
    );
  });
});

describe("AUD-12: reconcileSummaryStatus honest status reconciliation", () => {
  let tmpDir: string;
  let store: ThreadStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-reconcile-status-"));
    store = new ThreadStore(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeFixtureThread(id: string, overrides: Record<string, unknown> = {}): void {
    const now = new Date().toISOString();
    const data = {
      id,
      title: `Fixture ${id}`,
      status: "running",
      createdAt: now,
      updatedAt: now,
      model: "test-model",
      reasoningEffort: "medium",
      messages: [
        { id: "u1", role: "user", content: "Do work", timestamp: now },
        { id: "a1", role: "assistant", content: "Working...", timestamp: now },
      ],
      ...overrides,
    };
    fs.writeFileSync(path.join(tmpDir, `${id}.json`), JSON.stringify(data), "utf8");
  }

  function writeCheckpoint(taskId: string, status: string): void {
    const cpPath = (
      store as unknown as { supervisor: { getCheckpointFilePath: (id: string) => string } }
    ).supervisor.getCheckpointFilePath(taskId);
    fs.mkdirSync(path.dirname(cpPath), { recursive: true });
    fs.writeFileSync(cpPath, JSON.stringify({ taskId, status }), "utf8");
  }

  it("maps dead running thread with messages and no error/checkpoint to stopped, never completed", async () => {
    writeFixtureThread("dead-running-no-evidence", { status: "running" });
    const summaries = await store.listThreadSummaries();
    const found = summaries.find((s) => s.id === "dead-running-no-evidence");
    assert.equal(found?.status, "stopped");
  });

  it("maps dead running thread with error set to failed", async () => {
    writeFixtureThread("dead-running-error", { status: "running", error: "Process crashed" });
    const summaries = await store.listThreadSummaries();
    const found = summaries.find((s) => s.id === "dead-running-error");
    assert.equal(found?.status, "failed");
  });

  it("maps dead running task thread with paused checkpoint to paused", async () => {
    const taskId = "task-paused-1";
    writeFixtureThread("dead-running-paused", { status: "running", taskId });
    writeCheckpoint(taskId, "paused");
    const summaries = await store.listThreadSummaries();
    const found = summaries.find((s) => s.id === "dead-running-paused");
    assert.equal(found?.status, "paused");
  });

  it("maps dead running task thread with completed checkpoint to completed", async () => {
    const taskId = "task-completed-1";
    writeFixtureThread("dead-running-completed-cp", { status: "running", taskId });
    writeCheckpoint(taskId, "completed");
    const summaries = await store.listThreadSummaries();
    const found = summaries.find((s) => s.id === "dead-running-completed-cp");
    assert.equal(found?.status, "completed");
  });

  it("keeps actively-running thread in activeExecutionSet as running", async () => {
    writeFixtureThread("live-running", { status: "running" });
    activeExecutionSet.add("live-running");
    try {
      const summaries = await store.listThreadSummaries();
      const found = summaries.find((s) => s.id === "live-running");
      assert.equal(found?.status, "running");
    } finally {
      activeExecutionSet.delete("live-running");
    }
  });

  it("keeps genuinely completed thread as completed", async () => {
    writeFixtureThread("genuinely-completed", { status: "completed" });
    const summaries = await store.listThreadSummaries();
    const found = summaries.find((s) => s.id === "genuinely-completed");
    assert.equal(found?.status, "completed");
  });

  it("does not persist fabricated completed status into .summaries-index.json for dead running thread", async () => {
    writeFixtureThread("dead-running-persist-check", { status: "running" });
    await store.listThreadSummaries();
    const indexPath = path.join(tmpDir, ".summaries-index.json");
    assert.ok(fs.existsSync(indexPath), "Expected .summaries-index.json to exist");
    const indexData = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    const entry = indexData["dead-running-persist-check.json"];
    assert.ok(entry, "Expected dead-running-persist-check.json in .summaries-index.json");
    assert.notEqual(entry.summary?.status, "completed");
  });
});

describe("Rung 3: Nov 23-28 zombie streaming thread reconciliation", () => {
  let tmpDir: string;
  let store: ThreadStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-zombie-reconcile-"));
    store = new ThreadStore(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeRealShapedQueuedZombie(id: string, updatedAt: string): void {
    const record = {
      id,
      title: "Queued zombie thread",
      status: "active",
      createdAt: updatedAt,
      updatedAt,
      model: "qwen3.8-flash-next-gyro-gyro-s",
      reasoningEffort: "medium",
      hostAccess: true,
      isTest: false,
      messages: [
        { id: `msg-${id}-u`, role: "user", content: "Do task", timestamp: updatedAt },
        {
          id: `msg-${id}-a`,
          role: "assistant",
          content: "",
          status: "streaming",
          modelUsed: "qwen3.8-flash-next-gyro-gyro-s",
          selectedModel: "qwen3.8-flash-next-gyro-gyro-s",
          timestamp: updatedAt,
        },
      ],
      tokenEconomics: { rounds: 0, promptTokens: 0, outputTokens: 0, compactions: 0 },
      queuedForExecution: true,
    };
    fs.writeFileSync(path.join(tmpDir, `${id}.json`), JSON.stringify(record), "utf8");
  }

  function writeRealShapedBoardZombie(
    id: string,
    updatedAt: string,
    assistantContent: string
  ): void {
    const record = {
      id,
      title: "Board zombie thread",
      status: "active",
      createdAt: updatedAt,
      updatedAt,
      model: "qwen3.8-flash-next-gyro-gyro-s",
      reasoningEffort: "medium",
      hostAccess: true,
      boardItemId: `board-${id}`,
      isTest: false,
      messages: [
        { id: `msg-${id}-u`, role: "user", content: "Investigate worktree", timestamp: updatedAt },
        {
          id: `msg-${id}-a`,
          role: "assistant",
          content: assistantContent,
          status: "streaming",
          modelUsed: "qwen3.8-flash-next-gyro-gyro-s",
          selectedModel: "qwen3.8-flash-next-gyro-gyro-s",
          timestamp: updatedAt,
        },
      ],
      tokenEconomics: { rounds: 0, promptTokens: 0, outputTokens: 0, compactions: 0 },
    };
    fs.writeFileSync(path.join(tmpDir, `${id}.json`), JSON.stringify(record), "utf8");
  }

  it("reconciles all 34 Nov 23-28 shaped zombie records to stopped/settled with zero deletions and preserves real running threads", async () => {
    // 28 queuedForExecution zombies with empty streaming assistant message
    for (let i = 0; i < 28; i++) {
      const day = 23 + (i % 6);
      writeRealShapedQueuedZombie(
        `thread-zombie-q-${i}`,
        `2026-11-${String(day).padStart(2, "0")}T03:31:24.783Z`
      );
    }
    // 4 boardItemId zombies with empty streaming assistant message
    for (let i = 0; i < 4; i++) {
      writeRealShapedBoardZombie(`thread-zombie-b-empty-${i}`, "2026-11-24T21:29:07.905Z", "");
    }
    // 2 boardItemId zombies with non-empty partial streaming assistant content
    const partialA =
      "Dedicated worktree exists: `tg58-wt` on `feature/testgate-repair-58`. Inspecting its state.";
    const partialB = "The dedicated worktree `b61-wt` holds the prior attempt. Inspecting it now.";
    writeRealShapedBoardZombie("thread-zombie-b-pos-0", "2026-11-24T19:27:06.250Z", partialA);
    writeRealShapedBoardZombie("thread-zombie-b-pos-1", "2026-11-24T22:28:11.163Z", partialB);

    // 3 real live threads (activeExecutionSet, markTurnActive, markTurnQueued)
    const nowIso = new Date().toISOString();
    writeRealShapedQueuedZombie("thread-real-exec", nowIso);
    writeRealShapedQueuedZombie("thread-real-presence", nowIso);
    writeRealShapedQueuedZombie("thread-real-queued", nowIso);

    // 1 recoverable direct-task thread with active checkpoint + agent-state.json
    const recoverableTaskId = "task-recoverable-direct-1";
    const recoverableThreadId = "thread-recoverable-direct-1";
    const cpPath = (
      store as unknown as {
        supervisor: { checkpointDirectory: string; getCheckpointFilePath: (id: string) => string };
      }
    ).supervisor.getCheckpointFilePath(recoverableTaskId);
    const cpDir = (store as unknown as { supervisor: { checkpointDirectory: string } }).supervisor
      .checkpointDirectory;
    fs.mkdirSync(cpDir, { recursive: true });
    fs.writeFileSync(
      cpPath,
      JSON.stringify({ taskId: recoverableTaskId, status: "active" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(cpDir, `${recoverableTaskId}-agent-state.json`),
      JSON.stringify({ taskId: recoverableTaskId, turn: 2 }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, `${recoverableThreadId}.json`),
      JSON.stringify({
        id: recoverableThreadId,
        title: "Recoverable direct task",
        status: "active",
        taskId: recoverableTaskId,
        createdAt: nowIso,
        updatedAt: nowIso,
        model: "swift-qwen4-35b-a3b-gsq-iq3_xxs",
        reasoningEffort: "xhigh",
        hostAccess: true,
        messages: [
          { id: "ru1", role: "user", content: "Build feature", timestamp: nowIso },
          { id: "ra1", role: "assistant", content: "", status: "streaming", timestamp: nowIso },
        ],
      }),
      "utf8"
    );

    activeExecutionSet.add("thread-real-exec");
    markTurnActive("thread-real-presence", nowIso);
    markTurnQueued("thread-real-queued", tmpDir);
    try {
      const summaries = await store.listThreadSummaries();
      assert.equal(summaries.length, 38, "All 38 historical records must be preserved");

      const staleRunning = summaries.filter(
        (s) => s.status === "running" && !s.id.startsWith("thread-real-")
      );
      assert.equal(staleRunning.length, 0, "Stale running count must be 0 after reconcile");

      for (const s of summaries.filter((item) => item.id.startsWith("thread-zombie-"))) {
        assert.equal(s.status, "stopped", `${s.id} must reconcile to stopped`);
        assert.equal(s.liveness, "settled", `${s.id} must reconcile to settled`);
        assert.equal(s.hasStreamingMessage, false, `${s.id} must clear hasStreamingMessage`);
        assert.equal(s.queuedForExecution, undefined, `${s.id} must drop stale queuedForExecution`);
      }

      // Real live threads remain unaffected (running + alive)
      for (const liveId of ["thread-real-exec", "thread-real-presence", "thread-real-queued"]) {
        const found = summaries.find((s) => s.id === liveId);
        assert.equal(found?.status, "running", `${liveId} must stay running`);
        assert.equal(found?.liveness, "alive", `${liveId} must stay alive`);
      }

      // Recoverable direct task checkpoint is NOT falsely settled to stopped
      const rec = summaries.find((s) => s.id === recoverableThreadId);
      assert.equal(rec?.status, "active");

      // Opening a non-empty zombie thread corrects its on-disk state without losing content
      const loaded = await store.getThread("thread-zombie-b-pos-0");
      assert.ok(loaded, "Historical zombie record must remain readable");
      assert.equal(loaded.status, "stopped");
      assert.equal(loaded.messages[1].status, "incomplete");
      assert.equal(loaded.messages[1].isStopped, true);
      assert.ok(
        loaded.messages[1].content.includes(partialA),
        "Partial assistant message content must be preserved"
      );

      // Opening an empty queued zombie clears queuedForExecution and marks message incomplete
      const loadedQ = await store.getThread("thread-zombie-q-0");
      assert.ok(loadedQ);
      assert.equal(loadedQ.status, "stopped");
      assert.equal(loadedQ.queuedForExecution, undefined);
      assert.equal(loadedQ.messages[1].status, "incomplete");
      assert.equal(loadedQ.messages[1].isStopped, true);

      // Verify zero JSON files deleted
      const diskFiles = fs
        .readdirSync(tmpDir)
        .filter((f) => f.endsWith(".json") && !f.startsWith("."));
      assert.equal(diskFiles.length, 38);
    } finally {
      activeExecutionSet.delete("thread-real-exec");
      clearTurnActive("thread-real-presence");
      clearTurnQueued("thread-real-queued", tmpDir);
    }
  });
});
