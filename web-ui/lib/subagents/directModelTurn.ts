import { DEFAULT_PRIMARY_MODEL } from "../../config/models";
import { createLlmGenerate, stripCodeFence, type GenerateFn } from "./llmClient";
import { extractGenerateUsage, type WorkerUsageEvent } from "./workerPool";
import { runFinishGate } from "./directFinishGate";
import { recordBuilderActivity, type BuilderActivityPhase } from "./builderActivity";
import { touchActiveTurn, ThreadStore } from "../threads/threadStore";
import type { DirectLoopEvent, DirectLoopHooks, DirectTurnPlan } from "./directLoop";
import type { Milestone, TaskManifest } from "./types";

/**
 * Production hooks for the anchored direct loop (TASK_EXECUTOR_MODE=direct).
 *
 * Reuses the product's existing in-product model client (`createLlmGenerate` from
 * `llmClient.ts`, the same client used by `BuilderWorker` / `stepExecutor.ts`),
 * wires `finish` to `runFinishGate`, and bridges `emit` onto the unified thread
 * stream (`recordBuilderActivity`, `touchActiveTurn`, `task.journal`, and
 * `ThreadStore.upsertTaskProgress`).
 */

export interface DirectSamplingOptions {
  temperature: number;
  top_p: number;
  top_k: number;
  min_p: number;
  presence_penalty: number;
  repetition_penalty: number;
}

export const DEFAULT_DIRECT_SAMPLING_OPTIONS: Readonly<DirectSamplingOptions> = {
  temperature: 0.6,
  top_p: 0.95,
  top_k: 20,
  min_p: 0.0,
  presence_penalty: 1.0,
  repetition_penalty: 1.0,
};

function parseSamplingNumber(
  raw: string | undefined,
  fallback: number,
  bounds?: { integer?: boolean; min?: number; max?: number }
): number {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  if (bounds?.integer && !Number.isInteger(parsed)) return fallback;
  if (bounds?.min !== undefined && parsed < bounds.min) return fallback;
  if (bounds?.max !== undefined && parsed > bounds.max) return fallback;
  return parsed;
}

/**
 * Resolves per-request sampling options for the direct loop's modelTurn.
 * Each field is env-overridable via `DIRECT_SAMPLING_*` for post-deploy A/B runs
 * and falls back defensively to the built-in primary defaults when unset or invalid.
 */
export function resolveDirectSamplingOptions(
  env: Record<string, string | undefined> = process.env
): DirectSamplingOptions {
  return {
    temperature: parseSamplingNumber(
      env.DIRECT_SAMPLING_TEMPERATURE,
      DEFAULT_DIRECT_SAMPLING_OPTIONS.temperature,
      { min: 0 }
    ),
    top_p: parseSamplingNumber(env.DIRECT_SAMPLING_TOP_P, DEFAULT_DIRECT_SAMPLING_OPTIONS.top_p, {
      min: 0,
      max: 1,
    }),
    top_k: parseSamplingNumber(env.DIRECT_SAMPLING_TOP_K, DEFAULT_DIRECT_SAMPLING_OPTIONS.top_k, {
      integer: true,
      min: 0,
    }),
    min_p: parseSamplingNumber(env.DIRECT_SAMPLING_MIN_P, DEFAULT_DIRECT_SAMPLING_OPTIONS.min_p, {
      min: 0,
      max: 1,
    }),
    presence_penalty: parseSamplingNumber(
      env.DIRECT_SAMPLING_PRESENCE_PENALTY,
      DEFAULT_DIRECT_SAMPLING_OPTIONS.presence_penalty,
      { min: -2, max: 2 }
    ),
    repetition_penalty: parseSamplingNumber(
      env.DIRECT_SAMPLING_REPETITION_PENALTY,
      DEFAULT_DIRECT_SAMPLING_OPTIONS.repetition_penalty,
      { min: 0 }
    ),
  };
}

export interface DirectModelTurnUsage {
  rounds: number;
  promptTokens: number;
  outputTokens: number;
  roundPromptTokens: number[];
  model: string;
}

export interface ProductionDirectModelTurnOptions {
  goal: string;
  cwd: string;
  taskId: string;
  model?: string;
  scope?: string;
  signal?: AbortSignal;
  /** Optional model transport override for tests; defaults to createLlmGenerate(). */
  generate?: GenerateFn;
  /** Live per-turn token usage observer. */
  onUsage?: (usage: WorkerUsageEvent) => void;
  /** Optional env override for sampling parameters; defaults to process.env. */
  env?: Record<string, string | undefined>;
}

