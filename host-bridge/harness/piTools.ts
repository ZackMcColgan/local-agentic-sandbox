/**
 * Pi Tool Registry (PR-D+E)
 *
 * Wires host, git, and browser operations as Pi-compatible tools with:
 * - SSRF guard enforcement via host-bridge/ssrfGuard.ts
 * - Approval classifier via host-bridge/browserClassifier.ts:
 *     - credentials/OTP/payment fields -> hard block (CREDENTIAL_FIELD_BLOCKED)
 *     - purchase/send/delete/submit/upload/cross-domain/local_host -> amber pause
 * - Normalized harness events emitted on every tool invocation and approval pause
 * - Temp mode `inMemory` support (no disk session/audit persistence)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  classifyBrowserAction,
  type BrowserClassificationContext,
  type BrowserClassificationResult,
} from "../browserClassifier";
import { createHarnessEvent, type NormalizedHarnessEvent } from "./events";

export const PI_TOOL_NAMES = [
  "search_web",
  "fetch_webpage_markdown",
  "host_read",
  "host_write",
  "host_edit",
  "host_shell",
  "host_read_image",
  "git_status",
  "git_diff",
  "git_commit",
  "git_push_pr",
  "browser_navigate",
  "browser_snapshot",
  "browser_screenshot",
  "browser_act",
] as const;

export type PiToolName = (typeof PI_TOOL_NAMES)[number];

export interface PiToolContext {
  runId: string;
  threadId: string;
  worktreePath?: string;
  /** When true (temp mode), avoid writing any session or audit state to disk. */
  inMemory?: boolean;
  harnessSessionRef?: string;
  browserContext?: BrowserClassificationContext;
  emit?: (event: NormalizedHarnessEvent) => void;
  /** Optional approval resolver for amber-pause actions. */
  requestApproval?: (req: {
    approvalId: string;
    toolName: PiToolName;
    classification: BrowserClassificationResult;
    summary: string;
  }) => Promise<boolean>;
}

export interface PiToolResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  code?: string;
  /** Hard block (e.g. credential field or sensitive upload path). */
  blocked?: boolean;
  /** Amber pause waiting on explicit owner approval. */
  pendingApproval?: boolean;
  approvalId?: string;
  approvalSeverity?: "amber";
  category?: string;
  reason?: string;
}

export interface PiToolDefinition {
  name: PiToolName;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>, ctx: PiToolContext) => Promise<PiToolResult>;
}

