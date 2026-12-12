import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getModelProfile, isValidReasoningEffort } from "../config/models";
import { resolveEffectiveReasoningEffort, computeModelOptions } from "../lib/chatUtils";
import { resolveRoundModelOptions } from "../lib/contextBudget";
import { LlamaCppProvider } from "../lib/llm/provider";
import { ThreadStore } from "../lib/threads/threadStore";
import { POST as THREAD_POST } from "../app/api/threads/[id]/route";

const SERVED_QWEN4 = "qwen4-35b-a3b-ud-iq3_xxs";

describe("First-class 'high' reasoning effort and Qwen4 default", () => {
  it("resolves profile default when no explicit effort is provided (high for Qwen4, medium for older Flash-Next)", () => {
    assert.equal(getModelProfile(SERVED_QWEN4)?.defaultReasoningEffort, "xhigh");
    assert.equal(resolveEffectiveReasoningEffort(SERVED_QWEN4, undefined), "xhigh");
    assert.equal(resolveEffectiveReasoningEffort("qwen4-35b-a3b-q4_k_m", undefined), "xhigh");
    assert.equal(
      resolveEffectiveReasoningEffort("qwen3.8-flash-next-gyro-gyro-s", undefined),
      "medium"
    );
    assert.equal(resolveEffectiveReasoningEffort("gemma4:e4b", undefined), "low");
    assert.equal(isValidReasoningEffort("high"), true);
    assert.equal(isValidReasoningEffort("medium"), true);
    assert.equal(isValidReasoningEffort("bogus"), false);
  });

  it("keeps 'high' intact through computeModelOptions and resolveRoundModelOptions", () => {
    const modelOpts = computeModelOptions(SERVED_QWEN4, "high");
    assert.equal(modelOpts.num_ctx, 131072);
    assert.equal(modelOpts.temperature, 0.6);

    const roundOpts = resolveRoundModelOptions({
      model: SERVED_QWEN4,
      requestedEffort: "high",
      userPrompt: "Explain the architecture",
      isSynthesisOrFinalRound: false,
      hasCompletedToolCalls: false,
    });
    assert.equal(roundOpts.reasoning_effort, "high");
  });

  it("accepts and persists reasoningEffort='high' in POST /api/threads/[id] setModel validation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "high-effort-route-"));
    const prevDir = process.env.THREADS_DIR;
    process.env.THREADS_DIR = tmpDir;
    try {
      const store = new ThreadStore(tmpDir);
      const thread = store.createThread({
        id: "thread-high-effort-test",
        title: "High effort validation",
        model: SERVED_QWEN4,
        reasoningEffort: "low",
      });

      const req = new Request(`http://localhost/api/threads/${thread.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "setModel",
          model: SERVED_QWEN4,
          reasoningEffort: "high",
        }),
      });

      const res = await THREAD_POST(req, { params: Promise.resolve({ id: thread.id }) });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.thread.reasoningEffort, "high");

      const reloaded = await store.getThread(thread.id);
      assert.equal(reloaded?.reasoningEffort, "high");

      const badReq = new Request(`http://localhost/api/threads/${thread.id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "setModel",
          reasoningEffort: "ultra",
        }),
      });
      const badRes = await THREAD_POST(badReq, { params: Promise.resolve({ id: thread.id }) });
      assert.equal(badRes.status, 400);
    } finally {
      process.env.THREADS_DIR = prevDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("passes reasoning_effort='high' unchanged in LlamaCppProvider chatStream and generate requests", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      const sse =
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;

    try {
      const provider = new LlamaCppProvider("strata");

      const chunks: string[] = [];
      for await (const chunk of provider.streamChat("http://127.0.0.1:11434", {
        model: SERVED_QWEN4,
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "high",
      })) {
        if (chunk.message?.content) chunks.push(chunk.message.content);
      }
      assert.equal(chunks.join(""), "ok");
      assert.equal(capturedBodies.length, 1);
      assert.equal(capturedBodies[0].reasoning_effort, "high");

      const gen = await provider.generate(
        {
          model: SERVED_QWEN4,
          prompt: "hi",
          reasoningEffort: "high",
        },
        "http://127.0.0.1:11434"
      );
      assert.equal(gen.text, "ok");
      assert.equal(capturedBodies.length, 2);
      assert.equal(capturedBodies[1].reasoning_effort, "high");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
