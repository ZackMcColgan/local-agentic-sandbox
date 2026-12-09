import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gatewayWriteLandThenRepair, type LandThenRepairResult } from "./fileMutationGateway";
import { ThreeStrikeGuard, directReadFile, directSearch, directRunCommand } from "./directTools";
import { runFinishGate, FinishGateTracker, type FinishGateResult } from "./directFinishGate";

/**
 * The anchored direct loop (TASK_EXECUTOR_MODE=direct).
 * - PLAN.md written in turns 1-3.
 * - 10-turn read-only exploration cap; forced start-building injection at turn 11.
 * - Auto-WIP commit every 3 mutations; stall_state heartbeat emitted per turn.
 */

export const READ_ONLY_TURN_CAP = 10;
export const MUTATIONS_PER_WIP_COMMIT = 3;
export const MAX_CONSECUTIVE_NON_WRITE_TURNS = 3;
export const MAX_CONSECUTIVE_PARSE_FAILURES = 3;

export const EXPLORATION_CLOSED_OBSERVATION =
  "Exploration closed: emit writes[] (or a command, or finish with noChangeReason) — read/search are disabled.";

export const FORCED_BUILD_INJECTION = [
  "The read-only exploration cap (10 turns) is reached. Stop exploring.",
  "Start building now: write code with write_file/edit_file and verify with the pinned",
  "tools (run_typecheck, run_tests, run_format). Keep PLAN.md updated as you go.",
].join(" ");

export interface DirectLoopEvent {
  turn: number;
  type:
    | "injection"
    | "heartbeat"
    | "mutation"
    | "commit"
    | "write_reject"
    | "finish"
    | "parse_error"
    | "guardrail";
  message: string;
  /** Stream heartbeat payload for the unified thread stream. */
  stallState?: string;
}

export interface DirectLoopContext {
  cwd: string;
  taskId: string;
  goal?: string;
  /** When true, skips the read-only exploration runway and starts immediately in building mode. */
  skipExplorationRunway?: boolean;
}

export interface DirectLoopHooks {
  /** Emits one stream event (heartbeat/mutation/etc.) into the unified thread stream. */
  emit?: (event: DirectLoopEvent) => void;
  /** Executes one turn given accumulated messages; returns tool calls to apply. */
  modelTurn?: (turn: number, context: string) => DirectTurnPlan | Promise<DirectTurnPlan>;
  /** Runs the finish gate (defaults to runFinishGate against the worktree). */
  finish?: (ctx: { cwd: string; changedFiles: string[] }) => FinishGateResult;
  maxTurns?: number;
}

/** Minimal turn output the loop understands (model-supplied). */
export interface DirectTurnPlan {
  /** Content for this turn; a fenced protocol payload is hard-rejected at write time. */
  writes?: Array<{ path: string; content: string }>;
  command?: string;
  read?: string;
  /** Multi-read list executed in the same turn (alongside back-compatible singular `read`). */
  reads?: string[];
  search?: string;
  plan?: string;
  message?: string;
  /** Explicit justification when finishing with no file mutations. */
  noChangeReason?: string;
  /** Structured parse failure surfaced by parseDirectTurnPlan / modelTurn. */
  parseError?: string;
  /** Truncated raw model output associated with a parseError (for non-silent logging). */
  rawOutput?: string;
}

export interface DirectLoopState {
  turn: number;
  mutations: number;
  planWritten: boolean;
  forcedBuildInjected: boolean;
  explorationEnded: boolean;
  blocked: boolean;
  blockedReason?: string;
  finished: boolean;
  changedFiles: string[];
  noChangeReason?: string;
  consecutiveNonWriteTurns: number;
  consecutiveParseFailures: number;
  /** Per-run ledger keyed by `${action}:${normalizedTarget}` -> first turn executed. */
  actionLedger: Map<string, number>;
  gate: FinishGateTracker;
  guard: ThreeStrikeGuard;
}

export function actionLedgerKey(action: "read" | "search", target: string): string {
  return `${action}:${target.trim()}`;
}

