import {
  runDirectLoop,
  type DirectLoopHooks,
  type DirectLoopRunResult,
} from "../subagents/directLoop";

/**
 * Flag router for task dispatch (Phase 1 of the anchored task loop).
 *
 * TASK_EXECUTOR_MODE=direct  -> anchored direct loop (runDirectLoop)
 * anything else (default)    -> tower
 *
 * This hook is intentionally tiny and side-effect free: it never changes the
 * tower path, the inAppSupervisor/productionDrain liveness behavior, or the
 * host-tool prohibitions. It only decides which executor entrypoint a task
 * dispatch uses.
 */

export const DIRECT_MODE_FLAG = "TASK_EXECUTOR_MODE";
export const DEFAULT_EXECUTOR_MODE = "tower";

export type ExecutorMode = "tower" | "direct";

export interface ExecutorRouteRequest {
  /** Absolute worktree/cwd the task runs in. */
  cwd: string;
  /** Stable task identifier surfaced on stream events. */
  taskId: string;
  /** Task/milestone goal passed into the direct loop's turn planner context. */
  goal?: string;
  /** When true, starts the direct loop directly in building mode (skipping the read-only runway). */
  skipExplorationRunway?: boolean;
  /** Per-run options for the direct loop; ignored by the tower path. */
  directHooks?: DirectLoopHooks;
  /** Mode override for tests; falls back to the environment variable. */
  mode?: ExecutorMode;
}

export interface ExecutorRoute {
  mode: ExecutorMode;
  /** True when this route is handled by the direct loop. */
  isDirect: boolean;
  /** Runs the direct loop. Only present when mode === "direct". */
  runDirect?: () => Promise<DirectLoopRunResult>;
}

/** Reads the flag from the environment, normalizing to a known executor mode. */
export function readExecutorMode(env: NodeJS.ProcessEnv = process.env): ExecutorMode {
  const raw = (env[DIRECT_MODE_FLAG] || "").trim().toLowerCase();
  return raw === "direct" ? "direct" : DEFAULT_EXECUTOR_MODE;
}

/**
 * Routes a task dispatch to the direct loop when the flag asks for it.
 * Never throws: an unusable flag simply keeps the tower default.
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
      runDirectLoop(
        {
          cwd: req.cwd,
          taskId: req.taskId,
          goal: req.goal,
          skipExplorationRunway: req.skipExplorationRunway,
        },
        req.directHooks || {}
      ),
  };
}
