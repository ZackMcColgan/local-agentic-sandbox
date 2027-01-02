import { cleanResidualToolTags, parseToolCallsFromText, type ParsedToolCall } from "../toolParser";
import { executeAgentWebResearchTool, type WebResearchToolExecutor } from "../agent/tools";

const TOOL_TAG_OPEN_MARKERS = [
  "<tool_call>",
  "<tool_call ",
  "<tool_use>",
  "<tool_use ",
  "<tool_code>",
  "<tool_code ",
  "<tool_result>",
  "<tool_result ",
  "<tool_response>",
  "<tool_response ",
  "<function_calls>",
  "<function_calls ",
  "<function_call>",
  "<function_call ",
  "<antml:function_calls",
  "<|im_start|>function_calls>",
  "<|im_start|>tool_call",
  "<invoke ",
  "<invoke=",
  "<invoke>",
  "<antml:invoke",
  "<function=",
  "<function ",
  "<antml:function",
  "<parameter=",
  "<parameter ",
  "<antml:parameter",
  "<|tool_call|>",
  "<|tool_calls_section_begin|>",
  "<|call|>",
  "<|plugin|>",
  "```tool_call",
  "```function_call",
  "```tool_code",
  "```tool_use",
  "[tool:",
  "[tool call:",
  "[tool use:",
  "[tool result:",
  "[tool output:",
  "[tool execution:",
  "[calling tool:",
  "[using tool:",
  "[function:",
  "[function call:",
  "[tool_call:",
];
const TOOL_TAG_CLOSE_MARKERS = [
  "</tool_call>",
  "</tool_use>",
  "</tool_code>",
  "</tool_result>",
  "</tool_response>",
  "</function_calls>",
  "</function_call>",
  "</antml:function_calls>",
  "</invoke>",
  "</antml:invoke>",
  "</function>",
  "</antml:function>",
  "</parameter>",
  "</antml:parameter>",
];

/**
 * Stateful streaming filter that suppresses raw `<tool_call>`, `<function_calls>`,
 * `<invoke ...>`, `<function ...>`, and `<parameter ...>` XML blocks from
 * incremental token streams so tool markup never leaks into visible assistant prose.
 */
export class StreamingToolCallFilter {
  private buffer = "";
  private insideTag = false;

  /** Processes an incoming token chunk and returns only safe prose ready to emit. */
  push(chunk: string): string {
    if (!chunk) return "";
    this.buffer += chunk;
    let out = "";

    while (this.buffer.length > 0) {
      if (this.insideTag) {
        const closeMatch = this.findEarliestClose(this.buffer);
        if (!closeMatch) {
          // Wait for closing tag; cap internal buffer only if absurdly huge.
          return out;
        }
        this.buffer = this.buffer.slice(closeMatch.index + closeMatch.length);
        this.insideTag = false;
        continue;
      }

      const openIdx = this.findEarliestOpen(this.buffer);
      if (openIdx !== -1) {
        if (openIdx > 0) {
          out += this.buffer.slice(0, openIdx);
        }
        this.buffer = this.buffer.slice(openIdx);
        this.insideTag = true;
        continue;
      }

      // Hold back any trailing `<...` prefix that could be the start of a tool tag.
      const safePrefixLen = this.findSafePrefixLength(this.buffer);
      if (safePrefixLen > 0) {
        out += this.buffer.slice(0, safePrefixLen);
        this.buffer = this.buffer.slice(safePrefixLen);
      }
      break;
    }

    return out;
  }

  /** Flushes any non-tag remainder at the end of a round. */
  flush(): string {
    if (this.insideTag) {
      this.buffer = "";
      this.insideTag = false;
      return "";
    }
    const cleaned = cleanResidualToolTags(this.buffer);
    this.buffer = "";
    return cleaned;
  }

  private findEarliestOpen(text: string): number {
    const lower = text.toLowerCase();
    let best = -1;
    for (const marker of TOOL_TAG_OPEN_MARKERS) {
      const idx = lower.indexOf(marker);
      if (idx !== -1 && (best === -1 || idx < best)) {
        best = idx;
      }
    }
    return best;
  }

