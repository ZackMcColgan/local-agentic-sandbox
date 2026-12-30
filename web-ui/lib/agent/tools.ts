import fs from "node:fs";
import path from "node:path";
import { execFileSync, execSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  checkBrowserProfilePathDenylist,
  isDestructiveHostAction,
} from "../../../host-bridge/classifier";
import { connectMcpClient, getBrowserMcpUrl } from "../chat/mcpClients";
import { BROWSER_TOOLS_DEFINITIONS, executeHostTool, HOST_TOOLS_DEFINITIONS } from "../hostMode";
import { getHostSettings } from "../hostSettings";
import { isStrictlyInsideRoot } from "../securityHardening";
import type { AgentMessageContentPart, AgentToolCall, AgentToolSchema } from "./modelClient";

export const POST_KILL_GRACE_MS = 3_000;

/**
 * Strips NUL bytes and replaces unpaired UTF-16 surrogates with U+FFFD so tool
 * output is always safe for UTF-8 logs, transcripts, and Strata JSON payloads.
 */
export function sanitizeUtf8Text(input: string): string {
  if (!input) return "";
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i++;
      } else {
        out += "\uFFFD";
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
      continue;
    }
    out += input[i];
  }
  return out;
}

function killSpawnedProcessTree(proc: ChildProcess): void {
  const pid = proc.pid;
  if (pid) {
    if (process.platform === "win32") {
      try {
        execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore", timeout: 2000 });
      } catch {}
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {}
}

function formatTimeoutHeader(timeoutSec: number): string {
  return `TIMEOUT after ${timeoutSec}s (command terminated; partial output below).`;
}

export const READ_FILE_CAP_CHARS = 6_000;
export const READ_FILE_HEAD_CHARS = 4_500;
export const READ_FILE_TAIL_CHARS = 1_500;

export const SEARCH_FILES_CAP_CHARS = 3_000;
export const SEARCH_FILES_MAX_LINES = 50;

export const RUN_COMMAND_CAP_CHARS = 4_000;
export const RUN_COMMAND_HEAD_CHARS = 1_500;
export const RUN_COMMAND_TAIL_CHARS = 2_500;
export const RUN_COMMAND_TIMEOUT_MS = 120_000;
export const HOST_RUN_COMMAND_CAP_CHARS = 8_000;
export const HOST_RUN_COMMAND_HEAD_CHARS = 2_000;
export const HOST_RUN_COMMAND_TAIL_CHARS = 6_000;
export const HOST_RUN_COMMAND_TIMEOUT_MS = 240_000;
export const MAX_HOST_LINE_CHARS = 2_000;
export const RUN_COMMAND_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export interface AgentToolExecutionResult {
  ok: boolean;
  blocked: boolean;
  output: string;
  contentParts?: AgentMessageContentPart[];
  inspectedImagePath?: string;
}

export type HostToolExecutor = (
  tool: string,
  args: Record<string, unknown>
) => Promise<Record<string, unknown>>;

export type WebResearchToolExecutor = (
  tool: string,
  args: Record<string, unknown>
) => Promise<unknown>;

export const WEB_RESEARCH_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "search_web",
  "fetch_webpage_markdown",
]);

export const WEB_RESEARCH_AGENT_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    type: "function",
    function: {
      name: "search_web",
      description:
        "Search the public internet via browser-mcp (DuckDuckGo Lite) for live facts, current events, technical documentation, or library APIs. Returns untrusted web content wrapped in <untrusted_web_content>.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Search keywords or technical question (e.g. 'latest PyTorch release notes').",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 10,
            description: "Maximum number of search results to return (default 5).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_webpage_markdown",
      description:
        "Fetch a public http:// or https:// web page via browser-mcp and convert HTML into clean Markdown. Returns untrusted web content wrapped in <untrusted_web_content>.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "Public http:// or https:// URL to fetch.",
          },
        },
        required: ["url"],
        additionalProperties: false,
      },
    },
  },
];

export function isWebResearchAgentToolName(name: string): boolean {
  return WEB_RESEARCH_AGENT_TOOL_NAMES.has(name);
}

export function wrapUntrustedWebContent(
  text: string,
  meta: {
    source: string;
    tool: string;
    url?: string;
    domain?: string;
    query?: string;
  }
): string {
  const escapeTag = (value: string): string =>
    value.replace(/<\s*\/\s*untrusted_web_content\s*>/gi, "&lt;/untrusted_web_content&gt;");
  const escapeAttr = (value: string): string =>
    escapeTag(value)
      .replace(/[\r\n\t]+/g, " ")
      .replace(/"/g, "&quot;")
      .trim();

  const attrs: string[] = [
    `source="${escapeAttr(meta.source)}"`,
    `tool="${escapeAttr(meta.tool)}"`,
  ];
  if (meta.domain) attrs.push(`domain="${escapeAttr(meta.domain)}"`);
  if (meta.url) attrs.push(`url="${escapeAttr(meta.url)}"`);
  if (meta.query) attrs.push(`query="${escapeAttr(meta.query)}"`);
  const safeBody = escapeTag(sanitizeUtf8Text(text));
  return `<untrusted_web_content ${attrs.join(" ")}>\n${safeBody}\n</untrusted_web_content>`;
}

export const BROWSER_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_screenshot",
  "browser_tabs",
  "browser_session",
]);

export const HOST_AGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "host_run_powershell",
  "host_read_file",
  "host_read_image",
  "host_write_file",
  "host_replace_string",
  "host_list_dir",
  "host_delete_path",
  "browser_navigate",
  "browser_snapshot",
  "browser_screenshot",
  "browser_tabs",
  "browser_session",
]);

