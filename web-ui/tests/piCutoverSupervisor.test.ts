import assert from "node:assert/strict";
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
import { createHarnessEvent, type NormalizedHarnessEvent } from "../../host-bridge/harness/events";
import { resolvePiSessionRef, PI_TOOL_NAMES } from "../../host-bridge/harness/piTools";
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
});
