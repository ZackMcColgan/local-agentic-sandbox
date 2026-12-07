import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import React from "react";
import { renderToString } from "react-dom/server";
import { buildContextMeterState, type ContextMeterState } from "../lib/tokenEconomics";
import { ChatStream } from "../components/ChatStream";
import { ContextSheet } from "../components/ContextSheet";
import { ThreadStore } from "../lib/threads/threadStore";
import { GET as getThreadRoute } from "../app/api/threads/[id]/route";

describe("Server-owned ContextMeterState contract", () => {
  it("chat case: used 0 -> fill 0, trigger 85K on 131K window -> tickPercent 65 (explicitly not 85)", () => {
    const meter = buildContextMeterState({
      kind: "chat",
      latestRoundPromptTokens: 0,
      windowTokens: 131072,
      triggerTokens: 85000,
    });

    assert.equal(meter.usedTokens, 0);
    assert.equal(meter.windowTokens, 131072);
    assert.equal(meter.triggerTokens, 85000);
    assert.equal(meter.fillPercent, 0, "invariant: used=0 => fill=0");
    assert.equal(meter.tickPercent, 65, "85000 / 131072 must compute to 65%, not hardcoded 85%");
    assert.notEqual(meter.tickPercent, 85);
    assert.equal(meter.usedLabel, "0.0K");
    assert.equal(meter.windowLabel, "131K");
    assert.equal(meter.source, "empty");
  });

  it("task case: triggerTokens forced null -> tickPercent null; usedTokens reflects latest worker round", () => {
    const emptyTask = buildContextMeterState({
      kind: "task",
      latestRoundPromptTokens: 0,
      estimatedTokens: 9999,
      windowTokens: 131072,
      triggerTokens: 85000,
    });
    assert.equal(emptyTask.usedTokens, 0);
    assert.equal(emptyTask.fillPercent, 0, "invariant: used=0 => fill=0 on task thread");
    assert.equal(emptyTask.triggerTokens, null);
    assert.equal(emptyTask.tickPercent, null);
    assert.equal(emptyTask.source, "empty");

    const liveTask = buildContextMeterState({
      kind: "task",
      latestRoundPromptTokens: 18400,
      windowTokens: 131072,
      triggerTokens: 85000,
    });
    assert.equal(liveTask.usedTokens, 18400);
    assert.equal(liveTask.windowTokens, 131072);
    assert.equal(liveTask.triggerTokens, null);
    assert.equal(liveTask.tickPercent, null);
    assert.equal(liveTask.fillPercent, Math.round((18400 / 131072) * 100));
    assert.equal(liveTask.usedLabel, "18.4K");
    assert.equal(liveTask.windowLabel, "131K");
    assert.equal(liveTask.source, "task-round");
  });

  it("invariant used=0 => fill=0 holds across arbitrary window sizes", () => {
    for (const windowTokens of [8192, 32768, 100000, 131072, 262144]) {
      const chatMeter = buildContextMeterState({
        kind: "chat",
        latestRoundPromptTokens: 0,
        windowTokens,
        triggerTokens: Math.floor(windowTokens * 0.65),
      });
      const taskMeter = buildContextMeterState({
        kind: "task",
        latestRoundPromptTokens: 0,
        windowTokens,
      });
      assert.equal(chatMeter.fillPercent, 0);
      assert.equal(taskMeter.fillPercent, 0);
    }
  });

  it("ChatStream and ContextSheet bind to contract without hardcoded left-[85%]", () => {
    const chatStreamSrc = fs.readFileSync(
      path.resolve(__dirname, "../components/ChatStream.tsx"),
      "utf8"
    );
    const contextSheetSrc = fs.readFileSync(
      path.resolve(__dirname, "../components/ContextSheet.tsx"),
      "utf8"
    );
    assert.equal(
      chatStreamSrc.includes("left-[85%]"),
      false,
      "ChatStream must not hardcode left-[85%]"
    );
    assert.equal(
      contextSheetSrc.includes("left-[85%]"),
      false,
      "ContextSheet must not hardcode left-[85%]"
    );

    const chatMeter: ContextMeterState = buildContextMeterState({
      kind: "chat",
      latestRoundPromptTokens: 0,
      windowTokens: 131072,
      triggerTokens: 85000,
    });
    const chatHtml = renderToString(
      React.createElement(ChatStream, {
        onTracesUpdate: () => {},
        activeModel: "qwen4-35b-a3b-ud-iq3_xxs",
        reasoningEffort: "medium",
        messages: [],
        contextMeter: chatMeter,
      })
    );
    assert.ok(chatHtml.includes('data-testid="context-meter-tick"'));
    assert.ok(chatHtml.includes("left:65%"), "chat meter tick must render at computed 65%");
    assert.ok(!chatHtml.includes("left:85%"), "chat meter tick must not render at 85%");
    assert.ok(chatHtml.includes("width:0%"), "used=0 must render 0% fill width");

    const taskMeter: ContextMeterState = buildContextMeterState({
      kind: "task",
      latestRoundPromptTokens: 18400,
      windowTokens: 131072,
      triggerTokens: null,
    });
    const taskHeaderHtml = renderToString(
      React.createElement(ChatStream, {
        onTracesUpdate: () => {},
        activeModel: "qwen4-35b-a3b-ud-iq3_xxs",
        reasoningEffort: "medium",
        messages: [],
        contextMeter: taskMeter,
      })
    );
    assert.ok(taskHeaderHtml.includes("18.4K"));
    assert.ok(taskHeaderHtml.includes("131K"));
    assert.equal(
      taskHeaderHtml.includes('data-testid="context-meter-tick"'),
      false,
      "task thread header meter must omit compaction tick when tickPercent is null"
    );

    const taskSheetHtml = renderToString(
      React.createElement(ContextSheet, {
        open: true,
        onClose: () => {},
        usedTokens: taskMeter.usedTokens,
        budgetTokens: taskMeter.windowTokens,
        triggerTokens: taskMeter.triggerTokens,
        contextMeter: taskMeter,
        tokenEconomics: { rounds: 5, promptTokens: 74200, outputTokens: 3100, compactions: 0 },
        segments: { toolResults: 0, conversation: 0, system: 0 },
        lastRoundPromptTokens: 18400,
        compactionCount: 0,
        compaction: null,
        isStreaming: true,
        isCompacting: false,
        onCompact: () => {},
        onRestore: () => {},
      })
    );
    assert.equal(
      taskSheetHtml.includes('data-testid="context-sheet-tick"'),
      false,
      "ContextSheet must omit tick when tickPercent is null"
    );
    assert.ok(taskSheetHtml.includes('data-testid="context-sheet-run-totals"'));
    assert.ok(
      taskSheetHtml.includes("74.2K"),
      "ContextSheet must display cumulative prompt tokens"
    );
    assert.ok(taskSheetHtml.includes("3.1K"), "ContextSheet must display cumulative output tokens");
  });

  it("GET /api/threads/[id] returns contextMeter and invalidates ETag when task tokens advance", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "meter-route-"));
    const tmpThreads = path.join(tmpBase, "threads");
    const tmpCheckpoints = path.join(tmpBase, "checkpoints");
    fs.mkdirSync(tmpThreads, { recursive: true });
    fs.mkdirSync(tmpCheckpoints, { recursive: true });

    const prevThreadsDir = process.env.THREADS_DIR;
    const prevCheckpointDir = process.env.AGENT_CHECKPOINT_DIR;
    const prevEngine = process.env.LLM_ENGINE;
    process.env.THREADS_DIR = tmpThreads;
    process.env.AGENT_CHECKPOINT_DIR = tmpCheckpoints;
    process.env.LLM_ENGINE = "ollama";

    try {
      const store = new ThreadStore(tmpThreads);
      const taskId = `task-meter-${Date.now()}`;
      const thread = store.createThread({
        id: `thread-meter-${Date.now()}`,
        title: "Task meter ETag test",
        model: "qwen4-35b-a3b-ud-iq3_xxs",
        taskId,
        isTest: true,
      });

      const res1 = await getThreadRoute(
        new Request(`http://localhost:3000/api/threads/${thread.id}`),
        { params: Promise.resolve({ id: thread.id }) }
      );
      assert.equal(res1.status, 200);
      const etag1 = res1.headers.get("etag");
      assert.ok(etag1, "response must include an ETag");
      const body1 = (await res1.json()) as { contextMeter?: ContextMeterState };
      assert.equal(body1.contextMeter?.usedTokens, 0);
      assert.equal(body1.contextMeter?.fillPercent, 0);
      assert.equal(body1.contextMeter?.triggerTokens, null);
      assert.equal(body1.contextMeter?.tickPercent, null);

      // Identical state with If-None-Match => 304
      const res304 = await getThreadRoute(
        new Request(`http://localhost:3000/api/threads/${thread.id}`, {
          headers: { "If-None-Match": etag1! },
        }),
        { params: Promise.resolve({ id: thread.id }) }
      );
      assert.equal(res304.status, 304);

      // Advance tokens via upsertTaskProgress -> must NOT return stale 304
      store.upsertTaskProgress(thread.id, taskId, {
        roundPromptTokens: [18400],
        outputTokens: 320,
        tokenEconomics: { rounds: 1, promptTokens: 18400, outputTokens: 320, compactions: 0 },
      });

      const res2 = await getThreadRoute(
        new Request(`http://localhost:3000/api/threads/${thread.id}`, {
          headers: { "If-None-Match": etag1! },
        }),
        { params: Promise.resolve({ id: thread.id }) }
      );
      assert.equal(
        res2.status,
        200,
        "polling with previous ETag must get 200 after tokens advance"
      );
      const etag2 = res2.headers.get("etag");
      assert.notEqual(etag2, etag1, "ETag must change when tokens advance");
      const body2 = (await res2.json()) as { contextMeter?: ContextMeterState };
      assert.equal(body2.contextMeter?.usedTokens, 18400);
      assert.equal(body2.contextMeter?.usedLabel, "18.4K");
      assert.equal(body2.contextMeter?.windowLabel, "131K");
      assert.equal(body2.contextMeter?.tickPercent, null);
    } finally {
      if (prevThreadsDir === undefined) delete process.env.THREADS_DIR;
      else process.env.THREADS_DIR = prevThreadsDir;
      if (prevCheckpointDir === undefined) delete process.env.AGENT_CHECKPOINT_DIR;
      else process.env.AGENT_CHECKPOINT_DIR = prevCheckpointDir;
      if (prevEngine === undefined) delete process.env.LLM_ENGINE;
      else process.env.LLM_ENGINE = prevEngine;
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