  private findEarliestClose(text: string): { index: number; length: number } | null {
    const lower = text.toLowerCase();

    // Bracketed tool markers: [Tool: search_web], [Tool: search_web({"items":[1,2]})]
    if (lower.startsWith("[")) {
      let depth = 0;
      for (let i = 0; i < text.length; i++) {
        if (text[i] === "[") depth++;
        else if (text[i] === "]") {
          depth--;
          if (depth === 0) return { index: i, length: 1 };
        }
      }
      return null;
    }

    // Fenced tool blocks: ```tool_call ... ```
    if (lower.startsWith("```")) {
      const idx = text.indexOf("```", 3);
      return idx !== -1 ? { index: idx, length: 3 } : null;
    }

    // Match the closing tag corresponding to the opening wrapper so inner tags
    // (e.g. </parameter> or </invoke> inside <function_calls>/<tool_call>) never
    // prematurely exit the outer tool-call block.
    const pairedClose = (openPrefix: string, closeTag: string) => {
      if (!lower.startsWith(openPrefix)) return undefined;
      const idx = lower.indexOf(closeTag);
      return idx !== -1 ? { index: idx, length: closeTag.length } : null;
    };

    const pairedChecks: Array<[string, string]> = [
      ["<|im_start|>function_calls>", "</function_calls>"],
      ["<|im_start|>tool_call", "</tool_call>"],
      ["<|tool_call|>", "<|/tool_call|>"],
      ["<|tool_calls_section_begin|>", "<|tool_calls_section_end|>"],
      ["<|call|>", "<|/call|>"],
      ["<|plugin|>", "<|/plugin|>"],
      ["<tool_call", "</tool_call>"],
      ["<tool_use", "</tool_use>"],
      ["<tool_code", "</tool_code>"],
      ["<tool_result", "</tool_result>"],
      ["<tool_response", "</tool_response>"],
      ["<function_calls", "</function_calls>"],
      ["<function_call", "</function_call>"],
      ["<antml:function_calls", "</antml:function_calls>"],
      ["<invoke", "</invoke>"],
      ["<antml:invoke", "</antml:invoke>"],
      ["<function", "</function>"],
      ["<antml:function", "</antml:function>"],
      ["<parameter", "</parameter>"],
      ["<antml:parameter", "</antml:parameter>"],
    ];
    for (const [openPrefix, closeTag] of pairedChecks) {
      const matched = pairedClose(openPrefix, closeTag);
      if (matched !== undefined) return matched;
    }

    let best: { index: number; length: number } | null = null;
    for (const marker of TOOL_TAG_CLOSE_MARKERS) {
      const idx = lower.indexOf(marker);
      if (idx !== -1 && (best === null || idx < best.index)) {
        best = { index: idx, length: marker.length };
      }
    }
    return best;
  }

  private findSafePrefixLength(text: string): number {
    let safeLen = text.length;
    for (const startChar of ["<", "[", "`"]) {
      const lastIdx = text.lastIndexOf(startChar);
      if (lastIdx === -1 || lastIdx >= safeLen) continue;
      const tail = text.slice(lastIdx).toLowerCase();
      for (const marker of TOOL_TAG_OPEN_MARKERS) {
        if (marker.startsWith(tail)) {
          safeLen = lastIdx;
          break;
        }
      }
    }
    return safeLen;
  }
}

const BROWSER_LANE_TOOLS = new Set([
  "fetch_webpage_markdown",
  "search_web",
  "web_search",
  "browser_navigate",
  "fetch_webpage",
  "fetch_url",
  "open_url",
]);

/** True when a parsed XML tool call can be executed via the browser-mcp lane. */
export function isBrowserLaneToolCall(toolName: string): boolean {
  return BROWSER_LANE_TOOLS.has(toolName.trim());
}

/** Extracts a concise, human-readable detail string for ToolPhaseRow display. */
export function formatToolPhaseDetail(toolName: string, args: Record<string, unknown>): string {
  const candidates = [args.url, args.query, args.path, args.command];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim().slice(0, 120);
    }
  }
  return toolName;
}

/** Normalizes a bare domain or URL string into an https:// URL for webpage fetching. */
export function normalizeFetchUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/\s+/g, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export interface BrowserLaneExecutionResult {
  ok: boolean;
  toolName: string;
  detail: string;
  output: string;
}

/**
 * Executes a parsed browser-lane tool call (`fetch_webpage_markdown`, `search_web`,
 * or `browser_navigate` mapped to `fetch_webpage_markdown`) via browser-mcp.
 */