export const MINIMAL_HOST_AGENT_TOOL_NAMES: readonly string[] = [
  "host_run_powershell",
  "host_read_file",
  "host_read_image",
  "host_write_file",
  "host_replace_string",
  "browser_navigate",
  "browser_snapshot",
  "browser_screenshot",
  "browser_tabs",
  "browser_session",
];

let cachedHostAgentToolSchemas: AgentToolSchema[] | null = null;
let cachedMinimalHostAgentToolSchemas: AgentToolSchema[] | null = null;

export function getHostAgentToolSchemas(): AgentToolSchema[] {
  if (!cachedHostAgentToolSchemas) {
    cachedHostAgentToolSchemas = [...HOST_TOOLS_DEFINITIONS, ...BROWSER_TOOLS_DEFINITIONS].map(
      (def) => ({
        type: "function",
        function: {
          name: def.function.name,
          description: def.function.description,
          parameters: def.function.parameters as Record<string, unknown>,
        },
      })
    );
  }
  return cachedHostAgentToolSchemas;
}

export function getMinimalHostAgentToolSchemas(): AgentToolSchema[] {
  if (!cachedMinimalHostAgentToolSchemas) {
    const allowed = new Set(MINIMAL_HOST_AGENT_TOOL_NAMES);
    cachedMinimalHostAgentToolSchemas = getHostAgentToolSchemas().filter((schema) =>
      allowed.has(schema.function.name)
    );
  }
  return cachedMinimalHostAgentToolSchemas;
}

export function isHostAgentToolName(name: string): boolean {
  return HOST_AGENT_TOOL_NAMES.has(name);
}

export function getAgentToolSchemas(options?: { hostToolsEnabled?: boolean }): AgentToolSchema[] {
  const finishSchema = AGENT_TOOL_SCHEMAS.find((schema) => schema.function.name === "finish");
  if (options?.hostToolsEnabled === true) {
    return finishSchema
      ? [...getMinimalHostAgentToolSchemas(), ...WEB_RESEARCH_AGENT_TOOL_SCHEMAS, finishSchema]
      : [...getMinimalHostAgentToolSchemas(), ...WEB_RESEARCH_AGENT_TOOL_SCHEMAS];
  }
  const nonFinish = AGENT_TOOL_SCHEMAS.filter((schema) => schema.function.name !== "finish");
  return finishSchema
    ? [...nonFinish, ...WEB_RESEARCH_AGENT_TOOL_SCHEMAS, finishSchema]
    : [...nonFinish, ...WEB_RESEARCH_AGENT_TOOL_SCHEMAS];
}

export const AGENT_TOOL_SCHEMAS: AgentToolSchema[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "Read a UTF-8 file inside the worktree with 1-indexed line numbers. Supports optional inclusive start_line/end_line range.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repo-root-relative path to the file." },
          start_line: { type: "integer", description: "Optional 1-indexed inclusive start line." },
          end_line: { type: "integer", description: "Optional 1-indexed inclusive end line." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Exact-match replacement in an existing file inside the worktree. old_string must match exactly once.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repo-root-relative path to the file." },
          old_string: {
            type: "string",
            description: "Exact text to replace (must occur exactly once in the file).",
          },
          new_string: { type: "string", description: "Replacement text." },
        },
        required: ["path", "old_string", "new_string"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description:
        "Create or overwrite a UTF-8 file inside the worktree (creating parent directories as needed). Pass raw file content without markdown fences or JSON wrappers.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repo-root-relative path to the file." },
          content: { type: "string", description: "Raw UTF-8 file content." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description:
        "Search tracked files in the worktree with fixed-string git grep, optionally scoped to a relative path.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Fixed-string search query." },
          path: { type: "string", description: "Optional repo-root-relative directory or file." },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Run a shell command in the worktree root (e.g. git, npx tsc --noEmit, npx tsx --test, npx prettier). Destructive commands are blocked by safety policy.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run in the worktree root." },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "finish",
      description:
        "Signal that all task changes are complete and verified. Triggers external verification before ending the run.",
      parameters: {
        type: "object",
        properties: {
          summary: {
            type: "string",
            description: "Concise summary of what changed (or why no changes were needed).",
          },
          no_changes_needed: {
            type: "boolean",
            description: "Set true only when no file changes were required for the task.",
          },
        },
        required: ["summary"],
        additionalProperties: false,
      },
    },
  },
];

/**
 * Resolves a user-supplied path strictly inside worktreeRoot.
 * Rejects NUL bytes, `..` escapes, absolute paths outside the worktree, and
 * symlinks whose canonical target escapes the worktree.
 */
export function resolveInsideRoot(worktreeRoot: string, userPath: string): string {
  if (typeof userPath !== "string" || userPath.trim().length === 0) {
    throw new Error("path must be a non-empty string");
  }
  if (userPath.includes("\0")) {
    throw new Error("path contains NUL byte");
  }

  const rootResolved = path.resolve(worktreeRoot);
  const isAbsOrDrive = path.isAbsolute(userPath) || /^[a-zA-Z]:/.test(userPath);
  const candidate = isAbsOrDrive ? path.resolve(userPath) : path.resolve(rootResolved, userPath);

  if (!isStrictlyInsideRoot(rootResolved, candidate)) {
    throw new Error(`Path escapes worktree root: ${userPath}`);
  }

  // Symlink confinement: verify canonical root vs nearest existing ancestor.
  if (fs.existsSync(rootResolved)) {
    const canonicalRoot = fs.realpathSync(rootResolved);
    let probe = candidate;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (fs.existsSync(probe)) {
      const canonicalProbe = fs.realpathSync(probe);
      if (!isStrictlyInsideRoot(canonicalRoot, canonicalProbe)) {
        throw new Error(`Path resolves via symlink outside worktree root: ${userPath}`);
      }
    }
  }

  return candidate;
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  const trimmedTrailingNewline = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (trimmedTrailingNewline.length === 0) return 1;
  return trimmedTrailingNewline.split(/\r?\n/).length;
}

