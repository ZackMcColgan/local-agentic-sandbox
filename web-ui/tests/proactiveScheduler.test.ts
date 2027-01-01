import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createProactiveScheduler,
  DEFAULT_PROACTIVE_SETTINGS,
  evaluateProactiveAction,
  planProactiveSweep,
  reportsStalledRun,
  validateProactiveSettings,
  type ProactiveSettings,
  type ProactiveThreadInput,
} from "../lib/proactiveScheduler";

const BASE_SETTINGS: ProactiveSettings = {
  approvalReminderMs: 300_000,
  cooldownMs: 600_000,
  maxActionsPerSweep: 4,
};

const NOW = 1_700_000_000_000;

function thread(overrides: Partial<ProactiveThreadInput> = {}): ProactiveThreadInput {
  return {
    id: "t1",
    isRunning: true,
    stallState: "stalled_dead",
    stalledSinceMs: NOW - 600_000,
    approvalPendingSinceMs: null,
    lastNudgeAtMs: null,
    ...overrides,
  };
}

describe("evaluateProactiveAction — stall nudge", () => {
  it("nudges a server-reported dead run and dues it at the server timestamp", () => {
    const action = evaluateProactiveAction(thread(), BASE_SETTINGS, NOW);
    assert.ok(action);
    assert.equal(action.kind, "stall_nudge");
    assert.equal(action.reason, "stalled_run");
    assert.equal(action.dueAtMs, NOW - 600_000);
  });

  it("treats no_edit_warning as stalled because the server reported it", () => {
    const action = evaluateProactiveAction(
      thread({ stallState: "no_edit_warning" }),
      BASE_SETTINGS,
      NOW
    );
    assert.equal(action?.kind, "stall_nudge");
  });

  it("nudges nothing while the server reports active_thinking", () => {
    const action = evaluateProactiveAction(
      thread({ stallState: "active_thinking" }),
      BASE_SETTINGS,
      NOW
    );
    assert.equal(action, null);
  });

  it("never nudges a thread that is no longer running", () => {
    const action = evaluateProactiveAction(thread({ isRunning: false }), BASE_SETTINGS, NOW);
    assert.equal(action, null);
  });

  it("suppresses the nudge when the server has not reported stalledSinceMs", () => {
    const action = evaluateProactiveAction(thread({ stalledSinceMs: null }), BASE_SETTINGS, NOW);
    assert.equal(action, null);
  });

  it("holds the nudge while the cooldown is active, then releases it once expired", () => {
    const recent = thread({ lastNudgeAtMs: NOW - 60_000 });
    assert.equal(evaluateProactiveAction(recent, BASE_SETTINGS, NOW), null);

    const expired = thread({ lastNudgeAtMs: NOW - BASE_SETTINGS.cooldownMs });
    assert.equal(evaluateProactiveAction(expired, BASE_SETTINGS, NOW)?.kind, "stall_nudge");
  });

  it("does no client-side idle math: reportsStalledRun is a pure state test", () => {
    assert.equal(reportsStalledRun("stalled_dead"), true);
    assert.equal(reportsStalledRun("no_edit_warning"), true);
    assert.equal(reportsStalledRun("active_tool"), false);
    assert.equal(reportsStalledRun(null), false);
  });
});

describe("evaluateProactiveAction — approval reminder", () => {
  it("reminds once the approval has waited past the reminder threshold", () => {
    const action = evaluateProactiveAction(
      thread({ approvalPendingSinceMs: NOW - 400_000 }),
      BASE_SETTINGS,
      NOW
    );
    assert.ok(action);
    assert.equal(action.kind, "approval_reminder");
    assert.equal(action.dueAtMs, NOW - 100_000);
  });

  it("waits before reminding a freshly pending approval", () => {
    const action = evaluateProactiveAction(
      thread({ approvalPendingSinceMs: NOW - 1_000 }),
      BASE_SETTINGS,
      NOW
    );
    assert.equal(action, null);
  });

  it("reminds a pending approval even when the run is not flagged stalled", () => {
    const action = evaluateProactiveAction(
      thread({
        stallState: "active_tool",
        isRunning: false,
        approvalPendingSinceMs: NOW - 400_000,
      }),
      BASE_SETTINGS,
      NOW
    );
    assert.equal(action?.kind, "approval_reminder");
  });

  it("respects the cooldown for repeat reminders", () => {
    const action = evaluateProactiveAction(
      thread({ approvalPendingSinceMs: NOW - 400_000, lastNudgeAtMs: NOW - 10_000 }),
      BASE_SETTINGS,
      NOW
    );
    assert.equal(action, null);
  });
});

