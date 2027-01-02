/**
 * Supervised Pi Worker Child Process & Supervisor
 *
 * Runs Pi coding-agent sessions in an isolated child process communicating via
 * newline-delimited JSON (JSONL) over stdio so worker crashes never bring down
 * the host-bridge daemon.
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { createHarnessEvent, type NormalizedHarnessEvent } from "./events";
import {
  drivePiAgentSession,
  abortPiAgentSession,
  type PiAgentSession,
  type PiSessionApprovalRequest,
} from "./piSession";
import {
  createPiTools,
  resolvePiSessionRef,
  type PiToolContext,
  type PiToolDefinition,
  type PiToolExecutors,
} from "./piTools";

export type PiWorkerCommand =
  | {
      kind: "start";
      runId: string;
      threadId: string;
      prompt: string;
      worktreePath?: string;
      model?: string;
      llmBaseUrl?: string;
      llmEngine?: string;
      systemPrompt?: string;
      messages?: Array<{ role: string; content: string }>;
      enableTools?: boolean;
      maxRounds?: number;
      contextWindowTokens?: number;
      reserveTokens?: number;
      hostRunnerUrl?: string;
      browserMcpUrl?: string;
      allowedTools?: string[];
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

/**
 * Resolves the standalone compiled Pi worker script entrypoint.
 * Checks `PI_WORKER_ENTRY` first, then well-known `host-bridge/dist/piWorker.cjs`
 * bundle locations so Next.js standalone deployments always spawn an isolated
 * child worker instead of webpack chunks or crashing in-process.
 */
export function resolveConfiguredPiWorkerEntry(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const candidates: string[] = [];
  const raw = env.PI_WORKER_ENTRY?.trim();
  if (raw) {
    candidates.push(raw);
  }
  const cwd = process.cwd();
  candidates.push(
    path.resolve(cwd, "host-bridge", "dist", "piWorker.cjs"),
    path.resolve(cwd, "..", "host-bridge", "dist", "piWorker.cjs"),
    "/app/host-bridge/dist/piWorker.cjs"
  );
  if (typeof __dirname === "string" && __dirname.length > 0) {
    candidates.push(path.resolve(__dirname, "..", "dist", "piWorker.cjs"));
  }
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (isStandalonePiWorkerEntry(resolved) && fs.existsSync(resolved)) {
      return resolved;
    }
  }
  return undefined;
}

/**
 * Returns true only when `entryPath` is a standalone compiled JS worker script
 * that can safely be executed directly via `node <entryPath>`.
 *
 * Returns false for:
 *  - Next.js / webpack bundled chunks (e.g. `.next/server/chunks/4198.js`,
 *    `.next/server/instrumentation.js`), which exit with code 0 without emitting
 *    `ready` when spawned directly;
 *  - uncompiled TypeScript sources (`piWorker.ts`), which fail under plain `node`.
 */
export function isStandalonePiWorkerEntry(entryPath: string | undefined): boolean {
  if (!entryPath || entryPath.trim().length === 0) {
    return false;
  }
  const normalized = entryPath.trim();
  if (/[\\/]\.next[\\/]/.test(normalized)) {
    return false;
  }
  const base = path.basename(normalized);
  return /^piWorker\.(js|cjs|mjs)$/i.test(base);
}

/**
 * Returns true when `PiWorkerSupervisor` has a safe default standalone child
 * entrypoint to spawn without explicit `command`/`args`.
 */
export function canSpawnDefaultPiWorker(
  entryPath: string = typeof __filename === "string" ? __filename : "",
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (resolveConfiguredPiWorkerEntry(env)) {
    return true;
  }
  return isStandalonePiWorkerEntry(entryPath);
}

export class PiWorkerSupervisor {
  private child: ChildProcess | null = null;
  private inProcessFallback: InProcessPiWorker | null = null;
  private activeRun: { runId: string; threadId: string } | null = null;
  private settled = false;
  private stopping = false;
  private eventListeners: Array<(event: NormalizedHarnessEvent) => void> = [];
  private readonly onExit:
    | ((info: { code: number | null; signal: NodeJS.Signals | null; crashed: boolean }) => void)
    | undefined;
  private readonly hasExplicitSpawn: boolean;
  private readonly command: string;
  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd: string | undefined;