function checkWriteContentGuard(content: string): string | null {
  const trimmed = content.trim();
  if (/^```[^\r\n]*\r?\n[\s\S]*\r?\n```$/.test(trimmed)) {
    return "content is wrapped in markdown code fences";
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        Object.prototype.hasOwnProperty.call(parsed, "patches")
      ) {
        return 'content is a raw {"patches": ...} JSON envelope';
      }
    } catch {
      // Not valid JSON; allow normal text
    }
  }
  return null;
}

function invalidToolCall(error: string): AgentToolExecutionResult {
  return {
    ok: false,
    blocked: false,
    output: `ERROR: invalid tool call (${error}). Retry with valid arguments.`,
  };
}

function execReadFile(
  worktreeRoot: string,
  args: Record<string, unknown>
): AgentToolExecutionResult {
  const filePath = args.path;
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return invalidToolCall('read_file requires non-empty string "path"');
  }

  let startLine: number | undefined;
  let endLine: number | undefined;
  if (args.start_line !== undefined) {
    if (
      typeof args.start_line !== "number" ||
      !Number.isInteger(args.start_line) ||
      args.start_line < 1
    ) {
      return invalidToolCall('read_file "start_line" must be a positive integer');
    }
    startLine = args.start_line;
  }
  if (args.end_line !== undefined) {
    if (
      typeof args.end_line !== "number" ||
      !Number.isInteger(args.end_line) ||
      args.end_line < 1
    ) {
      return invalidToolCall('read_file "end_line" must be a positive integer');
    }
    endLine = args.end_line;
  }
  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    return invalidToolCall('read_file "start_line" cannot exceed "end_line"');
  }

  let resolved: string;
  try {
    resolved = resolveInsideRoot(worktreeRoot, filePath);
  } catch (err: unknown) {
    return {
      ok: false,
      blocked: false,
      output: `ERROR: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!fs.existsSync(resolved)) {
    return { ok: false, blocked: false, output: `ERROR: File not found: ${filePath}` };
  }
  if (fs.statSync(resolved).isDirectory()) {
    return { ok: false, blocked: false, output: `ERROR: Path is a directory: ${filePath}` };
  }

  const raw = fs.readFileSync(resolved, "utf8");
  const lines = raw.length === 0 ? [] : raw.replace(/\r?\n$/, "").split(/\r?\n/);
  const totalLines = lines.length;
  const from = Math.max(1, startLine ?? 1);
  if (startLine !== undefined && from > totalLines) {
    return {
      ok: true,
      blocked: false,
      output: `Note: start_line ${from} is beyond the end of ${filePath} (file has ${totalLines} ${totalLines === 1 ? "line" : "lines"}).`,
    };
  }
  const to = Math.min(totalLines, endLine ?? totalLines);
  const numbered =
    from > to
      ? ""
      : lines
          .slice(from - 1, to)
          .map((line, i) => `${from + i}: ${line}`)
          .join("\n");

  if (numbered.length <= READ_FILE_CAP_CHARS) {
    return { ok: true, blocked: false, output: numbered };
  }

  const omitted = numbered.length - READ_FILE_CAP_CHARS;
  const head = numbered.slice(0, READ_FILE_HEAD_CHARS);
  const tail = numbered.slice(-READ_FILE_TAIL_CHARS);
  return {
    ok: true,
    blocked: false,
    output: `${head}\n... [truncated ${omitted} chars; call read_file with start_line/end_line] ...\n${tail}`,
  };
}

function execEditFile(
  worktreeRoot: string,
  args: Record<string, unknown>
): AgentToolExecutionResult {
  const filePath = args.path;
  const oldString = args.old_string;
  const newString = args.new_string;

  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return invalidToolCall('edit_file requires non-empty string "path"');
  }
  if (typeof oldString !== "string" || oldString.length === 0) {
    return invalidToolCall('edit_file requires non-empty string "old_string"');
  }
  if (typeof newString !== "string") {
    return invalidToolCall('edit_file requires string "new_string"');
  }

  let resolved: string;
  try {
    resolved = resolveInsideRoot(worktreeRoot, filePath);
  } catch (err: unknown) {
    return {
      ok: false,
      blocked: false,
      output: `ERROR: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!fs.existsSync(resolved)) {
    return { ok: false, blocked: false, output: `ERROR: File not found: ${filePath}` };
  }

  const original = fs.readFileSync(resolved, "utf8");
  const matchCount = original.split(oldString).length - 1;
  if (matchCount === 0) {
    return {
      ok: false,
      blocked: false,
      output: `ERROR: old_string not found in ${filePath}`,
    };
  }
  if (matchCount > 1) {
    return {
      ok: false,
      blocked: false,
      output: `ERROR: old_string matched ${matchCount} times in ${filePath}; include more surrounding lines to make it unique`,
    };
  }

  const matchIndex = original.indexOf(oldString);
  const updated =
    original.slice(0, matchIndex) + newString + original.slice(matchIndex + oldString.length);
  fs.writeFileSync(resolved, updated, "utf8");

  return {
    ok: true,
    blocked: false,
    output: `ok: edited ${filePath} (${countLines(original)} -> ${countLines(updated)} lines)`,
  };
}

