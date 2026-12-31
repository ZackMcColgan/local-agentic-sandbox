import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  runPiHostTurn,
  harnessEventToAgentLoopEvent,
  accumulateUsage,
  isPiHostTurnRoute,
  isPiRoute,
  type PiHostTurnWorker,
} from "../lib/agent/piTurnRunner";
import { runPiChatTurn, runPiBrowserTurn, runPiBoardTurn } from "../lib/chat/piChatBridge";
import { dispatchTaskExecutor } from "../lib/subagents/supervisor";
import type { TaskManifest } from "../lib/subagents/types";
import { createHarnessEvent, type NormalizedHarnessEvent } from "../../host-bridge/harness/events";
import { resolvePiSessionRef, PI_TOOL_NAMES } from "../../host-bridge/harness/piTools";
import {
  PiWorkerSupervisor,
  isStandalonePiWorkerEntry,
  canSpawnDefaultPiWorker,
} from "../../host-bridge/harness/piWorker";
import {
  DEFAULT_PI_CONTEXT_WINDOW_TOKENS,
  DEFAULT_PI_RESERVE_TOKENS,
  resolvePiCompactionThresholdTokens,
  compactBuiltinConversation,
  type BuiltinWireMessage,
} from "../../host-bridge/harness/piSession";
import { toShellStreamEvent } from "../../host-bridge/harness/eventBridge";

/** Fake worker that replays a scripted normalized-event stream. */
class FakePiWorker implements PiHostTurnWorker {
  private readonly script: NormalizedHarnessEvent[];
  readonly commands: Array<{ kind: string; [k: string]: unknown }> = [];
  private listeners: Array<(event: NormalizedHarnessEvent) => void> = [];
  private running = true;
  private resolveExit?: (code: number) => void;

  constructor(script: NormalizedHarnessEvent[]) {
    this.script = script;
  }

  onEvent(listener: (event: NormalizedHarnessEvent) => void): void {
    this.listeners.push(listener);
  }

  async start(): Promise<number> {
    for (const event of this.script) {
      this.emit(event);
    }
    // The scripted stream already settled the run; return immediately.
    return 4242;
  }