export function createDirectLoopState(options?: {
  skipExplorationRunway?: boolean;
}): DirectLoopState {
  const skipRunway = Boolean(options?.skipExplorationRunway);
  return {
    turn: 0,
    mutations: 0,
    planWritten: false,
    forcedBuildInjected: skipRunway,
    explorationEnded: skipRunway,
    blocked: false,
    finished: false,
    changedFiles: [],
    consecutiveNonWriteTurns: 0,
    consecutiveParseFailures: 0,
    actionLedger: new Map<string, number>(),
    gate: new FinishGateTracker(),
    guard: new ThreeStrikeGuard(),
  };
}

function isPlanFilePath(filePath: string): boolean {
  return /(^|[\\/])PLAN\.md$/i.test(filePath.trim());
}

/** Apply one turn's writes through the hybrid land-then-repair gateway. */
export function applyTurnWrites(
  ctx: { cwd: string },
  state: DirectLoopState,
  plan: DirectTurnPlan,
  emit?: (event: DirectLoopEvent) => void
): LandThenRepairResult[] {
  const results: LandThenRepairResult[] = [];
  for (const write of plan.writes || []) {
    const res = gatewayWriteLandThenRepair(ctx.cwd, write.path, write.content);
    results.push(res);
    if (res.layer === "L1") {
      emit?.({
        turn: state.turn,
        type: "write_reject",
        message: `L1 rejected ${write.path}: ${res.code}`,
      });
    } else {
      state.mutations += 1;
      if (!state.changedFiles.includes(write.path)) {
        state.changedFiles.push(write.path);
      }
      emit?.({
        turn: state.turn,
        type: "mutation",
        message: `Wrote ${write.path} (${res.bytesWritten} bytes)`,
      });
      if (state.mutations % MUTATIONS_PER_WIP_COMMIT === 0) {
        gitWipCommit(ctx.cwd, state.mutations);
        emit?.({
          turn: state.turn,
          type: "commit",
          message: `Auto-WIP commit after ${state.mutations} mutations`,
        });
      }
    }
  }
  return results;
}

function gitWipCommit(cwd: string, mutations: number): void {
  const run = (args: string[]) =>
    spawnSync("git", args, { cwd, encoding: "utf8", shell: process.platform === "win32" });
  run(["add", "-A"]);
  run(["commit", "-m", `wip: direct loop (mutations ${mutations})`, "--no-verify"]);
}

/** Injects PLAN.md requirement in turns 1-3 and the forced-build injection at turn 11. */
export function turnInjectionForTurn(turn: number, state: DirectLoopState): string | null {
  if (state.explorationEnded) {
    return null;
  }
  if (turn >= READ_ONLY_TURN_CAP + 1 && !state.forcedBuildInjected) {
    state.forcedBuildInjected = true;
    state.explorationEnded = true;
    return FORCED_BUILD_INJECTION;
  }
  if (turn >= 1 && turn <= 3 && !state.planWritten) {
    return "Turn 1-3 requirement: write PLAN.md at the worktree root listing files to create/modify and their order.";
  }
  return null;
}

export interface DirectLoopRunResult {
  state: DirectLoopState;
  finish?: FinishGateResult;
}