function execWriteFile(
  worktreeRoot: string,
  args: Record<string, unknown>
): AgentToolExecutionResult {
  const filePath = args.path;
  const content = args.content;

  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return invalidToolCall('write_file requires non-empty string "path"');
  }
  if (typeof content !== "string") {
    return invalidToolCall('write_file requires string "content"');
  }

  let resolved: string;
  try {
    resolved = resolveInsideRoot(worktreeRoot, filePath);
  } catch (err: unknown) {
    return {
      ok: false,
      blocked: false,
      output: `ERROR: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const guardReason = checkWriteContentGuard(content);
  if (guardReason) {
    return {
      ok: false,
      blocked: false,
      output: `ERROR: write rejected — ${guardReason}. Pass raw file content without code fences or JSON patch wrappers.`,
    };
  }

  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, "utf8");

  const bytes = Buffer.byteLength(content, "utf8");
  const lines = countLines(content);
  return {
    ok: true,
    blocked: false,
    output: `ok: wrote ${filePath} (${bytes} bytes, ${lines} lines)`,
  };
}

function execSearchFiles(
  worktreeRoot: string,
  args: Record<string, unknown>
): AgentToolExecutionResult {
  const query = args.query;
  const scopePath = args.path;

  if (typeof query !== "string" || query.length === 0) {
    return invalidToolCall('search_files requires non-empty string "query"');
  }
  if (scopePath !== undefined && (typeof scopePath !== "string" || scopePath.trim().length === 0)) {
    return invalidToolCall('search_files "path" must be a non-empty string when provided');
  }

  let relScope: string | undefined;
  if (scopePath !== undefined) {
    try {
      const resolved = resolveInsideRoot(worktreeRoot, scopePath);
      relScope = path.relative(path.resolve(worktreeRoot), resolved).replace(/\\/g, "/") || ".";
    } catch (err: unknown) {
      return {
        ok: false,
        blocked: false,
        output: `ERROR: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const gitArgs = ["grep", "-n", "--fixed-strings", "--", query, ...(relScope ? [relScope] : [])];
  let stdout = "";
  try {
    stdout = execFileSync("git", gitArgs, {
      cwd: worktreeRoot,
      encoding: "utf8",
      shell: false,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string; message?: string };
    if (e.status === 1) {
      return { ok: true, blocked: false, output: "No matches." };
    }
    const detail = (e.stderr || e.message || "git grep failed").trim();
    return { ok: false, blocked: false, output: `ERROR: search_files failed: ${detail}` };
  }

  const trimmed = stdout.trimEnd();
  if (!trimmed) {
    return { ok: true, blocked: false, output: "No matches." };
  }

  const lines = trimmed.split(/\r?\n/);
  let output = trimmed;
  let lineNote = "";
  if (lines.length > SEARCH_FILES_MAX_LINES) {
    output = lines.slice(0, SEARCH_FILES_MAX_LINES).join("\n");
    lineNote = `\n... [truncated: showing ${SEARCH_FILES_MAX_LINES} of ${lines.length} lines]`;
  }

  if (output.length > SEARCH_FILES_CAP_CHARS) {
    const omitted = output.length - SEARCH_FILES_CAP_CHARS;
    output = `${output.slice(0, SEARCH_FILES_CAP_CHARS)}\n... [truncated ${omitted} chars]`;
  } else if (lineNote) {
    output = `${output}${lineNote}`;
  }

  return { ok: true, blocked: false, output };
}

function execRunCommand(
  worktreeRoot: string,
  args: Record<string, unknown>
): AgentToolExecutionResult {
  const command = args.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    return invalidToolCall('run_command requires non-empty string "command"');
  }

  const safety = isDestructiveHostAction("host_run_powershell", { command });
  if (safety.isDestructive) {
    const rawReason = (safety.reason || "destructive command").replace(/\.+$/, "");
    return {
      ok: false,
      blocked: true,
      output: `BLOCKED by safety policy: ${rawReason}.`,
    };
  }

  const res = spawnSync(command, {
    cwd: worktreeRoot,
    encoding: "utf8",
    shell: true,
    timeout: RUN_COMMAND_TIMEOUT_MS,
    maxBuffer: RUN_COMMAND_MAX_BUFFER_BYTES,
  });

  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const timeoutSec = Math.max(1, Math.round(RUN_COMMAND_TIMEOUT_MS / 1000));
  const exitCode = res.status ?? (res.error ? (timedOut ? -1 : 1) : 0);
  let combined = sanitizeUtf8Text(`${res.stdout || ""}${res.stderr || ""}`.trimEnd());

  if (exitCode !== 0 && combined.trim().length === 0) {
    const errMsg = res.error?.message || `command exited with status ${exitCode}`;
    combined = `spawn error: ${errMsg}`;
  } else if (res.error && !timedOut && !combined.includes(res.error.message)) {
    combined = combined
      ? `${combined}\nspawn error: ${res.error.message}`
      : `spawn error: ${res.error.message}`;
  }

  let formatted = timedOut
    ? `${formatTimeoutHeader(timeoutSec)}\nexit=${exitCode}\n${combined}`
    : `exit=${exitCode}\n${combined}`;
  if (formatted.length > RUN_COMMAND_CAP_CHARS) {
    const omitted = formatted.length - RUN_COMMAND_CAP_CHARS;
    const head = formatted.slice(0, RUN_COMMAND_HEAD_CHARS);
    const tail = formatted.slice(-RUN_COMMAND_TAIL_CHARS);
    formatted = `${head}\n... [truncated ${omitted} chars] ...\n${tail}`;
  }

  return {
    ok: exitCode === 0 && !res.error,
    blocked: false,
    output: formatted,
  };
}

async function execRunCommandAsync(
  worktreeRoot: string,
  args: Record<string, unknown>,
  options?: {
    timeoutMs?: number;
    onHeartbeat?: (elapsedMs: number) => void;
    heartbeatIntervalMs?: number;
  }
): Promise<AgentToolExecutionResult> {
  const command = args.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    return invalidToolCall('run_command requires non-empty string "command"');
  }

  const safety = isDestructiveHostAction("host_run_powershell", { command });
  if (safety.isDestructive) {
    const rawReason = (safety.reason || "destructive command").replace(/\.+$/, "");
    return {
      ok: false,
      blocked: true,
      output: `BLOCKED by safety policy: ${rawReason}.`,
    };
  }

  const timeoutMs =
    options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : RUN_COMMAND_TIMEOUT_MS;
  const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));

  return new Promise((resolve) => {
    const startedAt = Date.now();
    const proc = spawn(command, {
      cwd: worktreeRoot,
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdoutDecoder = new TextDecoder("utf-8", { fatal: false });
    const stderrDecoder = new TextDecoder("utf-8", { fatal: false });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let graceTimer: NodeJS.Timeout | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    if (options?.onHeartbeat) {
      const intervalMs = Math.max(10, options.heartbeatIntervalMs ?? 30_000);
      heartbeatTimer = setInterval(() => {
        try {
          options.onHeartbeat?.(Date.now() - startedAt);
        } catch {}
      }, intervalMs);
      if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();
    }

    const settle = (code: number | null, errMessage?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      stdout += sanitizeUtf8Text(stdoutDecoder.decode());
      stderr += sanitizeUtf8Text(stderrDecoder.decode());
      try {
        proc.stdout?.destroy();
      } catch {}
      try {
        proc.stderr?.destroy();
      } catch {}

      const exitCode = code ?? (timedOut || errMessage ? -1 : 0);
      let combined = sanitizeUtf8Text(`${stdout}${stderr}`.trimEnd());
      if (!timedOut && exitCode !== 0 && combined.trim().length === 0) {
        combined = `spawn error: ${errMessage || `command exited with status ${exitCode}`}`;
      } else if (!timedOut && errMessage && !combined.includes(errMessage)) {
        combined = combined
          ? `${combined}\nspawn error: ${errMessage}`
          : `spawn error: ${errMessage}`;
      }

      const rawOutput = timedOut
        ? `${formatTimeoutHeader(timeoutSec)}\nexit=${exitCode}\n${combined}`
        : `exit=${exitCode}\n${combined}`;
      const formatted = capHostOutput(
        rawOutput,
        RUN_COMMAND_CAP_CHARS,
        RUN_COMMAND_HEAD_CHARS,
        RUN_COMMAND_TAIL_CHARS
      );

      resolve({
        ok: exitCode === 0 && !timedOut && !errMessage,
        blocked: false,
        output: formatted,
      });
    };

    const armGrace = (exitCode: number | null) => {
      if (settled || graceTimer) return;
      graceTimer = setTimeout(() => {
        killSpawnedProcessTree(proc);
        settle(exitCode);
      }, POST_KILL_GRACE_MS);
      if (typeof graceTimer.unref === "function") graceTimer.unref();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killSpawnedProcessTree(proc);
      armGrace(-1);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    proc.stdout?.on("data", (d: Buffer) => {
      if (settled || stdout.length >= RUN_COMMAND_MAX_BUFFER_BYTES) return;
      stdout += sanitizeUtf8Text(stdoutDecoder.decode(d, { stream: true }));
    });
    proc.stderr?.on("data", (d: Buffer) => {
      if (settled || stderr.length >= RUN_COMMAND_MAX_BUFFER_BYTES) return;
      stderr += sanitizeUtf8Text(stderrDecoder.decode(d, { stream: true }));
    });
    proc.on("exit", (code) => {
      armGrace(code ?? -1);
    });
    proc.on("close", (code) => {
      settle(code);
    });
    proc.on("error", (err) => {
      settle(-1, err.message);
    });
  });
}

/**
 * Async companion to executeAgentTool used by runAgentLoop so run_command
 * supports non-blocking execution, process-tree timeout teardown, and heartbeats.
 */
export async function executeAgentToolAsync(
  worktreeRoot: string,
  call: AgentToolCall,
  options?: {
    timeoutMs?: number;
    onHeartbeat?: (elapsedMs: number) => void;
    heartbeatIntervalMs?: number;
  }
): Promise<AgentToolExecutionResult> {
  if (call.parseError) {
    return invalidToolCall(call.parseError);
  }
  const args = call.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return invalidToolCall("missing arguments object");
  }
  if (call.name === "run_command") {
    return execRunCommandAsync(worktreeRoot, args, options);
  }
  return executeAgentTool(worktreeRoot, call);
}

/**
 * Executes a single normalized tool call inside worktreeRoot.
 * Never throws: malformed calls return an error observation so the model can recover.
 */
export function executeAgentTool(
  worktreeRoot: string,
  call: AgentToolCall
): AgentToolExecutionResult {
  if (call.parseError) {
    return invalidToolCall(call.parseError);
  }
  const args = call.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return invalidToolCall("missing arguments object");
  }

  switch (call.name) {
    case "read_file":
      return execReadFile(worktreeRoot, args);
    case "edit_file":
      return execEditFile(worktreeRoot, args);
    case "write_file":
      return execWriteFile(worktreeRoot, args);
    case "search_files":
      return execSearchFiles(worktreeRoot, args);
    case "run_command":
      return execRunCommand(worktreeRoot, args);
    default:
      return invalidToolCall(`unknown tool "${call.name || "(empty)"}"`);
  }
}

