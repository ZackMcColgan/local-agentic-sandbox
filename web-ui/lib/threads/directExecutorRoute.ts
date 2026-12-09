import { runAgentLoop, type AgentLoopOptions, type AgentRunResult } from "../agent/loop";

/**
 * Flag router for task dispatch.
 *
 * TASK_EXECUTOR_MODE=direct  -> clean-sheet agent loop (runAgentLoop)
 * anything else (default)    -> tower
 *
 * This router never modifies the tower path. It only selects which executor
 * entrypoint handles a task dispatch.
 */

export const DIRECT_MODE_FLAG = "TASK_EXECUTOR_MODE";
export const DEFAULT_EXECUTOR_MODE = "tower";

export type ExecutorMode = "tower" | "direct";

export interface ExecutorRouteRequest {
  /** Absolute worktree root the task runs in. */
  cwd: string;
  /** Stable task identifier surfaced on stream events. */
  taskId: string;
  /** Whole task goal passed as the initial user message in direct mode. */
  goal: string;
  /** Per-run options for the clean-sheet agent loop; ignored by the tower path. */
  agentOptions?: Partial<Omit<AgentLoopOptions, "worktreeRoot" | "taskGoal">>;
  /** Mode override for tests; falls back to the environment variable. */
  mode?: ExecutorMode;
}

export interface ExecutorRoute {
  mode: ExecutorMode;
  /** True when this route is handled by the direct agent loop. */
  isDirect: boolean;
  /** Runs the direct agent loop once for the whole task goal. Only present when mode === "direct". */
  runDirect?: () => Promise<AgentRunResult>;
}

/** Reads the flag from the environment, normalizing to a known executor mode. */
export function readExecutorMode(env: NodeJS.ProcessEnv = process.env): ExecutorMode {
  const raw = (env[DIRECT_MODE_FLAG] || "").trim().toLowerCase();
  return raw === "direct" ? "direct" : DEFAULT_EXECUTOR_MODE;
}

/**
 * Routes a task dispatch to the clean-sheet agent loop when TASK_EXECUTOR_MODE=direct.
 * Never throws: an unset or unrecognized flag keeps the tower default.
 */
export function routeTaskExecutor(
  req: ExecutorRouteRequest,
  env?: NodeJS.ProcessEnv
): ExecutorRoute {
  const mode = req.mode || readExecutorMode(env);
  if (mode !== "direct") {
    return { mode: "tower", isDirect: false };
  }
  return {
    mode: "direct",
    isDirect: true,
    runDirect: () =>
      runAgentLoop({
        ...(req.agentOptions || {}),
        worktreeRoot: req.cwd,
        taskGoal: req.goal,
      }),
  };
}
