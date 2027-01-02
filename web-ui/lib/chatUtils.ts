import {
  DEFAULT_PRIMARY_MODEL,
  isReasoningEffortSupported,
  getModelProfile,
  type ReasoningEffort,
} from "../config/models";
import { ROUND_MAX_TOKENS } from "./modelLimits";

export interface ModelOptions {
  num_ctx: number;
  temperature?: number;
  num_predict?: number;
  top_p?: number;
  top_k?: number;
  [key: string]: unknown;
}

/**
 * Resolves the effective reasoning effort applied to a model.
 * If the model does not support reasoning effort (e.g. Hermes 3), returns undefined.
 */
export function resolveEffectiveReasoningEffort(
  modelToUse: string,
  requestedEffort?: ReasoningEffort
): ReasoningEffort | undefined {
  if (!isReasoningEffortSupported(modelToUse)) {
    return undefined;
  }
  const profile = getModelProfile(modelToUse);
  return requestedEffort || profile?.defaultReasoningEffort || "xhigh";
}

export function joinNarrationChunks(existing: string, incoming: string): string {
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (/\s$/.test(existing) || /^\s/.test(incoming)) {
    return `${existing}${incoming}`;
  }
  return `${existing} ${incoming}`;
}

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 131072;

/**
 * Computes options for local LLM model request based on model architecture and reasoning effort.
 */
export function computeModelOptions(
  modelToUse: string,
  reasoningEffort?: ReasoningEffort,
  contextWindowTokens: number = DEFAULT_CONTEXT_WINDOW_TOKENS
): ModelOptions {
  const opts: ModelOptions = {
    num_ctx: contextWindowTokens,
  };

  const effectiveEffort = resolveEffectiveReasoningEffort(modelToUse, reasoningEffort);

  if (effectiveEffort === "low") {
    opts.temperature = 0.2;
    opts.num_predict = ROUND_MAX_TOKENS;
  } else if (effectiveEffort === "xhigh") {
    opts.temperature = 0.7;
    opts.num_predict = ROUND_MAX_TOKENS;
  } else if (effectiveEffort === "high") {
    opts.temperature = 0.6;
    opts.num_predict = ROUND_MAX_TOKENS;
  } else if (effectiveEffort === "medium") {
    opts.temperature = 0.5;
    opts.num_predict = ROUND_MAX_TOKENS;
  } else {
    // For models without reasoning effort support (e.g. Hermes 3), use standard unbiased defaults
    opts.temperature = 0.7;
    opts.num_predict = ROUND_MAX_TOKENS;
  }

  return opts;
}

/**
 * Checks if the user's prompt references codebase, architectural, or repository concepts.
 * General conversational questions (weather, greetings, trivia) bypass cold RAG lookups.
 */
export function shouldConsultLocalOracle(prompt: string): boolean {
  if (!prompt || typeof prompt !== "string") return false;
  return /\b(repo|codebase|file|function|class|test|supervisor|worker|critic|planner|ledger|mcp|qdrant|k8s|kubernetes|docker|deploy|sandbox|morning report|\.ts|\.tsx|\.js|\.py|\.md|\.yaml)\b/i.test(
    prompt
  );
}

/**
 * Parses raw assistant stream content extracting complete or in-progress <think>...</think> reasoning blocks.
 */