/**
 * Truncates any individual line exceeding maxLineChars with an explicit marker
 * showing the original line length, preventing minified-file greps from
 * flooding model context. Preserves short lines and original line endings.
 */
export function capLongLines(text: string, maxLineChars: number = MAX_HOST_LINE_CHARS): string {
  if (!text || maxLineChars <= 0 || text.length <= maxLineChars) return text;
  const parts = text.split(/(\r?\n)/);
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (line.length > maxLineChars) {
      changed = true;
      const lastCode = line.charCodeAt(maxLineChars - 1);
      const cut = lastCode >= 0xd800 && lastCode <= 0xdbff ? maxLineChars - 1 : maxLineChars;
      parts[i] = `${line.slice(0, cut)} ... [line truncated; original length ${line.length} chars]`;
    }
  }
  return changed ? parts.join("") : text;
}

function capHostOutput(
  text: string,
  capChars: number,
  headChars: number,
  tailChars: number
): string {
  if (text.length <= capChars) return text;
  const omitted = text.length - capChars;
  return `${text.slice(0, headChars)}\n... [truncated ${omitted} chars] ...\n${text.slice(-tailChars)}`;
}

function capHostToolOutput(
  text: string,
  capChars: number,
  headChars: number,
  tailChars: number
): string {
  return capHostOutput(capLongLines(text, MAX_HOST_LINE_CHARS), capChars, headChars, tailChars);
}