  constructor(options: PiWorkerSupervisorOptions = {}) {
    if (options.onEvent) {
      this.eventListeners.push(options.onEvent);
    }
    this.onExit = options.onExit;
    this.env = { ...process.env, ...options.env };
    this.cwd = options.cwd;
    this.hasExplicitSpawn = options.command !== undefined || options.args !== undefined;
    const configuredEntry = this.hasExplicitSpawn
      ? undefined
      : resolveConfiguredPiWorkerEntry(this.env);
    const defaultEntry = configuredEntry ?? (typeof __filename === "string" ? __filename : "");
    this.command = options.command ?? process.execPath;
    this.args = options.args ?? [defaultEntry];
  }

  /** Registers an additional normalized-event listener (workers push events here). */
  onEvent(listener: (event: NormalizedHarnessEvent) => void): void {
    this.eventListeners.push(listener);
  }

  private emitEvent(event: NormalizedHarnessEvent): void {
    for (const listener of this.eventListeners) {
      listener(event);
    }
  }

  isRunning(): boolean {
    if (this.inProcessFallback) {
      return this.inProcessFallback.isRunning();
    }
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  start(): Promise<number> {
    if (this.inProcessFallback?.isRunning()) {
      return Promise.resolve(process.pid);
    }
    if (this.isRunning() && this.child?.pid) {
      return Promise.resolve(this.child.pid);
    }
    this.stopping = false;
    this.settled = false;

    // Always spawn an isolated child process for the Pi worker.
    // Never fall back to in-process execution inside the Next.js server pod
    // (an in-process LLM/tool loop can segfault the server container exit 139).
    if (!this.hasExplicitSpawn && !isStandalonePiWorkerEntry(this.args[0])) {
      return Promise.reject(
        new Error(
          `Pi worker bundle entry not found or invalid (${this.args[0] || "<empty>"}). ` +
            `Build host-bridge/dist/piWorker.cjs via host-bridge/scripts/build-pi-worker.js or set PI_WORKER_ENTRY.`
        )
      );
    }

    return new Promise((resolve, reject) => {
      const child = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: this.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.child = child;
      let readyResolved = false;
      let stderrTail = "";

      if (child.stderr) {
        child.stderr.on("data", (chunk: Buffer | string) => {
          stderrTail = (stderrTail + String(chunk)).slice(-2000);
        });
      }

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
            this.emitEvent(msg.event);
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
        const stderrNote = stderrTail.trim() ? ` stderr=${stderrTail.trim()}` : "";
        if (this.activeRun && !this.settled) {
          this.settled = true;
          const run = this.activeRun;
          this.activeRun = null;
          this.emitEvent(
            createHarnessEvent({
              type: "run.settled",
              runId: run.runId,
              threadId: run.threadId,
              status: crashed ? "crashed" : "aborted",
              exitCode: code,
              error: crashed
                ? `piWorker exited unexpectedly (code=${code}, signal=${signal ?? "none"})${stderrNote}`
                : "piWorker stopped before settling",
            })
          );
        }
        this.onExit?.({ code, signal, crashed });
        if (!readyResolved) {
          readyResolved = true;
          reject(
            new Error(`piWorker exited before ready (code=${code}, signal=${signal})${stderrNote}`)
          );
        }
      });
    });
  }

  send(cmd: PiWorkerCommand): boolean {
    if (this.inProcessFallback) {
      if (cmd.kind === "start") {
        this.activeRun = { runId: cmd.runId, threadId: cmd.threadId };
        this.settled = false;
      }
      return this.inProcessFallback.send(cmd);
    }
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
    if (this.inProcessFallback) {
      this.stopping = true;
      const worker = this.inProcessFallback;
      this.inProcessFallback = null;
      await worker.stop();
      this.onExit?.({ code: 0, signal: null, crashed: false });
      return;
    }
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

interface PendingApproval {
  approvalId: string;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

interface WorkerRunState {
  runId: string;
  threadId: string;
  session: PiAgentSession | null;
  pending: Map<string, PendingApproval>;
  aborted: boolean;
  signal?: AbortSignal;
}

let activeSession: WorkerRunState | null = null;

function resolveWorkerStartOptions(cmd: Extract<PiWorkerCommand, { kind: "start" }>): {
  inMemory: boolean;
  sessionRef: string;
} {
  // PR-F: temp in-memory sessions by default (no durable session state on disk)
  // unless the command explicitly pins a non-temp ref.
  const inMemory = cmd.inMemory !== false;
  const sessionRef = cmd.harnessSessionRef ?? resolvePiSessionRef(cmd.threadId, inMemory);
  return { inMemory, sessionRef };
}

async function callHostRunnerExecute(
  hostRunnerUrl: string,
  secret: string,
  ownerKey: string,
  tool: string,
  args: Record<string, unknown>,
  timeoutMs = 120_000
): Promise<unknown> {
  const endpoint = `${hostRunnerUrl.replace(/\/+$/, "")}/execute`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Host-Runner-Secret": secret,
    },
    body: JSON.stringify({ tool, args, ownerKey }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // leave raw text
  }
  if (!res.ok) {
    throw new Error(
      `host_runner_${res.status}: ${typeof parsed === "string" ? parsed.slice(0, 300) : JSON.stringify(parsed).slice(0, 300)}`
    );
  }
  return parsed;
}

async function callBrowserMcpTool(
  browserMcpUrl: string,
  secret: string,
  toolName: "search_web" | "fetch_webpage_markdown",
  args: Record<string, unknown>,
  timeoutMs = 45_000
): Promise<unknown> {
  const trimmed = browserMcpUrl.trim().replace(/\/+$/, "");
  const endpoint = trimmed.endsWith("/mcp")
    ? trimmed
    : trimmed.endsWith("/sse")
      ? `${trimmed.slice(0, -4)}/mcp`
      : `${trimmed}/mcp`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (secret) {
    headers["x-mcp-shared-secret"] = secret;
  }
  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`browser_mcp_${res.status}: ${text.slice(0, 300)}`);
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Handle SSE-wrapped JSON-RPC response if server streams text/event-stream
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      try {
        parsed = JSON.parse(t.slice(5).trim()) as Record<string, unknown>;
        break;
      } catch {
        // continue
      }
    }
  }
  if (!parsed) {
    return text;
  }
  if (parsed.error && typeof parsed.error === "object") {
    const errObj = parsed.error as { message?: string };
    throw new Error(errObj.message || `browser_mcp_rpc_error: ${JSON.stringify(parsed.error)}`);
  }
  const result = parsed.result as
    { isError?: boolean; content?: Array<{ type?: string; text?: string }> } | undefined;
  if (result && Array.isArray(result.content)) {
    const joined = result.content
      .filter((part) => part && typeof part.text === "string")
      .map((part) => String(part.text))
      .join("\n");
    if (result.isError) {
      throw new Error(joined || "browser-mcp tool returned error");
    }
    return joined;
  }
  return result ?? parsed;
}