  private emit(event: NormalizedHarnessEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  send(cmd: { kind: string; [k: string]: unknown }): boolean {
    this.commands.push(cmd);
    if (cmd.kind === "approval_response") {
      const approvalId = String(cmd.approvalId);
      const approved = cmd.approved === true;
      this.emit(
        createHarnessEvent({
          type: "approval",
          runId: "run_fake",
          threadId: "thread_fake",
          approvalId,
          status: approved ? "approved" : "denied",
          summary: `approval ${approvalId} ${approved ? "approved" : "denied"}`,
        })
      );
      this.emit(
        createHarnessEvent({
          type: "run.settled",
          runId: "run_fake",
          threadId: "thread_fake",
          status: approved ? "completed" : "failed",
          error: approved ? undefined : "approval denied",
        })
      );
    }
    if (cmd.kind === "abort") {
      this.emit(
        createHarnessEvent({
          type: "run.settled",
          runId: "run_fake",
          threadId: "thread_fake",
          status: "aborted",
        })
      );
    }
    return true;
  }

  async stop(): Promise<void> {
    this.running = false;
    this.resolveExit?.(0);
  }

  isRunning(): boolean {
    return this.running;
  }
}

describe("PR-F Pi cutover supervisor", () => {
  it("routes ALL task kinds (chat, host, browser, board, worktree, subagent) to Pi with no flag", () => {
    assert.equal(isPiHostTurnRoute({ scope: "HOST", hostAccess: true }), true);
    assert.equal(isPiHostTurnRoute({ scope: "HOST", hostAccess: false }), true);
    assert.equal(isPiHostTurnRoute({ scope: "WORKTREE", hostAccess: true }), true);
    assert.equal(isPiHostTurnRoute({ scope: "HOST", hostAccess: true, isScheduled: true }), true);
    assert.equal(isPiHostTurnRoute({ scope: "HOST", hostAccess: true, isSubagent: true }), true);
    assert.equal(isPiRoute({ kind: "chat" }), true);
    assert.equal(isPiRoute({ kind: "browser" }), true);
    assert.equal(isPiRoute({ kind: "board" }), true);
  });

  it("drives chat, browser, and board turns through Pi with in-memory temp sessions", async () => {
    const makeScript = (text: string): NormalizedHarnessEvent[] => [
      createHarnessEvent({
        type: "run.started",
        runId: "r_surface",
        threadId: "t_surface",
        engine: "pi",
      }),
      createHarnessEvent({ type: "delta", runId: "r_surface", threadId: "t_surface", text }),
      createHarnessEvent({
        type: "run.settled",
        runId: "r_surface",
        threadId: "t_surface",
        status: "completed",
      }),
    ];

    const chatRes = await runPiChatTurn({
      runId: "r_chat",
      threadId: "t_chat",
      prompt: "hello chat",
      worker: new FakePiWorker(makeScript("chat ok")),
    });
    const browserRes = await runPiBrowserTurn({
      runId: "r_browser",
      threadId: "t_browser",
      prompt: "open example.com",
      worker: new FakePiWorker(makeScript("browser ok")),
    });
    const boardRes = await runPiBoardTurn({
      runId: "r_board",
      threadId: "t_board",
      prompt: "run board item",
      worker: new FakePiWorker(makeScript("board ok")),
    });

    assert.equal(chatRes.status, "finished");
    assert.equal(chatRes.finalMessage, "chat ok");
    assert.equal(browserRes.status, "finished");
    assert.equal(browserRes.finalMessage, "browser ok");
    assert.equal(boardRes.status, "finished");
    assert.equal(boardRes.finalMessage, "board ok");
  });

  it("maps normalized harness events onto the shell stream and loop events", () => {
    const started = createHarnessEvent({
      type: "run.started",
      runId: "r1",
      threadId: "t1",
      engine: "pi",
    });
    const delta = createHarnessEvent({ type: "delta", runId: "r1", threadId: "t1", text: "hi" });
    const approval = createHarnessEvent({
      type: "approval",
      runId: "r1",
      threadId: "t1",
      approvalId: "apr_1",
      status: "requested",
      summary: "approve",
    });
    const done = createHarnessEvent({
      type: "run.settled",
      runId: "r1",
      threadId: "t1",
      status: "completed",
    });

    assert.equal(toShellStreamEvent(started).type, "run_started");
    assert.equal(toShellStreamEvent(delta).type, "token");
    assert.equal(toShellStreamEvent(approval).payload.severity, "amber");
    assert.equal(toShellStreamEvent(done).type, "done");

    assert.equal(harnessEventToAgentLoopEvent(started, 1)?.type, "turn_start");
    assert.equal(harnessEventToAgentLoopEvent(delta, 1)?.type, "assistant");
    assert.equal(harnessEventToAgentLoopEvent(approval, 1)?.type, "assistant");
    assert.equal(harnessEventToAgentLoopEvent(done, 1)?.type, "finished");
  });

  it("accumulates usage across usage events", () => {
    const base = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      durationMs: 0,
      roundPromptTokens: [],
      compactions: 0,
    };
    const u1 = accumulateUsage(base, 10, 5);
    const u2 = accumulateUsage(u1, 20, 10, 3);
    assert.equal(u2.promptTokens, 30);
    assert.equal(u2.completionTokens, 15);
    assert.equal(u2.cachedTokens, 3);
    assert.equal(u2.totalTokens, 45);
  });

  it("runs a HOST turn end-to-end with in-memory temp session and shell events", async () => {
    const script: NormalizedHarnessEvent[] = [
      createHarnessEvent({
        type: "run.started",
        runId: "run_fake",
        threadId: "thread_fake",
        engine: "pi",
      }),
      createHarnessEvent({
        type: "delta",
        runId: "run_fake",
        threadId: "thread_fake",
        text: "working",
      }),
      createHarnessEvent({
        type: "usage",
        runId: "run_fake",
        threadId: "thread_fake",
        inputTokens: 10,
        outputTokens: 4,
      }),
      createHarnessEvent({
        type: "tool",
        runId: "run_fake",
        threadId: "thread_fake",
        toolCallId: "tool_call_1",
        toolName: "host_read",
        phase: "start",
        args: { path: "a.txt" },
      }),
      createHarnessEvent({
        type: "tool",
        runId: "run_fake",
        threadId: "thread_fake",
        toolCallId: "tool_call_1",
        toolName: "host_read",
        phase: "end",
        args: { path: "a.txt" },
        isError: false,
      }),
      createHarnessEvent({
        type: "run.settled",
        runId: "run_fake",
        threadId: "thread_fake",
        status: "completed",
      }),
    ];

    const shellEvents: Array<{ type: string }> = [];
    const loopEvents: Array<{ type: string }> = [];
    const usageEvents: number[] = [];

    const result = await runPiHostTurn({
      runId: "run_fake",
      threadId: "thread_fake",
      prompt: "do the thing",
      worker: new FakePiWorker(script),
      onShellEvent: (e) => shellEvents.push({ type: e.type }),
      onEvent: (e) => loopEvents.push({ type: e.type }),
      onUsage: (u) => usageEvents.push(u.promptTokens),
    });

    assert.equal(result.status, "finished");
    assert.equal(result.runId, "run_fake");
    assert.equal(result.changedFiles.length, 0);
    assert.equal(result.usage.promptTokens, 10);
    assert.equal(result.usage.completionTokens, 4);
    assert.equal(
      shellEvents.some((e) => e.type === "done"),
      true
    );
    assert.equal(
      loopEvents.some((e) => e.type === "turn_start"),
      true
    );
    assert.equal(usageEvents.length, 1);
    assert.equal(usageEvents[0], 10);
  });

  it("pauses on an amber approval and resumes with approval_response", async () => {
    const script: NormalizedHarnessEvent[] = [
      createHarnessEvent({
        type: "run.started",
        runId: "run_fake",
        threadId: "thread_fake",
        engine: "pi",
      }),
      createHarnessEvent({
        type: "approval",
        runId: "run_fake",
        threadId: "thread_fake",
        approvalId: "apr_1",
        status: "requested",
        summary: "approve host_write",
      }),
    ];

    const shellEvents: Array<{ type: string }> = [];
    const result = await runPiHostTurn({
      runId: "run_fake",
      threadId: "thread_fake",
      prompt: "write a file",
      worker: new FakePiWorker(script),
      approvalPolicy: "auto-approve",
      onShellEvent: (e) => shellEvents.push({ type: e.type }),
    });

    assert.equal(result.status, "finished");
    assert.equal(result.approvalDecisions.length, 1);
    assert.equal(result.approvalDecisions[0].approvalId, "apr_1");
    assert.equal(result.approvalDecisions[0].approved, true);
    assert.equal(
      shellEvents.some((e) => e.type === "done"),
      true
    );
  });

  it("denies an approval and reports a failed status", async () => {
    const script: NormalizedHarnessEvent[] = [
      createHarnessEvent({
        type: "run.started",
        runId: "run_fake",
        threadId: "thread_fake",
        engine: "pi",
      }),
      createHarnessEvent({
        type: "approval",
        runId: "run_fake",
        threadId: "thread_fake",
        approvalId: "apr_2",
        status: "requested",
        summary: "approve git_push_pr",
      }),
    ];

    const result = await runPiHostTurn({
      runId: "run_fake",
      threadId: "thread_fake",
      prompt: "push a PR",
      worker: new FakePiWorker(script),
      approvalPolicy: "auto-deny",
    });

    assert.equal(result.status, "blocked");
    assert.equal(result.approvalDecisions.length, 1);
    assert.equal(result.approvalDecisions[0].approved, false);
  });

  it("maps an aborted run to a blocked status", async () => {
    const script: NormalizedHarnessEvent[] = [
      createHarnessEvent({
        type: "run.started",
        runId: "run_fake",
        threadId: "thread_fake",
        engine: "pi",
      }),
    ];
    const worker = new FakePiWorker(script);
    const controller = new AbortController();
    const resultPromise = runPiHostTurn({
      runId: "run_fake",
      threadId: "thread_fake",
      prompt: "abort me",
      worker,
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    controller.abort();
    const result = await resultPromise;
    assert.equal(result.status, "blocked");
    assert.ok(worker.commands.some((c) => c.kind === "abort"));
  });

  it("uses an in-memory temp session ref by default", () => {
    const ref = resolvePiSessionRef("thread_temp", true);
    assert.match(ref, /^in-memory:\/\/pi\//);
    assert.ok(PI_TOOL_NAMES.includes("host_write"));
    assert.ok(PI_TOOL_NAMES.includes("git_push_pr"));
    assert.ok(PI_TOOL_NAMES.includes("browser_screenshot"));
  });

  it("rejects Next.js webpack chunks and uncompiled TS files as standalone Pi worker entries", () => {
    assert.equal(isStandalonePiWorkerEntry("/app/web-ui/.next/server/chunks/4198.js"), false);
    assert.equal(
      isStandalonePiWorkerEntry("C:\\repo\\web-ui\\.next\\server\\chunks\\4198.js"),
      false
    );
    assert.equal(isStandalonePiWorkerEntry("/app/web-ui/.next/server/instrumentation.js"), false);
    assert.equal(isStandalonePiWorkerEntry("/app/host-bridge/harness/piWorker.ts"), false);
    assert.equal(isStandalonePiWorkerEntry(""), false);
    assert.equal(isStandalonePiWorkerEntry("/app/host-bridge/harness/piWorker.js"), true);
    assert.equal(isStandalonePiWorkerEntry("/app/host-bridge/harness/piWorker.cjs"), true);
    assert.equal(
      canSpawnDefaultPiWorker("/app/host-bridge/harness/piWorker.js", { NODE_ENV: "production" }),
      true
    );
  });

  it("spawns isolated child worker bundle (pid !== process.pid) for PiWorkerSupervisor, runPiHostTurn, and dispatchTaskExecutor", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/api/chat" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        res.write(JSON.stringify({ message: { thinking: "Checking state." } }) + "\n");
        res.write(JSON.stringify({ message: { content: "Worker startup OK." } }) + "\n");
        res.write(JSON.stringify({ done: true, prompt_eval_count: 10, eval_count: 5 }) + "\n");
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const stubUrl = `http://127.0.0.1:${addr.port}`;
    const prevBaseUrl = process.env.LLM_BASE_URL;
    const prevEngine = process.env.LLM_ENGINE;
    process.env.LLM_BASE_URL = stubUrl;
    process.env.LLM_ENGINE = "ollama";

    try {
      // 1. Direct PiWorkerSupervisor spawns the real standalone child bundle (isolated PID).
      const events: NormalizedHarnessEvent[] = [];
      const sup = new PiWorkerSupervisor({ onEvent: (ev) => events.push(ev) });
      const pid = await sup.start();
      assert.notEqual(pid, process.pid, "PiWorkerSupervisor must spawn an isolated child process");
      assert.equal(
        sup.send({
          kind: "start",
          runId: "r_sup_child",
          threadId: "t_sup_child",
          prompt: "hello",
          llmBaseUrl: stubUrl,
          llmEngine: "ollama",
        }),
        true
      );
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timed out waiting for run.settled")),
          10_000
        );
        sup.onEvent((ev) => {
          if (ev.type === "run.settled") {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      await sup.stop();
      assert.ok(events.some((e) => e.type === "run.started"));
      assert.ok(events.some((e) => e.type === "thinking" && e.text.includes("Checking state.")));
      assert.ok(events.some((e) => e.type === "delta" && e.text.includes("Worker startup OK.")));
      const settled = events.find((e) => e.type === "run.settled");
      assert.equal(settled?.status, "completed");

      // 2. runPiHostTurn without inProcess spawns child worker and reports usage.
      const hostRes = await runPiHostTurn({
        runId: "r_host_child",
        threadId: "t_host_child",
        prompt: "run host check",
        env: { ...process.env, LLM_BASE_URL: stubUrl, LLM_ENGINE: "ollama" },
      });
      assert.equal(hostRes.status, "finished");
      assert.equal(hostRes.finalMessage, "Worker startup OK.");
      assert.equal(hostRes.thinkingText, "Checking state.");
      assert.equal(hostRes.usage.promptTokens, 10);
      assert.equal(hostRes.usage.completionTokens, 5);

      // 3. dispatchTaskExecutor (benchmark supervisor path) runs isolated child worker cleanly.
      const task: TaskManifest = {
        taskId: "task-bench-startup",
        threadId: "thr-bench-startup",
        goal: "Verify worker startup in deployed bundle",
        toolchain: "node:22",
        branchName: "task/bench-startup",
        status: "active",
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const route = dispatchTaskExecutor(task, {
        env: { ...process.env, LLM_BASE_URL: stubUrl, LLM_ENGINE: "ollama" },
      });
      const benchRes = await route.runDirect();
      assert.equal(benchRes.status, "finished");
      assert.equal(benchRes.finalMessage, "Worker startup OK.");
    } finally {
      if (prevBaseUrl === undefined) delete process.env.LLM_BASE_URL;
      else process.env.LLM_BASE_URL = prevBaseUrl;
      if (prevEngine === undefined) delete process.env.LLM_ENGINE;
      else process.env.LLM_ENGINE = prevEngine;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("executes multi-round OpenAI/Strata tool calls with host-runner and reports usage rounds > 0", async () => {
    let llmCall = 0;
    const llmRequests: Array<Record<string, unknown>> = [];
    const hostExecCalls: Array<Record<string, unknown>> = [];

    const llmServer = http.createServer((req, res) => {
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          llmRequests.push(JSON.parse(raw) as Record<string, unknown>);
          llmCall += 1;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          if (llmCall === 1) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      reasoning_content: "Checking repo status first.",
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_status_1",
                          function: { name: "git_status", arguments: "{}" },
                        },
                      ],
                    },
                  },
                ],
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 120, completion_tokens: 25 },
              })}\n\n`
            );
          } else {
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: "Repo is clean and verified." } }],
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 180, completion_tokens: 15 },
              })}\n\n`
            );
          }
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const hostRunnerServer = http.createServer((req, res) => {
      if (req.url === "/execute" && req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          hostExecCalls.push(JSON.parse(raw) as Record<string, unknown>);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, exitCode: 0, stdout: "" }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await Promise.all([
      new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => hostRunnerServer.listen(0, "127.0.0.1", resolve)),
    ]);
    const llmUrl = `http://127.0.0.1:${(llmServer.address() as { port: number }).port}`;
    const hostUrl = `http://127.0.0.1:${(hostRunnerServer.address() as { port: number }).port}`;

    try {
      let usageRounds = 0;
      const loopEvents: Array<{ type: string; message: string }> = [];
      const result = await runPiHostTurn({
        runId: "r_multi_round",
        threadId: "t_multi_round",
        prompt: "Check git status and report.",
        enableTools: true,
        maxRounds: 5,
        llmBaseUrl: llmUrl,
        llmEngine: "strata",
        hostRunnerUrl: hostUrl,
        env: {
          ...process.env,
          LLM_BASE_URL: llmUrl,
          LLM_ENGINE: "strata",
          HOST_RUNNER_URL: hostUrl,
          HOST_RUNNER_SHARED_SECRET: "test-secret",
        },
        onEvent: (ev) => {
          loopEvents.push({ type: ev.type, message: ev.message });
        },
        onUsage: () => {
          usageRounds += 1;
        },
      });

      assert.equal(result.status, "finished");
      assert.equal(result.finalMessage, "Repo is clean and verified.");
      assert.ok(
        loopEvents.some(
          (ev) => ev.type === "finished" && ev.message === "Repo is clean and verified."
        ),
        "run.settled must forward a finished AgentLoopEvent with finalMessage so streamEmitter completes"
      );
      assert.equal(llmRequests.length, 2);
      assert.deepEqual(llmRequests[0].stream_options, { include_usage: true });
      assert.ok(Array.isArray(llmRequests[0].tools) && llmRequests[0].tools.length > 0);
      assert.equal(hostExecCalls.length, 1);
      assert.equal(hostExecCalls[0].tool, "host_run_powershell");
      assert.equal(usageRounds, 2);
      assert.equal(result.turns, 2);
      assert.equal(result.usage.promptTokens, 300);
      assert.equal(result.usage.completionTokens, 40);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => llmServer.close(() => resolve())),
        new Promise<void>((resolve) => hostRunnerServer.close(() => resolve())),
      ]);
    }
  });

  it("wires reserveTokens 46000 compaction threshold and compacts Tier 1 / Tier 2 histories", () => {
    assert.equal(DEFAULT_PI_CONTEXT_WINDOW_TOKENS, 131_072);
    assert.equal(DEFAULT_PI_RESERVE_TOKENS, 46_000);
    assert.equal(resolvePiCompactionThresholdTokens(), 85_072);
    assert.equal(resolvePiCompactionThresholdTokens(131_072, 46_000), 85_072);

    // Below threshold: strictly append-only (no mutation).
    const small: BuiltinWireMessage[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "task" },
      { role: "assistant", content: "ok" },
    ];
    const skipped = compactBuiltinConversation(small, {
      contextWindowTokens: 131_072,
      reserveTokens: 46_000,
    });
    assert.equal(skipped.tier, 0);
    assert.equal(skipped.compactedCount, 0);

    // Above threshold: Tier 1 stubs older tool outputs while preserving head and recent turns.
    const longHistory: BuiltinWireMessage[] = [
      { role: "system", content: "system prompt" },
      { role: "user", content: "original task" },
    ];
    for (let i = 0; i < 12; i++) {
      const id = `call_${i}`;
      longHistory.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id,
            type: "function",
            function: { name: "host_read", arguments: JSON.stringify({ path: `file_${i}.ts` }) },
          },
        ],
      });
      longHistory.push({
        role: "tool",
        tool_call_id: id,
        content: `line ${i} `.repeat(4_000),
      });
    }
    const tier1 = compactBuiltinConversation(longHistory, {
      contextWindowTokens: 131_072,
      reserveTokens: 46_000,
      keepRecentTurns: 6,
    });
    assert.equal(tier1.tier, 1);
    assert.ok(tier1.compactedCount >= 6);
    assert.equal(tier1.messages[0].content, "system prompt");
    assert.equal(tier1.messages[1].content, "original task");
    assert.match(String(tier1.messages[3].content), /^\[compacted: host_read -> ok,/);
    assert.ok(tier1.estimatedTokensAfter < tier1.estimatedTokensBefore);

    // Tiny window triggers Tier 2 rolling digest folding.
    const tier2 = compactBuiltinConversation(longHistory, {
      contextWindowTokens: 10_000,
      reserveTokens: 4_000,
      keepRecentTurns: 6,
    });
    assert.equal(tier2.tier, 2);
    assert.ok(
      tier2.messages.some(
        (m) => m.role === "user" && String(m.content).includes("[COMPACTED HISTORY DIGEST]")
      )
    );
  });

  it("compacts proactively using server prompt_tokens and retries HTTP 400 context overflow in child piWorker", async () => {
    let llmCall = 0;
    const requestSizes: number[] = [];
    const requestSnapshots: Array<Array<{ role: string; content: string | null }>> = [];

    const llmServer = http.createServer((req, res) => {
      if (req.url === "/v1/chat/completions" && req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          llmCall += 1;
          const parsed = JSON.parse(raw) as {
            messages: Array<{ role: string; content: string | null }>;
          };
          requestSizes.push(raw.length);
          requestSnapshots.push(parsed.messages);

          // Simulate one reactive overflow on call 4 to prove retry safety net works.
          if (llmCall === 4) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: {
                  type: "invalid_request_error",
                  message:
                    "request exceeds the context window: prompt (131630 tokens) leaves no room to answer in the context (131072)",
                },
              })
            );
            return;
          }

          res.writeHead(200, { "Content-Type": "text/event-stream" });
          if (llmCall <= 2) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: `call_big_${llmCall}`,
                          function: { name: "git_status", arguments: "{}" },
                        },
                      ],
                    },
                  },
                ],
              })}\n\n`
            );
            // Report high prompt_tokens on call 2 so proactive compaction triggers before call 3.
            res.write(
              `data: ${JSON.stringify({
                choices: [],
                usage: {
                  prompt_tokens: llmCall === 2 ? 90_000 : 10_000,
                  completion_tokens: 20,
                },
              })}\n\n`
            );
          } else if (llmCall === 3) {
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_big_3",
                          function: { name: "git_status", arguments: "{}" },
                        },
                      ],
                    },
                  },
                ],
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 15_000, completion_tokens: 10 },
              })}\n\n`
            );
          } else {
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: "Compacted and completed cleanly." } }],
              })}\n\n`
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [],
                usage: { prompt_tokens: 12_000, completion_tokens: 12 },
              })}\n\n`
            );
          }
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const hostRunnerServer = http.createServer((req, res) => {
      if (req.url === "/execute" && req.method === "POST") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true, exitCode: 0, stdout: "x".repeat(4_000) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await Promise.all([
      new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", resolve)),
      new Promise<void>((resolve) => hostRunnerServer.listen(0, "127.0.0.1", resolve)),
    ]);
    const llmUrl = `http://127.0.0.1:${(llmServer.address() as { port: number }).port}`;
    const hostUrl = `http://127.0.0.1:${(hostRunnerServer.address() as { port: number }).port}`;

    try {
      const seenCompactions: number[] = [];
      const result = await runPiHostTurn({
        runId: "r_compact_child",
        threadId: "t_compact_child",
        prompt: "Run repeated checks until done.",
        enableTools: true,
        maxRounds: 8,
        contextWindowTokens: 131_072,
        reserveTokens: 46_000,
        llmBaseUrl: llmUrl,
        llmEngine: "strata",
        hostRunnerUrl: hostUrl,
        env: {
          ...process.env,
          LLM_BASE_URL: llmUrl,
          LLM_ENGINE: "strata",
          HOST_RUNNER_URL: hostUrl,
          HOST_RUNNER_SHARED_SECRET: "test-secret",
        },
        onUsage: (u) => {
          seenCompactions.push(u.compactions ?? 0);
        },
      });

      assert.equal(result.status, "finished");
      assert.equal(result.finalMessage, "Compacted and completed cleanly.");
      assert.equal(llmCall, 5, "should recover from HTTP 400 overflow and finish on call 5");
      assert.ok(
        result.usage.compactions >= 2,
        `expected >=2 compactions (proactive + overflow retry), got ${result.usage.compactions}`
      );
      assert.ok(seenCompactions.some((c) => c >= 1));
      assert.ok(
        requestSnapshots[2].some(
          (m) => m.role === "tool" && String(m.content).includes("[compacted:")
        ) ||
          requestSnapshots[2].some((m) => String(m.content).includes("[COMPACTED HISTORY DIGEST]")),
        "call 3 should receive proactively compacted history"
      );
      assert.ok(
        requestSizes[4] < requestSizes[3],
        "retry call 5 after HTTP 400 overflow must be smaller than call 4"
      );
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => llmServer.close(() => resolve())),
        new Promise<void>((resolve) => hostRunnerServer.close(() => resolve())),
      ]);
    }
  });
});