function stripPreImageFields(res: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(res)) {
    if (k === "preImageContent" || k === "preImageSha256" || k === "preImageTruncated") {
      continue;
    }
    cleaned[k] = v;
  }
  return cleaned;
}

function formatHostToolResult(
  toolName: string,
  args: Record<string, unknown>,
  res: Record<string, unknown>
): AgentToolExecutionResult {
  const explicitFail = res.ok === false || res.success === false || res.isError === true;
  const hasErrorText = typeof res.error === "string" && res.error.trim().length > 0;
  const ok = !explicitFail && (!hasErrorText || res.ok === true || res.success === true);

  if (toolName === "host_run_powershell") {
    const timedOut = res.timedOut === true;
    const timeoutSec =
      typeof res.timeoutSeconds === "number" && Number.isFinite(res.timeoutSeconds)
        ? Math.max(1, Math.round(res.timeoutSeconds))
        : typeof args.timeoutSeconds === "number" && Number.isFinite(args.timeoutSeconds)
          ? Math.max(1, Math.round(args.timeoutSeconds))
          : 240;
    const exitCode = typeof res.exitCode === "number" ? res.exitCode : ok ? 0 : timedOut ? -1 : 1;
    const rawBody = sanitizeUtf8Text(
      typeof res.output === "string"
        ? res.output
        : `${typeof res.stdout === "string" ? res.stdout : ""}${typeof res.stderr === "string" ? res.stderr : ""}`
    );
    const errText = hasErrorText ? sanitizeUtf8Text(String(res.error)) : "";
    const errSuffix = errText && !rawBody.includes(errText) ? errText : "";
    const combined = [rawBody.trimEnd(), errSuffix].filter(Boolean).join("\n");
    const header = timedOut
      ? `${formatTimeoutHeader(timeoutSec)}\nexit=${exitCode}`
      : `exit=${exitCode}`;
    const formatted = capHostToolOutput(
      combined ? `${header}\n${combined}` : header,
      HOST_RUN_COMMAND_CAP_CHARS,
      HOST_RUN_COMMAND_HEAD_CHARS,
      HOST_RUN_COMMAND_TAIL_CHARS
    );
    return { ok: ok && !timedOut, blocked: false, output: sanitizeUtf8Text(formatted) };
  }

  if (!ok) {
    const detail = sanitizeUtf8Text(
      hasErrorText ? String(res.error).trim() : JSON.stringify(stripPreImageFields(res))
    );
    return {
      ok: false,
      blocked: false,
      output: capHostToolOutput(
        `ERROR: ${detail}`,
        HOST_RUN_COMMAND_CAP_CHARS,
        HOST_RUN_COMMAND_HEAD_CHARS,
        HOST_RUN_COMMAND_TAIL_CHARS
      ),
    };
  }

  if (toolName === "host_write_file") {
    const target =
      typeof res.path === "string"
        ? res.path
        : typeof args.path === "string"
          ? args.path
          : "(unknown)";
    const content = typeof args.content === "string" ? args.content : "";
    return {
      ok: true,
      blocked: false,
      output: `ok: wrote ${target} (${Buffer.byteLength(content, "utf8")} bytes, ${countLines(content)} lines)`,
    };
  }

  if (toolName === "host_replace_string") {
    const target =
      typeof res.path === "string"
        ? res.path
        : typeof args.path === "string"
          ? args.path
          : "(unknown)";
    const count = typeof res.replacements === "number" ? res.replacements : 1;
    return {
      ok: true,
      blocked: false,
      output: `ok: replaced ${count} occurrence(s) in ${target}`,
    };
  }

  if (toolName === "host_read_image" && typeof res.base64 === "string") {
    const target =
      typeof res.path === "string" && res.path.trim()
        ? res.path.trim()
        : typeof args.path === "string" && args.path.trim()
          ? args.path.trim()
          : "(unknown)";
    const mimeType =
      res.mimeType === "image/jpeg" || res.mimeType === "image/png" ? res.mimeType : "image/png";
    const bytes = typeof res.bytes === "number" ? res.bytes : 0;
    const width = typeof res.width === "number" ? res.width : 0;
    const height = typeof res.height === "number" ? res.height : 0;
    const dimLabel = width > 0 && height > 0 ? `${width}x${height}, ` : "";
    const summaryText = sanitizeUtf8Text(
      `Image loaded: ${target} (${dimLabel}${bytes} bytes, ${mimeType}). Inspect pixels carefully against visual criteria.`
    );
    const contentParts: AgentMessageContentPart[] = [
      { type: "text", text: summaryText },
      {
        type: "image_url",
        image_url: { url: `data:${mimeType};base64,${res.base64}` },
      },
    ];
    return {
      ok: true,
      blocked: false,
      output: summaryText,
      contentParts,
      inspectedImagePath:
        typeof res.resolvedPath === "string" && res.resolvedPath.trim()
          ? res.resolvedPath.trim()
          : target,
    };
  }

  if (toolName === "browser_screenshot" && typeof res.base64 === "string") {
    const pageUrl = typeof res.url === "string" && res.url.trim() ? res.url.trim() : "(unknown)";
    const title = typeof res.title === "string" && res.title.trim() ? res.title.trim() : "";
    const mimeType =
      res.mimeType === "image/jpeg" || res.mimeType === "image/png" ? res.mimeType : "image/jpeg";
    const bytes = typeof res.bytes === "number" ? res.bytes : 0;
    const width = typeof res.width === "number" ? res.width : 0;
    const height = typeof res.height === "number" ? res.height : 0;
    const dimLabel = width > 0 && height > 0 ? `${width}x${height}, ` : "";
    const titleLabel = title ? ` "${title}"` : "";
    const summaryText = sanitizeUtf8Text(
      `Browser screenshot captured: ${pageUrl}${titleLabel} (${dimLabel}${bytes} bytes, ${mimeType}).`
    );
    const contentParts: AgentMessageContentPart[] = [
      { type: "text", text: summaryText },
      {
        type: "image_url",
        image_url: { url: `data:${mimeType};base64,${res.base64}` },
      },
    ];
    return {
      ok: true,
      blocked: false,
      output: summaryText,
      contentParts,
      inspectedImagePath: pageUrl,
    };
  }

  if (BROWSER_AGENT_TOOL_NAMES.has(toolName) && typeof res.snapshot === "string") {
    return {
      ok: true,
      blocked: false,
      output: sanitizeUtf8Text(res.snapshot),
    };
  }

  if (toolName === "host_read_file" && typeof res.content === "string") {
    return {
      ok: true,
      blocked: false,
      output: capHostToolOutput(
        sanitizeUtf8Text(res.content),
        READ_FILE_CAP_CHARS,
        READ_FILE_HEAD_CHARS,
        READ_FILE_TAIL_CHARS
      ),
    };
  }

  const serialized = sanitizeUtf8Text(JSON.stringify(stripPreImageFields(res)));
  return {
    ok: true,
    blocked: false,
    output: capHostToolOutput(
      serialized,
      READ_FILE_CAP_CHARS,
      READ_FILE_HEAD_CHARS,
      READ_FILE_TAIL_CHARS
    ),
  };
}