export function parseThinkingAndContent(raw: string): { thought?: string; content: string } {
  if (!raw) return { content: "" };

  const thoughts: string[] = [];
  let working = raw;

  // 1. Extract all complete <think>...</think> blocks
  working = working.replace(/<think>([\s\S]*?)<\/think>/gi, (_match, inner) => {
    if (inner && inner.trim()) thoughts.push(inner.trim());
    return "";
  });

  // 2. Handle orphan leading reasoning terminated by </think> (swift-15-27b-mtp pattern)
  if (working.includes("</think>")) {
    const idx = working.indexOf("</think>");
    const before = working
      .slice(0, idx)
      .replace(/<think>/gi, "")
      .trim();
    if (before) thoughts.push(before);
    working = working.slice(idx + "</think>".length);
  }

  // 3. Handle in-progress unclosed <think> block during live streaming
  if (/<\s*think\s*>/i.test(working)) {
    const parts = working.split(/<\s*think\s*>/i);
    const beforeThink = parts[0].trim();
    const inProgressThought = parts.slice(1).join("").trim();
    if (inProgressThought) thoughts.push(inProgressThought);
    working = beforeThink;
  }

  // 4. Strip any residual <tool_call>, <function_calls>, <invoke>, <function>, or <parameter> XML tags from visible content
  working = working
    .replace(/<tool_call\b[^>]*>[\s\S]*?<\/tool_call>/gi, "")
    .replace(/<tool_call\b[^>]*>[\s\S]*$/gi, "")
    .replace(/<(antml:)?function_calls\b[^>]*>[\s\S]*?<\/\1function_calls>/gi, "")
    .replace(/<(?:antml:)?function_calls\b[^>]*>[\s\S]*$/gi, "")
    .replace(/<((?:antml:)?(?:invoke|function))(?:\s+name=|=)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(?:antml:)?(?:invoke|function)(?:\s+name=|=)[^>]*>[\s\S]*$/gi, "")
    .replace(/<((?:antml:)?(?:parameter|param|arg))(?:\s+name=|=)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(
      /<\/?(?:antml:)?(?:tool_call|function_calls|invoke|function|parameter|param|arg)[^>]*>/gi,
      ""
    )
    .trim();

  const combinedThought = thoughts.join("\n\n").trim();
  return {
    thought: combinedThought.length > 0 ? combinedThought : undefined,
    content: working,
  };
}

/**
 * Formats duration in seconds to clean human-readable string (e.g. "45s", "3m 12s", "1h 1m 5s").
 */
export function formatElapsedDuration(totalSeconds: number): string {
  if (totalSeconds < 0) totalSeconds = 0;
  const s = Math.floor(totalSeconds % 60);
  const m = Math.floor((totalSeconds / 60) % 60);
  const h = Math.floor(totalSeconds / 3600);

  if (h > 0) {
    return `${h}h ${m}m ${s}s`;
  }
  if (m > 0) {
    return `${m}m ${s}s`;
  }
  return `${s}s`;
}

/**
 * Filters out raw SVG/XML coordinates, code dumps, and repetitive noise from thinking narratives,
 * preserving clean, human-readable reasoning steps.
 */
export function formatThinkingDisplay(entries: string[]): string[] {
  if (!entries || !Array.isArray(entries)) return [];

  const cleanedSteps: string[] = [];
  const seen = new Set<string>();

  for (const raw of entries) {
    if (!raw || typeof raw !== "string") continue;
    let text = raw.trim();

    // Strip out markdown code fences and their contents if it's purely a code/xml dump
    if (text.startsWith("```") && text.endsWith("```")) {
      continue;
    }

    // Filter out raw SVG tags or coordinate dumps (e.g. <svg..., <path d=..., <rect x=...)
    if (/<(svg|path|rect|circle|g|line|defs|linearGradient|text|filter)\b[^>]*>/i.test(text)) {
      continue;
    }

    // Clean up "Analyzing:" prefix from live streaming updates
    if (text.startsWith("Analyzing:")) {
      text = text.replace(/^Analyzing:\s*/, "");
    }

    // Clean repetitive prompt instructions or system prompt quotes
    if (
      /^(we need answer user's request|need generate only|generate only file content)/i.test(text)
    ) {
      continue;
    }

    // Suppress meta-formatting noise (code fence syntax, counts, structural fences, etc.)
    // Examples: "in a ``` typescript (or appropriate language) code fence", "two fences", "separated by markers", "No intro", "Alternative: output a single..."
    if (
      /\b(code fence|code fences|two fences|single code fence|fences\b|separated by markers|no intro\b|no introductory|introductory or concluding|closing fence|markdown fence)\b/i.test(
        text
      ) ||
      /\b(alternative:\s*output|output a single code fence|enclose(d)? in a (```|markdown)|appropriate language\) code fence)/i.test(
        text
      ) ||
      /^in a\s+```/i.test(text)
    ) {
      continue;
    }

    // Clean stray leading/trailing quotes or punctuation often present in token streaming fragments
    text = text.replace(/^["'`\s]+/, "").replace(/["'`\s]+$/, "");

    // Deduplicate
    const normalized = text.toLowerCase();
    if (!seen.has(normalized) && text.length > 0) {
      seen.add(normalized);
      cleanedSteps.push(text);
    }
  }

  return cleanedSteps;
}

export interface HumanReadableTrace {
  title: string;
  duration: string;
  badge: "sandbox" | "browser" | "workspace" | "host";
}

/**
 * Translates technical MCP tool names and timings into plain language descriptions.
 */
export function formatHumanReadableTrace(trace: {
  tool: string;
  durationMs?: number;
  args?: {
    command?: string;
    path?: string;
    filePath?: string;
    query?: string;
    [key: string]: unknown;
  };
  tier?: "sandbox" | "browser" | "workspace" | "host" | string;
}): HumanReadableTrace {
  const durationSec = trace.durationMs ? (trace.durationMs / 1000).toFixed(1) + "s" : "";
  const durationFormatted = trace.durationMs
    ? trace.durationMs < 1000
      ? `${trace.durationMs}ms`
      : durationSec
    : "";

  const tool = trace.tool || "";
  let title = tool;
  let badge: "sandbox" | "browser" | "workspace" | "host" = "sandbox";

  if (trace.tier === "host" || tool.startsWith("host_")) {
    badge = "host";
    if (tool === "host_run_powershell") {
      const cmd = trace.args?.command ? ` (${trace.args.command.slice(0, 24)})` : "";
      title = `Ran host PowerShell${cmd}`;
    } else if (tool === "host_read_file") {
      const p = trace.args?.path || trace.args?.filePath || "";
      const filename = p ? p.split(/[\\/]/).pop() || p : "";
      title = filename ? `Host Read ${filename}` : "Host Read File";
    } else if (tool === "host_write_file") {
      const p = trace.args?.path || trace.args?.filePath || "";
      const filename = p ? p.split(/[\\/]/).pop() || p : "";
      title = filename ? `Host Wrote ${filename}` : "Host Wrote File";
    } else if (tool === "host_replace_string") {
      const p = trace.args?.path || trace.args?.filePath || "";
      const filename = p ? p.split(/[\\/]/).pop() || p : "";
      title = filename ? `Host Edited ${filename}` : "Host Edited File";
    } else if (tool === "host_list_dir") {
      title = "Host List Dir";
    } else if (tool === "host_delete_path") {
      title = "Host Delete Path";
    } else {
      title = tool.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    }
  } else if (tool === "search_web" || tool.includes("search")) {
    const q = trace.args?.query ? ` for "${trace.args.query.slice(0, 30)}"` : "";
    title = `Searched the web${q}`;
    badge = "browser";
  } else if (tool === "fetch_web_page" || tool.includes("browser") || tool.includes("fetch")) {
    title = "Fetched web page";
    badge = "browser";
  } else if (tool === "execute_sandboxed_python") {
    title = "Ran Python script";
    badge = "sandbox";
  } else if (tool === "workspace_read_file" || tool === "file") {
    const p = trace.args?.path || trace.args?.filePath || "";
    const filename = p ? p.split(/[\\/]/).pop() || p : "";
    title = filename ? `Read ${filename}` : "Read file";
    badge = "workspace";
  } else if (tool === "workspace_write_file") {
    const p = trace.args?.path || trace.args?.filePath || "";
    const filename = p ? p.split(/[\\/]/).pop() || p : "";
    title = filename ? `Wrote ${filename}` : "Wrote file";
    badge = "workspace";
  } else if (tool === "workspace_run_command") {
    const cmd = trace.args?.command ? ` (${trace.args.command.slice(0, 24)})` : "";
    title = `Executed command${cmd}`;
    badge = "workspace";
  } else if (tool === "git_commit" || tool.includes("git")) {
    title = "Committed changes to repository";
    badge = "workspace";
  } else if (trace.tier === "workspace" || tool.startsWith("workspace_")) {
    title = tool.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    badge = "workspace";
  } else if (trace.tier === "browser") {
    title = tool.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    badge = "browser";
  } else {
    // Humanize snake_case
    title = tool.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    badge = trace.tier === "sandbox" ? "sandbox" : "sandbox";
  }

  return {
    title,
    duration: durationFormatted,
    badge,
  };
}

/**
 * Buffers streaming token fragments until complete sentences/clauses are formed,
 * preventing mid-word text cuts in the UI.
 */
export function bufferSentenceStream(accumulatedText: string): {
  completedText: string;
  pendingFragment: string;
} {
  if (!accumulatedText) return { completedText: "", pendingFragment: "" };

  // Find the last sentence-ending punctuation followed by space or newline
  const match = accumulatedText.match(/^(.*[.!?](?:\s+|\n|$))([\s\S]*)$/);
  if (match) {
    return {
      completedText: match[1].trim(),
      pendingFragment: match[2],
    };
  }

  // If text is long (>140 chars) without terminal punctuation, cut at the last word boundary
  if (accumulatedText.length > 140) {
    const lastSpace = accumulatedText.lastIndexOf(" ");
    if (lastSpace > 60) {
      return {
        completedText: accumulatedText.slice(0, lastSpace).trim(),
        pendingFragment: accumulatedText.slice(lastSpace + 1),
      };
    }
  }

  return {
    completedText: "",
    pendingFragment: accumulatedText,
  };
}

/**
 * Returns true when a model identifier refers to a legacy unserved gyro/flash-next
 * alias that must resolve to the installed default model.
 */
export function isLegacyGyroModelId(modelId?: string | null): boolean {
  if (!modelId) return false;
  const lower = modelId
    .trim()
    .toLowerCase()
    .replace(/:latest$/, "");
  return lower.includes("flash-next") || lower.includes("gyro-s") || lower.includes("gyro");
}

function resolveDefaultServableModel(fallbackDefault?: string): string {
  const candidates = [
    fallbackDefault,
    typeof process !== "undefined" ? process.env?.MODEL_NAME : undefined,
    DEFAULT_PRIMARY_MODEL,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (trimmed.toLowerCase() === "auto") continue;
    if (isLegacyGyroModelId(trimmed)) continue;
    return trimmed;
  }
  return DEFAULT_PRIMARY_MODEL;
}

/**
 * Resolves a requested or configured model id into a servable engine model id.
 * Empty values, "auto", legacy swift-1.5 aliases, and legacy gyro/flash-next
 * names all resolve to the installed default model (honoring MODEL_NAME when
 * set to a servable id).
 */
export function resolveServableModelId(modelId?: string | null, fallbackDefault?: string): string {
  const defaultModel = resolveDefaultServableModel(fallbackDefault);
  if (!modelId || !modelId.trim()) {
    return defaultModel;
  }
  const trimmed = modelId.trim();
  const lower = trimmed.toLowerCase().replace(/:latest$/, "");
  if (
    lower === "auto" ||
    lower === "swift-1.5-qwen3.8-27b-iq3_xs" ||
    lower === "swift-15-27b-mtp" ||
    isLegacyGyroModelId(trimmed)
  ) {
    return defaultModel;
  }
  return trimmed;
}

export function canonicalizeModelId(modelId?: string | null, fallbackDefault?: string): string {
  if (!modelId) return "";
  const lower = modelId
    .trim()
    .toLowerCase()
    .replace(/:latest$/, "");
  if (lower.includes("swift-1.5") || lower.includes("swift-15") || lower === "swift-1.5") {
    return "swift-1.5-qwen3.8-27b-iq3_xs";
  }
  if (isLegacyGyroModelId(lower)) {
    return resolveDefaultServableModel(fallbackDefault)
      .toLowerCase()
      .replace(/:latest$/, "");
  }
  if (lower.includes("qwen3.8:27b") || lower === "qwen3.8") {
    return "qwen3.8:27b-q3_k_m";
  }
  if (lower.includes("gemma4")) {
    return "gemma4:e4b";
  }
  return lower;
}

export function formatModelDisplayLabel(modelId?: string | null): string {
  if (isLegacyGyroModelId(modelId)) return "Flash-Next";
  const canon = canonicalizeModelId(modelId);
  if (canon === "swift-1.5-qwen3.8-27b-iq3_xs") return "Swift-1.5";
  if (canon === "qwen3.8:27b-q3_k_m") return "qwen3.8";
  if (canon === "gemma4:e4b") return "gemma4:e4b";
  return (modelId || "").trim().replace(/:latest$/, "");
}

/**
 * Derives a compact, faithful short label for the chat header model chip.
 * Never maps Qwen4 or generic Qwen IDs to hardcoded "Qwen3.8" or legacy "Swift-1.5".
 */
export function formatShortModelLabel(modelId?: string | null): string {
  const raw = (modelId || "").trim().replace(/:latest$/, "");
  if (!raw) return "Model";
  const lower = raw.toLowerCase();

  if (lower.includes("flash-next") || lower.includes("gyro")) {
    return "Flash-Next";
  }
  if (lower.includes("swift-1.5") || lower.includes("swift-15")) {
    return lower.includes("iq3") ? "Swift-1.5 (IQ3_XS)" : "Swift-1.5";
  }
  if (lower.includes("swift")) {
    const sizeMatch = lower.match(/(\d+)b/);
    return sizeMatch ? `Swift-${sizeMatch[1].toUpperCase()}B` : "Swift-35B";
  }
  if (/qwen[-_\s]?4(?:\b|[-_])/.test(lower) || lower.startsWith("qwen4")) {
    return "Qwen4";
  }
  if (lower.includes("qwen3.8") || lower.includes("qwen-3.8")) {
    return "Qwen3.8";
  }
  const qwenVersionMatch = lower.match(/qwen[-_\s]?(\d+(?:\.\d+)?)/);
  if (qwenVersionMatch) {
    return `Qwen${qwenVersionMatch[1]}`;
  }
  if (lower.includes("qwen")) {
    return "Qwen";
  }
  if (lower.includes("gemma")) {
    return "Gemma-4";
  }
  return raw.split(":")[0];
}

export function getServedByNote(
  modelUsed?: string | null,
  selectedModel?: string | null
): string | null {
  if (!modelUsed || !modelUsed.trim()) return null;
  if (!selectedModel || !selectedModel.trim() || selectedModel.trim().toLowerCase() === "auto") {
    return null;
  }
  const servedCanon = canonicalizeModelId(modelUsed);
  const selectedCanon = canonicalizeModelId(selectedModel);
  if (!servedCanon || !selectedCanon || servedCanon === selectedCanon) {
    return null;
  }
  return (
    "Served by " +
    formatModelDisplayLabel(modelUsed) +
    " (" +
    formatModelDisplayLabel(selectedModel) +
    " selected)"
  );
}

export interface FormattedChatError {
  summary: string;
  details?: string;
}

/**
 * Normalizes raw chat or engine error payloads into a clean user-facing summary
 * and optional expandable technical details.
 */
export function formatChatErrorMessage(rawError: unknown): FormattedChatError {
  if (!rawError) {
    return { summary: "An unknown error occurred" };
  }

  const rawStr =
    typeof rawError === "string"
      ? rawError
      : (rawError as { message?: string }).message || String(rawError);
  const trimmed = rawStr.trim();

  // Attempt to find and parse JSON payload within the error string
  const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      const prefix = trimmed.slice(0, jsonMatch.index).trim().replace(/:\s*$/, "");
      let extractedMsg = "";

      if (parsed && typeof parsed === "object") {
        if (typeof parsed.error === "string") {
          extractedMsg = parsed.error;
        } else if (parsed.error && typeof parsed.error.message === "string") {
          extractedMsg = parsed.error.message;
        } else if (typeof parsed.message === "string") {
          extractedMsg = parsed.message;
        }
      }

      if (extractedMsg) {
        const summary = prefix ? `${prefix}: ${extractedMsg}` : extractedMsg;
        return {
          summary,
          details: JSON.stringify(parsed, null, 2),
        };
      }
    } catch {
      // Fall through to plain text handling
    }
  }

  return { summary: trimmed };
}

export interface ChatFileDiffItem {
  id: string;
  path: string;
  tool: string;
  addedLines: number;
  removedLines: number;
  diffPreview: string;
  /**
   * UI-024: the UNCAPPED diff for the same item. diffPreview is capped for
   * the inline chat card; the canvas contract is the full diff ("every line,
   * nothing truncated"), and two files whose capped previews coincide (same
   * 40-line head, e.g. one file written to two paths) rendered identically
   * in the canvas, so switching files appeared to do nothing.
   */
  diffFull: string;
}

/**
 * Extracts diff stats and unified previews from assistant trace objects
 * for file write and patch operations (workspace_write_file, workspace_patch_file,
 * host_write_file, host_replace_string), coalescing repeated writes to the same
 * normalized file path into one entry with summed +/- counts.
 */
export function extractFileWriteDiffsFromTraces(
  traces?: Array<{
    id?: string;
    tool?: string;
    name?: string;
    status?: string;
    args?: Record<string, unknown>;
  }>
): ChatFileDiffItem[] {
  if (!Array.isArray(traces) || traces.length === 0) {
    return [];
  }

  const normalizeKey = (p: string) => {
    const slashes = p.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    return /^[A-Za-z]:\//.test(slashes) ? slashes[0].toLowerCase() + slashes.slice(1) : slashes;
  };

  const itemsByPath = new Map<string, ChatFileDiffItem>();
  const pushCoalesced = (item: ChatFileDiffItem) => {
    const key = normalizeKey(item.path);
    const existing = itemsByPath.get(key);
    if (!existing) {
      itemsByPath.set(key, item);
      return;
    }
    const mergedFull =
      existing.diffFull && item.diffFull && existing.diffFull !== item.diffFull
        ? `${existing.diffFull}\n${item.diffFull}`
        : item.diffFull || existing.diffFull;
    const mergedFullLines = mergedFull ? mergedFull.split("\n") : [];
    let mergedPreview = mergedFullLines.slice(0, 40).join("\n");
    if (mergedFullLines.length > 40) {
      mergedPreview += `\n... (${mergedFullLines.length - 40} more lines)`;
    }
    itemsByPath.set(key, {
      ...existing,
      path: item.path || existing.path,
      tool: item.tool,
      addedLines: existing.addedLines + item.addedLines,
      removedLines: existing.removedLines + item.removedLines,
      diffPreview: mergedPreview,
      diffFull: mergedFull,
    });
  };

  traces.forEach((trace, index) => {
    const tool = trace?.tool || trace?.name;
    if (
      tool !== "workspace_write_file" &&
      tool !== "workspace_patch_file" &&
      tool !== "host_write_file" &&
      tool !== "host_replace_string"
    ) {
      return;
    }

    if (trace?.status === "error") {
      return;
    }

    const filePath = trace?.args?.path || trace?.args?.filePath || trace?.args?.targetFile;
    if (!filePath || typeof filePath !== "string") {
      return;
    }

    const id = trace?.id || `${tool}-${filePath}-${index}`;

    if (tool === "workspace_write_file" || tool === "host_write_file") {
      const rawContent = typeof trace?.args?.content === "string" ? trace.args.content : "";
      const normalized = rawContent.replace(/\r\n/g, "\n").replace(/\n$/, "");
      const lines = normalized.length > 0 ? normalized.split("\n") : [];
      const addedLines = lines.length;
      const removedLines = 0;
      let diffPreview = "";
      if (lines.length > 0) {
        const previewLines = lines.slice(0, 40).map((l: string) => "+ " + l);
        diffPreview = previewLines.join("\n");
        if (lines.length > 40) {
          diffPreview += `\n... (${lines.length - 40} more lines)`;
        }
      }
      const diffFull = lines.map((l: string) => "+ " + l).join("\n");

      pushCoalesced({
        id,
        path: filePath,
        tool,
        addedLines,
        removedLines,
        diffPreview,
        diffFull,
      });
    } else if (tool === "workspace_patch_file" || tool === "host_replace_string") {
      const hasOldOrNew =
        trace?.args?.oldString !== undefined ||
        trace?.args?.newString !== undefined ||
        trace?.args?.search !== undefined ||
        trace?.args?.oldText !== undefined ||
        trace?.args?.target !== undefined ||
        trace?.args?.replace !== undefined ||
        trace?.args?.newText !== undefined ||
        trace?.args?.replacement !== undefined ||
        trace?.args?.content !== undefined;

      if (!hasOldOrNew && (trace?.args?.diff || trace?.args?.patch)) {
        const diffStr = String(trace.args.diff || trace.args.patch).replace(/\r\n/g, "\n");
        const lines = diffStr.length > 0 ? diffStr.split("\n") : [];
        let addedLines = 0;
        let removedLines = 0;
        for (const line of lines) {
          if (line.startsWith("+") && !line.startsWith("+++")) addedLines++;
          else if (line.startsWith("-") && !line.startsWith("---")) removedLines++;
        }
        let diffPreview = lines.slice(0, 40).join("\n");
        if (lines.length > 40) {
          diffPreview += `\n... (${lines.length - 40} more lines)`;
        }
        pushCoalesced({
          id,
          path: filePath,
          tool,
          addedLines,
          removedLines,
          diffPreview,
          diffFull: lines.join("\n"),
        });
      } else {
        const oldStr =
          trace?.args?.oldString ??
          trace?.args?.search ??
          trace?.args?.oldText ??
          trace?.args?.target ??
          "";
        const newStr =
          trace?.args?.newString ??
          trace?.args?.replace ??
          trace?.args?.newText ??
          trace?.args?.replacement ??
          trace?.args?.content ??
          "";

        const oldNormalized = oldStr
          ? String(oldStr).replace(/\r\n/g, "\n").replace(/\n$/, "")
          : "";
        const newNormalized = newStr
          ? String(newStr).replace(/\r\n/g, "\n").replace(/\n$/, "")
          : "";

        const oldLines = oldNormalized.length > 0 ? oldNormalized.split("\n") : [];
        const newLines = newNormalized.length > 0 ? newNormalized.split("\n") : [];

        let prefix = 0;
        while (
          prefix < oldLines.length &&
          prefix < newLines.length &&
          oldLines[prefix] === newLines[prefix]
        ) {
          prefix++;
        }
        let oldEnd = oldLines.length - 1;
        let newEnd = newLines.length - 1;
        while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
          oldEnd--;
          newEnd--;
        }
        const removedSlice = oldLines.slice(prefix, oldEnd + 1);
        const addedSlice = newLines.slice(prefix, newEnd + 1);

        const removedLines = removedSlice.length;
        const addedLines = addedSlice.length;

        const diffPreview = [
          ...removedSlice.slice(0, 20).map((l: string) => "- " + l),
          ...addedSlice.slice(0, 20).map((l: string) => "+ " + l),
        ].join("\n");

        const diffFull = [
          ...removedSlice.map((l: string) => "- " + l),
          ...addedSlice.map((l: string) => "+ " + l),
        ].join("\n");

        pushCoalesced({
          id,
          path: filePath,
          tool,
          addedLines,
          removedLines,
          diffPreview,
          diffFull,
        });
      }
    }
  });

  return Array.from(itemsByPath.values());
}

/**
 * Resolves a workspace or allowlisted host file path to the server file endpoint URL.
 */
export function resolveFileOpenUrl(rawPath: string): string {
  const trimmed = (rawPath || "").trim();
  if (!trimmed) return "";
  return `/api/files?path=${encodeURIComponent(trimmed)}`;
}

export * from "./chatDiffs";

/**
 * Formats a message timestamp with date context for older-than-today items
 * and relative labels ("Now", "5m ago") for fresh items from today.
 */
export function formatMessageTimestamp(
  timestamp: string | number | Date,
  now: Date = new Date()
): string {
  const d = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (isNaN(d.getTime())) return String(timestamp);

  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const datePart = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const isToday =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();

  if (isToday) {
    const diffMs = now.getTime() - d.getTime();
    if (diffMs >= 0 && diffMs < 60_000) return `${time} · Now`;
    if (diffMs >= 60_000 && diffMs < 3_600_000)
      return `${time} · ${Math.floor(diffMs / 60_000)}m ago`;
    return `${datePart}, ${time}`;
  }

  return `${datePart}, ${time}`;
}

/**
 * Strip local machine/checkout prefixes (e.g. C:\repos\<repo>\)
 * so diff headers and citation cards show repo-relative paths.
 */
export function displayRepoPath(rawPath: string): string {
  if (!rawPath) return "";
  const normalized = rawPath.replace(/\\/g, "/");
  // Match .../repos/<repo-name>/<rest>
  const reposMatch = normalized.match(/\/repos\/[^/]+\/(.+)$/i);
  if (reposMatch?.[1]) return reposMatch[1];
  // Match .../web-ui/<rest>
  const webUiMatch = normalized.match(/\/(web-ui\/.+)$/i);
  if (webUiMatch?.[1]) return webUiMatch[1];
  return normalized.replace(/^[a-zA-Z]:\/Users\/[^/]+\//i, "");
}

export function displayBasename(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] || rawPath;
}

/**
 * Derive a clean short display title for a thread when the stored title is a
 * raw prompt prefix or overly long string (UI-008). Never renders personal names.
 */
export function deriveThreadDisplayTitle(rawTitle?: string): string {
  const title = (rawTitle || "").trim();
  if (!title) return "New session";

  let cleaned = title
    .replace(/^You are working on a PR-sized coding task\.?\s*/i, "")
    .replace(/^You are the builder for [^'’\n]+(?:'s|’s)?\s*/i, "")
    .replace(/^Task:\s*/i, "")
    .trim();

  if (!cleaned) cleaned = title;
  // Take first sentence / line
  const firstLine = cleaned.split(/[\r\n]+/)[0] || cleaned;
  const firstSentence = firstLine.split(/(?<=[.!?])\s+/)[0] || firstLine;
  if (firstSentence.length <= 60) return firstSentence;
  return firstSentence.slice(0, 57).trimEnd() + "...";
}