export interface DirectStreamEmitterOptions {
  task: TaskManifest;
  milestone?: Milestone;
  threadId?: string;
  threadsDirectory?: string;
  onPersist?: () => void;
}

export interface ProductionDirectHooksOptions {
  task: TaskManifest;
  cwd: string;
  milestone?: Milestone;
  model?: string;
  signal?: AbortSignal;
  generate?: GenerateFn;
  onUsage?: (usage: WorkerUsageEvent) => void;
  threadsDirectory?: string;
  onPersist?: () => void;
  overrides?: Partial<DirectLoopHooks>;
}

/**
 * Builds the task goal string passed to the direct loop's turn planner from the
 * task manifest (and active milestone when executing inside the milestone loop).
 */
export function buildDirectTaskGoal(task: TaskManifest, milestone?: Milestone): string {
  const parts: string[] = [];
  if (task.goal && task.goal.trim()) {
    parts.push(`Task Goal: ${task.goal.trim()}`);
  }
  if (milestone) {
    parts.push(`Milestone ${milestone.id}: ${milestone.title}`);
    if (milestone.description && milestone.description.trim()) {
      parts.push(`Description: ${milestone.description.trim()}`);
    }
    if (Array.isArray(milestone.plannedFiles) && milestone.plannedFiles.length > 0) {
      parts.push(`Planned files: ${milestone.plannedFiles.join(", ")}`);
    }
    if (Array.isArray(milestone.acceptanceCriteria) && milestone.acceptanceCriteria.length > 0) {
      const criteria = milestone.acceptanceCriteria
        .map((c) => `- ${c.assertion}${c.command ? ` (cmd: ${c.command})` : ""}`)
        .join("\n");
      parts.push(`Acceptance criteria:\n${criteria}`);
    }
  }
  return parts.join("\n");
}

/**
 * Strips `<think>...</think>` blocks and markdown code fences, then extracts
 * and normalizes a `DirectTurnPlan` JSON object from model output.
 * Never swallows parse failures silently: malformed output returns a plan
 * carrying `parseError` (including the JSON error message) and truncated `rawOutput`.
 */
export function parseDirectTurnPlan(rawText: string): DirectTurnPlan {
  const truncatedRaw = rawText.trim().slice(0, 500);
  const withoutThink = rawText.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const stripped = stripCodeFence(withoutThink).trim();
  if (!stripped) {
    return {
      parseError: "Empty response after stripping <think> and code-fence wrappers",
      rawOutput: truncatedRaw,
    };
  }

  let jsonCandidate = stripped;
  if (!jsonCandidate.startsWith("{") || !jsonCandidate.endsWith("}")) {
    const start = stripped.indexOf("{");
    const end = stripped.lastIndexOf("}");
    if (start >= 0 && end > start) {
      jsonCandidate = stripped.slice(start, end + 1);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonCandidate);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      parseError: errMsg,
      rawOutput: truncatedRaw,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const kind = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
    return {
      parseError: `Expected a JSON object, got ${kind}`,
      rawOutput: truncatedRaw,
    };
  }

  const obj = parsed as Record<string, unknown>;
  const plan: DirectTurnPlan = {};

  if (Array.isArray(obj.writes)) {
    const validWrites: Array<{ path: string; content: string }> = [];
    for (const item of obj.writes) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { path?: unknown }).path === "string" &&
        typeof (item as { content?: unknown }).content === "string"
      ) {
        const filePath = (item as { path: string }).path.trim();
        if (filePath.length > 0) {
          validWrites.push({ path: filePath, content: (item as { content: string }).content });
        }
      }
    }
    if (validWrites.length > 0) {
      plan.writes = validWrites;
    }
  }

  if (typeof obj.read === "string" && obj.read.trim()) {
    plan.read = obj.read.trim();
  }
  if (Array.isArray(obj.reads)) {
    const validReads = obj.reads
      .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
      .map((r) => r.trim());
    if (validReads.length > 0) {
      plan.reads = validReads;
    }
  }
  if (typeof obj.search === "string" && obj.search.trim()) {
    plan.search = obj.search.trim();
  }
  if (typeof obj.command === "string" && obj.command.trim()) {
    plan.command = obj.command.trim();
  }
  if (typeof obj.plan === "string" && obj.plan.trim()) {
    plan.plan = obj.plan.trim();
  }
  if (typeof obj.message === "string" && obj.message.trim()) {
    plan.message = obj.message.trim();
  }
  if (typeof obj.noChangeReason === "string" && obj.noChangeReason.trim()) {
    plan.noChangeReason = obj.noChangeReason.trim();
  }

  return plan;
}

