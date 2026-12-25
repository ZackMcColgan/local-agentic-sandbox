import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach } from "node:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST } from "../app/api/chat/route";
import { ThreadStore } from "../lib/threads/threadStore";
import { createChatLoopGuard } from "../lib/chat/loopGuard";

interface SseEvent {
  type?: string;
  [key: string]: unknown;
}

async function readSseEvents(response: Response): Promise<SseEvent[]> {
  const text = await response.text();
  const events: SseEvent[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      events.push(JSON.parse(raw) as SseEvent);
    } catch {}
  }
  return events;
}

function startMockLlmServer(
  handler: (
    req: http.IncomingMessage,
    body: Record<string, unknown>,
    res: http.ServerResponse
  ) => void
): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch {}
        handler(req, parsed, res);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("ChatLoopGuard unit checks", () => {
  it("blocks on 3 identical assistant text/tool-call signatures regardless of arg key order", () => {
    const guard = createChatLoopGuard({ repeatThreshold: 3, hardRoundCap: 40 });
    const r1 = guard.recordRound({
      text: "Checking status now.",
      toolCalls: [{ function: { name: "describe_tool", arguments: '{"a":1,"b":2}' } }],
    });
    const r2 = guard.recordRound({
      text: "Checking   status now.",
      toolCalls: [{ function: { name: "describe_tool", arguments: '{"b":2,"a":1}' } }],
    });
    const r3 = guard.recordRound({
      text: "Checking status now.",
      toolCalls: [{ function: { name: "describe_tool", arguments: '{"a":1,"b":2}' } }],
    });

    assert.equal(r1.blocked, false);
    assert.equal(r2.blocked, false);
    assert.equal(r3.blocked, true);
    assert.equal(r3.reason, "repetition");
  });

  it("resets repetition counter on varied rounds and enforces hard round cap", () => {
    const guard = createChatLoopGuard({ repeatThreshold: 3, hardRoundCap: 4 });
    assert.equal(guard.recordRound({ text: "Step 1" }).blocked, false);
    assert.equal(guard.recordRound({ text: "Step 1" }).blocked, false);
    assert.equal(guard.recordRound({ text: "Step 2" }).blocked, false);
    assert.equal(guard.recordRound({ text: "Step 1" }).blocked, false);

    assert.equal(guard.checkHardRoundCap(3).blocked, false);
    const capped = guard.checkHardRoundCap(4);
    assert.equal(capped.blocked, true);
    assert.equal(capped.reason, "hard-round-cap");
  });
});

