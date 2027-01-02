import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { runPiChatTurn } from "../lib/chat/piChatBridge";
import { extractBrowserLaneToolCalls } from "../lib/chat/piToolCallBridge";
import { parseToolCallsFromText } from "../lib/toolParser";

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => handler(req, res, body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("CRITICAL tool execution fix: native OpenAI tool_calls + browser-mcp end-to-end", () => {
  it("advertises search_web natively, executes via browser-mcp, and returns grounded weather answer", async () => {
    const llmRequests: Array<Record<string, unknown>> = [];
    const mcpCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];

    const mockMcp = await startServer((req, res, body) => {
      assert.equal(req.url, "/mcp");
      const rpc = JSON.parse(body) as {
        id: unknown;
        method: string;
        params?: { name: string; arguments: Record<string, unknown> };
      };
      assert.equal(rpc.method, "tools/call");
      assert.ok(rpc.params);
      mcpCalls.push({ name: rpc.params.name, arguments: rpc.params.arguments });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  status: "SUCCESS",
                  query: rpc.params.arguments.query,
                  top_result_content: {
                    title: "Spanish Fort, AL Weather",
                    markdown: "Spanish Fort, AL: 50°F, clear skies, wind 6 mph N.",
                  },
                }),
              },
            ],
          },
        })
      );
    });

    const mockLlm = await startServer((req, res, body) => {
      assert.equal(req.url, "/v1/chat/completions");
      const payload = JSON.parse(body) as Record<string, unknown>;
      llmRequests.push(payload);
      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (llmRequests.length === 1) {
        // Round 1: verify native tool schemas were sent, then emit a native tool_call
        const tools = payload.tools as Array<{ function: { name: string } }> | undefined;
        assert.ok(Array.isArray(tools) && tools.length === 2);
        const names = tools.map((t) => t.function.name).sort();
        assert.deepEqual(names, ["fetch_webpage_markdown", "search_web"]);
        assert.equal(payload.tool_choice, "auto");

        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_weather_1",
                      type: "function",
                      function: {
                        name: "search_web",
                        arguments: JSON.stringify({ query: "current weather Spanish Fort AL" }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 420, completion_tokens: 24 },
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      // Round 2: verify role:"tool" result was injected and emit grounded final answer
      const msgs = payload.messages as Array<{ role: string; content?: string }>;
      const toolMsg = msgs.find((m) => m.role === "tool");
      assert.ok(toolMsg && typeof toolMsg.content === "string");
      assert.equal(toolMsg.content.includes("50°F"), true);

      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: { content: "It is currently 50°F with clear skies in Spanish Fort, AL." },
              finish_reason: null,
            },
          ],
        })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 610, completion_tokens: 18 },
        })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    try {
      const result = await runPiChatTurn({
        runId: "run_weather_e2e",
        threadId: "thread_weather_e2e",
        prompt: "What is the current weather in Spanish Fort, AL?",
        model: "swift-qwen4-35b-a3b-gsq-iq3_xxs",
        llmBaseUrl: mockLlm.url,
        llmEngine: "strata",
        browserMcpUrl: `${mockMcp.url}/mcp`,
        enableTools: true,
        maxRounds: 4,
        allowedTools: ["search_web", "fetch_webpage_markdown"],
      });

      assert.equal(result.status, "finished");
      assert.equal(llmRequests.length, 2);
      assert.equal(mcpCalls.length, 1);
      assert.equal(mcpCalls[0].name, "search_web");
      assert.equal(mcpCalls[0].arguments.query, "current weather Spanish Fort AL");
      assert.equal(
        result.shellEvents.some(
          (e) => e.type === "tool_start" && e.payload.toolName === "search_web"
        ),
        true
      );
      assert.equal(
        result.shellEvents.some(
          (e) => e.type === "tool_end" && e.payload.toolName === "search_web"
        ),
        true
      );
      assert.equal(result.finalMessage?.includes("50°F"), true);
      assert.equal(result.finalMessage?.includes("```"), false);
    } finally {
      await mockLlm.close();
      await mockMcp.close();
    }
  });

  it("parses narrated fenced search_web code blocks as defensive fallback", () => {
    const narrated =
      'Let me check the weather.\n```tool_code\nsearch_web(query="Spanish Fort AL weather", limit=3)\n```';
    const parsed = parseToolCallsFromText(narrated);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].function.name, "search_web");
    assert.equal(parsed[0].function.arguments.query, "Spanish Fort AL weather");
    assert.equal(parsed[0].function.arguments.limit, 3);

    const extracted = extractBrowserLaneToolCalls(narrated);
    assert.equal(extracted.calls.length, 1);
    assert.equal(extracted.cleanText.includes("```tool_code"), false);

    const pyNarrated = '```python\nsearch_web("weather Mobile AL")\n```';
    const pyParsed = parseToolCallsFromText(pyNarrated);
    assert.equal(pyParsed.length, 1);
    assert.equal(pyParsed[0].function.name, "search_web");
    assert.equal(pyParsed[0].function.arguments.query, "weather Mobile AL");
  });
});