function buildDirectTurnPrompt(
  goal: string,
  turn: number,
  context: string,
  recentHistory: string[]
): string {
  const historyBlock =
    recentHistory.length > 0
      ? `\nRecent turns:\n${recentHistory.slice(-6).join("\n")}\n`
      : "\nRecent turns: (none yet)\n";

  return [
    "You are an autonomous software engineer executing inside an isolated git worktree.",
    "Respond ONLY with a single valid JSON object matching this schema (no markdown fences, no prose outside JSON):",
    "{",
    '  "read": "optional relative file path to read (single file)",',
    '  "reads": ["optional array of relative file paths to read in one turn"],',
    '  "search": "optional fixed-string query to search with git grep",',
    '  "command": "optional shell command to run in worktree",',
    '  "writes": [{ "path": "relative/path.ts", "content": "raw file text without markdown code fences" }],',
    '  "message": "short status; include the token FINISH once all changes are written and verified",',
    '  "noChangeReason": "optional explicit justification ONLY if finishing with zero file changes"',
    "}",
    "",
    "Rules:",
    "- During READ-ONLY EXPLORATION turns (turns 1-10), use `read`, `reads` (batch multiple files in one turn), `search`, or `command` to understand the codebase, and write PLAN.md.",
    "- Emitting a write to any path other than PLAN.md ends exploration immediately and enters BUILDING mode.",
    "- Once exploration ends (after a real write or after turn 10), `read`, `reads`, and `search` are CLOSED — emit `writes[]`, `command`, or FINISH/noChangeReason.",
    "- During BUILDING turns, write raw file contents (never wrap file content in ``` fences) and verify changes.",
    "- Include FINISH in `message` only when the goal is complete.",
    "",
    goal || "Task Goal: (unspecified)",
    "",
    `Current turn (${turn}) context:`,
    context,
    historyBlock,
  ].join("\n");
}

/**
 * Creates a production `modelTurn` hook backed by the product's existing
 * `createLlmGenerate` client (`llmClient.ts`).
 */
export function createProductionDirectModelTurn(options: ProductionDirectModelTurnOptions): {
  modelTurn: (turn: number, context: string) => Promise<DirectTurnPlan>;
  getUsage: () => DirectModelTurnUsage;
} {
  const model =
    options.model || process.env.BUILDER_MODEL || process.env.MODEL_NAME || DEFAULT_PRIMARY_MODEL;
  const generate: GenerateFn = options.generate || createLlmGenerate({ scope: options.scope });

  const usage: DirectModelTurnUsage = {
    rounds: 0,
    promptTokens: 0,
    outputTokens: 0,
    roundPromptTokens: [],
    model,
  };
  const recentHistory: string[] = [];

  const modelTurn = async (turn: number, context: string): Promise<DirectTurnPlan> => {
    const prompt = buildDirectTurnPrompt(options.goal, turn, context, recentHistory);
    const startMs = Date.now();
    const samplingOptions = resolveDirectSamplingOptions(options.env ?? process.env);
    const result = await generate({
      model,
      prompt,
      format: "json",
      scope: options.scope,
      signal: options.signal,
      options: { ...samplingOptions },
    });

    const { promptTokens, outputTokens, durationMs } = extractGenerateUsage(
      result,
      Date.now() - startMs
    );
    usage.rounds += 1;
    if (result.model) {
      usage.model = result.model;
    }
    if (promptTokens > 0) {
      usage.promptTokens += promptTokens;
      usage.roundPromptTokens.push(promptTokens);
    }
    if (outputTokens > 0) {
      usage.outputTokens += outputTokens;
    }
    if (promptTokens > 0 || outputTokens > 0) {
      options.onUsage?.({
        role: "builder",
        promptTokens,
        outputTokens,
        durationMs,
        model: result.model || model,
      });
    }

    const rawText = typeof result.text === "string" ? result.text.trim() : "";
    if (!rawText) {
      throw new Error(
        `Direct modelTurn received empty response from model "${model}" on turn ${turn}.`
      );
    }

    const plan = parseDirectTurnPlan(rawText);
    const summaryParts: string[] = [`turn ${turn}:`];
    if (plan.parseError) {
      summaryParts.push(`parse_error=${plan.parseError.slice(0, 120)}`);
    } else {
      if (plan.read) summaryParts.push(`read=${plan.read}`);
      if (plan.reads && plan.reads.length > 0)
        summaryParts.push(`reads=[${plan.reads.join(", ")}]`);
      if (plan.search) summaryParts.push(`search=${plan.search}`);
      if (plan.command) summaryParts.push(`cmd=${plan.command}`);
      if (plan.writes && plan.writes.length > 0) {
        summaryParts.push(`writes=[${plan.writes.map((w) => w.path).join(", ")}]`);
      }
      if (plan.message) summaryParts.push(`msg=${plan.message.slice(0, 120)}`);
    }
    recentHistory.push(summaryParts.join(" "));

    return plan;
  };

  return {
    modelTurn,
    getUsage: () => ({
      ...usage,
      roundPromptTokens: [...usage.roundPromptTokens],
    }),
  };
}