function resolveWorkerToolExecutors(
  cmd: Extract<PiWorkerCommand, { kind: "start" }>
): PiToolExecutors | undefined {
  const executors: PiToolExecutors = {};
  let hasAny = false;

  const browserMcpUrl = (cmd.browserMcpUrl ?? process.env.BROWSER_MCP_URL ?? "").trim();
  const mcpSecret = (process.env.MCP_SHARED_SECRET ?? "").trim();
  if (browserMcpUrl) {
    hasAny = true;
    executors.searchWeb = (args) =>
      callBrowserMcpTool(browserMcpUrl, mcpSecret, "search_web", args);
    executors.fetchWebpageMarkdown = (args) =>
      callBrowserMcpTool(browserMcpUrl, mcpSecret, "fetch_webpage_markdown", args);
  }

  const hostRunnerUrl = (cmd.hostRunnerUrl ?? process.env.HOST_RUNNER_URL ?? "").trim();
  const secret = (process.env.HOST_RUNNER_SHARED_SECRET ?? "").trim();

  if (hostRunnerUrl && secret) {
    hasAny = true;
    const ownerKey = cmd.threadId || cmd.runId;
    const call = (tool: string, args: Record<string, unknown>, timeoutMs?: number) =>
      callHostRunnerExecute(hostRunnerUrl, secret, ownerKey, tool, args, timeoutMs);

    Object.assign(executors, {
      hostRead: (args: { path: string; startLine?: number; endLine?: number }) =>
        call("host_read_file", {
          path: args.path,
          ...(args.startLine !== undefined ? { startLine: args.startLine } : {}),
          ...(args.endLine !== undefined ? { endLine: args.endLine } : {}),
        }),
      hostWrite: (args: { path: string; content: string }) =>
        call("host_write_file", { path: args.path, content: args.content }),
      hostEdit: (args: { path: string; oldText: string; newText: string }) =>
        call("host_replace_string", {
          path: args.path,
          oldString: args.oldText,
          newString: args.newText,
        }),
      hostShell: (args: { command: string; cwd?: string; timeoutMs?: number }) => {
        const timeoutSec = Math.max(
          1,
          Math.min(600, Math.floor((args.timeoutMs ?? 120_000) / 1000))
        );
        return call(
          "host_run_powershell",
          {
            command: args.command,
            ...((args.cwd ?? cmd.worktreePath) ? { cwd: args.cwd ?? cmd.worktreePath } : {}),
            timeoutSeconds: timeoutSec,
          },
          (timeoutSec + 20) * 1000
        );
      },
      hostReadImage: (args: { path: string }) => call("host_read_image", { path: args.path }),
      gitStatus: (args: { cwd?: string }) =>
        call("host_run_powershell", {
          command: "git status --porcelain -uall",
          ...((args.cwd ?? cmd.worktreePath) ? { cwd: args.cwd ?? cmd.worktreePath } : {}),
        }),
      gitDiff: (args: { cwd?: string; staged?: boolean; path?: string }) =>
        call("host_run_powershell", {
          command: `git diff${args.staged ? " --staged" : ""}${args.path ? ` -- "${args.path}"` : ""}`,
          ...((args.cwd ?? cmd.worktreePath) ? { cwd: args.cwd ?? cmd.worktreePath } : {}),
        }),
      gitCommit: (args: { cwd?: string; message: string; files?: string[] }) =>
        call("host_git_commit", { message: args.message }),
      gitPushPr: (args: { cwd?: string; base?: string; title: string; body?: string }) =>
        call("host_git_pr_create", {
          title: args.title,
          body: args.body ?? "",
          ...(args.base ? { baseBranch: args.base } : {}),
        }),
      browserNavigate: (args: { url: string }) =>
        call("browser_navigate", { url: args.url }, 60_000),
      browserSnapshot: (args: Record<string, unknown>) => call("browser_snapshot", args, 60_000),
      browserScreenshot: (args: Record<string, unknown>) =>
        call("browser_screenshot", args, 60_000),
      browserAct: (args: Record<string, unknown>) => call("browser_act", args, 60_000),
    });
    return executors;
  }

  // Fallback for local Windows runs without host-runner daemon.
  if (process.env.PI_WORKER_HOST_EXECUTORS === "1") {
    hasAny = true;
    Object.assign(executors, {
      hostShell: async (args: { command: string; cwd?: string; timeoutMs?: number }) => {
        const { execFileSync } = await import("node:child_process");
        const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", args.command], {
          cwd: args.cwd ?? cmd.worktreePath,
          encoding: "utf8",
          timeout: args.timeoutMs ?? 120_000,
        });
        return { exit: 0, stdout: out };
      },
      gitStatus: async (args: { cwd?: string }) => {
        const { execFileSync } = await import("node:child_process");
        const out = execFileSync("git", ["status", "--porcelain", "-uall"], {
          cwd: args.cwd ?? cmd.worktreePath,
          encoding: "utf8",
        });
        return { status: out };
      },
    });
  }

  return hasAny ? executors : undefined;
}

