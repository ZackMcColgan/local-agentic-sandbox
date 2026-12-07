import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LlamaCppProvider, OllamaProvider } from "../lib/llm/provider";
import { createLlmGenerate } from "../lib/subagents/llmClient";

function mockStreamResponse(lines: string[], contentType = "text/event-stream"): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "Content-Type": contentType } });
}

describe("Provider usage extraction on generate()", () => {
  it("LlamaCppProvider.generate requests stream_options.include_usage and extracts standalone usage frame", async () => {
    const provider = new LlamaCppProvider("llamacpp");
    let capturedBody: Record<string, unknown> | null = null;

    const fetchImpl: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return mockStreamResponse([
        'data: {"choices":[{"delta":{"content":"export const x = 1;"}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":4321,"completion_tokens":89}}\n\n',
        "data: [DONE]\n\n",
      ]);
    };

    const res = await provider.generate(
      { model: "test-model", prompt: "write x" },
      "http://127.0.0.1:8080",
      { fetchImpl }
    );

    assert.ok(capturedBody, "request body must be captured");
    assert.deepEqual(
      (capturedBody as Record<string, unknown>).stream_options,
      { include_usage: true },
      "LlamaCppProvider.generate must request stream_options.include_usage: true"
    );
    assert.equal(res.text, "export const x = 1;");
    assert.equal(res.promptTokens, 4321);
    assert.equal(res.outputTokens, 89);
  });

  it("LlamaCppProvider.generate falls back to timings.prompt_n / timings.predicted_n when usage is absent", async () => {
    const provider = new LlamaCppProvider("strata");
    let capturedBody: Record<string, unknown> | null = null;

    const fetchImpl: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body || "{}"));
      return mockStreamResponse([
        'data: {"choices":[{"delta":{"content":"hello world"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"timings":{"prompt_n":2048,"predicted_n":77}}\n\n',
        "data: [DONE]\n\n",
      ]);
    };

    const res = await provider.generate(
      { model: "test-model", prompt: "say hello" },
      "http://127.0.0.1:8080",
      { fetchImpl }
    );

    assert.ok(capturedBody, "request body must be captured");
    assert.deepEqual((capturedBody as Record<string, unknown>).stream_options, {
      include_usage: true,
    });
    assert.equal(res.text, "hello world");
    assert.equal(res.promptTokens, 2048);
    assert.equal(res.outputTokens, 77);
  });

  it("LlamaCppProvider.generate prefers usage over timings when both appear", async () => {
    const provider = new LlamaCppProvider("llamacpp");
    const fetchImpl: typeof fetch = async () =>
      mockStreamResponse([
        'data: {"choices":[{"delta":{"content":"ok"}}],"timings":{"prompt_n":100,"predicted_n":10}}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":150,"completion_tokens":15}}\n\n',
        "data: [DONE]\n\n",
      ]);

    const res = await provider.generate(
      { model: "test-model", prompt: "ok" },
      "http://127.0.0.1:8080",
      { fetchImpl }
    );

    assert.equal(res.promptTokens, 150);
    assert.equal(res.outputTokens, 15);
  });

  it("OllamaProvider.generate captures prompt_eval_count and eval_count", async () => {
    const provider = new OllamaProvider();
    const fetchImpl: typeof fetch = async () =>
      mockStreamResponse(
        [
          '{"response":"const a = ","done":false}\n',
          '{"response":"42;","done":true,"prompt_eval_count":987,"eval_count":34,"load_duration":5000000,"total_duration":25000000}\n',
        ],
        "application/x-ndjson"
      );

    const res = await provider.generate(
      { model: "ollama-model", prompt: "write a" },
      "http://127.0.0.1:11434",
      { fetchImpl }
    );

    assert.equal(res.text, "const a = 42;");
    assert.equal(res.promptTokens, 987);
    assert.equal(res.outputTokens, 34);
  });

  it("createLlmGenerate captures prompt_eval_count and eval_count on the Ollama path", async () => {
    const prevEngine = process.env.LLM_ENGINE;
    process.env.LLM_ENGINE = "ollama";
    try {
      const generate = createLlmGenerate({
        baseUrl: "http://127.0.0.1:11434",
        fetchImpl: async () =>
          mockStreamResponse(
            ['{"response":"done","done":true,"prompt_eval_count":654,"eval_count":21}\n'],
            "application/x-ndjson"
          ),
      });

      const res = await generate({ model: "ollama-model", prompt: "hi" });
      assert.equal(res.text, "done");
      assert.equal(res.promptTokens, 654);
      assert.equal(res.outputTokens, 21);
    } finally {
      if (prevEngine === undefined) delete process.env.LLM_ENGINE;
      else process.env.LLM_ENGINE = prevEngine;
    }
  });

  it("createLlmGenerate propagates usage on the llamacpp path", async () => {
    const prevEngine = process.env.LLM_ENGINE;
    process.env.LLM_ENGINE = "llamacpp";
    try {
      let capturedBody: Record<string, unknown> | null = null;
      const generate = createLlmGenerate({
        baseUrl: "http://127.0.0.1:8080",
        fetchImpl: async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body || "{}"));
          return mockStreamResponse([
            'data: {"choices":[{"delta":{"content":"result"}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":3210,"completion_tokens":45}}\n\n',
            "data: [DONE]\n\n",
          ]);
        },
      });

      const res = await generate({ model: "llama-model", prompt: "go" });
      assert.ok(capturedBody, "request body must be captured");
      assert.deepEqual((capturedBody as Record<string, unknown>).stream_options, {
        include_usage: true,
      });
      assert.equal(res.text, "result");
      assert.equal(res.promptTokens, 3210);
      assert.equal(res.outputTokens, 45);
    } finally {
      if (prevEngine === undefined) delete process.env.LLM_ENGINE;
      else process.env.LLM_ENGINE = prevEngine;
    }
  });
});