/** Runs the loop body; exploration turns are read-only until the cap trips. */
export async function runDirectLoop(
  ctx: DirectLoopContext,
  hooks: DirectLoopHooks = {}
): Promise<DirectLoopRunResult> {
  const modelTurn = hooks.modelTurn;
  if (!modelTurn) {
    throw new Error(
      "Direct loop requires a modelTurn hook; refusing to run without a model planner."
    );
  }
  const state = createDirectLoopState({ skipExplorationRunway: ctx.skipExplorationRunway });
  const emit = hooks.emit || (() => {});
  const finish = hooks.finish;
  const maxTurns = hooks.maxTurns ?? 100;
  let lastObservation: string | null = null;

  while (state.turn < maxTurns && !state.finished && !state.blocked) {
    state.turn += 1;

    // Stall heartbeat into the unified stream.
    emit({
      turn: state.turn,
      type: "heartbeat",
      message: `turn ${state.turn}`,
      stallState: "active",
    });

    const injection = turnInjectionForTurn(state.turn, state);
    if (injection) {
      emit({ turn: state.turn, type: "injection", message: injection });
    }

    const context = buildTurnContext(state, ctx, injection, lastObservation);
    const plan = await modelTurn(state.turn, context);

    // Deliverable 2(c): Parse-failure strikes (never silent).
    if (typeof plan.parseError === "string" && plan.parseError.trim().length > 0) {
      const parseErr = plan.parseError.trim();
      state.consecutiveParseFailures += 1;
      const rawSnippet =
        typeof plan.rawOutput === "string" ? plan.rawOutput.trim().slice(0, 400) : "";
      emit({
        turn: state.turn,
        type: "parse_error",
        message: `Malformed turn plan (${state.consecutiveParseFailures}/${MAX_CONSECUTIVE_PARSE_FAILURES}): ${parseErr}${rawSnippet ? ` | raw=${rawSnippet}` : ""}`,
      });
      lastObservation = `Your last reply was not a valid plan JSON object: ${parseErr}`;
      if (state.consecutiveParseFailures >= MAX_CONSECUTIVE_PARSE_FAILURES) {
        state.blocked = true;
        state.blockedReason = `Direct loop blocked after ${state.consecutiveParseFailures} consecutive malformed plan JSON replies (last error: ${parseErr}).`;
        emit({
          turn: state.turn,
          type: "guardrail",
          message: state.blockedReason,
        });
      }
      continue;
    }
    state.consecutiveParseFailures = 0;

    if (typeof plan.noChangeReason === "string" && plan.noChangeReason.trim()) {
      state.noChangeReason = plan.noChangeReason.trim();
    }

    // PLAN.md capture in turns 1-3.
    const wrotePlan = (plan.writes || []).some((w) => isPlanFilePath(w.path));
    if (wrotePlan) state.planWritten = true;

    // Deliverable 3(a): A pre-cap real (non-PLAN.md) write ends exploration immediately.
    const hasRealWrite = (plan.writes || []).some((w) => !isPlanFilePath(w.path));
    if (!state.explorationEnded && hasRealWrite) {
      state.explorationEnded = true;
      emit({
        turn: state.turn,
        type: "injection",
        message: "Real write emitted during exploration; entering building mode immediately.",
      });
    }

    // Read-only exploration cap: ends at turn 11, on skipExplorationRunway, or on first real write.
    const explorationOver =
      state.explorationEnded || state.turn > READ_ONLY_TURN_CAP || state.forcedBuildInjected;
    if (explorationOver) {
      state.explorationEnded = true;
    }

    const hasWrites = Array.isArray(plan.writes) && plan.writes.length > 0;
    const hasCommand = typeof plan.command === "string" && plan.command.trim().length > 0;
    const hasFinish = typeof plan.message === "string" && plan.message.includes("FINISH");
    const hasNoChangeReason =
      typeof plan.noChangeReason === "string" && plan.noChangeReason.trim().length > 0;

    // Deliverable 2(a): Post-cap enforcement + consecutive non-write streak breaker.
    if (explorationOver) {
      if (!hasWrites && !hasCommand && !hasFinish && !hasNoChangeReason) {
        state.consecutiveNonWriteTurns += 1;
        lastObservation = EXPLORATION_CLOSED_OBSERVATION;
        emit({
          turn: state.turn,
          type: "guardrail",
          message: `Post-cap non-write plan rejected (streak ${state.consecutiveNonWriteTurns}/${MAX_CONSECUTIVE_NON_WRITE_TURNS}). ${EXPLORATION_CLOSED_OBSERVATION}`,
        });
        if (state.consecutiveNonWriteTurns >= MAX_CONSECUTIVE_NON_WRITE_TURNS) {
          state.blocked = true;
          state.blockedReason = `Direct loop blocked: consecutive non-write streak reached ${state.consecutiveNonWriteTurns} after exploration closed.`;
          emit({
            turn: state.turn,
            type: "guardrail",
            message: state.blockedReason,
          });
        }
        continue;
      }
      if (hasWrites || hasCommand) {
        state.consecutiveNonWriteTurns = 0;
      }
    }

    const writablePlan: DirectTurnPlan = explorationOver
      ? plan
      : { ...plan, writes: (plan.writes || []).filter((w) => isPlanFilePath(w.path)) };

    const observations: string[] = [];
    if (!explorationOver) {
      // Deliverable 3(c): Execute singular `read` (back-compatible) and every path in `reads[]`.
      const requestedReads: string[] = [];
      if (typeof writablePlan.read === "string" && writablePlan.read.trim()) {
        requestedReads.push(writablePlan.read.trim());
      }
      if (Array.isArray(writablePlan.reads)) {
        for (const r of writablePlan.reads) {
          if (typeof r === "string" && r.trim()) {
            requestedReads.push(r.trim());
          }
        }
      }
      for (const target of requestedReads) {
        const key = actionLedgerKey("read", target);
        const prevTurn = state.actionLedger.get(key);
        if (prevTurn !== undefined) {
          observations.push(`Already read ${target} on turn ${prevTurn} — proceed to writes[].`);
        } else {
          const readRes = directReadFile(ctx, target);
          state.actionLedger.set(key, state.turn);
          observations.push(`read(${target}): ${readRes.output.slice(0, 2000)}`);
        }
      }
      if (writablePlan.search) {
        const query = writablePlan.search.trim();
        const key = actionLedgerKey("search", query);
        const prevTurn = state.actionLedger.get(key);
        if (prevTurn !== undefined) {
          observations.push(`Already searched ${query} on turn ${prevTurn} — proceed to writes[].`);
        } else {
          const searchRes = directSearch(ctx, query);
          state.actionLedger.set(key, state.turn);
          observations.push(`search(${query}): ${searchRes.output.slice(0, 2000)}`);
        }
      }
    }
    if (writablePlan.command) {
      const cmdRes = directRunCommand(ctx, writablePlan.command, state.guard);
      observations.push(
        `command(${writablePlan.command}) exit=${cmdRes.exitCode ?? (cmdRes.ok ? 0 : 1)}: ${cmdRes.output.slice(0, 2000)}`
      );
    }
    const writeResults = applyTurnWrites(ctx, state, writablePlan, emit);
    for (const wr of writeResults) {
      if (wr.diagnostics) {
        observations.push(`write(${wr.layer}): ${wr.diagnostics.slice(0, 1000)}`);
      }
    }
    lastObservation = observations.length > 0 ? observations.join("\n") : null;

    if (writablePlan.message && writablePlan.message.includes("FINISH")) {
      const gateResult = finish
        ? finish({ cwd: ctx.cwd, changedFiles: state.changedFiles })
        : runFinishGate({ cwd: ctx.cwd, changedFiles: state.changedFiles });
      emit({
        turn: state.turn,
        type: "finish",
        message: gateResult.ok ? "finish gate passed" : "finish gate failed",
      });
      state.finished = true;
      if (!gateResult.ok) {
        const blocked = state.gate.record(gateResult);
        if (blocked) {
          state.blocked = true;
          state.blockedReason = "Direct loop blocked after repeated finish gate failures.";
        }
      }
      return { state, finish: gateResult };
    }
  }
  return { state };
}