/**
 * Routes a host_* tool call through the host bridge executor.
 * Denied unless hostToolsEnabled is true; destructive actions are blocked by safety policy.
 * Never touches the container filesystem or spawns container shells.
 */
export async function executeAgentHostTool(
  call: AgentToolCall,
  options: {
    hostToolsEnabled: boolean;
    hostToolExecutor?: HostToolExecutor;
    onHeartbeat?: (elapsedMs: number) => void;
    heartbeatIntervalMs?: number;
    ownerKey?: string;
    signal?: AbortSignal;
  }
): Promise<AgentToolExecutionResult> {
  if (!options.hostToolsEnabled) {
    return {
      ok: false,
      blocked: true,
      output: "ERROR: host tools are disabled for this task.",
    };
  }
  if (call.parseError) {
    return invalidToolCall(call.parseError);
  }
  const args = call.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return invalidToolCall("missing arguments object");
  }
  if (call.name === "browser_act" || (call.name === "browser_session" && args.op === "handoff")) {
    return {
      ok: false,
      blocked: true,
      output:
        "BLOCKED by safety policy: interactive browser actions and handoff are disabled in autonomous background tasks (read-only browser lane only).",
    };
  }
  if (BROWSER_AGENT_TOOL_NAMES.has(call.name) && getHostSettings().browserEnabled === false) {
    return {
      ok: false,
      blocked: true,
      output: "BLOCKED: browser lane is disabled in Host Settings.",
    };
  }
  if (!isHostAgentToolName(call.name)) {
    return invalidToolCall(`unknown host tool "${call.name || "(empty)"}"`);
  }

  const profileDenylist = checkBrowserProfilePathDenylist(call.name, args);
  if (profileDenylist.denied) {
    return {
      ok: false,
      blocked: true,
      output: `BLOCKED by safety policy (${profileDenylist.code}): ${profileDenylist.reason}`,
    };
  }

  const safety = isDestructiveHostAction(call.name, args);
  if (safety.isDestructive) {
    const rawReason = (safety.reason || "destructive host action").replace(/\.+$/, "");
    return {
      ok: false,
      blocked: true,
      output: `BLOCKED by safety policy: ${rawReason}.`,
    };
  }

  const executor: HostToolExecutor =
    options.hostToolExecutor ??
    ((tool, toolArgs) =>
      executeHostTool(tool, toolArgs, undefined, undefined, undefined, {
        onHeartbeat: options.onHeartbeat,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        ownerKey: options.ownerKey,
        signal: options.signal,
        ...(BROWSER_AGENT_TOOL_NAMES.has(tool)
          ? { browserPolicy: { profileMode: "ephemeral", headed: false } }
          : {}),
      }));
  try {
    const result = await executor(call.name, args);
    return formatHostToolResult(call.name, args, result ?? {});
  } catch (err: unknown) {
    return {
      ok: false,
      blocked: false,
      output: `ERROR: ${sanitizeUtf8Text(err instanceof Error ? err.message : String(err))}`,
    };
  }
}

