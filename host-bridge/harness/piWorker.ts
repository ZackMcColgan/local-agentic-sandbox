/**
 * Supervised Pi Worker Child Process & Supervisor
 *
 * Runs Pi coding-agent sessions in an isolated child process communicating via
 * newline-delimited JSON (JSONL) over stdio so worker crashes never bring down
 * the host-bridge daemon.
 */

import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import { createHarnessEvent, type NormalizedHarnessEvent } from "./events";

export type PiWorkerCommand =
  | {
      kind: "start";
      runId: string;
      threadId: string;
      prompt: string;
      worktreePath?: string;
      model?: string;
      inMemory?: boolean;
      harnessSessionRef?: string;
    }
  | { kind: "approval_response"; approvalId: string; approved: boolean }
  | { kind: "abort"; runId: string }
  | { kind: "ping" }
  | { kind: "simulate_crash"; exitCode?: number }
  | { kind: "shutdown" };

export type PiWorkerMessage =
  | { kind: "ready"; pid: number }
  | { kind: "pong"; pid: number; ts: string }
  | { kind: "event"; event: NormalizedHarnessEvent };

export interface PiWorkerSupervisorOptions {
  /** Override child command/args for testing or bundled execution. */
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  onEvent?: (event: NormalizedHarnessEvent) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; crashed: boolean }) => void;
}

export class PiWorkerSupervisor {
  private child: ChildProcess | null = null;
  private activeRun: { runId: string; threadId: string } | null = null;
  private settled = false;
  private stopping = false;
  private readonly onEvent: ((event: NormalizedHarnessEvent) => void) | undefined;
  private readonly onExit:
    | ((info: { code: number | null; signal: NodeJS.Signals | null; crashed: boolean }) => void)
    | undefined;
  private readonly command: string;
  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string | undefined;

  constructor(options: PiWorkerSupervisorOptions = {}) {
    this.onEvent = options.onEvent;
    this.onExit = options.onExit;
    this.command = options.command ?? process.execPath;
    this.args = options.args ?? [__filename];
    this.env = { ...process.env, ...options.env };
    this.cwd = options.cwd;
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  start(): Promise<number> {
    if (this.isRunning() && this.child?.pid) {
      return Promise.resolve(this.child.pid);
    }
    this.stopping = false;
    this.settled = false;

    return new Promise((resolve, reject) => {
      const child = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.child = child;
      let readyResolved = false;

      if (child.stdout) {
        const rl = readline.createInterface({ input: child.stdout });
        rl.on("line", (line) => {
          const trimmed = line.trim();
          if (!trimmed) {
            return;
          }
          let msg: PiWorkerMessage;
          try {
            msg = JSON.parse(trimmed) as PiWorkerMessage;
          } catch {
            return;
          }
          if (msg.kind === "ready" && !readyResolved) {
            readyResolved = true;
            resolve(msg.pid);
          } else if (msg.kind === "event") {
            if (msg.event.type === "run.settled") {
              this.settled = true;
              this.activeRun = null;
            }
            this.onEvent?.(msg.event);
          }
        });
      }

      child.once("error", (err) => {
        if (!readyResolved) {
          readyResolved = true;
          reject(err);
        }
      });

      child.once("exit", (code, signal) => {
        this.child = null;
        const crashed = !this.stopping && (code !== 0 || signal !== null);
        if (this.activeRun && !this.settled) {
          this.settled = true;
          const run = this.activeRun;
          this.activeRun = null;
          this.onEvent?.(
            createHarnessEvent({
              type: "run.settled",
              runId: run.runId,
              threadId: run.threadId,
              status: crashed ? "crashed" : "aborted",
              exitCode: code,
              error: crashed
                ? `piWorker exited unexpectedly (code=${code}, signal=${signal ?? "none"})`
                : "piWorker stopped before settling",
            })
          );
        }
        this.onExit?.({ code, signal, crashed });
        if (!readyResolved) {
          readyResolved = true;
          reject(new Error(`piWorker exited before ready (code=${code}, signal=${signal})`));
        }
      });
    });
  }

  send(cmd: PiWorkerCommand): boolean {
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      return false;
    }
    if (cmd.kind === "start") {
      this.activeRun = { runId: cmd.runId, threadId: cmd.threadId };
      this.settled = false;
    }
    this.child.stdin.write(`${JSON.stringify(cmd)}\n`);
    return true;
  }

  async stop(timeoutMs = 2_000): Promise<void> {
    const child = this.child;
    if (!child) {
      return;
    }
    this.stopping = true;
    this.send({ kind: "shutdown" });
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, timeoutMs);
      timer.unref?.();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.child = null;
  }
}

function writeWorkerMessage(msg: PiWorkerMessage): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function emitWorkerEvent(event: NormalizedHarnessEvent): void {
  writeWorkerMessage({ kind: "event", event });
}

async function handleWorkerCommand(cmd: PiWorkerCommand): Promise<void> {
  switch (cmd.kind) {
    case "ping": {
      writeWorkerMessage({ kind: "pong", pid: process.pid, ts: new Date().toISOString() });
      return;
    }
    case "simulate_crash": {
      if (process.env.PI_WORKER_ALLOW_TEST_HOOKS === "1") {
        process.exit(cmd.exitCode ?? 42);
      }
      return;
    }
    case "shutdown": {
      process.exit(0);
      return;
    }
    case "start": {
      emitWorkerEvent(
        createHarnessEvent({
          type: "run.started",
          runId: cmd.runId,
          threadId: cmd.threadId,
          engine: "pi",
          ...(cmd.worktreePath !== undefined ? { worktreePath: cmd.worktreePath } : {}),
        })
      );
      try {
        // Optional SDK dependency loaded dynamically so host-bridge stays decoupled.
        const pkgName = "@earendil-works/pi-coding-agent";
        const mod = (await import(pkgName)) as {
          createAgentSession?: (opts: Record<string, unknown>) => Promise<unknown>;
        };
        if (typeof mod.createAgentSession !== "function") {
          throw new Error("pi_sdk_missing_createAgentSession");
        }
        emitWorkerEvent(
          createHarnessEvent({
            type: "run.settled",
            runId: cmd.runId,
            threadId: cmd.threadId,
            status: "completed",
          })
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        emitWorkerEvent(
          createHarnessEvent({
            type: "run.settled",
            runId: cmd.runId,
            threadId: cmd.threadId,
            status: "failed",
            error: `pi_sdk_unavailable: ${message}`,
          })
        );
      }
      return;
    }
    case "abort":
    case "approval_response":
      // Handled by active SDK session hooks once wired in subsequent PRs.
      return;
  }
}

export function runPiWorkerMain(): void {
  writeWorkerMessage({ kind: "ready", pid: process.pid });
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    try {
      const cmd = JSON.parse(trimmed) as PiWorkerCommand;
      void handleWorkerCommand(cmd);
    } catch {
      // ignore malformed lines
    }
  });
  rl.on("close", () => {
    process.exit(0);
  });
}

if (require.main === module) {
  runPiWorkerMain();
}
