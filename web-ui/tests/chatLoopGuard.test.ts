import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach } from "node:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST } from "../app/api/chat/route";
import { ThreadStore } from "../lib/threads/threadStore";
import {
  createChatLoopGuard,
  DEFAULT_CHAT_HARD_ROUND_CAP,
  DEFAULT_CHAT_REPEAT_NUDGE_THRESHOLD,
  DEFAULT_CHAT_REPEAT_THRESHOLD,
} from "../lib/chat/loopGuard";
import { createPendingApproval, clearTurnTaintGrants } from "../lib/hostMode";
import { POST as postHostApproval } from "../app/api/host/approvals/route";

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
  it("disables hard round cap by default and raises repeat thresholds with nudge-first", () => {
    assert.equal(DEFAULT_CHAT_HARD_ROUND_CAP, null);
    assert.ok(DEFAULT_CHAT_REPEAT_NUDGE_THRESHOLD >= 4);
    assert.ok(DEFAULT_CHAT_REPEAT_THRESHOLD >= 8);

    const guard = createChatLoopGuard({ env: {} });
    assert.equal(guard.hardRoundCap, null);
    assert.equal(guard.checkHardRoundCap(1000).blocked, false);
    assert.equal(guard.checkHardRoundCap(1000).action, "none");
  });

  it("nudges before blocking on identical combined signatures regardless of arg key order", () => {
    const guard = createChatLoopGuard({
      repeatNudgeThreshold: 4,
      repeatThreshold: 6,
      hardRoundCap: null,
    });
    const makeRound = (flip: boolean) =>
      guard.recordRound({
        text: flip ? "Checking   status now." : "Checking status now.",
        toolCalls: [
          {
            function: {
              name: "describe_tool",
              arguments: flip ? '{"b":2,"a":1}' : '{"a":1,"b":2}',
            },
          },
        ],
      });

    assert.equal(makeRound(false).action, "none"); // 1
    assert.equal(makeRound(true).action, "none"); // 2
    assert.equal(makeRound(false).action, "none"); // 3
    const nudge = makeRound(true); // 4
    assert.equal(nudge.blocked, false);
    assert.equal(nudge.action, "nudge");
    assert.ok(nudge.nudgeMessage && nudge.nudgeMessage.includes("LOOP CHECK"));
    assert.equal(makeRound(false).action, "none"); // 5 (already nudged once)
    const block = makeRound(true); // 6
    assert.equal(block.blocked, true);
    assert.equal(block.action, "block");
    assert.equal(block.reason, "repetition");
  });

  it("never triggers repetition on repeated brief narration alongside distinct tool calls", () => {
    const guard = createChatLoopGuard({ repeatNudgeThreshold: 2, repeatThreshold: 3 });
    for (let i = 0; i < 20; i++) {
      const decision = guard.recordRound({
        text: "Let me check the next file.",
        toolCalls: [{ function: { name: "read_file", arguments: JSON.stringify({ idx: i }) } }],
      });
      assert.equal(decision.blocked, false);
      assert.equal(decision.action, "none");
    }
  });

  it("never repetition-blocks a 1-round turn even with aggressive thresholds", () => {
    const guard = createChatLoopGuard({ repeatNudgeThreshold: 1, repeatThreshold: 1 });
    const first = guard.recordRound({
      text: "Single round response.",
      toolCalls: [{ function: { name: "describe_tool", arguments: '{"name":"read_file"}' } }],
    });
    assert.equal(first.blocked, false);
    assert.equal(first.action, "none");
  });

  it("supports undoLastRound for approval waits and reset on forward progress", () => {
    const guard = createChatLoopGuard({ repeatNudgeThreshold: 2, repeatThreshold: 3 });
    const payload = {
      text: "Calling approval tool.",
      toolCalls: [{ function: { name: "host_write_file", arguments: '{"path":"a.txt"}' } }],
    };
    assert.equal(guard.recordRound(payload).action, "none"); // 1
    guard.undoLastRound(); // simulate approval pause rolling back round
    assert.equal(guard.recordRound(payload).action, "none"); // still 1, not 2!

    guard.reset(); // simulate tool output changing / forward progress
    assert.equal(guard.recordRound(payload).action, "none"); // 1 again
    assert.equal(guard.recordRound(payload).action, "nudge"); // 2
  });

  it("pauses (never hard-blocks) when an explicit hardRoundCap is set", () => {
    const guard = createChatLoopGuard({ hardRoundCap: 4 });
    assert.equal(guard.checkHardRoundCap(3).action, "none");
    const capped = guard.checkHardRoundCap(4);
    assert.equal(capped.blocked, false);
    assert.equal(capped.action, "pause");
    assert.equal(capped.reason, "hard-round-cap");
    assert.match(String(capped.marker || ""), /Turn paused:/i);
    assert.doesNotMatch(String(capped.marker || ""), /Turn blocked:/i);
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
  let origRepeatThreshold: string | undefined;
  let origRepeatNudge: string | undefined;
  let origHostRunnerUrl: string | undefined;
  let origHostRunnerSecret: string | undefined;
  let server: http.Server | null = null;

  beforeEach(() => {
    tmpThreadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-loop-guard-"));
    origThreadsDir = process.env.THREADS_DIR;
    origLlmBaseUrl = process.env.LLM_BASE_URL;
    origLlmEngine = process.env.LLM_ENGINE;
    origMcpUrl = process.env.MCP_SERVER_URL;
    origBrowserMcpUrl = process.env.BROWSER_MCP_URL;
    origHardCap = process.env.CHAT_HARD_ROUND_CAP;
    origRepeatThreshold = process.env.CHAT_REPEAT_THRESHOLD;
    origRepeatNudge = process.env.CHAT_REPEAT_NUDGE_THRESHOLD;
    origHostRunnerUrl = process.env.HOST_RUNNER_URL;
    origHostRunnerSecret = process.env.HOST_RUNNER_SHARED_SECRET;
    process.env.THREADS_DIR = tmpThreadsDir;
    process.env.LLM_ENGINE = "ollama";
    process.env.MCP_SERVER_URL = "http://127.0.0.1:59997/mcp/sse";
    process.env.BROWSER_MCP_URL = "http://127.0.0.1:59996/browser/sse";
    process.env.HOST_RUNNER_URL = "http://127.0.0.1:59995";
    delete process.env.HOST_RUNNER_SHARED_SECRET;
    delete process.env.CHAT_HARD_ROUND_CAP;
    delete process.env.CHAT_REPEAT_THRESHOLD;
    delete process.env.CHAT_REPEAT_NUDGE_THRESHOLD;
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
    if (origRepeatThreshold === undefined) delete process.env.CHAT_REPEAT_THRESHOLD;
    else process.env.CHAT_REPEAT_THRESHOLD = origRepeatThreshold;
    if (origRepeatNudge === undefined) delete process.env.CHAT_REPEAT_NUDGE_THRESHOLD;
    else process.env.CHAT_REPEAT_NUDGE_THRESHOLD = origRepeatNudge;
    if (origHostRunnerUrl === undefined) delete process.env.HOST_RUNNER_URL;
    else process.env.HOST_RUNNER_URL = origHostRunnerUrl;
    if (origHostRunnerSecret === undefined) delete process.env.HOST_RUNNER_SHARED_SECRET;
    else process.env.HOST_RUNNER_SHARED_SECRET = origHostRunnerSecret;
    fs.rmSync(tmpThreadsDir, { recursive: true, force: true });
  });

  it("allows a 60+ round interactive chat turn to complete without hitting a 40-round or 25-round cap", async () => {
    const TOTAL_TOOL_ROUNDS = 62;
    let callCount = 0;
    const mock = await startMockLlmServer((_req, _body, res) => {
      callCount += 1;
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      if (callCount <= TOTAL_TOOL_ROUNDS) {
        res.write(
          `${JSON.stringify({
            message: {
              role: "assistant",
              content: `Progress check round ${callCount}.`,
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
            eval_count: 10,
          })}\n`
        );
      } else {
        res.write(
          `${JSON.stringify({
            message: {
              role: "assistant",
              content: `Completed all ${TOTAL_TOOL_ROUNDS} tool rounds cleanly.`,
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
            eval_count: 12,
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
        threadId: "thread-62-rounds",
        messages: [{ role: "user", content: "Run a 62-round interactive workflow" }],
      }),
    });

    const res = await POST(req);
    const events = await readSseEvents(res);
    const done = events.find((e) => e.type === "done");

    assert.equal(callCount, TOTAL_TOOL_ROUNDS + 1);
    assert.ok(done, "Must emit done event");
    assert.equal(done.status, undefined);
    assert.match(String(done.content || ""), /Completed all 62 tool rounds cleanly/i);
    assert.doesNotMatch(String(done.content || ""), /Hard round cap|CHUNK_COMPLETE|Turn blocked/i);

    const store = new ThreadStore(tmpThreadsDir);
    const persisted = await store.getThread("thread-62-rounds");
    const lastAssistant = persisted?.messages.filter((m) => m.role === "assistant").pop();
    assert.equal(lastAssistant?.status, "completed");
  });

  it("nudges first and only blocks sustained zero-progress repetition after default threshold (8)", async () => {
    let callCount = 0;
    const capturedBodies: Array<{ messages?: Array<{ role?: string; content?: string }> }> = [];
    const mock = await startMockLlmServer((_req, body, res) => {
      callCount += 1;
      capturedBodies.push(body as { messages?: Array<{ role?: string; content?: string }> });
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
        threadId: "thread-repeat-nudge-then-block",
        messages: [{ role: "user", content: "Inspect the file" }],
      }),
    });

    const res = await POST(req);
    const events = await readSseEvents(res);
    const done = events.find((e) => e.type === "done");

    assert.equal(callCount, DEFAULT_CHAT_REPEAT_THRESHOLD);
    const sawNudgeStatus = events.some(
      (e) => e.type === "status" && /nudging model to change approach/i.test(String(e.status || ""))
    );
    assert.equal(sawNudgeStatus, true, "Must emit nudge status before blocking");
    const sawNudgeDirective = capturedBodies.some((body) =>
      (body.messages || []).some((m) => String(m.content || "").includes("[LOOP CHECK]"))
    );
    assert.equal(
      sawNudgeDirective,
      true,
      "Must inject [LOOP CHECK] nudge directive into next round"
    );
    assert.ok(done, "Must emit done event");
    assert.equal(done.status, "blocked");
    assert.equal(done.loopGuardReason, "repetition");
    assert.match(String(done.content || ""), /Turn blocked: Repetition loop detected/i);
  });

  it("never accumulates repetition signatures across separate turns or approval replays", async () => {
    let callCount = 0;
    const mock = await startMockLlmServer((_req, _body, res) => {
      callCount += 1;
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(
        `${JSON.stringify({
          message: {
            role: "assistant",
            content: "Identical answer across turns.",
          },
          done: false,
        })}\n`
      );
      res.write(
        `${JSON.stringify({
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 30,
          eval_count: 8,
        })}\n`
      );
      res.end();
    });
    server = mock.server;
    process.env.LLM_BASE_URL = mock.baseUrl;

    const threadId = "thread-cross-turn-no-accum";
    // Run 10 separate 1-round turns emitting the exact same signature (above threshold=8).
    for (let turn = 1; turn <= 10; turn++) {
      const req = new NextRequest("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId,
          messages: [{ role: "user", content: `Repeat turn ${turn}` }],
        }),
      });
      const res = await POST(req);
      const events = await readSseEvents(res);
      const done = events.find((e) => e.type === "done");
      assert.ok(done, `Turn ${turn} must emit done`);
      assert.notEqual(done.status, "blocked", `Turn ${turn} must never block across turns`);
      assert.match(String(done.content || ""), /Identical answer across turns/i);
    }
    assert.equal(callCount, 10);
  });

  it("resumes after approval wait without cap loss", async () => {
    process.env.CHAT_HARD_ROUND_CAP = "3";
    const threadId = "thread-approval-no-cap-loss";
    const approvedPath = path.join(tmpThreadsDir, "approved-write.txt");
    const store = new ThreadStore(tmpThreadsDir);
    store.createThread({ id: threadId, title: "Approval Resume Cap Test", hostAccess: true });

    const hostRunnerCalls: Array<{
      url?: string;
      tool?: unknown;
      approvalHeader?: string | string[];
    }> = [];
    const mockHostRunner = await startMockLlmServer((req, body, res) => {
      hostRunnerCalls.push({
        url: req.url,
        tool: body.tool,
        approvalHeader: req.headers["x-host-approval-id"],
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, success: true, bytesWritten: 2 }));
    });
    process.env.HOST_RUNNER_URL = mockHostRunner.baseUrl;

    try {
      const pendingApproval = createPendingApproval(
        threadId,
        "host_write_file",
        { path: approvedPath, content: "ok" },
        "Test write approval",
        Date.now(),
        {
          category: "cross_lane_taint",
          taintClass: "file_mutation",
          taintRememberable: true,
          webContentTainted: true,
          ownerKey: threadId,
        }
      );
      const approvalRes = await postHostApproval(
        new Request("http://localhost/api/host/approvals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ approvalId: pendingApproval.id, action: "approved" }),
        })
      );
      assert.equal(approvalRes.status, 200);
      assert.equal(hostRunnerCalls.length, 1);
      assert.equal(hostRunnerCalls[0].url, "/execute");
      assert.equal(hostRunnerCalls[0].tool, "host_write_file");
      assert.equal(hostRunnerCalls[0].approvalHeader, pendingApproval.id);

      let callCount = 0;
      const mock = await startMockLlmServer((_req, _body, res) => {
        callCount += 1;
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        if (callCount <= 2) {
          res.write(
            `${JSON.stringify({
              message: {
                role: "assistant",
                content: `Post-approval step ${callCount}.`,
                tool_calls: [
                  {
                    id: `post-call-${callCount}`,
                    type: "function",
                    function: {
                      name: "describe_tool",
                      arguments: { name: `tool_post_${callCount}` },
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
              prompt_eval_count: 40,
              eval_count: 10,
            })}\n`
          );
        } else {
          res.write(
            `${JSON.stringify({
              message: { role: "assistant", content: "Resumed and completed without cap loss." },
              done: false,
            })}\n`
          );
          res.write(
            `${JSON.stringify({
              message: { role: "assistant", content: "" },
              done: true,
              done_reason: "stop",
              prompt_eval_count: 50,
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
          threadId,
          approvalContinuationId: pendingApproval.id,
          messages: [{ role: "user", content: "Continue after approval" }],
        }),
      });
      const res = await POST(req);
      const events = await readSseEvents(res);
      const done = events.find((e) => e.type === "done");

      assert.equal(callCount, 3, "All 3 post-approval rounds must run without losing cap slots");
      assert.ok(done, "Must emit done event");
      assert.notEqual(done.status, "blocked");
      assert.match(String(done.content || ""), /Resumed and completed without cap loss/i);
    } finally {
      clearTurnTaintGrants(threadId);
      await new Promise<void>((resolve) => mockHostRunner.server.close(() => resolve()));
    }
  });

  it("pauses cleanly (not [Turn blocked]) when explicit CHAT_HARD_ROUND_CAP is reached", async () => {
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
    assert.equal(done.status, "incomplete");
    assert.equal(done.loopGuardReason, "hard-round-cap");
    assert.match(String(done.content || ""), /Turn paused: Explicit round limit reached/i);
    assert.doesNotMatch(String(done.content || ""), /Turn blocked:/i);

    const store = new ThreadStore(tmpThreadsDir);
    const persisted = await store.getThread("thread-hard-cap");
    assert.notEqual(persisted?.status, "blocked");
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