function extractMcpTextPayload(raw: unknown): { text: string; isError: boolean } {
  if (typeof raw === "string") {
    return { text: raw, isError: false };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as {
      isError?: boolean;
      error?: unknown;
      content?: Array<{ type?: string; text?: string }>;
    };
    if (Array.isArray(obj.content)) {
      const texts = obj.content
        .filter((part) => part && typeof part.text === "string")
        .map((part) => String(part.text));
      if (texts.length > 0) {
        const joined = texts.join("\n");
        let parsedError = Boolean(obj.isError);
        if (!parsedError) {
          try {
            const parsed = JSON.parse(joined) as { status?: string };
            if (
              parsed?.status === "BLOCKED_SSRF" ||
              parsed?.status === "FETCH_ERROR" ||
              parsed?.status === "SEARCH_ERROR"
            ) {
              parsedError = true;
            }
          } catch {}
        }
        return { text: joined, isError: parsedError };
      }
    }
    const isErr = Boolean(obj.isError) || typeof obj.error === "string";
    return { text: JSON.stringify(raw, null, 2), isError: isErr };
  }
  return { text: String(raw ?? ""), isError: false };
}

/**
 * Executes Layer 1 (`search_web`) and Layer 2 (`fetch_webpage_markdown`) via browser-mcp
 * for background agent tasks, wrapping all returned payloads in <untrusted_web_content>.
 */
export async function executeAgentWebResearchTool(
  call: AgentToolCall,
  options?: {
    webResearchExecutor?: WebResearchToolExecutor;
    browserMcpUrl?: string;
  }
): Promise<AgentToolExecutionResult> {
  if (call.parseError) {
    return invalidToolCall(call.parseError);
  }
  const args = call.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return invalidToolCall("missing arguments object");
  }
  if (!isWebResearchAgentToolName(call.name)) {
    return invalidToolCall(`unknown web research tool "${call.name || "(empty)"}"`);
  }

  let normalizedArgs: Record<string, unknown>;
  let metaUrl: string | undefined;
  let metaDomain: string | undefined;
  let metaQuery: string | undefined;

  if (call.name === "search_web") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) {
      return invalidToolCall("search_web requires a non-empty string 'query'");
    }
    const limit =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.max(1, Math.min(10, Math.floor(args.limit)))
        : undefined;
    normalizedArgs = limit !== undefined ? { query, limit } : { query };
    metaQuery = query;
  } else {
    const url = typeof args.url === "string" ? args.url.trim() : "";
    if (!url) {
      return invalidToolCall("fetch_webpage_markdown requires a non-empty string 'url'");
    }
    normalizedArgs = { url };
    metaUrl = url;
    try {
      metaDomain = new URL(url).hostname || undefined;
    } catch {}
  }

  try {
    let rawResult: unknown;
    if (options?.webResearchExecutor) {
      rawResult = await options.webResearchExecutor(call.name, normalizedArgs);
    } else {
      const url = options?.browserMcpUrl || getBrowserMcpUrl();
      const session = await connectMcpClient(url, "agent-browser-mcp-client");
      if (!session) {
        return {
          ok: false,
          blocked: false,
          output: `ERROR: browser-mcp is unreachable at ${url}. Cannot execute ${call.name}.`,
        };
      }
      rawResult = await session.client.callTool({
        name: call.name,
        arguments: normalizedArgs,
      });
    }

    const { text, isError } = extractMcpTextPayload(rawResult);
    const capped = capHostToolOutput(
      sanitizeUtf8Text(text),
      HOST_RUN_COMMAND_CAP_CHARS,
      HOST_RUN_COMMAND_HEAD_CHARS,
      HOST_RUN_COMMAND_TAIL_CHARS
    );
    const wrapped = wrapUntrustedWebContent(capped, {
      source: "browser-mcp",
      tool: call.name,
      url: metaUrl,
      domain: metaDomain,
      query: metaQuery,
    });
    return {
      ok: !isError,
      blocked: false,
      output: wrapped,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      blocked: false,
      output: `ERROR: ${sanitizeUtf8Text(err instanceof Error ? err.message : String(err))}`,
    };
  }
}