export interface PiToolExecutors {
  searchWeb?: (args: { query: string; limit?: number }) => Promise<unknown>;
  fetchWebpageMarkdown?: (args: { url: string }) => Promise<unknown>;
  hostRead?: (args: { path: string; startLine?: number; endLine?: number }) => Promise<unknown>;
  hostWrite?: (args: { path: string; content: string }) => Promise<unknown>;
  hostEdit?: (args: { path: string; oldText: string; newText: string }) => Promise<unknown>;
  hostShell?: (args: { command: string; cwd?: string; timeoutMs?: number }) => Promise<unknown>;
  hostReadImage?: (args: { path: string }) => Promise<unknown>;
  gitStatus?: (args: { cwd?: string }) => Promise<unknown>;
  gitDiff?: (args: { cwd?: string; staged?: boolean; path?: string }) => Promise<unknown>;
  gitCommit?: (args: { cwd?: string; message: string; files?: string[] }) => Promise<unknown>;
  gitPushPr?: (args: {
    cwd?: string;
    base?: string;
    title: string;
    body?: string;
  }) => Promise<unknown>;
  browserNavigate?: (args: { url: string }) => Promise<unknown>;
  browserSnapshot?: (args: Record<string, unknown>) => Promise<unknown>;
  browserScreenshot?: (args: Record<string, unknown>) => Promise<unknown>;
  browserAct?: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface PiToolRegistryOptions {
  /** When true, tool sessions operate strictly in-memory with no disk persistence. */
  inMemory?: boolean;
  executors?: PiToolExecutors;
}

/**
 * Path to the vendored standalone `oppi.ts` reference extension (for external
 * `pi --extension` CLI runs). In-process Pi workers natively implement oppi's
 * argument aliases, diff-after-edit snippets, and write/image summaries below
 * without dynamically loading `vendor/oppi.ts`.
 */
export const OPPI_VENDOR_EXTENSION_PATH = path.resolve(__dirname, "vendor", "oppi.ts");
const OPPI_EDIT_SNIPPET_CHARS = 3_000;

const OPPI_PATH_ALIASES: Record<string, string> = {
  file_path: "path",
  filePath: "path",
  filename: "path",
  file: "path",
  absolute_path: "path",
};

function applyOppiAliases(
  raw: Record<string, unknown>,
  aliases: Record<string, string>
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  for (const [aliasKey, canonicalKey] of Object.entries(aliases)) {
    if (out[canonicalKey] === undefined && out[aliasKey] !== undefined) {
      out[canonicalKey] = out[aliasKey];
    }
  }
  return out;
}

function countOppiLines(text: string): number {
  return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** Builds a compact oppi-style changed-lines diff snippet (- old, + new) after an edit. */
export function formatOppiEditDiff(oldText: string, newText: string, startLine: number): string {
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  const out: string[] = [`@@ -${startLine},${oldLines.length} +${startLine},${newLines.length} @@`];
  for (const line of oldLines) out.push(`- ${line}`);
  for (const line of newLines) out.push(`+ ${line}`);
  const full = out.join("\n");
  if (full.length <= OPPI_EDIT_SNIPPET_CHARS) return full;
  return `${full.slice(0, OPPI_EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]`;
}

function defaultHostRead(args: { path: string; startLine?: number; endLine?: number }) {
  const content = fs.readFileSync(args.path, "utf8");
  if (typeof args.startLine === "number" || typeof args.endLine === "number") {
    const lines = content.split(/\r?\n/);
    const start = Math.max(1, args.startLine ?? 1) - 1;
    const end = typeof args.endLine === "number" ? args.endLine : lines.length;
    return {
      path: args.path,
      content: lines.slice(start, end).join("\n"),
      totalLines: lines.length,
    };
  }
  return { path: args.path, content };
}

function defaultHostWrite(args: { path: string; content: string }) {
  fs.mkdirSync(path.dirname(args.path), { recursive: true });
  fs.writeFileSync(args.path, args.content, "utf8");
  const bytes = Buffer.byteLength(args.content, "utf8");
  const lines = countOppiLines(args.content);
  return {
    path: args.path,
    bytes,
    lines,
    summary: `Wrote ${args.path} (${lines} line${lines === 1 ? "" : "s"}, ${bytes} bytes).`,
  };
}

function defaultHostEdit(args: {
  path: string;
  oldText: string;
  newText: string;
  requireUnique?: boolean;
}) {
  const raw = fs.readFileSync(args.path, "utf8");
  const idx = raw.indexOf(args.oldText);
  if (idx === -1) {
    throw new Error(`oldText not found in ${args.path}`);
  }
  const secondIdx = raw.indexOf(args.oldText, idx + 1);
  if (secondIdx !== -1 && args.requireUnique === true) {
    throw new Error(`oldText matched more than once in ${args.path}; provide more context`);
  }
  const startLine = raw.slice(0, idx).split(/\r?\n/).length;
  const updated = raw.slice(0, idx) + args.newText + raw.slice(idx + args.oldText.length);
  fs.writeFileSync(args.path, updated, "utf8");
  const diff = formatOppiEditDiff(args.oldText, args.newText, startLine);
  const multiNote =
    secondIdx !== -1
      ? " (note: oldText also appears later in file; replaced first occurrence)"
      : "";
  return {
    path: args.path,
    replaced: true,
    diff,
    summary: `Edited ${args.path} (1 replacement)${multiNote}. Changed lines (- old, + new):\n${diff}`,
  };
}

function defaultHostReadImage(args: { path: string }) {
  const buf = fs.readFileSync(args.path);
  const ext = path.extname(args.path).toLowerCase().replace(/^\./, "") || "png";
  const mime = ext === "jpg" ? "image/jpeg" : `image/${ext}`;
  return {
    path: args.path,
    mime,
    bytes: buf.length,
    base64: buf.toString("base64"),
    summary: `Image ${args.path} [${mime}, ${buf.length} bytes]`,
  };
}

function emitToolEvent(
  ctx: PiToolContext,
  phase: "start" | "end" | "error",
  toolCallId: string,
  toolName: PiToolName,
  extra?: { args?: Record<string, unknown>; result?: unknown; isError?: boolean }
): void {
  ctx.emit?.(
    createHarnessEvent({
      type: "tool",
      runId: ctx.runId,
      threadId: ctx.threadId,
      phase,
      toolCallId,
      toolName,
      ...extra,
    })
  );
}

function emitApprovalEvent(
  ctx: PiToolContext,
  approvalId: string,
  status: "requested" | "approved" | "denied",
  summary?: string
): void {
  ctx.emit?.(
    createHarnessEvent({
      type: "approval",
      runId: ctx.runId,
      threadId: ctx.threadId,
      approvalId,
      status,
      ...(summary ? { summary } : {}),
    })
  );
}

function createHarnessSessionRef(threadId: string, inMemory: boolean): string {
  if (inMemory) {
    return `in-memory://pi/${threadId}`;
  }
  return `pi://session/${threadId}`;
}

export function resolvePiSessionRef(threadId: string, inMemory?: boolean): string {
  return createHarnessSessionRef(threadId, Boolean(inMemory));
}

function wrapTool(
  name: PiToolName,
  description: string,
  parameters: Record<string, unknown>,
  handler: (args: Record<string, unknown>, ctx: PiToolContext) => Promise<PiToolResult>
): PiToolDefinition {
  return {
    name,
    description,
    parameters,
    async execute(args, ctx) {
      const toolCallId = `tc_${crypto.randomUUID()}`;
      emitToolEvent(ctx, "start", toolCallId, name, { args });
      try {
        const res = await handler(args, ctx);
        emitToolEvent(ctx, res.ok ? "end" : "error", toolCallId, name, {
          result: res,
          isError: !res.ok,
        });
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        const fail: PiToolResult = { ok: false, error: message };
        emitToolEvent(ctx, "error", toolCallId, name, { result: fail, isError: true });
        return fail;
      }
    },
  };
}

async function guardBrowserTool(
  toolName: "browser_navigate" | "browser_snapshot" | "browser_screenshot" | "browser_act",
  args: Record<string, unknown>,
  ctx: PiToolContext
): Promise<PiToolResult | null> {
  const classification = classifyBrowserAction(toolName, args, ctx.browserContext);
  if (classification.hardBlocked) {
    return {
      ok: false,
      blocked: true,
      code: classification.code ?? "BROWSER_ACTION_BLOCKED",
      category: classification.category,
      reason: classification.reason ?? "Blocked by browser security policy.",
      error: classification.reason ?? "Blocked by browser security policy.",
    };
  }
  if (classification.requiresApproval) {
    const approvalId = `apr_${crypto.randomUUID()}`;
    const summary =
      classification.reason ?? `Approval required for ${toolName} (${classification.category}).`;
    emitApprovalEvent(ctx, approvalId, "requested", summary);
    if (ctx.requestApproval) {
      const approved = await ctx.requestApproval({
        approvalId,
        toolName,
        classification,
        summary,
      });
      emitApprovalEvent(ctx, approvalId, approved ? "approved" : "denied", summary);
      if (!approved) {
        return {
          ok: false,
          blocked: true,
          approvalId,
          category: classification.category,
          reason: "Owner denied approval.",
          error: "Owner denied approval.",
        };
      }
      return null;
    }
    return {
      ok: false,
      pendingApproval: true,
      approvalId,
      approvalSeverity: "amber",
      category: classification.category,
      reason: summary,
    };
  }
  return null;
}

export function createPiTools(options: PiToolRegistryOptions = {}): PiToolDefinition[] {
  const ex = options.executors ?? {};
  const defaultInMemory = Boolean(options.inMemory);

  const searchWeb = wrapTool(
    "search_web",
    "Search the public internet via browser-mcp for live facts, current weather, news, documentation, or package versions.",
    { query: "string", limit: "number?" },
    async (rawArgs) => {
      const args = applyOppiAliases(rawArgs, {
        q: "query",
        search_query: "query",
        keywords: "query",
        term: "query",
      });
      const query = String(args.query ?? "").trim();
      if (!query) {
        return {
          ok: false,
          code: "INVALID_ARGS",
          error: "search_web requires a non-empty string 'query'.",
        };
      }
      if (!ex.searchWeb) {
        return {
          ok: false,
          code: "SEARCH_WEB_NOT_WIRED",
          error: "search_web executor is not configured in this environment.",
        };
      }
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(10, Math.floor(args.limit)))
          : undefined;
      const data = await ex.searchWeb({ query, ...(limit !== undefined ? { limit } : {}) });
      return { ok: true, data };
    }
  );

  const fetchWebpageMarkdown = wrapTool(
    "fetch_webpage_markdown",
    "Fetch a public http:// or https:// web page via browser-mcp and return clean Markdown.",
    { url: "string" },
    async (rawArgs) => {
      const args = applyOppiAliases(rawArgs, {
        link: "url",
        href: "url",
        site: "url",
      });
      let url = String(args.url ?? "")
        .trim()
        .replace(/\s+/g, "");
      if (!url) {
        return {
          ok: false,
          code: "INVALID_ARGS",
          error: "fetch_webpage_markdown requires a non-empty string 'url'.",
        };
      }
      if (!/^https?:\/\//i.test(url)) {
        url = `https://${url}`;
      }
      if (!ex.fetchWebpageMarkdown) {
        return {
          ok: false,
          code: "FETCH_WEBPAGE_NOT_WIRED",
          error: "fetch_webpage_markdown executor is not configured in this environment.",
        };
      }
      const data = await ex.fetchWebpageMarkdown({ url });
      return { ok: true, data };
    }
  );

  const hostRead = wrapTool(
    "host_read",
    "Read a file from the host workspace with optional line range.",
    { path: "string", startLine: "number?", endLine: "number?" },
    async (rawArgs) => {
      const args = applyOppiAliases(rawArgs, {
        ...OPPI_PATH_ALIASES,
        start_line: "startLine",
        offset: "startLine",
        end_line: "endLine",
      });
      const filePath = String(args.path ?? "");
      const startLine = typeof args.startLine === "number" ? args.startLine : undefined;
      const endLine = typeof args.endLine === "number" ? args.endLine : undefined;
      const data = ex.hostRead
        ? await ex.hostRead({ path: filePath, startLine, endLine })
        : defaultHostRead({ path: filePath, startLine, endLine });
      return { ok: true, data };
    }
  );

  const hostWrite = wrapTool(
    "host_write",
    "Write a file to the host workspace. Returns lines and bytes written.",
    { path: "string", content: "string" },
    async (rawArgs) => {
      const args = applyOppiAliases(rawArgs, {
        ...OPPI_PATH_ALIASES,
        contents: "content",
        text: "content",
        data: "content",
      });
      const filePath = String(args.path ?? "");
      const content = String(args.content ?? "");
      const data = ex.hostWrite
        ? await ex.hostWrite({ path: filePath, content })
        : defaultHostWrite({ path: filePath, content });
      return { ok: true, data };
    }
  );

  const hostEdit = wrapTool(
    "host_edit",
    "Replace an exact string inside a host file and return the changed lines (- old, + new).",
    { path: "string", oldText: "string", newText: "string" },
    async (rawArgs) => {
      const args = applyOppiAliases(rawArgs, {
        ...OPPI_PATH_ALIASES,
        old_string: "oldText",
        new_string: "newText",
        old_str: "oldText",
        new_str: "newText",
        old: "oldText",
        new: "newText",
      });
      const filePath = String(args.path ?? "");
      const oldText = String(args.oldText ?? "");
      const newText = String(args.newText ?? "");
      const requireUnique = args.requireUnique === true;
      const data = ex.hostEdit
        ? await ex.hostEdit({ path: filePath, oldText, newText })
        : defaultHostEdit({ path: filePath, oldText, newText, requireUnique });
      return { ok: true, data };
    }
  );

  const hostShell = wrapTool(
    "host_shell",
    "Run a shell command in the host workspace.",
    { command: "string", cwd: "string?", timeoutMs: "number?" },
    async (rawArgs, ctx) => {
      const args = applyOppiAliases(rawArgs, {
        cmd: "command",
        script: "command",
      });
      if (!ex.hostShell) {
        return {
          ok: false,
          code: "HOST_SHELL_NOT_WIRED",
          error: "host_shell executor is not configured in this environment.",
        };
      }
      const data = await ex.hostShell({
        command: String(args.command ?? ""),
        cwd: typeof args.cwd === "string" ? args.cwd : ctx.worktreePath,
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
      });
      return { ok: true, data };
    }
  );

  const hostReadImage = wrapTool(
    "host_read_image",
    "Read an image file from the host workspace as base64 metadata.",
    { path: "string" },
    async (args) => {
      const filePath = String(args.path ?? "");
      const data = ex.hostReadImage
        ? await ex.hostReadImage({ path: filePath })
        : defaultHostReadImage({ path: filePath });
      return { ok: true, data };
    }
  );

  const gitStatus = wrapTool(
    "git_status",
    "Inspect git working tree status.",
    { cwd: "string?" },
    async (args, ctx) => {
      if (!ex.gitStatus) {
        return { ok: false, code: "GIT_STATUS_NOT_WIRED", error: "git_status executor not wired." };
      }
      const data = await ex.gitStatus({
        cwd: typeof args.cwd === "string" ? args.cwd : ctx.worktreePath,
      });
      return { ok: true, data };
    }
  );

  const gitDiff = wrapTool(
    "git_diff",
    "Inspect git diff for staged or unstaged changes.",
    { cwd: "string?", staged: "boolean?", path: "string?" },
    async (args, ctx) => {
      if (!ex.gitDiff) {
        return { ok: false, code: "GIT_DIFF_NOT_WIRED", error: "git_diff executor not wired." };
      }
      const data = await ex.gitDiff({
        cwd: typeof args.cwd === "string" ? args.cwd : ctx.worktreePath,
        staged: Boolean(args.staged),
        path: typeof args.path === "string" ? args.path : undefined,
      });
      return { ok: true, data };
    }
  );

  const gitCommit = wrapTool(
    "git_commit",
    "Stage and commit changes in the current worktree.",
    { cwd: "string?", message: "string", files: "string[]?" },
    async (args, ctx) => {
      if (!ex.gitCommit) {
        return { ok: false, code: "GIT_COMMIT_NOT_WIRED", error: "git_commit executor not wired." };
      }
      const data = await ex.gitCommit({
        cwd: typeof args.cwd === "string" ? args.cwd : ctx.worktreePath,
        message: String(args.message ?? ""),
        files: Array.isArray(args.files) ? args.files.map(String) : undefined,
      });
      return { ok: true, data };
    }
  );

  const gitPushPr = wrapTool(
    "git_push_pr",
    "Push the current branch and open a pull request.",
    { cwd: "string?", base: "string?", title: "string", body: "string?" },
    async (args, ctx) => {
      if (!ex.gitPushPr) {
        return {
          ok: false,
          code: "GIT_PUSH_PR_NOT_WIRED",
          error: "git_push_pr executor not wired.",
        };
      }
      const data = await ex.gitPushPr({
        cwd: typeof args.cwd === "string" ? args.cwd : ctx.worktreePath,
        base: typeof args.base === "string" ? args.base : "develop",
        title: String(args.title ?? ""),
        body: typeof args.body === "string" ? args.body : undefined,
      });
      return { ok: true, data };
    }
  );

  const browserNavigate = wrapTool(
    "browser_navigate",
    "Navigate the managed browser to a URL with SSRF and domain allowlist guards.",
    { url: "string" },
    async (args, ctx) => {
      const blockedOrPaused = await guardBrowserTool("browser_navigate", args, ctx);
      if (blockedOrPaused) {
        return blockedOrPaused;
      }
      if (!ex.browserNavigate) {
        return {
          ok: false,
          code: "BROWSER_NAVIGATE_NOT_WIRED",
          error: "browser_navigate executor not wired.",
        };
      }
      const data = await ex.browserNavigate({ url: String(args.url ?? "") });
      return {
        ok: true,
        data: {
          ...(data && typeof data === "object" ? (data as Record<string, unknown>) : { data }),
          inMemory: Boolean(ctx.inMemory ?? defaultInMemory),
        },
      };
    }
  );

  const browserSnapshot = wrapTool(
    "browser_snapshot",
    "Capture a structured accessibility snapshot of the current browser page.",
    {},
    async (args, ctx) => {
      const blockedOrPaused = await guardBrowserTool("browser_snapshot", args, ctx);
      if (blockedOrPaused) {
        return blockedOrPaused;
      }
      if (!ex.browserSnapshot) {
        return {
          ok: false,
          code: "BROWSER_SNAPSHOT_NOT_WIRED",
          error: "browser_snapshot executor not wired.",
        };
      }
      const data = await ex.browserSnapshot(args);
      return { ok: true, data };
    }
  );

  const browserScreenshot = wrapTool(
    "browser_screenshot",
    "Capture a screenshot of the current browser page.",
    {},
    async (args, ctx) => {
      const blockedOrPaused = await guardBrowserTool("browser_screenshot", args, ctx);
      if (blockedOrPaused) {
        return blockedOrPaused;
      }
      if (!ex.browserScreenshot) {
        return {
          ok: false,
          code: "BROWSER_SCREENSHOT_NOT_WIRED",
          error: "browser_screenshot executor not wired.",
        };
      }
      const data = await ex.browserScreenshot(args);
      return { ok: true, data };
    }
  );

  const browserAct = wrapTool(
    "browser_act",
    "Perform an interactive browser action with credential hard-block and mutating approval pauses.",
    { action: "string", ref: "string?", text: "string?", key: "string?", filePath: "string?" },
    async (args, ctx) => {
      const blockedOrPaused = await guardBrowserTool("browser_act", args, ctx);
      if (blockedOrPaused) {
        return blockedOrPaused;
      }
      if (!ex.browserAct) {
        return {
          ok: false,
          code: "BROWSER_ACT_NOT_WIRED",
          error: "browser_act executor not wired.",
        };
      }
      const data = await ex.browserAct(args);
      return { ok: true, data };
    }
  );

  return [
    searchWeb,
    fetchWebpageMarkdown,
    hostRead,
    hostWrite,
    hostEdit,
    hostShell,
    hostReadImage,
    gitStatus,
    gitDiff,
    gitCommit,
    gitPushPr,
    browserNavigate,
    browserSnapshot,
    browserScreenshot,
    browserAct,
  ];
}
