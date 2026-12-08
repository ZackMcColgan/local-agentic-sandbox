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

export const FORCED_BUILD_INJECTION = [
  "The read-only exploration cap (10 turns) is reached. Stop exploring.",
  "Start building now: write code with write_file/edit_file and verify with the pinned",
  "tools (run_typecheck, run_tests, run_format). Keep PLAN.md updated as you go.",
].join(" ");

export interface DirectLoopEvent {
  turn: number;
  type: "injection" | "heartbeat" | "mutation" | "commit" | "write_reject" | "finish";
  message: string;
  /** Stream heartbeat payload for the unified thread stream. */
  stallState?: string;
}

export interface DirectLoopHooks {
  /** Emits one stream event (heartbeat/mutation/etc.) into the unified thread stream. */
  emit?: (event: DirectLoopEvent) => void;
  /** Executes one turn given accumulated messages; returns tool calls to apply. */
  modelTurn?: (turn: number, context: string) => DirectTurnPlan;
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
  search?: string;
  plan?: string;
  message?: string;
}

export interface DirectLoopState {
  turn: number;
  mutations: number;
  planWritten: boolean;
  forcedBuildInjected: boolean;
  blocked: boolean;
  finished: boolean;
  changedFiles: string[];
  gate: FinishGateTracker;
  guard: ThreeStrikeGuard;
}

export function createDirectLoopState(): DirectLoopState {
  return {
    turn: 0,
    mutations: 0,
    planWritten: false,
    forcedBuildInjected: false,
    blocked: false,
    finished: false,
    changedFiles: [],
    gate: new FinishGateTracker(),
    guard: new ThreeStrikeGuard(),
  };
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
  if (turn >= READ_ONLY_TURN_CAP + 1 && !state.forcedBuildInjected) {
    state.forcedBuildInjected = true;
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
export function runDirectLoop(
  ctx: { cwd: string; taskId: string },
  hooks: DirectLoopHooks = {}
): DirectLoopRunResult {
  const state = createDirectLoopState();
  const emit = hooks.emit || (() => {});
  const modelTurn = hooks.modelTurn;
  const finish = hooks.finish;
  const maxTurns = hooks.maxTurns ?? 100;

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

    const context = buildTurnContext(state, ctx, injection);
    const plan = modelTurn ? modelTurn(state.turn, context) : {};

    // PLAN.md capture in turns 1-3.
    const wrotePlan = (plan.writes || []).some((w) => /(^|\/)PLAN\.md$/i.test(w.path));
    if (wrotePlan) state.planWritten = true;

    // Read-only exploration cap: no writes allowed before turn 11.
    const explorationOver = state.turn > READ_ONLY_TURN_CAP || state.forcedBuildInjected;
    const writablePlan: DirectTurnPlan = explorationOver
      ? plan
      : { ...plan, writes: (plan.writes || []).filter((w) => /(^|\/)PLAN\.md$/i.test(w.path)) };

    if (writablePlan.read) directReadFile(ctx, writablePlan.read);
    if (writablePlan.search) directSearch(ctx, writablePlan.search);
    if (writablePlan.command) {
      directRunCommand(ctx, writablePlan.command, state.guard);
    }
    applyTurnWrites(ctx, state, writablePlan, emit);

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
        if (blocked) state.blocked = true;
      }
      return { state, finish: gateResult };
    }
  }
  return { state };
}

function buildTurnContext(
  state: DirectLoopState,
  ctx: { cwd: string },
  injection: string | null
): string {
  const parts = [`taskId turn=${state.turn}`, `cwd=${ctx.cwd}`];
  if (state.turn <= READ_ONLY_TURN_CAP && !state.forcedBuildInjected) {
    parts.push(
      `READ-ONLY EXPLORATION (${state.turn}/${READ_ONLY_TURN_CAP}): no writes except PLAN.md.`
    );
  } else {
    parts.push("BUILDING: write code and verify with pinned tools.");
  }
  if (injection) parts.push(injection);
  if (!state.planWritten && state.turn >= 1 && state.turn <= 3) parts.push("Write PLAN.md now.");
  return parts.join("\n");
}

/** PLAN.md template used on the first turns. */
export function initialPlanTemplate(taskTitle: string, files: string[]): string {
  const lines = files.map((f) => `- ${f}`);
  return `# PLAN — ${taskTitle}\n\n## Files\n${lines.join("\n")}\n`;
}

export const _internals = { buildTurnContext, gitWipCommit, fs, path };