/** Amber pause/resume: emits a requested approval and awaits the response. */
function resolveApproval(
  req: PiSessionApprovalRequest,
  _tools: PiToolDefinition[],
  _ctx: PiToolContext
): Promise<boolean> {
  const session = activeSession;
  if (!session) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(
      () => {
        const pending = session.pending.get(req.approvalId);
        if (pending) {
          session.pending.delete(req.approvalId);
          pending.resolve(false);
        }
      },
      15 * 60 * 1000
    );
    timer.unref?.();
    session.pending.set(req.approvalId, { approvalId: req.approvalId, resolve, timer });
    emitWorkerEvent(
      createHarnessEvent({
        type: "approval",
        runId: session.runId,
        threadId: session.threadId,
        approvalId: req.approvalId,
        status: "requested",
        summary: req.summary,
      } as Parameters<typeof createHarnessEvent>[0])
    );
  });
}

function settleApproval(approvalId: string, approved: boolean): void {
  const session = activeSession;
  const pending = session?.pending.get(approvalId);
  if (!session || !pending) {
    return;
  }
  session.pending.delete(approvalId);
  clearTimeout(pending.timer);
  emitWorkerEvent(
    createHarnessEvent({
      type: "approval",
      runId: session.runId,
      threadId: session.threadId,
      approvalId,
      status: approved ? "approved" : "denied",
    } as Parameters<typeof createHarnessEvent>[0])
  );
  pending.resolve(approved);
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

      // PR-F: full switch — every start command drives a Pi Agent Session with
      // piTools, normalized events to shell, temp in-memory sessions, and
      // amber approval pause/resume. No legacy loop path, no feature flag.
      const sessionOptions = resolveWorkerStartOptions(cmd);
      activeSession = {
        runId: cmd.runId,
        threadId: cmd.threadId,
        session: null,
        pending: new Map<string, PendingApproval>(),
        aborted: false,
      };

      const abortController = new AbortController();
      activeSession.signal = abortController.signal;
      (activeSession as WorkerRunState & { abortController?: AbortController }).abortController =
        abortController;

      const emit = (event: NormalizedHarnessEvent): void => {
        emitWorkerEvent(event);
      };

      const allPiTools = createPiTools({
        inMemory: sessionOptions.inMemory,
        executors: resolveWorkerToolExecutors(cmd),
      });
      const allowedSet =
        Array.isArray(cmd.allowedTools) && cmd.allowedTools.length > 0
          ? new Set(cmd.allowedTools)
          : null;
      const piTools = allowedSet ? allPiTools.filter((t) => allowedSet.has(t.name)) : allPiTools;

      const toolContext: PiToolContext = {
        runId: cmd.runId,
        threadId: cmd.threadId,
        ...(cmd.worktreePath !== undefined ? { worktreePath: cmd.worktreePath } : {}),
        inMemory: sessionOptions.inMemory,
        harnessSessionRef: sessionOptions.sessionRef,
        emit,
        requestApproval: (req) => resolveApproval(req, piTools, toolContext),
      };

      try {
        await drivePiAgentSession({
          runId: cmd.runId,
          threadId: cmd.threadId,
          prompt: cmd.prompt,
          tools: piTools,
          worktreePath: cmd.worktreePath,
          model: cmd.model,
          llmBaseUrl: cmd.llmBaseUrl,
          llmEngine: cmd.llmEngine,
          systemPrompt: cmd.systemPrompt,
          messages: cmd.messages,
          enableTools: cmd.enableTools,
          maxRounds: cmd.maxRounds,
          contextWindowTokens: cmd.contextWindowTokens,
          reserveTokens: cmd.reserveTokens,
          toolContext,
          inMemory: sessionOptions.inMemory,
          sessionRef: sessionOptions.sessionRef,
          signal: abortController.signal,
          emit,
          requestApproval: (req) => resolveApproval(req, piTools, toolContext),
        });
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
        const status = abortController.signal.aborted ? "aborted" : "failed";
        emitWorkerEvent(
          createHarnessEvent({
            type: "run.settled",
            runId: cmd.runId,
            threadId: cmd.threadId,
            status,
            error: message,
          })
        );
      } finally {
        activeSession = null;
      }
      return;
    }
    case "abort": {
      const session = activeSession?.session;
      abortPiAgentSession(session);
      if (activeSession) {
        activeSession.aborted = true;
        (
          activeSession as WorkerRunState & { abortController?: AbortController }
        ).abortController?.abort();
      }
      return;
    }
    case "approval_response": {
      settleApproval(cmd.approvalId, cmd.approved);
      return;
    }
  }
}