export async function executeParsedBrowserToolCall(
  call: ParsedToolCall,
  options?: {
    webResearchExecutor?: WebResearchToolExecutor;
    browserMcpUrl?: string;
  }
): Promise<BrowserLaneExecutionResult> {
  const originalName = call.function.name.trim();
  const rawArgs = call.function.arguments ?? {};
  const mappedName =
    originalName === "browser_navigate" ||
    originalName === "fetch_webpage" ||
    originalName === "fetch_url" ||
    originalName === "open_url"
      ? "fetch_webpage_markdown"
      : originalName === "web_search"
        ? "search_web"
        : originalName;

  const args: Record<string, unknown> = { ...rawArgs };
  if (mappedName === "fetch_webpage_markdown") {
    const normalized = normalizeFetchUrl(args.url ?? args.link ?? args.href ?? args.site);
    if (normalized) args.url = normalized;
  } else if (mappedName === "search_web") {
    const q = args.query ?? args.q ?? args.search_query ?? args.keywords;
    if (typeof q === "string" && q.trim()) args.query = q.trim();
  }

  const detail = formatToolPhaseDetail(originalName, args);
  const res = await executeAgentWebResearchTool(
    {
      id: call.id,
      name: mappedName,
      arguments: args,
      rawArguments: JSON.stringify(args),
    },
    options
  );

  return {
    ok: res.ok,
    toolName: originalName,
    detail: res.ok ? detail : `failed: ${detail}`,
    output: res.output,
  };
}

/**
 * Parses executable browser-lane tool calls from raw model output and returns
 * the cleaned prose alongside the extracted calls.
 */
export function extractBrowserLaneToolCalls(rawText: string): {
  cleanText: string;
  calls: ParsedToolCall[];
} {
  const parsed = parseToolCallsFromText(rawText);
  const calls = parsed.filter((c) => isBrowserLaneToolCall(c.function.name));
  return {
    cleanText: cleanResidualToolTags(rawText),
    calls,
  };
}

/**
 * Normalizes Pi usage telemetry for SSE clients so empty/zero counters never
 * produce misleading `ctx 0k · cache 0%` pills.
 */
export function normalizeUsageForClient(
  raw: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;

  const promptTokens = Number(raw.promptTokens ?? raw.inputTokens ?? 0);
  const completionTokens = Number(raw.completionTokens ?? raw.outputTokens ?? 0);
  const totalTokens = Number(raw.totalTokens ?? promptTokens + completionTokens);
  const cachedTokens = Number(raw.cachedTokens ?? raw.cacheReadTokens ?? 0);
  const durationMs = Number(raw.durationMs ?? 0);
  const explicitTps = Number(raw.tokensPerSec ?? 0);

  const hasTokens =
    (Number.isFinite(promptTokens) && promptTokens > 0) ||
    (Number.isFinite(completionTokens) && completionTokens > 0) ||
    (Number.isFinite(totalTokens) && totalTokens > 0);
  if (!hasTokens) return undefined;

  const out: Record<string, unknown> = {};
  if (Number.isFinite(promptTokens) && promptTokens > 0) {
    out.promptTokens = promptTokens;
    out.inputTokens = promptTokens;
  }
  if (Number.isFinite(completionTokens) && completionTokens > 0) {
    out.completionTokens = completionTokens;
    out.outputTokens = completionTokens;
  }
  if (Number.isFinite(totalTokens) && totalTokens > 0) {
    out.totalTokens = totalTokens;
    out.contextTokens = promptTokens > 0 ? promptTokens : totalTokens;
  }
  if (Number.isFinite(cachedTokens) && cachedTokens > 0) {
    out.cachedTokens = cachedTokens;
    out.cacheReadTokens = cachedTokens;
  }
  if (Number.isFinite(explicitTps) && explicitTps > 0) {
    out.tokensPerSec = Number(explicitTps.toFixed(1));
  } else if (
    Number.isFinite(completionTokens) &&
    completionTokens > 0 &&
    Number.isFinite(durationMs) &&
    durationMs > 0
  ) {
    out.tokensPerSec = Number((completionTokens / (durationMs / 1000)).toFixed(1));
  }
  if (typeof raw.model === "string" && raw.model.trim()) {
    out.model = raw.model.trim();
  }
  return out;
}
