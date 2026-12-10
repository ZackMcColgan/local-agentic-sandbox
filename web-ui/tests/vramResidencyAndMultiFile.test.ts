import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

// 1. Residency and Model Constants
import {
  PINNED_KEEP_ALIVE,
  planResidency,
  fetchModelSizes,
  fetchLoadedModels,
  enforceResidency,
  unloadAllModelsWithResult,
} from "../lib/subagents/residency";
import { DEFAULT_PRIMARY_MODEL } from "../config/models";

// 2. LLM Client thinking budget
import { createOllamaGenerate, getThinkingBudget } from "../lib/subagents/llmClient";

describe("Sprint A1 — Zero VRAM Eviction & Multi-File Iterative Builder Suite", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...savedEnv };
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  describe("Task 1: VRAM Residency & Non-Eviction Policy (Override 2)", () => {
    it("PINNED_KEEP_ALIVE prefers -1 for indefinite VRAM residency", () => {
      assert.equal(
        PINNED_KEEP_ALIVE,
        -1,
        "PINNED_KEEP_ALIVE must prefer -1 (indefinite residency)"
      );
    });

    it("fetchModelSizes normalizes model names stripping :latest and indexes by both", async () => {
      const mockFetch: typeof fetch = async () => {
        return new Response(
          JSON.stringify({
            models: [
              { name: "swift-15-27b-mtp:latest", size: 18_000_000_000 },
              { name: "gemma4:e4b", size: 4_000_000_000 },
            ],
          }),
          { status: 200 }
        );
      };

      const sizes = await fetchModelSizes("http://mock-ollama", mockFetch);
      assert.equal(sizes["swift-15-27b-mtp:latest"], 18_000_000_000);
      assert.equal(sizes["swift-15-27b-mtp"], 18_000_000_000, "Must be indexed without :latest");
      assert.equal(sizes["gemma4:e4b"], 4_000_000_000);
    });

    it("fetchLoadedModels normalizes model names stripping :latest", async () => {
      const mockFetch: typeof fetch = async () => {
        return new Response(
          JSON.stringify({
            models: [{ name: "swift-15-27b-mtp:latest", size_vram: 18_000_000_000 }],
          }),
          { status: 200 }
        );
      };

      const loaded = await fetchLoadedModels("http://mock-ollama", mockFetch);
      assert.ok(
        loaded.some(
          (m) =>
            m.name === "swift-15-27b-mtp" ||
            (m as { name: string; baseName?: string }).baseName === "swift-15-27b-mtp"
        )
      );
    });

    it("planResidency always pins DEFAULT_PRIMARY_MODEL even if sizes lookup was skipped or unknown", () => {
      const plan = planResidency({
        roster: { builder: DEFAULT_PRIMARY_MODEL },
        modelSizes: {}, // Empty sizes map (lookup skipped or unindexed)
        vramBudgetBytes: 24 * 1024 ** 3,
      });

      assert.ok(
        plan.pinned.includes(DEFAULT_PRIMARY_MODEL),
        `DEFAULT_PRIMARY_MODEL (${DEFAULT_PRIMARY_MODEL}) must always be pinned in planResidency`
      );
    });

    it("Behavioral assertion: swift-15-27b-mtp is not evicted across consecutive prompts in /api/ps", async () => {
      let residentModels: { name: string; size_vram: number }[] = [
        { name: "swift-15-27b-mtp", size_vram: 18_000_000_000 },
      ];

      const mockFetch: typeof fetch = async (url, init) => {
        const urlStr = String(url);
        if (urlStr.endsWith("/api/ps")) {
          return new Response(JSON.stringify({ models: residentModels }), { status: 200 });
        }
        if (urlStr.endsWith("/api/generate") || urlStr.endsWith("/api/chat")) {
          const body = JSON.parse(String(init?.body || "{}"));
          // If a call specifies keep_alive: 0, it unloads
          if (body.keep_alive === 0) {
            residentModels = residentModels.filter((m) => m.name !== body.model);
          } else if (body.model) {
            // If another model is loaded in single-slot runner, it displaces the previous model
            if (body.model !== "swift-15-27b-mtp" && body.model !== "swift-15-27b-mtp:latest") {
              residentModels = [{ name: body.model, size_vram: 4_000_000_000 }];
            }
          }
          return new Response(JSON.stringify({ response: "ok", message: { content: "ok" } }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 200 });
      };

      // Before run
      const before = await fetchLoadedModels("http://mock-ollama", mockFetch);
      assert.ok(before.some((m) => m.name.includes("swift-15-27b-mtp")));

      // Enforce residency with pinned model
      const plan = planResidency({
        roster: { builder: "swift-15-27b-mtp" },
        modelSizes: { "swift-15-27b-mtp": 18_000_000_000 },
        vramBudgetBytes: 24 * 1024 ** 3,
      });
      await enforceResidency(plan, "http://mock-ollama", mockFetch);

      // Verify still resident
      const afterPrompt1 = await fetchLoadedModels("http://mock-ollama", mockFetch);
      assert.ok(
        afterPrompt1.some((m) => m.name.includes("swift-15-27b-mtp")),
        "Must be resident after prompt 1"
      );

      // Consecutive prompt
      await enforceResidency(plan, "http://mock-ollama", mockFetch);
      const afterPrompt2 = await fetchLoadedModels("http://mock-ollama", mockFetch);
      assert.ok(
        afterPrompt2.some((m) => m.name.includes("swift-15-27b-mtp")),
        "Must remain resident after prompt 2"
      );
    });

    it("chat/route.ts routes auto mode to DEFAULT_PRIMARY_MODEL directly without gemma4:e4b triage swap", () => {
      const chatRoutePath = fs.existsSync(
        path.resolve(process.cwd(), "web-ui/app/api/chat/route.ts")
      )
        ? path.resolve(process.cwd(), "web-ui/app/api/chat/route.ts")
        : path.resolve(process.cwd(), "app/api/chat/route.ts");
      const content =
        fs.readFileSync(chatRoutePath, "utf8") +
        "\n" +
        fs.readFileSync(
          path.resolve(path.dirname(chatRoutePath), "../../../lib/chat/roundLoop.ts"),
          "utf8"
        );

      // Verify no triageComplexity call swapping model in auto mode
      assert.ok(
        !content.includes("triageComplexityResult = await triageComplexity"),
        "chat/route.ts must not call triageComplexity in auto mode (swaps gemma4:e4b into VRAM)"
      );

      // Verify flash mode does not swap to gemma4:e4b
      assert.ok(
        !content.includes('activeModel = "gemma4:e4b"'),
        "chat/route.ts must not route flash mode to gemma4:e4b"
      );

      // Verify auto/pro routes to DEFAULT_MODEL / DEFAULT_PRIMARY_MODEL directly
      assert.ok(
        content.includes("activeModel = DEFAULT_PRIMARY_MODEL;") ||
          content.includes("activeModel = DEFAULT_MODEL;"),
        "chat/route.ts must route auto mode directly to DEFAULT_MODEL / DEFAULT_PRIMARY_MODEL"
      );

      // Verify 2-consecutive-failures auto-escalation path is retained
      assert.ok(
        content.includes("consecutiveFailures >= 2"),
        "chat/route.ts must retain 2-consecutive-failures auto-escalation path"
      );

      // Verify keep_alive: -1 on chat payload
      assert.ok(
        content.includes("keep_alive: -1"),
        "chat/route.ts must send keep_alive: -1 in llmPayload"
      );

      // Verify searchOracleCodebase is called directly without embedding swap
      assert.ok(
        content.includes("searchOracleCodebase(userPrompt)"),
        "chat/route.ts must wire searchOracleCodebase directly without dead embedding swap"
      );
    });

    it("unloadAllModelsWithResult returns not_applicable when engine does not support unload (404 on /api/ps)", async () => {
      process.env.LLM_ENGINE = "ollama";
      const mockFetch: typeof fetch = async () => new Response("Not Found", { status: 404 });
      const res = await unloadAllModelsWithResult("http://mock-openai-server", mockFetch);
      assert.equal(res.status, "not_applicable");
      assert.deepEqual(res.unloaded, []);
      assert.ok(
        (res.reason || "").toLowerCase().includes("not applicable"),
        `Expected 'not applicable' reason, got: ${res.reason}`
      );
    });

    it("unloadAllModelsWithResult returns not_applicable for llamacpp engine", async () => {
      process.env.LLM_ENGINE = "llamacpp";
      const res = await unloadAllModelsWithResult("http://mock-llamacpp");
      assert.equal(res.status, "not_applicable");
      assert.deepEqual(res.unloaded, []);
    });
  });

  describe("Task 2: Decoupled Thinking Token Budget", () => {
    it("getThinkingBudget returns 1024 for fast, 4096 for balanced, 8192 for deep", () => {
      assert.equal(getThinkingBudget("fast"), 1024);
      assert.equal(getThinkingBudget("low"), 1024);
      assert.equal(getThinkingBudget("balanced"), 4096);
      assert.equal(getThinkingBudget("medium"), 4096);
      assert.equal(getThinkingBudget("deep"), 8192);
      assert.equal(getThinkingBudget("xhigh"), 8192);
    });

    it("createOllamaGenerate adds thinking budget on top of requested num_predict", async () => {
      // Force the Ollama HTTP path (bypasses any sandbox LLM_ENGINE= strata/llamacpp routing)
      process.env.LLM_ENGINE = "ollama";
      delete process.env.LLAMACPP_BASE_URL;

      let sentOptions: { num_predict?: number } | null = null;
      const mockFetch: typeof fetch = async (url, init) => {
        const body = JSON.parse(String(init?.body || "{}"));
        sentOptions = body.options;
        return new Response(JSON.stringify({ response: "console.log('done');" }), { status: 200 });
      };

      const generate = createOllamaGenerate({ fetchImpl: mockFetch });
      await generate({
        model: "swift-15-27b-mtp",
        prompt: "write code",
        options: { num_predict: 2048 },
        reasoningEffort: "fast",
      } as unknown as Parameters<typeof generate>[0]);

      assert.ok(sentOptions, "Ollama request options must be sent");
      const capturedOptions = sentOptions as { num_predict?: number };
      // 2048 requested + 1024 thinking budget = 3072
      assert.equal(
        capturedOptions.num_predict,
        3072,
        `num_predict must add thinking budget on top: expected 3072, got ${capturedOptions.num_predict}`
      );
    });
  });
});