describe("planProactiveSweep — ordering and capping", () => {
  it("orders actions by dueAtMs ascending", () => {
    const threads = [
      thread({ id: "late", stalledSinceMs: NOW - 10_000 }),
      thread({ id: "early", stalledSinceMs: NOW - 900_000 }),
    ];
    const plan = planProactiveSweep(threads, BASE_SETTINGS, NOW);
    assert.equal(plan.ok, true);
    assert.deepEqual(
      plan.actions.map((a) => a.threadId),
      ["early", "late"]
    );
  });

  it("caps the sweep at maxActionsPerSweep without dropping skip verdicts", () => {
    const threads = Array.from({ length: 7 }, (_, i) =>
      thread({ id: `t${i}`, stalledSinceMs: NOW - 1_000 * (i + 1) })
    );
    const plan = planProactiveSweep(threads, { ...BASE_SETTINGS, maxActionsPerSweep: 2 }, NOW);
    assert.equal(plan.actions.length, 2);
    assert.equal(plan.skipped.length, 5);
    assert.ok(plan.skipped.every((s) => s.reason === "server_reports_active"));
  });

  it("reports a verdict for every skipped thread", () => {
    const plan = planProactiveSweep(
      [
        thread({ id: "idle", isRunning: false, stallState: null }),
        thread({ id: "active", stallState: "active_tool" }),
      ],
      BASE_SETTINGS,
      NOW
    );
    assert.deepEqual(plan.actions, []);
    assert.deepEqual(plan.skipped, [
      { threadId: "idle", reason: "already_finished" },
      { threadId: "active", reason: "server_reports_active" },
    ]);
  });

  it("returns an empty plan for an empty sweep", () => {
    const plan = planProactiveSweep([], BASE_SETTINGS, NOW);
    assert.deepEqual(plan, { ok: true, actions: [], skipped: [] });
  });

  it("fails loudly on invalid settings instead of silently scheduling nothing", () => {
    const plan = planProactiveSweep([thread()], { ...BASE_SETTINGS, cooldownMs: 0 }, NOW);
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, "invalid_settings");

    const badNow = planProactiveSweep([thread()], BASE_SETTINGS, Number.NaN);
    assert.equal(badNow.reason, "invalid_now");
  });

  it("does not mutate its input", () => {
    const threads = [thread({ id: "b", stalledSinceMs: NOW - 5_000 }), thread({ id: "a" })];
    const snapshot = JSON.parse(JSON.stringify(threads));
    planProactiveSweep(threads, BASE_SETTINGS, NOW);
    assert.deepEqual(threads, snapshot);
  });
});

describe("createProactiveScheduler — thin orchestrator", () => {
  it("dispatches every planned action exactly once", async () => {
    const scheduler = createProactiveScheduler({
      now: () => NOW,
      settings: BASE_SETTINGS,
    });
    const dispatched: string[] = [];
    const plan = await scheduler.runSweep(
      [thread({ id: "a" }), thread({ id: "b", stalledSinceMs: NOW - 900_000 })],
      (action) => dispatched.push(action.threadId)
    );
    assert.equal(plan.ok, true);
    assert.deepEqual(dispatched, ["b", "a"]);
  });

  it("honours the injected clock on every sweep", async () => {
    let clock = NOW;
    const scheduler = createProactiveScheduler({ now: () => clock, settings: BASE_SETTINGS });
    const dispatched: string[] = [];
    await scheduler.runSweep([thread()], (a) => dispatched.push(a.threadId));
    clock += BASE_SETTINGS.cooldownMs;
    await scheduler.runSweep([thread()], (a) => dispatched.push(a.threadId));
    assert.equal(dispatched.length, 2);
  });

  it("stops mid-sweep and reports the stop state", async () => {
    const scheduler = createProactiveScheduler({
      now: () => NOW,
      settings: { ...BASE_SETTINGS, maxActionsPerSweep: 4 },
    });
    assert.equal(scheduler.isStopped(), false);
    scheduler.stop();
    assert.equal(scheduler.isStopped(), true);

    const dispatched: string[] = [];
    await scheduler.runSweep([thread({ id: "a" }), thread({ id: "b" })], (a) =>
      dispatched.push(a.threadId)
    );
    assert.deepEqual(dispatched, []);
  });

  it("defaults to DEFAULT_PROACTIVE_SETTINGS when none are injected", () => {
    const scheduler = createProactiveScheduler({ now: () => NOW });
    assert.equal(scheduler.settings, DEFAULT_PROACTIVE_SETTINGS);
  });

  it("propagates an invalid-settings reason from the plan", async () => {
    const scheduler = createProactiveScheduler({
      now: () => NOW,
      settings: { ...BASE_SETTINGS, approvalReminderMs: -1 },
    });
    const dispatched: string[] = [];
    const plan = await scheduler.runSweep([thread()], (a) => dispatched.push(a.threadId));
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, "invalid_settings");
    assert.deepEqual(dispatched, []);
  });
});

describe("validateProactiveSettings", () => {
  it("accepts zero reminder and zero stall windows but positive cooldown and cap", () => {
    assert.equal(
      validateProactiveSettings({ approvalReminderMs: 0, cooldownMs: 1, maxActionsPerSweep: 1 }),
      true
    );
  });

  it("rejects negative, NaN, and non-numeric settings", () => {
    assert.equal(validateProactiveSettings({ ...BASE_SETTINGS, cooldownMs: -1 }), false);
    assert.equal(validateProactiveSettings({ ...BASE_SETTINGS, maxActionsPerSweep: 0 }), false);
    assert.equal(
      validateProactiveSettings({ ...BASE_SETTINGS, approvalReminderMs: Number.NaN }),
      false
    );
    assert.equal(
      validateProactiveSettings({ approvalReminderMs: 1, cooldownMs: 1, maxActionsPerSweep: 1 }),
      true
    );
  });
});