/**
 * In-process Pi worker driving `drivePiAgentSession` directly without
 * spawning a child process. Used by bundled server runtimes (e.g. Next.js
 * App Router) where `__filename` points at a webpack chunk instead of a
 * standalone script.
 */
export class InProcessPiWorker {
  private listeners: Array<(event: NormalizedHarnessEvent) => void> = [];
  private running = false;
  private abortController: AbortController | null = null;
  private pending = new Map<string, PendingApproval>();
  private activeRun: { runId: string; threadId: string } | null = null;

  onEvent(listener: (event: NormalizedHarnessEvent) => void): void {
    this.listeners.push(listener);
  }

  private emit(event: NormalizedHarnessEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  async start(): Promise<number> {
    this.running = true;
    return process.pid;
  }

  isRunning(): boolean {
    return this.running;
  }

  send(cmd: PiWorkerCommand): boolean {
    if (cmd.kind === "abort") {
      this.abortController?.abort();
      return true;
    }
    if (cmd.kind === "approval_response") {
      const entry = this.pending.get(cmd.approvalId);
      if (entry && this.activeRun) {
        this.pending.delete(cmd.approvalId);
        clearTimeout(entry.timer);
        this.emit(
          createHarnessEvent({
            type: "approval",
            runId: this.activeRun.runId,
            threadId: this.activeRun.threadId,
            approvalId: cmd.approvalId,
            status: cmd.approved ? "approved" : "denied",
          } as Parameters<typeof createHarnessEvent>[0])
        );
        entry.resolve(cmd.approved);
      }
      return true;
    }
    if (cmd.kind === "shutdown") {
      this.running = false;
      this.abortController?.abort();
      return true;
    }
    if (cmd.kind !== "start") {
      return true;
    }

    const abortController = new AbortController();
    this.abortController = abortController;
    this.activeRun = { runId: cmd.runId, threadId: cmd.threadId };

    const sessionOptions = resolveWorkerStartOptions(cmd);
    const emit = (event: NormalizedHarnessEvent): void => {
      this.emit(event);
    };

    const requestApproval = (req: PiSessionApprovalRequest): Promise<boolean> => {
      const run = this.activeRun;
      if (!run) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(
          () => {
            const p = this.pending.get(req.approvalId);
            if (p) {
              this.pending.delete(req.approvalId);
              p.resolve(false);
            }
          },
          15 * 60 * 1000
        );
        timer.unref?.();
        this.pending.set(req.approvalId, { approvalId: req.approvalId, resolve, timer });
        emit(
          createHarnessEvent({
            type: "approval",
            runId: run.runId,
            threadId: run.threadId,
            approvalId: req.approvalId,
            status: "requested",
            summary: req.summary,
          } as Parameters<typeof createHarnessEvent>[0])
        );
      });
    };