function buildTurnContext(
  state: DirectLoopState,
  ctx: { cwd: string; taskId?: string; goal?: string },
  injection: string | null,
  lastObservation: string | null = null
): string {
  const parts = [`taskId=${ctx.taskId || ""} turn=${state.turn}`, `cwd=${ctx.cwd}`];
  if (ctx.goal && ctx.goal.trim()) {
    parts.push(`goal=${ctx.goal.trim()}`);
  }
  if (!state.explorationEnded && state.turn <= READ_ONLY_TURN_CAP && !state.forcedBuildInjected) {
    parts.push(
      `READ-ONLY EXPLORATION (${state.turn}/${READ_ONLY_TURN_CAP}): no writes except PLAN.md.`
    );
  } else {
    parts.push("BUILDING: write code and verify with pinned tools.");
  }
  if (injection) parts.push(injection);
  if (!state.explorationEnded && !state.planWritten && state.turn >= 1 && state.turn <= 3) {
    parts.push("Write PLAN.md now.");
  }
  if (state.changedFiles.length > 0) {
    parts.push(`changedFiles=${state.changedFiles.join(", ")}`);
  }
  if (lastObservation) {
    parts.push(`lastObservation:\n${lastObservation}`);
  }
  return parts.join("\n");
}

/** PLAN.md template used on the first turns. */
export function initialPlanTemplate(taskTitle: string, files: string[]): string {
  const lines = files.map((f) => `- ${f}`);
  return `# PLAN — ${taskTitle}\n\n## Files\n${lines.join("\n")}\n`;
}

export const _internals = { buildTurnContext, gitWipCommit, fs, path };
