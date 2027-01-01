/**
 * Proactive follow-up decisions for threads that need operator attention.
 *
 * Threads are passive today: a stalled run or an unanswered approval just sits
 * until the operator notices. This module owns WHEN a thread deserves a proactive
 * follow-up and WHICH follow-up it deserves, so callers (UI banners, the
 * scheduler loop) only render or dispatch what the pure evaluation returns.
 *
 * API-boundary split (mirrors `lib/stallState.ts`): the backend owns stall
 * detection and emits canonical `stall_state` plus the timestamps below, so this
 * module performs ZERO stall-threshold math — it never compares idle duration
 * against a client-side timeout. The clock is a parameter, never read internally.
 */

import type { StallState } from "./stallState";

/** The follow-up a thread is owed, when it is owed one. */
export type ProactiveActionKind = "stall_nudge" | "approval_reminder";

/** Why the evaluation produced its verdict, in words a UI can surface. */
export type ProactiveReason =
  | "stalled_run"
  | "approval_pending"
  | "approval_not_waited_long_enough"
  | "cooldown_active"
  | "server_reports_active"
  | "already_finished";

export interface ProactiveSettings {
  /** Wall time a pending approval must wait before a reminder is owed. */
  approvalReminderMs: number;
  /** Minimum spacing between two follow-ups for the same thread. */
  cooldownMs: number;
  /** Hard cap on follow-ups emitted by a single sweep. */
  maxActionsPerSweep: number;
}

export const DEFAULT_PROACTIVE_SETTINGS: ProactiveSettings = {
  approvalReminderMs: 300_000,
  cooldownMs: 600_000,
  maxActionsPerSweep: 4,
};

export interface ProactiveThreadInput {
  id: string;
  /** True while the thread has an in-flight turn. */
  isRunning: boolean;
  /** Server-computed stall state; null when the server has not reported one. */
  stallState: StallState | null;
  /** Server-reported millisecond epoch the run went quiet; null when unknown. */
  stalledSinceMs: number | null;
  /** Server-reported millisecond epoch the approval went pending; null if none. */
  approvalPendingSinceMs: number | null;
  /** Millisecond epoch of the previous follow-up for this thread; null if none. */
  lastNudgeAtMs: number | null;
}

export interface ProactiveAction {
  threadId: string;
  kind: ProactiveActionKind;
  reason: ProactiveReason;
  /** Millisecond epoch the follow-up becomes due. */
  dueAtMs: number;
}

export interface ProactiveSweepPlan {
  ok: boolean;
  /** Present when `ok` is false; the caller must surface it, never swallow it. */
  reason?: string;
  /** Ordered by `dueAtMs` ascending, capped by `settings.maxActionsPerSweep`. */
  actions: ProactiveAction[];
  /** Threads evaluated but not owed anything (or deferred by the cap), with the verdict per thread. */
  skipped: Array<{ threadId: string; reason: ProactiveReason }>;
  /** Present when the cap dropped owed actions, so the caller can retry next sweep. */
  deferredCount?: number;
}

/** True when the server explicitly reports a dead or stalled run. */
export function reportsStalledRun(stallState: StallState | null): boolean {
  return stallState === "stalled_dead" || stallState === "no_edit_warning";
}

/** True when thresholds are usable, with no negative or non-finite setting. */
export function validateProactiveSettings(settings: ProactiveSettings): boolean {
  const nonNegative = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  const positive = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
  return (
    nonNegative(settings.approvalReminderMs) &&
    positive(settings.cooldownMs) &&
    positive(settings.maxActionsPerSweep)
  );
}

/** True when the previous follow-up has left the cooldown window. */
function cooldownExpired(
  thread: ProactiveThreadInput,
  settings: ProactiveSettings,
  nowMs: number
): boolean {
  return thread.lastNudgeAtMs === null || thread.lastNudgeAtMs + settings.cooldownMs <= nowMs;
}

/**
 * Decide the follow-up owed by one thread at `nowMs`; null means nothing owed.
 * A pending approval outranks a stall nudge: the operator owes input there.
 */
