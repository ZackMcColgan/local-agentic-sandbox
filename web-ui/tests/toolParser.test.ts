import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeMcpUrl, parseToolCallsFromText, cleanResidualToolTags } from "../lib/toolParser";

describe("Tool Parser & URL Normalization Suite", () => {
  describe("normalizeMcpUrl", () => {
    it("appends /mcp to URLs missing it", () => {
      assert.equal(normalizeMcpUrl("http://mcp-runner:8080"), "http://mcp-runner:8080/mcp");
      assert.equal(normalizeMcpUrl("http://browser-mcp:8081"), "http://browser-mcp:8081/mcp");
      assert.equal(normalizeMcpUrl("http://localhost:8080/"), "http://localhost:8080/mcp");
    });

    it("preserves URLs that already have /mcp and migrates legacy /sse suffix", () => {
      assert.equal(normalizeMcpUrl("http://mcp-runner:8080/mcp"), "http://mcp-runner:8080/mcp");
      assert.equal(normalizeMcpUrl("http://browser-mcp:8081/mcp/"), "http://browser-mcp:8081/mcp");
      assert.equal(normalizeMcpUrl("http://mcp-runner:8080/sse"), "http://mcp-runner:8080/mcp");
      assert.equal(normalizeMcpUrl("http://browser-mcp:8081/sse/"), "http://browser-mcp:8081/mcp");
    });

    it("handles edge cases and empty URLs", () => {
      assert.equal(normalizeMcpUrl(""), "http://127.0.0.1:8080/mcp");
      assert.equal(normalizeMcpUrl("   "), "http://127.0.0.1:8080/mcp");
    });
  });

  describe("parseToolCallsFromText", () => {
    const allowedTools = new Set(["search_web", "workspace_run_command", "workspace_read_file"]);

    it("extracts Qwen XML syntax (<function=NAME><parameter=KEY>VAL</parameter></function>)", () => {
      const text = `I'll search for information.
<function=search_web>
<parameter=query>"bulk import jira stories"</parameter>
</function>`;

      const calls = parseToolCallsFromText(text, allowedTools);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].function.name, "search_web");
      assert.equal(calls[0].function.arguments.query, "bulk import jira stories");
    });

    it("extracts Qwen XML syntax with name attributes", () => {
      const text = `<function name="workspace_run_command">
<parameter name="command">npm test</parameter>
</function>`;

      const calls = parseToolCallsFromText(text, allowedTools);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].function.name, "workspace_run_command");
      assert.equal(calls[0].function.arguments.command, "npm test");
    });

    it("extracts <invoke name=...> and <function_calls> XML variants", () => {
      const allowed = new Set(["fetch_webpage_markdown", "search_web", "workspace_run_command"]);
      const text1 = `<function_calls>
<invoke name="fetch_webpage_markdown">
<parameter name="url">https://www.amazon.com</parameter>
</invoke>
</function_calls>`;
      const calls1 = parseToolCallsFromText(text1, allowed);
      assert.equal(calls1.length, 1);
      assert.equal(calls1[0].function.name, "fetch_webpage_markdown");
      assert.equal(calls1[0].function.arguments.url, "https://www.amazon.com");

      const text2 = `<invoke=search_web><parameter=query>weather spanish fort</parameter></invoke>`;
      const calls2 = parseToolCallsFromText(text2, allowed);
      assert.equal(calls2.length, 1);
      assert.equal(calls2[0].function.name, "search_web");
      assert.equal(calls2[0].function.arguments.query, "weather spanish fort");

      const text3 = `<antml:function_calls><antml:invoke name="workspace_run_command"><antml:parameter name="command" string="true">git status</antml:parameter></antml:invoke></antml:function_calls>`;
      const calls3 = parseToolCallsFromText(text3, allowed);
      assert.equal(calls3.length, 1);
      assert.equal(calls3[0].function.name, "workspace_run_command");
      assert.equal(calls3[0].function.arguments.command, "git status");

      const text4 = `<tool_call><|im_start|>function_calls><invoke name="workspace_run_command"><parameter=arguments>{"command":"ls"}</parameter></invoke>`;
      const calls4 = parseToolCallsFromText(text4, allowed);
      assert.equal(calls4.length, 1);
      assert.equal(calls4[0].function.name, "workspace_run_command");
      assert.equal(calls4[0].function.arguments.command, "ls");
    });

    it("extracts <tool_call> JSON blocks", () => {
      const text = `<tool_call>
{"name": "search_web", "arguments": {"query": "weather in Spanish Fort"}}
</tool_call>`;

      const calls = parseToolCallsFromText(text, allowedTools);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].function.name, "search_web");
      assert.equal(calls[0].function.arguments.query, "weather in Spanish Fort");
    });

    it("extracts markdown ```json ... ``` tool blocks", () => {
      const text = `Let me read the file:
\`\`\`json
{
  "name": "workspace_read_file",
  "arguments": { "path": "package.json" }
}
\`\`\``;

      const calls = parseToolCallsFromText(text, allowedTools);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].function.name, "workspace_read_file");
      assert.equal(calls[0].function.arguments.path, "package.json");
    });

    it("ignores tool calls that are not in the allowed tools set", () => {
      const text = `<function=unauthorized_tool>
<parameter=cmd>rm -rf /</parameter>
</function>`;

      const calls = parseToolCallsFromText(text, allowedTools);
      assert.equal(calls.length, 0);
    });

    it("extracts raw JSON object tool calls and supports Map for tool check", () => {
      const toolMap = new Map([["search_web", { tier: "browser" }]]);
      const text = `{"name": "search_web", "arguments": {"query": "bulk import jira"}}`;
      const calls = parseToolCallsFromText(
        text,
        toolMap as unknown as Parameters<typeof parseToolCallsFromText>[1]
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0].function.name, "search_web");
      assert.equal(calls[0].function.arguments.query, "bulk import jira");
    });

    it("returns empty array for plain conversational text", () => {
      const text =
        "Sure! Here is the best way to bulk import JIRA stories using CSV import or Jira REST API.";
      const calls = parseToolCallsFromText(text, allowedTools);
      assert.equal(calls.length, 0);
    });

    it("ignores tool calls that appear inside <think>...</think> reasoning blocks", () => {
      const text = `<think>
I should check if workspace_read_file is available.
<function=workspace_read_file>
<parameter=path>test.txt</parameter>
</function>
Actually, I don't need to read any files.
</think>
I will answer the user's question directly without reading files.`;
      const calls = parseToolCallsFromText(text, allowedTools);
      assert.equal(calls.length, 0, "Tool calls inside <think> must not be parsed");
    });

    it("recovers raw text content inside <function=NAME>...</function> to primary parameter", () => {
      const allowed = new Set(["fetch_webpage_markdown", "search_web", "workspace_read_file"]);
      const text1 = `<function=fetch_webpage_markdown>https://wttr.in/Spanish+Fort</function>`;
      const calls1 = parseToolCallsFromText(text1, allowed);
      assert.equal(calls1.length, 1);
      assert.equal(calls1[0].function.name, "fetch_webpage_markdown");
      assert.equal(calls1[0].function.arguments.url, "https://wttr.in/Spanish+Fort");

      const text2 = `<function=search_web>weather tomorrow in spanish fort al</function>`;
      const calls2 = parseToolCallsFromText(text2, allowed);
      assert.equal(calls2.length, 1);
      assert.equal(calls2[0].function.name, "search_web");
      assert.equal(calls2[0].function.arguments.query, "weather tomorrow in spanish fort al");
    });

    it("recovers string arguments inside <tool_call> JSON blocks to primary parameter", () => {
      const allowed = new Set(["fetch_webpage_markdown"]);
      const text = `<tool_call>
{"name": "fetch_webpage_markdown", "arguments": "https://wttr.in/Spanish+Fort"}
</tool_call>`;
      const calls = parseToolCallsFromText(text, allowed);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].function.name, "fetch_webpage_markdown");
      assert.equal(calls[0].function.arguments.url, "https://wttr.in/Spanish+Fort");
    });
  });

  describe("cleanResidualToolTags", () => {
    it("strips XML and tool_call tags leaving conversational text intact", () => {
      const text = `Thinking...
<function=search_web>
<parameter=query>"test"</parameter>
</function>
Here is what I found for you.`;

      const cleaned = cleanResidualToolTags(text);
      assert.ok(!cleaned.includes("<function"));
      assert.ok(!cleaned.includes("</function>"));
      assert.ok(cleaned.includes("Here is what I found for you."));
    });

    it("handles text consisting solely of tool tags without throwing", () => {
      const text = `<tool_call>{"name": "search_web", "arguments": {}}</tool_call>`;
      const cleaned = cleanResidualToolTags(text);
      assert.equal(cleaned, "");
    });

    it("strips <invoke>, <function_calls>, and unclosed <invoke tags leaving prose intact", () => {
      const text = `Checking now.\n<function_calls>\n<invoke name="search_web">\n<parameter name="query">hello</parameter>\n</invoke>\n</function_calls>\nAll done.`;
      const cleaned = cleanResidualToolTags(text);
      assert.equal(cleaned.includes("<invoke"), false);
      assert.equal(cleaned.includes("<function_calls"), false);
      assert.equal(cleaned.includes("Checking now."), true);
      assert.equal(cleaned.includes("All done."), true);

      const unclosed = `Working on it <invoke name="fetch_webpage_markdown"><parameter name="url">https://example.com`;
      assert.equal(cleanResidualToolTags(unclosed), "Working on it");
    });

    it("strips [Tool: search_web] and all other bracketed, special-token, XML, and fenced tool leak formats", () => {
      const leaked = [
        "[Tool: search_web]",
        "Here is the weather forecast for Spanish Fort, AL.",
        '[Tool Call: search_web(query="spanish fort weather")]',
        "[Tool Result: search_web (spanish fort weather)]",
        "[Calling tool: fetch_webpage_markdown]",
        "<tool_use><name>search_web</name></tool_use>",
        '<|tool_call|>{"name":"search_web"}<|/tool_call|>',
        "<|call|>search_web()<|/call|>",
        '```tool_call\n{"name":"search_web"}\n```',
        "Check [Tools](https://example.com/tools) for more details.",
      ].join("\n");

      const cleaned = cleanResidualToolTags(leaked);
      assert.equal(cleaned.includes("[Tool:"), false);
      assert.equal(cleaned.includes("[Tool Call:"), false);
      assert.equal(cleaned.includes("[Tool Result:"), false);
      assert.equal(cleaned.includes("[Calling tool:"), false);
      assert.equal(cleaned.includes("<tool_use>"), false);
      assert.equal(cleaned.includes("<|tool_call|>"), false);
      assert.equal(cleaned.includes("<|call|>"), false);
      assert.equal(cleaned.includes("```tool_call"), false);
      assert.equal(cleaned.includes("Here is the weather forecast for Spanish Fort, AL."), true);
      assert.equal(
        cleaned.includes("Check [Tools](https://example.com/tools) for more details."),
        true
      );

      // Unclosed trailing bracketed marker during streaming
      assert.equal(cleanResidualToolTags("Looking up now [Tool: search_web"), "Looking up now");
    });

    it("parses bracketed tool calls with arguments while ignoring bare [Tool: search_web] echoes", () => {
      const allowed = new Set(["search_web", "fetch_webpage_markdown"]);
      assert.equal(parseToolCallsFromText("[Tool: search_web]", allowed).length, 0);

      const withKv = parseToolCallsFromText(
        '[Tool: search_web(query="spanish fort al weather")]',
        allowed
      );
      assert.equal(withKv.length, 1);
      assert.equal(withKv[0].function.name, "search_web");
      assert.equal(withKv[0].function.arguments.query, "spanish fort al weather");

      const withJson = parseToolCallsFromText(
        '[Tool Call: fetch_webpage_markdown {"url": "https://example.com"}]',
        allowed
      );
      assert.equal(withJson.length, 1);
      assert.equal(withJson[0].function.name, "fetch_webpage_markdown");
      assert.equal(withJson[0].function.arguments.url, "https://example.com");
    });
  });
});