    const allPiTools = createPiTools({
      inMemory: sessionOptions.inMemory,
      executors: resolveWorkerToolExecutors(cmd),
    });
    const allowedSet =
      Array.isArray(cmd.allowedTools) && cmd.allowedTools.length > 0
        ? new Set(cmd.allowedTools)
        : null;
    const piTools = allowedSet ? allPiTools.filter((t) => allowedSet.has(t.name)) : allPiTools;

    emit(
      createHarnessEvent({
        type: "run.started",
        runId: cmd.runId,
        threadId: cmd.threadId,
        engine: "pi",
        ...(cmd.worktreePath !== undefined ? { worktreePath: cmd.worktreePath } : {}),
      })
    );

    void (async () => {
      try {
        await drivePiAgentSession({
          runId: cmd.runId,
          threadId: cmd.threadId,
          prompt: cmd.prompt,
          tools: piTools,
          worktreePath: cmd.worktreePath,
          model: cmd.model,
          llmBaseUrl: cmd.llmBaseUrl,
          llmEngine: cmd.llmEngine,
          systemPrompt: cmd.systemPrompt,
          messages: cmd.messages,
          enableTools: cmd.enableTools,
          maxRounds: cmd.maxRounds,
          contextWindowTokens: cmd.contextWindowTokens,
          reserveTokens: cmd.reserveTokens,
          inMemory: sessionOptions.inMemory,
          sessionRef: sessionOptions.sessionRef,
          signal: abortController.signal,
          emit,
          requestApproval,
        });
        emit(
          createHarnessEvent({
            type: "run.settled",
            runId: cmd.runId,
            threadId: cmd.threadId,
            status: abortController.signal.aborted ? "aborted" : "completed",
          })
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        emit(
          createHarnessEvent({
            type: "run.settled",
            runId: cmd.runId,
            threadId: cmd.threadId,
            status: abortController.signal.aborted ? "aborted" : "failed",
            error: message,
          })
        );
      } finally {
        this.activeRun = null;
        this.abortController = null;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.resolve(false);
        }
        this.pending.clear();
      }
    })();

    return true;
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abortController?.abort();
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
