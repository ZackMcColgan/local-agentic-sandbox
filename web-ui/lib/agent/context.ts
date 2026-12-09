import fs from "node:fs";
import path from "node:path";
import type { AgentMessage } from "./modelClient";

export const REPO_INSTRUCTIONS_CAP_CHARS = 2_000;
export const COMPACTION_THRESHOLD_CHARS = 32_000;
export const COMPACTION_KEEP_RECENT_TURNS = 6;

const DEFAULT_REPO_INSTRUCTIONS = [
  "Repository layout:",
  "- web-ui/: Next.js application, library modules (web-ui/lib/), and unit tests (web-ui/tests/).",
  "- host-bridge/: host safety classifier and bridge daemon.",
  "- mcp-server/, browser-mcp/: MCP server workspaces.",
  "- scripts/: repository automation and test gate scripts.",
  "",
  "Canonical commands (via run_command from repo root):",
  "- Typecheck: npx tsc --noEmit (in web-ui/)",
  "- Unit test: npx tsx --test <file> (in web-ui/)",
  "- Format: npx prettier --write <files>",
].join("\n");

export interface SystemPromptOptions {
  /** Optional static repository instructions overriding AGENTS.md discovery. */
  repoInstructions?: string;
}

function loadRepoInstructions(worktreeRoot: string, explicit?: string): string {
  let raw = explicit;
  if (raw === undefined) {
    const agentsPath = path.join(worktreeRoot, "AGENTS.md");
    if (fs.existsSync(agentsPath) && fs.statSync(agentsPath).isFile()) {
      raw = fs.readFileSync(agentsPath, "utf8").trim();
    }
  }
  const source = raw && raw.trim().length > 0 ? raw.trim() : DEFAULT_REPO_INSTRUCTIONS;
  if (source.length <= REPO_INSTRUCTIONS_CAP_CHARS) {
    return source;
  }
  return source.slice(0, REPO_INSTRUCTIONS_CAP_CHARS);
}

/**
 * Builds the static system prompt for the entire run.
 * Contains only: role + workspace contract, repo map + canonical commands
 * (capped at 2,000 chars), 5 working rules, and the completion rule.
 */
export function buildAgentSystemPrompt(
  worktreeRoot: string,
  options: SystemPromptOptions = {}
): string {
  const repoSection = loadRepoInstructions(worktreeRoot, options.repoInstructions);

  return [
    "You are a software engineering agent working inside an isolated git worktree.",
    "Your working directory is the repository root. Use repo-root-relative paths such as web-ui/... and host-bridge/....",
    "",
    repoSection,
    "",
    "Working rules:",
    "1. Read relevant files before editing them.",
    "2. Prefer edit_file for existing files and write_file for new files.",
    "3. Verify your work with typecheck and tests via run_command.",
    "4. Never wrap file contents in markdown fences.",
    "5. Do not run git commit (the host commits once, after verification).",
    "",
    "Completion:",
    "When all changes are complete and verified, stop calling tools and reply with a concise summary of what changed (or explain why no file changes were required).",
  ].join("\n");
}

export function measureMessagesChars(messages: readonly AgentMessage[]): number {
  return JSON.stringify(messages).length;
}

const COMPACTED_STUB_RE = /^\[compacted: .+ -> (?:ok|error), \d+ chars\]$/;

function inferToolStatus(content: string): "ok" | "error" {
  if (
    content.startsWith("ERROR:") ||
    content.startsWith("BLOCKED") ||
    /^exit=[1-9]\d*\b/.test(content)
  ) {
    return "error";
  }
  return "ok";
}

function buildToolNameIndex(messages: readonly AgentMessage[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc.id && tc.function?.name) {
          index.set(tc.id, tc.function.name);
        }
      }
    }
  }
  return index;
}

export interface CompactionOptions {
  thresholdChars?: number;
  keepRecentTurns?: number;
}

export interface CompactionResult {
  messages: AgentMessage[];
  compactedCount: number;
  totalChars: number;
}

/**
 * Compacts older tool messages when total serialized length exceeds the threshold.
 * - messages[0] and messages[1] are never mutated.
 * - While total serialized length <= 32,000 chars, history is strictly append-only.
 * - Above that, compacts ONLY role "tool" messages older than the last 6 turns,
 *   each replaced once with "[compacted: <tool_name> -> <ok|error>, <N> chars]".
 * - Assistant messages (including tool_calls) are always preserved verbatim.
 */
export function compactAgentMessages(
  messages: readonly AgentMessage[],
  options: CompactionOptions = {}
): CompactionResult {
  const thresholdChars = options.thresholdChars ?? COMPACTION_THRESHOLD_CHARS;
  const keepRecentTurns = options.keepRecentTurns ?? COMPACTION_KEEP_RECENT_TURNS;

  const currentChars = measureMessagesChars(messages);
  if (currentChars <= thresholdChars) {
    return {
      messages: [...messages],
      compactedCount: 0,
      totalChars: currentChars,
    };
  }

  // Each assistant message begins a turn. Keep the last `keepRecentTurns` turns verbatim.
  const assistantIndices: number[] = [];
  for (let i = 2; i < messages.length; i++) {
    if (messages[i].role === "assistant") {
      assistantIndices.push(i);
    }
  }

  if (assistantIndices.length <= keepRecentTurns) {
    return {
      messages: [...messages],
      compactedCount: 0,
      totalChars: currentChars,
    };
  }

  const cutoffIndex = assistantIndices[assistantIndices.length - keepRecentTurns];
  const toolNameByCallId = buildToolNameIndex(messages);

  const next: AgentMessage[] = [...messages];
  let compactedCount = 0;

  for (let i = 2; i < cutoffIndex; i++) {
    const msg = next[i];
    if (msg.role !== "tool") continue;
    if (COMPACTED_STUB_RE.test(msg.content)) continue;

    const toolName = msg.name || toolNameByCallId.get(msg.tool_call_id) || "tool";
    const status = inferToolStatus(msg.content);
    const charCount = msg.content.length;
    next[i] = {
      ...msg,
      content: `[compacted: ${toolName} -> ${status}, ${charCount} chars]`,
    };
    compactedCount += 1;
  }

  return {
    messages: next,
    compactedCount,
    totalChars: measureMessagesChars(next),
  };
}