export function evaluateProactiveAction(
  thread: ProactiveThreadInput,
  settings: ProactiveSettings,
  nowMs: number
): ProactiveAction | null {
  if (thread.approvalPendingSinceMs !== null) {
    const dueAtMs = thread.approvalPendingSinceMs + settings.approvalReminderMs;
    if (nowMs < dueAtMs) return null;
    if (!cooldownExpired(thread, settings, nowMs)) return null;
    return {
      threadId: thread.id,
      kind: "approval_reminder",
      reason: "approval_pending",
      dueAtMs,
    };
  }

  if (!thread.isRunning) return null;
  if (!reportsStalledRun(thread.stallState)) return null;
  if (thread.stalledSinceMs === null) return null;
  if (!cooldownExpired(thread, settings, nowMs)) return null;

  return {
    threadId: thread.id,
    kind: "stall_nudge",
    reason: "stalled_run",
    dueAtMs: thread.stalledSinceMs,
  };
}

/** Restate why a thread is not owed anything right now. */
function skipVerdict(
  thread: ProactiveThreadInput,
  settings: ProactiveSettings,
  nowMs: number
): ProactiveReason {
  if (thread.approvalPendingSinceMs !== null) {
    const dueAtMs = thread.approvalPendingSinceMs + settings.approvalReminderMs;
    if (nowMs < dueAtMs) return "approval_not_waited_long_enough";
    return "cooldown_active";
  }
  if (!thread.isRunning) return "already_finished";
  return "server_reports_active";
}

/**
 * Evaluate threads into an ordered, capped sweep plan.
 * Pure: no timers, no I/O, no clock reads of its own.
 */
export function planProactiveSweep(
  threads: readonly ProactiveThreadInput[],
  settings: ProactiveSettings,
  nowMs: number
): ProactiveSweepPlan {
  if (!validateProactiveSettings(settings)) {
    return { ok: false, reason: "invalid_settings", actions: [], skipped: [], deferredCount: 0 };
  }
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    return { ok: false, reason: "invalid_now", actions: [], skipped: [], deferredCount: 0 };
  }

  const actions: ProactiveAction[] = [];
  const skipped: Array<{ threadId: string; reason: ProactiveReason }> = [];

  for (const thread of threads) {
    const action = evaluateProactiveAction(thread, settings, nowMs);
    if (action === null) {
      skipped.push({ threadId: thread.id, reason: skipVerdict(thread, settings, nowMs) });
      continue;
    }
    actions.push(action);
  }

  actions.sort((a, b) => a.dueAtMs - b.dueAtMs);
  const capped = actions.slice(0, settings.maxActionsPerSweep);
  const deferredCount = actions.length - capped.length;
  for (const action of capped.length ? actions.slice(settings.maxActionsPerSweep) : []) {
    // Threads owed a follow-up that the cap dropped stay visible to the caller.
    skipped.push({
      threadId: action.threadId,
      reason: skipVerdict(
        threads.find((t) => t.id === action.threadId)!,
        settings,
        nowMs
      ),
    });
  }
  return deferredCount > 0
    ? { ok: true, actions: capped, skipped, deferredCount }
    : { ok: true, actions: capped, skipped };
}

export interface ProactiveSchedulerDeps {
  /** Injected clock. Defaults to `Date.now`. */
  now?: () => number;
  /** Injected wait so tests never sleep on the wall clock. */
  sleep?: (ms: number) => Promise<void>;
  settings?: ProactiveSettings;
}

/**
 * Thin orchestrator: owns dispatch and reports what it did, delegating every
 * decision to `planProactiveSweep`.
 */
export function createProactiveScheduler(deps: ProactiveSchedulerDeps = {}) {
  const settings = deps.settings ?? DEFAULT_PROACTIVE_SETTINGS;
  const now = deps.now ?? (() => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let stopped = false;

  /** One evaluation pass; surfaces the error reason when settings are invalid. */
  async function runSweep(
    threads: readonly ProactiveThreadInput[],
    onAction: (action: ProactiveAction) => unknown
  ): Promise<ProactiveSweepPlan> {
    const plan = planProactiveSweep(threads, settings, now());
    if (!plan.ok) return plan;
    for (const action of plan.actions) {
      if (stopped) break;
      await onAction(action);
    }
    return plan;
  }

  function stop(): void {
    stopped = true;
  }

  return { runSweep, stop, isStopped: () => stopped, settings, sleep };
}
