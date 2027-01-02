import assert from "node:assert/strict";
import test from "node:test";
import {
  StreamingToolCallFilter,
  executeParsedBrowserToolCall,
  extractBrowserLaneToolCalls,
  normalizeUsageForClient,
} from "../lib/chat/piToolCallBridge";

test("StreamingToolCallFilter strips raw <tool_call> XML across arbitrary chunk boundaries", () => {
  const filter = new StreamingToolCallFilter();
  const chunks = [
    "Sure, let me ",
    "check that.\n<to",
    "ol_call>\n<function=fetch_webpage_markdown>\n",
    "<parameter=url>\nhttps://www.amazon.com\n</parameter>\n",
    "</function>\n</tool_call>\nDone.",
  ];
  let emitted = "";
  for (const chunk of chunks) {
    emitted += filter.push(chunk);
  }
  emitted += filter.flush();
  assert.equal(emitted.includes("<tool_call>"), false);
  assert.equal(emitted.includes("fetch_webpage_markdown"), false);
  assert.equal(emitted.includes("Sure, let me check that."), true);
  assert.equal(emitted.includes("Done."), true);
});

test("extractBrowserLaneToolCalls + executeParsedBrowserToolCall runs fetch_webpage_markdown via browser lane", async () => {
  const raw = `<tool_call>
<function=fetch_webpage_markdown>
<parameter=url>
www.amazon.com
</parameter>
</function>
</tool_call>`;

  const extracted = extractBrowserLaneToolCalls(raw);
  assert.equal(extracted.cleanText, "");
  assert.equal(extracted.calls.length, 1);
  assert.equal(extracted.calls[0].function.name, "fetch_webpage_markdown");

  let capturedTool = "";
  let capturedArgs: Record<string, unknown> = {};
  const result = await executeParsedBrowserToolCall(extracted.calls[0], {
    webResearchExecutor: async (name, args) => {
      capturedTool = name;
      capturedArgs = args;
      return { content: [{ type: "text", text: "# Amazon.com\nWelcome to Amazon." }] };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(capturedTool, "fetch_webpage_markdown");
  assert.equal(capturedArgs.url, "https://www.amazon.com");
  assert.equal(result.detail, "https://www.amazon.com");
  assert.equal(result.output.includes("Welcome to Amazon."), true);
});

test("StreamingToolCallFilter strips <invoke name=...> and <function_calls> across chunk boundaries", () => {
  const filter = new StreamingToolCallFilter();
  const chunks = [
    "Let me look that up.\n<inv",
    'oke name="search_web">\n<parameter name="query">local weather</parameter>\n</in',
    'voke>\n<function_calls><invoke name="fetch_webpage_markdown"><parameter name="url">example.com</parameter></invoke></function_calls>\nHere you go.',
  ];
  let emitted = "";
  for (const chunk of chunks) {
    emitted += filter.push(chunk);
  }
  emitted += filter.flush();
  assert.equal(emitted.includes("<invoke"), false);
  assert.equal(emitted.includes("<function_calls"), false);
  assert.equal(emitted.includes("<parameter"), false);
  assert.equal(emitted.includes("Let me look that up."), true);
  assert.equal(emitted.includes("Here you go."), true);
});

test("extractBrowserLaneToolCalls + executeParsedBrowserToolCall executes <invoke name=...> variants", async () => {
  const raw = `<invoke name="browser_navigate">
<parameter name="url">example.org</parameter>
</invoke>`;

  const extracted = extractBrowserLaneToolCalls(raw);
  assert.equal(extracted.cleanText, "");
  assert.equal(extracted.calls.length, 1);
  assert.equal(extracted.calls[0].function.name, "browser_navigate");

  let capturedTool = "";
  let capturedArgs: Record<string, unknown> = {};
  const result = await executeParsedBrowserToolCall(extracted.calls[0], {
    webResearchExecutor: async (name, args) => {
      capturedTool = name;
      capturedArgs = args;
      return { content: [{ type: "text", text: "# Example Domain" }] };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(capturedTool, "fetch_webpage_markdown");
  assert.equal(capturedArgs.url, "https://example.org");
  assert.equal(result.output.includes("Example Domain"), true);
});

test("normalizeUsageForClient hides zero usage and zero cache while preserving real stats", () => {
  assert.equal(
    normalizeUsageForClient({
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      cachedTokens: 0,
    }),
    undefined
  );

  const realNoCache = normalizeUsageForClient({
    promptTokens: 1450,
    completionTokens: 120,
    totalTokens: 1570,
    cachedTokens: 0,
    durationMs: 2000,
  });
  assert.ok(realNoCache);
  assert.equal(realNoCache.contextTokens, 1450);
  assert.equal("cachedTokens" in realNoCache, false);
  assert.equal("cacheReadTokens" in realNoCache, false);
  assert.equal(realNoCache.tokensPerSec, 60);

  const realWithCache = normalizeUsageForClient({
    promptTokens: 10000,
    completionTokens: 200,
    totalTokens: 10200,
    cachedTokens: 7500,
    durationMs: 4000,
  });
  assert.ok(realWithCache);
  assert.equal(realWithCache.cacheReadTokens, 7500);
  assert.equal(realWithCache.tokensPerSec, 50);
});

test("StreamingToolCallFilter strips [Tool: search_web] and fenced/special-token leaks across chunks while keeping markdown links", () => {
  const filter = new StreamingToolCallFilter();
  const chunks = [
    "[To",
    "ol: search_web]\n",
    "Here is the answer.\n",
    '[Tool Call: search_web({"items": [1, 2]})]',
    '\n```tool_call\n{"name":"search_web"}\n```\n',
    "<tool_use>raw</tool_use><|call|>noop<|/call|>",
    "See [Tools](https://example.com) for docs.",
  ];
  let emitted = "";
  for (const chunk of chunks) {
    emitted += filter.push(chunk);
  }
  emitted += filter.flush();
  assert.equal(emitted.includes("[Tool:"), false);
  assert.equal(emitted.includes("[Tool Call:"), false);
  assert.equal(emitted.includes("```tool_call"), false);
  assert.equal(emitted.includes("<tool_use>"), false);
  assert.equal(emitted.includes("<|call|>"), false);
  assert.equal(emitted.includes("Here is the answer."), true);
  assert.equal(emitted.includes("See [Tools](https://example.com) for docs."), true);
});