describe("Chat loop guard behavioral tests (POST /api/chat)", () => {
  let tmpThreadsDir: string;
  let origThreadsDir: string | undefined;
  let origLlmBaseUrl: string | undefined;
  let origLlmEngine: string | undefined;
  let origMcpUrl: string | undefined;
  let origBrowserMcpUrl: string | undefined;
  let origHardCap: string | undefined;
  let server: http.Server | null = null;

  beforeEach(() => {
    tmpThreadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-loop-guard-"));
    origThreadsDir = process.env.THREADS_DIR;
    origLlmBaseUrl = process.env.LLM_BASE_URL;
    origLlmEngine = process.env.LLM_ENGINE;
    origMcpUrl = process.env.MCP_SERVER_URL;
    origBrowserMcpUrl = process.env.BROWSER_MCP_URL;
    origHardCap = process.env.CHAT_HARD_ROUND_CAP;
    process.env.THREADS_DIR = tmpThreadsDir;
    process.env.LLM_ENGINE = "ollama";
    process.env.MCP_SERVER_URL = "http://127.0.0.1:59997/mcp/sse";
    process.env.BROWSER_MCP_URL = "http://127.0.0.1:59996/browser/sse";
    delete process.env.CHAT_HARD_ROUND_CAP;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    if (origThreadsDir === undefined) delete process.env.THREADS_DIR;
    else process.env.THREADS_DIR = origThreadsDir;
    if (origLlmBaseUrl === undefined) delete process.env.LLM_BASE_URL;
    else process.env.LLM_BASE_URL = origLlmBaseUrl;
    if (origLlmEngine === undefined) delete process.env.LLM_ENGINE;
    else process.env.LLM_ENGINE = origLlmEngine;
    if (origMcpUrl === undefined) delete process.env.MCP_SERVER_URL;
    else process.env.MCP_SERVER_URL = origMcpUrl;
    if (origBrowserMcpUrl === undefined) delete process.env.BROWSER_MCP_URL;
    else process.env.BROWSER_MCP_URL = origBrowserMcpUrl;
    if (origHardCap === undefined) delete process.env.CHAT_HARD_ROUND_CAP;
    else process.env.CHAT_HARD_ROUND_CAP = origHardCap;
    fs.rmSync(tmpThreadsDir, { recursive: true, force: true });
  });

  it("aborts a repeating fake model after 3 identical rounds with clear blocked status", async () => {
    let callCount = 0;
    const mock = await startMockLlmServer((_req, _body, res) => {
      callCount += 1;
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(
        `${JSON.stringify({
          message: {
            role: "assistant",
            content: "Let me inspect the tool schema again.",
            tool_calls: [
              {
                id: `call-${callCount}`,
                type: "function",
                function: {
                  name: "describe_tool",
                  arguments: { name: "read_file" },
                },
              },
            ],
          },
          done: false,
        })}\n`
      );
      res.write(
        `${JSON.stringify({
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: "tool_calls",
          prompt_eval_count: 50,
          eval_count: 15,
        })}\n`
      );
      res.end();
    });
    server = mock.server;
    process.env.LLM_BASE_URL = mock.baseUrl;

    const req = new NextRequest("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: "thread-repeat-abort",
        messages: [{ role: "user", content: "Inspect the file" }],
      }),
    });

    const res = await POST(req);
    const events = await readSseEvents(res);
    const done = events.find((e) => e.type === "done");

    assert.equal(callCount, 3, "Repeating fake model must abort on the 3rd identical round");
    assert.ok(done, "Must emit done event");
    assert.equal(done.status, "blocked");
    assert.equal(done.loopGuardReason, "repetition");
    assert.match(String(done.content || ""), /Turn blocked: Repetition loop detected/i);

    const store = new ThreadStore(tmpThreadsDir);
    const persisted = await store.getThread("thread-repeat-abort");
    assert.equal(persisted?.status, "blocked");
    const lastAssistant = persisted?.messages.filter((m) => m.role === "assistant").pop();
    assert.equal(lastAssistant?.status, "blocked");
  });

  it("aborts when hard round cap is reached on non-repeating tool rounds with clear blocked status", async () => {
    process.env.CHAT_HARD_ROUND_CAP = "3";
    let callCount = 0;
    const mock = await startMockLlmServer((_req, _body, res) => {
      callCount += 1;
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(
        `${JSON.stringify({
          message: {
            role: "assistant",
            content: `Inspecting distinct step ${callCount}.`,
            tool_calls: [
              {
                id: `call-${callCount}`,
                type: "function",
                function: {
                  name: "describe_tool",
                  arguments: { name: `tool_${callCount}` },
                },
              },
            ],
          },
          done: false,
        })}\n`
      );
      res.write(
        `${JSON.stringify({
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: "tool_calls",
          prompt_eval_count: 50,
          eval_count: 15,
        })}\n`
      );
      res.end();
    });
    server = mock.server;
    process.env.LLM_BASE_URL = mock.baseUrl;

    const req = new NextRequest("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: "thread-hard-cap",
        messages: [{ role: "user", content: "Keep calling distinct tools" }],
      }),
    });

    const res = await POST(req);
    const events = await readSseEvents(res);
    const done = events.find((e) => e.type === "done");

    assert.equal(callCount, 3, "Loop must stop once round reaches CHAT_HARD_ROUND_CAP=3");
    assert.ok(done, "Must emit done event");
    assert.equal(done.status, "blocked");
    assert.equal(done.loopGuardReason, "hard-round-cap");
    assert.match(String(done.content || ""), /Hard round cap reached/i);

    const store = new ThreadStore(tmpThreadsDir);
    const persisted = await store.getThread("thread-hard-cap");
    assert.equal(persisted?.status, "blocked");
  });

  it("allows normal varied tool rounds to complete without triggering the loop guard", async () => {
    let callCount = 0;
    const mock = await startMockLlmServer((_req, _body, res) => {
      callCount += 1;
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      if (callCount <= 2) {
        res.write(
          `${JSON.stringify({
            message: {
              role: "assistant",
              content: `Checking tool ${callCount}.`,
              tool_calls: [
                {
                  id: `call-${callCount}`,
                  type: "function",
                  function: {
                    name: "describe_tool",
                    arguments: { name: `tool_${callCount}` },
                  },
                },
              ],
            },
            done: false,
          })}\n`
        );
        res.write(
          `${JSON.stringify({
            message: { role: "assistant", content: "" },
            done: true,
            done_reason: "tool_calls",
            prompt_eval_count: 50,
            eval_count: 15,
          })}\n`
        );
      } else {
        res.write(
          `${JSON.stringify({
            message: {
              role: "assistant",
              content: "All varied steps succeeded cleanly.",
            },
            done: false,
          })}\n`
        );
        res.write(
          `${JSON.stringify({
            message: { role: "assistant", content: "" },
            done: true,
            done_reason: "stop",
            prompt_eval_count: 60,
            eval_count: 10,
          })}\n`
        );
      }
      res.end();
    });
    server = mock.server;
    process.env.LLM_BASE_URL = mock.baseUrl;

    const req = new NextRequest("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: "thread-varied-ok",
        messages: [{ role: "user", content: "Run two distinct checks and summarize" }],
      }),
    });

    const res = await POST(req);
    const events = await readSseEvents(res);
    const done = events.find((e) => e.type === "done");

    assert.equal(callCount, 3);
    assert.ok(done, "Must emit done event");
    assert.notEqual(done.status, "blocked");
    assert.match(String(done.content || ""), /All varied steps succeeded cleanly/i);

    const store = new ThreadStore(tmpThreadsDir);
    const persisted = await store.getThread("thread-varied-ok");
    const lastAssistant = persisted?.messages.filter((m) => m.role === "assistant").pop();
    assert.equal(lastAssistant?.status, "completed");
  });
});
