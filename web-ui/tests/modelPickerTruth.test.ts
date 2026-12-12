import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { Window } from "happy-dom";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { getModelProfile, isReasoningEffortSupported } from "../config/models";
import { resolveEffectiveReasoningEffort } from "../lib/chatUtils";
import { ModelBottomSheet } from "../components/ModelBottomSheet";
import { GET } from "../app/api/engine/route";

// Dec 4, 2026: the sandbox serves exactly one model — Qwen4-35B-A3B Q4_K_M —
// from the local llama.cpp engine. The model picker, the model's effort
// profile, and the engine card must all reflect that live state instead of
// the retired preset roster and the old engine label.
const QWEN4_ID = "qwen4-35b-a3b-q4_k_m";

describe("Qwen4 model profile (engine truth)", () => {
  it("has a profile for the installed Qwen4 model", () => {
    const profile = getModelProfile(QWEN4_ID);
    assert.ok(profile, "qwen4-35b-a3b-q4_k_m profile must exist");
    assert.equal(profile?.supportsReasoningEffort, true);
    assert.equal(isReasoningEffortSupported(QWEN4_ID), true);
  });

  it("defaults reasoning effort to high for Qwen4 threads", () => {
    assert.equal(getModelProfile(QWEN4_ID)?.defaultReasoningEffort, "xhigh");
    assert.equal(resolveEffectiveReasoningEffort(QWEN4_ID, undefined), "xhigh");
  });

  it("an explicitly requested effort still wins over the Qwen4 default", () => {
    assert.equal(resolveEffectiveReasoningEffort(QWEN4_ID, "low"), "low");
    assert.equal(resolveEffectiveReasoningEffort(QWEN4_ID, "medium"), "medium");
    assert.equal(resolveEffectiveReasoningEffort(QWEN4_ID, "high"), "high");
    assert.equal(resolveEffectiveReasoningEffort(QWEN4_ID, "xhigh"), "xhigh");
  });

  it("carries plain, accurate picker metadata", () => {
    const profile = getModelProfile(QWEN4_ID);
    assert.ok(profile?.name.includes("Qwen4"), "profile name must name the model plainly");
    assert.ok(
      typeof profile?.subtitle === "string" && profile.subtitle.length > 0,
      "profile must carry a short picker subtitle"
    );
  });
});

function setupDom() {
  const win = new Window({ url: "http://localhost/" });
  const g = globalThis as unknown as {
    window: Window;
    document: Window["document"];
    KeyboardEvent: Window["KeyboardEvent"];
  };
  g.window = win;
  g.document = win.document;
  g.KeyboardEvent = win.KeyboardEvent;
  win.document.body.innerHTML = "<div id='root'></div>";
  return { window: win };
}

async function renderSheet(
  container: HTMLElement,
  props: Record<string, unknown>,
  enginePayload: Record<string, unknown>
) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(enginePayload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as unknown as typeof fetch;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        React.createElement(ModelBottomSheet, {
          isOpen: true,
          onClose: () => {},
          selectedModel: QWEN4_ID,
          onModelChange: () => {},
          reasoningEffort: "medium",
          onReasoningEffortChange: () => {},
          ...props,
        })
      );
    });
    // Let the /api/engine fetch effect settle.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    return { root, origFetch };
  } catch (err) {
    globalThis.fetch = origFetch;
    throw err;
  }
}

async function teardownSheet(root: { unmount: () => void }, origFetch: typeof fetch, win: Window) {
  await act(async () => root.unmount());
  globalThis.fetch = origFetch;
  win.close();
}

const RUNNING_ENGINE = {
  status: "running",
  reachable: true,
  engine: "llama.cpp",
  backend: "llama.cpp",
  model: QWEN4_ID,
  vram_mb: null,
};

