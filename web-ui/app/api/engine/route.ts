import { NextRequest, NextResponse } from "next/server";
import {
  clearEngineContextBudgetCache,
  deriveContextBudget,
  parseEngineMaxContext,
} from "@/lib/engineContextBudget";

export const dynamic = "force-dynamic";

function getSupervisorUrl(): string {
  return (
    process.env.LLM_SUPERVISOR_URL ||
    process.env.LLAMACPP_CONTROL_URL ||
    process.env.LLM_BASE_URL ||
    process.env.LLAMACPP_BASE_URL ||
    "http://127.0.0.1:11434"
  );
}

function getSupervisorToken(): string {
  return process.env.LLM_SUPERVISOR_TOKEN || "local-sandbox-token-2026";
}

export async function GET() {
  const supervisorUrl = getSupervisorUrl();
  const token = getSupervisorToken();

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (token) {
      headers["X-Control-Token"] = token;
    }

    const res = await fetch(`${supervisorUrl}/control/status`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (!res.ok) {
      // If the supervisor doesn't have /control/status (e.g. a plain
      // llama.cpp server), probe /health directly.
      try {
        const healthRes = await fetch(`${supervisorUrl}/health`, { method: "GET" }).catch(
          () => null
        );
        if (healthRes && healthRes.ok) {
          const healthData = await healthRes.json().catch(() => ({}));
          // llama.cpp's /health answers { status: "ok" } once the model is
          // loaded and serving; it carries no `loaded` flag. An OK health
          // probe therefore means "running" — only an explicit loaded:false
          // or a non-ok status means the engine is still starting.
          const status =
            typeof healthData.loaded === "boolean"
              ? healthData.loaded
                ? "running"
                : "starting"
              : healthData.status === "ok"
                ? "running"
                : "starting";
          // /health carries no model identity; /v1/models on the same base
          // reports the loaded model and its owner (e.g. "llamacpp").
          let engineModel: string | null = healthData.model ?? null;
          let engineName: string | null = healthData.engine || healthData.backend || null;
          let modelsMaxContext: number | null = null;
          try {
            const modelsRes = await fetch(`${supervisorUrl}/v1/models`, {
              method: "GET",
              headers: { Accept: "application/json" },
            }).catch(() => null);
            if (modelsRes && modelsRes.ok) {
              const modelsData = await modelsRes.json().catch(() => null);
              const firstModel = Array.isArray(modelsData?.data) ? modelsData.data[0] : undefined;
              if (firstModel) {
                if (!engineModel && typeof firstModel.id === "string" && firstModel.id) {
                  engineModel = firstModel.id;
                }
                if (!engineName && typeof firstModel.owned_by === "string" && firstModel.owned_by) {
                  engineName =
                    firstModel.owned_by === "llamacpp" ? "llama.cpp" : firstModel.owned_by;
                }
                const metaCtx = firstModel.meta?.n_ctx;
                if (typeof metaCtx === "number" && metaCtx > 0) {
                  modelsMaxContext = metaCtx;
                }
              }
            }
          } catch {}
          const rawMaxContext = parseEngineMaxContext(healthData) ?? modelsMaxContext;
          const derived = deriveContextBudget(rawMaxContext);
          return NextResponse.json({
            status,
            reachable: true,
            engine: engineName || "OpenAI-compatible server",
            backend: healthData.backend ?? engineName,
            model: engineModel,
            vram_mb: typeof healthData.vram_mb === "number" ? healthData.vram_mb : null,
            uptime_s: typeof healthData.uptime_s === "number" ? healthData.uptime_s : null,
            pid: healthData.pid ?? null,
            max_context: rawMaxContext ?? derived.contextWindowTokens,
            budget_tokens: derived.budgetTokens,
            trigger_tokens: derived.compactionTriggerTokens,
            budget_source: derived.source,
          });
        }
      } catch {}

      const errorText = await res.text().catch(() => "");
      return NextResponse.json(
        {
          status: "unknown",
          reachable: true,
          error: `Supervisor returned ${res.status}: ${errorText}`,
        },
        { status: res.status }
      );
    }

    const data = await res.json();
    const rawMaxContext = parseEngineMaxContext(data);
    const derived = deriveContextBudget(rawMaxContext);
    return NextResponse.json({
      reachable: true,
      ...data,
      model: data.model ?? null,
      vram_mb: typeof data.vram_mb === "number" ? data.vram_mb : null,
      max_context: rawMaxContext ?? derived.contextWindowTokens,
      budget_tokens: derived.budgetTokens,
      trigger_tokens: derived.compactionTriggerTokens,
      budget_source: derived.source,
    });
  } catch (err: unknown) {
    const fallback = deriveContextBudget(null, "Supervisor offline");
    return NextResponse.json({
      status: "stopped",
      reachable: false,
      error: `Supervisor offline: ${err instanceof Error ? err.message : String(err)}`,
      engine: null,
      model: null,
      vram_mb: null,
      uptime_s: 0,
      max_context: fallback.contextWindowTokens,
      budget_tokens: fallback.budgetTokens,
      trigger_tokens: fallback.compactionTriggerTokens,
      budget_source: fallback.source,
    });
  }
}

export async function POST(req: NextRequest) {
  const supervisorUrl = getSupervisorUrl();
  const token = getSupervisorToken();

  let body: { action?: string } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const { action } = body;
  if (!action || !["start", "stop", "restart"].includes(action)) {
    return NextResponse.json(
      { error: "Invalid action. Must be 'start', 'stop', or 'restart'." },
      { status: 400 }
    );
  }

  // Lifecycle transition may change the engine's configured max_context
  clearEngineContextBudgetCache();

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (token) {
    headers["X-Control-Token"] = token;
  }

  try {
    if (action === "restart") {
      // 1. Stop child
      await fetch(`${supervisorUrl}/control/stop`, {
        method: "POST",
        headers,
      }).catch(() => {});

      // 2. Short pause for port/process release
      await new Promise((resolve) => setTimeout(resolve, 500));

      // 3. Start child
      const startRes = await fetch(`${supervisorUrl}/control/start`, {
        method: "POST",
        headers,
      });
      const data = await startRes.json().catch(() => ({}));
      return NextResponse.json({
        success: true,
        action: "restart",
        status: data.status || "starting",
        message: "Engine restarted successfully.",
      });
    }

    if (action === "stop") {
      try {
        const { cancelActiveProjectTasks } = await import("@/lib/projects/projectRunner");
        cancelActiveProjectTasks("Engine stopped");
      } catch {}
    }

    const endpoint = action === "start" ? "/control/start" : "/control/stop";
    const res = await fetch(`${supervisorUrl}${endpoint}`, {
      method: "POST",
      headers,
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => "");
      return NextResponse.json(
        {
          success: false,
          error: `Supervisor command failed (${res.status}): ${errorText}`,
        },
        { status: res.status }
      );
    }

    const data = await res.json().catch(() => ({}));
    return NextResponse.json({
      success: true,
      action,
      status: data.status || (action === "start" ? "starting" : "stopped"),
    });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: `Could not reach supervisor at ${supervisorUrl}: ${err instanceof Error ? err.message : String(err)}`,
      },
      { status: 502 }
    );
  }
}