function mapEventToPhase(event: DirectLoopEvent): { phase: BuilderActivityPhase; tool?: string } {
  switch (event.type) {
    case "heartbeat":
      return { phase: "thinking" };
    case "injection":
      return { phase: "planning" };
    case "mutation":
      return { phase: "editing", tool: "workspace_patch_file" };
    case "commit":
      return { phase: "banking", tool: "git_commit" };
    case "write_reject":
      return { phase: "editing", tool: "workspace_patch_file" };
    case "finish":
      return { phase: "testing", tool: "finish_gate" };
    case "parse_error":
      return { phase: "thinking" };
    case "guardrail":
      return { phase: "planning" };
  }
}

/**
 * Bridges `DirectLoopEvent` callbacks onto the unified thread stream so direct
 * runs render identically to tower runs (builderActivity heartbeat,
 * touchActiveTurn liveness, task.journal timeline entries, and ThreadStore
 * progress persistence).
 */
export function createDirectStreamEmitter(
  options: DirectStreamEmitterOptions
): (event: DirectLoopEvent) => void {
  const { task, milestone, threadsDirectory, onPersist } = options;
  const threadId = options.threadId ?? task.threadId;

  return (event: DirectLoopEvent) => {
    const { phase, tool } = mapEventToPhase(event);
    const hb = recordBuilderActivity({
      taskId: task.taskId,
      threadId,
      milestoneId: milestone?.id,
      phase,
      activity: event.message,
      tool,
      bankedCommitCount: milestone?.bankedCommits?.length ?? 0,
      lastBankedAt: milestone?.lastBankedAt,
    });
    task.builderActivity = hb;
    task.updatedAt = hb.lastActivityAt;

    if (threadId) {
      touchActiveTurn(threadId, threadsDirectory);
    }

    if (event.type !== "heartbeat") {
      task.journal = task.journal || [];
      task.journal.push({
        timestamp: hb.lastActivityAt,
        role: event.type === "injection" || event.type === "guardrail" ? "supervisor" : "builder",
        action: `direct:${event.type}`,
        message: event.message,
        data: {
          turn: event.turn,
          type: event.type,
          ...(event.stallState ? { stallState: event.stallState } : {}),
          ...(milestone?.id ? { milestoneId: milestone.id } : {}),
        },
      });
    }

    if (threadId) {
      try {
        const store = new ThreadStore(threadsDirectory);
        store.upsertTaskProgress(threadId, task.taskId, {
          builderActivity: hb,
        });
      } catch {
        // Best-effort unified stream persistence
      }
    }

    if (event.type === "mutation" || event.type === "commit" || event.type === "finish") {
      onPersist?.();
    }
  };
}

/**
 * Constructs the full set of production `DirectLoopHooks` (modelTurn, finish,
 * emit) for a task dispatched to the direct executor route.
 */
export function createProductionDirectHooks(options: ProductionDirectHooksOptions): {
  hooks: DirectLoopHooks;
  getUsage: () => DirectModelTurnUsage;
} {
  const goal = buildDirectTaskGoal(options.task, options.milestone);
  const { modelTurn, getUsage } = createProductionDirectModelTurn({
    goal,
    cwd: options.cwd,
    taskId: options.task.taskId,
    model: options.model,
    scope: options.task.scope,
    signal: options.signal,
    generate: options.generate,
    onUsage: options.onUsage,
  });

  const emit = createDirectStreamEmitter({
    task: options.task,
    milestone: options.milestone,
    threadId: options.task.threadId,
    threadsDirectory: options.threadsDirectory,
    onPersist: options.onPersist,
  });

  const finish: NonNullable<DirectLoopHooks["finish"]> = (gateCtx) => runFinishGate(gateCtx);

  const hooks: DirectLoopHooks = {
    modelTurn,
    finish,
    emit,
    ...(options.overrides || {}),
  };

  return { hooks, getUsage };
}