describe("ModelBottomSheet roster follows the live engine", () => {
  it("lists only the models the engine reports as installed", async () => {
    const dom = setupDom();
    const container = dom.window.document.getElementById("root")! as unknown as HTMLElement;
    const { root, origFetch } = await renderSheet(
      container,
      { installedModels: [QWEN4_ID] },
      RUNNING_ENGINE
    );
    try {
      const dialog = container.querySelector('[role="dialog"]');
      assert.ok(dialog, "sheet dialog must render");
      const text = dialog!.textContent || "";
      assert.ok(text.includes("Qwen4 35B-A3B"), "installed Qwen4 entry must be listed by name");
      assert.ok(!text.includes("Flash-Next"), "retired Flash-Next must not be selectable");
      assert.ok(!text.includes("Swift-1.5"), "retired Swift-1.5 must not be selectable");
      assert.ok(!text.includes("gemma4:e4b"), "uninstalled gemma4:e4b must not be selectable");
      assert.ok(!text.includes("Gyro-S"), "retired Gyro-S entries must not appear");
    } finally {
      await teardownSheet(root, origFetch, dom.window);
    }
  });

  it("shows an honest empty state when the engine reports no models", async () => {
    const dom = setupDom();
    const container = dom.window.document.getElementById("root")! as unknown as HTMLElement;
    const { root, origFetch } = await renderSheet(
      container,
      { installedModels: [] },
      RUNNING_ENGINE
    );
    try {
      const dialog = container.querySelector('[role="dialog"]');
      const text = dialog?.textContent || "";
      assert.ok(
        text.includes("No models reported by the engine"),
        "empty roster must be stated plainly"
      );
      assert.ok(!text.includes("Flash-Next"), "no preset may appear when nothing is installed");
    } finally {
      await teardownSheet(root, origFetch, dom.window);
    }
  });

  it("a future installed model appears without a code change", async () => {
    const dom = setupDom();
    const container = dom.window.document.getElementById("root")! as unknown as HTMLElement;
    const { root, origFetch } = await renderSheet(
      container,
      { installedModels: ["future-model:7b"] },
      RUNNING_ENGINE
    );
    try {
      const dialog = container.querySelector('[role="dialog"]');
      const text = dialog?.textContent || "";
      assert.ok(
        text.includes("future-model:7b"),
        "engine-reported models must appear even without a preset profile"
      );
    } finally {
      await teardownSheet(root, origFetch, dom.window);
    }
  });
});

describe("ModelBottomSheet engine card follows /api/engine", () => {
  it("shows the running llama.cpp engine and its loaded model, with no Start button", async () => {
    const dom = setupDom();
    const container = dom.window.document.getElementById("root")! as unknown as HTMLElement;
    const { root, origFetch } = await renderSheet(
      container,
      { installedModels: [QWEN4_ID] },
      RUNNING_ENGINE
    );
    try {
      const dialog = container.querySelector('[role="dialog"]');
      const text = dialog?.textContent || "";
      assert.ok(text.includes("llama.cpp"), "card must name the engine the API reports");
      assert.ok(text.includes("Running"), "card must show the running state");
      assert.ok(text.includes(QWEN4_ID), "card must show the loaded model");
      assert.ok(!text.includes("Strata"), "the retired engine label must not appear");
      assert.ok(!text.includes("VRAM Unknown"), "unreported VRAM must be omitted, not faked");
      assert.ok(!text.includes("Start Engine"), "no Start button while the engine is running");
    } finally {
      await teardownSheet(root, origFetch, dom.window);
    }
  });

  it("shows Stopped with a Start button when the engine reports stopped", async () => {
    const dom = setupDom();
    const container = dom.window.document.getElementById("root")! as unknown as HTMLElement;
    const { root, origFetch } = await renderSheet(
      container,
      { installedModels: [] },
      { status: "stopped", reachable: false, engine: "llama.cpp", model: null, vram_mb: null }
    );
    try {
      const dialog = container.querySelector('[role="dialog"]');
      const text = dialog?.textContent || "";
      assert.ok(text.includes("Stopped"), "card must show the stopped state");
      assert.ok(text.includes("Start Engine"), "Start is offered only when stopped");
      assert.ok(!text.includes("Starting…"), "a stopped engine is not 'Starting…'");
    } finally {
      await teardownSheet(root, origFetch, dom.window);
    }
  });
});

describe("/api/engine health fallback against a plain llama.cpp server", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.LLM_SUPERVISOR_URL = "http://127.0.0.1:11434";
    process.env.LLM_SUPERVISOR_TOKEN = "test-token-xyz";
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
  });

  it("maps /health {status:'ok'} to running and fills engine + model from /v1/models", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/control/status")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: QWEN4_ID,
                owned_by: "llamacpp",
                meta: { n_ctx: 131072 },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof globalThis.fetch;

    const res = await GET();
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.status, "running", "an OK health probe means the engine is running");
    assert.equal(json.reachable, true);
    assert.equal(json.model, QWEN4_ID);
    assert.equal(json.engine, "llama.cpp");
    assert.equal(json.vram_mb, null, "VRAM stays null when the engine does not report it");
    assert.equal(json.max_context, 131072);
  });

  it("still reports running with a null model when /v1/models is unavailable", async () => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/control/status")) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof globalThis.fetch;

    const res = await GET();
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.status, "running");
    assert.equal(json.reachable, true);
    assert.equal(json.model, null);
    assert.equal(json.vram_mb, null);
  });
});
