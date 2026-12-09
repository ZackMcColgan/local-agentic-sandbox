import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gatewayWriteLandThenRepair } from "../lib/subagents/fileMutationGateway";
import {
  applyTurnWrites,
  createDirectLoopState,
  turnInjectionForTurn,
  runDirectLoop,
  EXPLORATION_CLOSED_OBSERVATION,
  FORCED_BUILD_INJECTION,
  READ_ONLY_TURN_CAP,
  type DirectLoopEvent,
  type DirectTurnPlan,
} from "../lib/subagents/directLoop";
import {
  runFinishGate,
  isStrayArtifactPath,
  checkStrayArtifacts,
  FinishGateTracker,
  failureSignature,
  type FinishGateResult,
} from "../lib/subagents/directFinishGate";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dl-"));
}

// ---------------------------------------------------------------- gateway ---

test("L1 envelope payload is hard-rejected at write time (0 bytes written)", () => {
  const root = tmpRoot();
  const target = path.join(root, "nested", "app.ts");
  assert.equal(fs.existsSync(target), false);

  const res = gatewayWriteLandThenRepair(
    root,
    "nested/app.ts",
    "```ts\nexport const ok = 1;\n```\n"
  );
  assert.equal(res.landed, false);
  assert.equal(res.layer, "L1");
  assert.equal(res.bytesWritten, 0);
  assert.equal(res.code, "MARKDOWN_CODE_FENCE_LEAK");
  assert.match(res.diagnostics || "", /L1 rejected/);
  assert.equal(fs.existsSync(target), false, "nothing may land on disk for an L1 payload");
});

test("L2 syntax error lands on disk and reports exact line:col plus ~10 context lines", () => {
  const root = tmpRoot();
  const lines = Array.from({ length: 15 }, (_, i) => `const v${i} = ${i};`);
  lines[7] = "const broken = = 7;";
  const content = `${lines.join("\n")}\n`;
  const rel = "src/broken.ts";

  const res = gatewayWriteLandThenRepair(root, rel, content);
  assert.equal(res.landed, true, "L2 content must land, not be rejected");
  assert.equal(res.layer, "L2");
  assert.equal(res.code, "TS_PARSE_ERROR");
  assert.equal(res.bytesWritten, Buffer.byteLength(content, "utf8"));
  assert.equal(fs.readFileSync(path.join(root, rel), "utf8"), content, "full content is on disk");

  const diagnostics = res.diagnostics || "";
  const match = /\[(?:line\s+)?(\d+),\s*col\s*(\d+)\]/.exec(diagnostics);
  assert.ok(match, `expected line:col in diagnostics: ${diagnostics}`);
  assert.equal(Number(match[1]), 8, "the reported line is the broken line");
  assert.ok(Number(match[2]) > 0);
  const contextLines = diagnostics.split("\n").filter((l) => /^\s*\d+: /.test(l));
  assert.ok(
    contextLines.length >= 9,
    `expected ~10 numbered context lines, got ${contextLines.length}`
  );
  assert.match(diagnostics, /8: const broken = = 7;/);
});

// ------------------------------------------------------------- loop turns ---

test("10 read-only turns allow no writes; the forced start-building injection fires at turn 11", () => {
  const root = tmpRoot();
  const state = createDirectLoopState();
  const events: DirectLoopEvent[] = [];
  const writes: DirectTurnPlan = {
    writes: [
      { path: "PLAN.md", content: "# PLAN\n" },
      { path: "src/app.ts", content: "export const a = 1;\n" },
    ],
  };

  for (let turn = 1; turn <= READ_ONLY_TURN_CAP; turn += 1) {
    state.turn = turn;
    const injection = turnInjectionForTurn(turn, state);
    if (turn === 1) assert.match(injection || "", /PLAN\.md/);
    assert.equal(state.forcedBuildInjected, false, "no forced-build injection before the cap");
    // The loop filters non-PLAN writes out of read-only turns; applyTurnWrites
    // then only ever sees the filtered plan.
    const writable = {
      ...writes,
      writes: (writes.writes || []).filter((w) => /PLAN\.md$/.test(w.path)),
    };
    applyTurnWrites({ cwd: root }, state, writable, (e) => events.push(e));
  }
  const app = path.join(root, "src", "app.ts");
  assert.equal(fs.existsSync(app), false, "no app write lands during the read-only cap");
  assert.equal(state.mutations, READ_ONLY_TURN_CAP, "only the PLAN.md write landed each turn");
  assert.equal(state.forcedBuildInjected, false);

  // Turn 11 forces building.
  state.turn = READ_ONLY_TURN_CAP + 1;
  const injection = turnInjectionForTurn(state.turn, state);
  assert.equal(injection, FORCED_BUILD_INJECTION);
  assert.match(FORCED_BUILD_INJECTION, /read-only exploration cap \(10 turns\)/i);
  assert.equal(state.forcedBuildInjected, true);
  assert.equal(turnInjectionForTurn(state.turn, state), null, "injected once only");
});

test("loop run: 10-turn exploration cap fires forced-build injection at turn 11, WIP commits every 3 mutations, FINISH runs the gate", async () => {
  const root = tmpRoot();
  const plans: DirectTurnPlan[] = Array.from({ length: 13 }, (_, idx) => {
    const turn = idx + 1;
    if (turn === 2) {
      return { writes: [{ path: "PLAN.md", content: "# PLAN\n" }], message: "" };
    }
    if (turn <= READ_ONLY_TURN_CAP) {
      return { read: `probe-${turn}.txt`, message: "" };
    }
    return {
      writes: [{ path: "src/app.ts", content: `export const a = ${turn};\n` }],
      message: turn === 13 ? "FINISH" : "",
    };
  });
  const events: DirectLoopEvent[] = [];
  let gateCalls = 0;
  const seenContexts: string[] = [];

  const { state, finish } = await runDirectLoop(
    { cwd: root, taskId: "t1", goal: "Implement src/app.ts" },
    {
      maxTurns: 15,
      modelTurn: (turn, context) => {
        seenContexts.push(context);
        return plans[turn - 1] || {};
      },
      emit: (e) => events.push(e),
      finish: () => {
        gateCalls += 1;
        return {
          ok: true,
          blocked: false,
          results: [{ step: "typecheck", ok: true, output: "clean" }],
        };
      },
    }
  );

  assert.equal(state.planWritten, true);
  assert.equal(state.turn, 13);
  assert.equal(state.forcedBuildInjected, true);
  assert.equal(state.finished, true);
  assert.equal(gateCalls, 1);
  assert.equal(finish?.ok, true);
  // PLAN.md in turn 2, then app.ts on turns 11, 12, 13 (4 total mutations -> crosses WIP commit threshold 3).
  assert.equal(state.mutations, 4, "PLAN.md plus 3 post-cap app.ts writes");
  assert.ok(
    seenContexts.some((c) => /READ-ONLY EXPLORATION \(10\/10\)/.test(c)),
    "turn 10 context is still read-only"
  );
  assert.ok(
    seenContexts.some((c) => /BUILDING:/.test(c)),
    "post-cap turns switch to the building context"
  );
  assert.ok(
    seenContexts.some((c) => c.includes(FORCED_BUILD_INJECTION)),
    "forced-build context is fed to the model"
  );
  assert.ok(
    events.some((e) => e.type === "heartbeat" && e.stallState === "active"),
    "stream heartbeat is emitted per turn"
  );
  assert.ok(
    !events.some((e) => e.type === "write_reject"),
    "nothing lands, so nothing is rejected"
  );
});

// ------------------------------------------------------------ finish gate ---

test("finish gate rejects unformatted files, stray artifacts and failing tests", () => {
  const cwd = tmpRoot();
  const calls: string[] = [];
  const run = (_cwd: string, command: string) => {
    calls.push(command);
    if (/prettier/.test(command)) {
      return { status: 1, output: "[warn] Code style issues found in 1 file." };
    }
    if (/tsc/.test(command)) return { status: 0, output: "" };
    if (/tsx --test/.test(command)) {
      return { status: 1, output: "not ok 1 - regression\n# fail 1" };
    }
    return { status: 0, output: "" };
  };
  const gate = runFinishGate({ cwd, changedFiles: ["lib/app.ts"] }, { run });
  assert.equal(gate.ok, false);
  const byStep = new Map(gate.results.map((r) => [r.step, r]));
  assert.equal(byStep.get("auto-format")?.ok, false, "unformatted files are rejected");
  assert.equal(byStep.get("tests")?.ok, false, "failing tests are rejected");
  assert.match(gate.failedStep?.output || "", /style issues|fail 1/);
  assert.ok(calls.some((c) => /prettier/.test(c)));

  // A clean format but failing tests still fails the gate.
  const gate2 = runFinishGate(
    { cwd, changedFiles: ["tests/x.test.ts"] },
    {
      run: (_c, command) =>
        /tsx --test/.test(command) ? { status: 1, output: "# fail 1" } : { status: 0, output: "" },
      format: () => {},
    }
  );
  assert.equal(gate2.ok, false);

  // Everything green: the gate passes.
  const ok = runFinishGate(
    { cwd, changedFiles: [] },
    {
      run: () => ({ status: 0, output: "" }),
      format: () => {},
    }
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.failedStep, undefined);
});

test("finish gate rejects stray artifacts in the working tree", () => {
  assert.equal(isStrayArtifactPath("tmp-out.log"), true);
  assert.equal(isStrayArtifactPath("scratch/notes.txt"), false, "plain paths are not strays");
  assert.equal(isStrayArtifactPath("scratch/output.log"), true);
  assert.equal(isStrayArtifactPath("build/tmp-8812"), true);
  assert.equal(isStrayArtifactPath("debug.ts"), true);
  assert.equal(isStrayArtifactPath("lib/subagents/directLoop.ts"), false);
  assert.equal(isStrayArtifactPath("tests/directLoop.test.ts"), false);

  // A scratch log dropped in the repo worktree is caught by the stray-artifact step.
  // checkStrayArtifacts shells out to git, so it needs a real repo cwd.
  const repo = path.resolve(__dirname, "..", "..");
  let insideWorkTree = true;
  try {
    execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: repo, encoding: "utf8" });
  } catch {
    insideWorkTree = false;
  }
  if (!insideWorkTree) {
    const skipped = checkStrayArtifacts(repo);
    assert.equal(skipped.step, "stray-artifacts");
    assert.match(skipped.output, /git status unavailable/);
    return;
  }
  // Scratch paths are gitignored in this repo, so git status --porcelain (without
  // --ignored) never lists them; seed the tracked index too so the step is exercised.
  const tracked: string[] = [];
  for (const rel of ["scratch.log", "web-ui/scratch.log"]) {
    const full = path.join(repo, rel.replace(/\//g, path.sep));
    fs.writeFileSync(full, "noise\n");
    try {
      execFileSync("git", ["add", "-f", rel], { cwd: repo, encoding: "utf8" });
      tracked.push(rel);
    } catch {
      fs.rmSync(full, { force: true });
    }
  }
  assert.ok(tracked.length > 0, "could not stage a scratch artifact to test against");
  try {
    const dirty = checkStrayArtifacts(repo);
    assert.equal(dirty.step, "stray-artifacts");
    assert.equal(dirty.ok, false);
    assert.match(dirty.output, /Stray artifacts block finish/);
    assert.match(dirty.output, /scratch\.log/);
  } finally {
    for (const rel of tracked) {
      execFileSync("git", ["rm", "--cached", "-q", "-f", rel], { cwd: repo, encoding: "utf8" });
      fs.rmSync(path.join(repo, rel.replace(/\//g, path.sep)), { force: true });
    }
  }
  assert.equal(checkStrayArtifacts(repo).ok, true, "clean tree passes again");
});

test("two consecutive identical gate failure signatures park the run as blocked", () => {
  const tracker = new FinishGateTracker();
  const failing = (output: string): FinishGateResult => {
    const step = { step: "typecheck", ok: false, output };
    return { ok: false, blocked: false, failedStep: step, results: [step] };
  };
  // The tracker repeats the signature it is handed, so a literal repeat parks.
  const repeat = failing("error TS2304: Cannot find name 'x'.");
  assert.equal(
    failureSignature(failing("error TS2304: Cannot find name 'x'.").failedStep!),
    "typecheck::error TS2304: Cannot find name 'x'."
  );
  assert.equal(tracker.record(repeat), false);
  assert.equal(tracker.record(repeat), true, "two consecutive identical signatures park the run");
  assert.equal(tracker.record(repeat), true);
  assert.equal(tracker.record({ ok: true, blocked: false, results: [] }), false);
  assert.equal(tracker.record(repeat), false, "a pass resets the signature");

  // Different first lines never trip the block, even for the same step.
  const fresh = new FinishGateTracker();
  assert.equal(fresh.record(failing("line A")), false);
  assert.equal(fresh.record(failing("line B")), false);
  assert.equal(fresh.record(failing("line C")), false);
});

test("runDirectLoop rejects loudly when modelTurn hook is absent (never returns empty-plan success)", async () => {
  const root = tmpRoot();
  await assert.rejects(
    async () => {
      await runDirectLoop({ cwd: root, taskId: "t-missing-hook", goal: "Do work" }, {});
    },
    /requires a modelTurn hook/i,
    "missing modelTurn must be a hard failure"
  );
});

test("production direct modelTurn forwards goal into prompt, parses think+JSON plan, and records token usage", async () => {
  const { createProductionDirectModelTurn, parseDirectTurnPlan } =
    await import("../lib/subagents/directModelTurn");
  const seenPrompts: string[] = [];
  const observedUsage: Array<{ promptTokens: number; outputTokens: number }> = [];

  const parsed = parseDirectTurnPlan(
    '<think>planning</think>\n```json\n{"writes":[{"path":"PLAN.md","content":"# Plan\\n"}],"message":"wrote plan"}\n```'
  );
  assert.equal(parsed.writes?.[0]?.path, "PLAN.md");
  assert.equal(parsed.message, "wrote plan");

  const { modelTurn, getUsage } = createProductionDirectModelTurn({
    goal: "Create hello.ts exporting greeting",
    cwd: tmpRoot(),
    taskId: "t-prod-turn",
    model: "test-model",
    generate: async (req) => {
      seenPrompts.push(req.prompt);
      return {
        text: JSON.stringify({
          writes: [{ path: "PLAN.md", content: "# PLAN\n- hello.ts\n" }],
          message: "PLAN written",
        }),
        model: req.model,
        promptTokens: 320,
        outputTokens: 85,
      };
    },
    onUsage: (u) => {
      observedUsage.push({ promptTokens: u.promptTokens, outputTokens: u.outputTokens });
    },
  });

  const plan = await modelTurn(1, "taskId=t-prod-turn turn=1");
  assert.equal(seenPrompts.length, 1);
  assert.match(seenPrompts[0], /Create hello\.ts exporting greeting/);
  assert.equal(plan.writes?.[0]?.path, "PLAN.md");
  assert.equal(observedUsage.length, 1);
  assert.deepEqual(observedUsage[0], { promptTokens: 320, outputTokens: 85 });
  assert.deepEqual(getUsage(), {
    rounds: 1,
    promptTokens: 320,
    outputTokens: 85,
    roundPromptTokens: [320],
    model: "test-model",
  });
});

test("Test 5: production modelTurn generate call carries Deliverable 1 sampling options exactly", async () => {
  const { createProductionDirectModelTurn } = await import("../lib/subagents/directModelTurn");
  const { LlamaCppProvider } = await import("../lib/llm/provider");

  const capturedOptions: Array<Record<string, unknown> | undefined> = [];
  const { modelTurn } = createProductionDirectModelTurn({
    goal: "Check sampling defaults",
    cwd: tmpRoot(),
    taskId: "t-sampling-defaults",
    model: "test-model",
    env: {},
    generate: async (req) => {
      capturedOptions.push(req.options);
      return {
        text: JSON.stringify({ read: "README.md" }),
        model: req.model,
      };
    },
  });

  await modelTurn(1, "taskId=t-sampling-defaults turn=1");
  assert.equal(capturedOptions.length, 1);
  assert.deepEqual(capturedOptions[0], {
    temperature: 0.6,
    top_p: 0.95,
    top_k: 20,
    min_p: 0.0,
    presence_penalty: 1.0,
    repetition_penalty: 1.0,
  });

  // Verify Strata/llama.cpp provider forwards all 6 sampling fields when set,
  // and omits the 5 new fields when unset (preserving tower-path payload byte-for-byte).
  const sentBodies: Array<Record<string, unknown>> = [];
  const fakeFetch: typeof fetch = (async (_url, init) => {
    sentBodies.push(JSON.parse(String(init?.body || "{}")));
    return new Response(
      'data: {"choices":[{"delta":{"content":"{\\"message\\":\\"ok\\"}"}}]}\ndata: [DONE]\n',
      { status: 200, headers: { "Content-Type": "text/event-stream" } }
    );
  }) as typeof fetch;

  const provider = new LlamaCppProvider("strata");
  await provider.generate(
    { model: "test-model", prompt: "direct turn", options: capturedOptions[0] },
    "http://127.0.0.1:8080",
    { fetchImpl: fakeFetch }
  );
  assert.equal(sentBodies[0].temperature, 0.6);
  assert.equal(sentBodies[0].top_p, 0.95);
  assert.equal(sentBodies[0].top_k, 20);
  assert.equal(sentBodies[0].min_p, 0.0);
  assert.equal(sentBodies[0].presence_penalty, 1.0);
  assert.equal(sentBodies[0].repetition_penalty, 1.0);

  await provider.generate(
    { model: "test-model", prompt: "tower turn", options: { temperature: 0.1 } },
    "http://127.0.0.1:8080",
    { fetchImpl: fakeFetch }
  );
  assert.equal(sentBodies[1].temperature, 0.1);
  assert.equal("top_p" in sentBodies[1], false);
  assert.equal("top_k" in sentBodies[1], false);
  assert.equal("min_p" in sentBodies[1], false);
  assert.equal("presence_penalty" in sentBodies[1], false);
  assert.equal("repetition_penalty" in sentBodies[1], false);
});

test("Test 10: DIRECT_SAMPLING_* env overrides carry overridden values and fall back defensively on invalid input", async () => {
  const { createProductionDirectModelTurn, DEFAULT_DIRECT_SAMPLING_OPTIONS } =
    await import("../lib/subagents/directModelTurn");

  const prev: Record<string, string | undefined> = {
    DIRECT_SAMPLING_TEMPERATURE: process.env.DIRECT_SAMPLING_TEMPERATURE,
    DIRECT_SAMPLING_TOP_P: process.env.DIRECT_SAMPLING_TOP_P,
    DIRECT_SAMPLING_TOP_K: process.env.DIRECT_SAMPLING_TOP_K,
    DIRECT_SAMPLING_MIN_P: process.env.DIRECT_SAMPLING_MIN_P,
    DIRECT_SAMPLING_PRESENCE_PENALTY: process.env.DIRECT_SAMPLING_PRESENCE_PENALTY,
    DIRECT_SAMPLING_REPETITION_PENALTY: process.env.DIRECT_SAMPLING_REPETITION_PENALTY,
  };

  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  try {
    // 1. Unset env -> exact brief defaults.
    for (const k of Object.keys(prev)) delete process.env[k];
    const defaultCaptured: Array<Record<string, unknown> | undefined> = [];
    const defaultTurn = createProductionDirectModelTurn({
      goal: "Default env arm",
      cwd: tmpRoot(),
      taskId: "t-env-default",
      model: "test-model",
      generate: async (req) => {
        defaultCaptured.push(req.options);
        return { text: JSON.stringify({ read: "README.md" }), model: req.model };
      },
    });
    await defaultTurn.modelTurn(1, "turn=1");
    assert.deepEqual(defaultCaptured[0], { ...DEFAULT_DIRECT_SAMPLING_OPTIONS });

    // 2. Explicit env overrides (e.g. vendor thinking preset arm).
    process.env.DIRECT_SAMPLING_TEMPERATURE = "1.0";
    process.env.DIRECT_SAMPLING_TOP_P = "0.92";
    process.env.DIRECT_SAMPLING_TOP_K = "40";
    process.env.DIRECT_SAMPLING_MIN_P = "0.05";
    process.env.DIRECT_SAMPLING_PRESENCE_PENALTY = "1.5";
    process.env.DIRECT_SAMPLING_REPETITION_PENALTY = "1.05";
    const overrideCaptured: Array<Record<string, unknown> | undefined> = [];
    const overrideTurn = createProductionDirectModelTurn({
      goal: "Override env arm",
      cwd: tmpRoot(),
      taskId: "t-env-override",
      model: "test-model",
      generate: async (req) => {
        overrideCaptured.push(req.options);
        return { text: JSON.stringify({ read: "README.md" }), model: req.model };
      },
    });
    await overrideTurn.modelTurn(1, "turn=1");
    assert.deepEqual(overrideCaptured[0], {
      temperature: 1.0,
      top_p: 0.92,
      top_k: 40,
      min_p: 0.05,
      presence_penalty: 1.5,
      repetition_penalty: 1.05,
    });

    // 3. Invalid env values fall back defensively to defaults.
    process.env.DIRECT_SAMPLING_TEMPERATURE = "not-a-number";
    process.env.DIRECT_SAMPLING_TOP_P = "2.5";
    process.env.DIRECT_SAMPLING_TOP_K = "12.5";
    process.env.DIRECT_SAMPLING_MIN_P = "-0.1";
    process.env.DIRECT_SAMPLING_PRESENCE_PENALTY = "Infinity";
    process.env.DIRECT_SAMPLING_REPETITION_PENALTY = "";
    const invalidCaptured: Array<Record<string, unknown> | undefined> = [];
    const invalidTurn = createProductionDirectModelTurn({
      goal: "Invalid env arm",
      cwd: tmpRoot(),
      taskId: "t-env-invalid",
      model: "test-model",
      generate: async (req) => {
        invalidCaptured.push(req.options);
        return { text: JSON.stringify({ read: "README.md" }), model: req.model };
      },
    });
    await invalidTurn.modelTurn(1, "turn=1");
    assert.deepEqual(invalidCaptured[0], { ...DEFAULT_DIRECT_SAMPLING_OPTIONS });
  } finally {
    restore();
  }
});

test("Test 1: post-cap read-only plan is rejected with exploration-closed observation; write resets streak; 3 consecutive non-write turns park blocked", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "secret.txt"), "SHOULD_NOT_BE_READ_POST_CAP\n", "utf8");
  const seenContexts: string[] = [];
  const events: DirectLoopEvent[] = [];

  const { state } = await runDirectLoop(
    { cwd: root, taskId: "t-post-cap-streak", goal: "Write src/out.ts" },
    {
      maxTurns: 25,
      emit: (e) => events.push(e),
      modelTurn: (turn, context) => {
        seenContexts.push(context);
        if (turn === 1) {
          return { writes: [{ path: "PLAN.md", content: "# PLAN\n" }] };
        }
        if (turn <= READ_ONLY_TURN_CAP) {
          // Distinct reads during exploration to reach turn 11 cleanly.
          return { read: `nonexistent-${turn}.txt` };
        }
        // Post-cap turns 11 and 12: read-only -> rejected (streak 1, streak 2).
        if (turn === 11 || turn === 12) {
          return { read: "secret.txt" };
        }
        // Turn 13: real write -> resets consecutive non-write streak to 0.
        if (turn === 13) {
          return { writes: [{ path: "src/out.ts", content: "export const ok = 1;\n" }] };
        }
        // Turns 14, 15, 16: 3 consecutive post-cap non-write plans -> parks blocked on turn 16.
        return { read: "secret.txt" };
      },
    }
  );

  // Turn 12 context must show the exact exploration-closed observation and NOT the file contents.
  assert.ok(
    seenContexts[11].includes(EXPLORATION_CLOSED_OBSERVATION),
    `expected exploration-closed observation on turn 12, got:\n${seenContexts[11]}`
  );
  assert.equal(
    seenContexts.some((c) => c.includes("SHOULD_NOT_BE_READ_POST_CAP")),
    false,
    "post-cap read must not be executed"
  );

  // Because turn 13's write reset the streak, turn 14 and 15 did NOT block; turn 16 (3rd consecutive) blocked.
  assert.equal(state.turn, 16, "streak reset on turn 13 write so block must fire on turn 16");
  assert.equal(state.blocked, true);
  assert.equal(state.consecutiveNonWriteTurns, 3);
  assert.match(state.blockedReason || "", /non-write streak/i);
  assert.ok(
    events.some((e) => e.type === "guardrail" && /non-write streak/i.test(e.message)),
    "guardrail event must be emitted when streak parks the loop"
  );
});

test("Test 3: duplicate read and duplicate search are refused with already-read/searched observation and not re-executed", async () => {
  const root = tmpRoot();
  // Initialize a tiny git repo so directSearch (git grep) executes cleanly.
  execFileSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(path.join(root, "notes.txt"), "ALPHA_V1\n", "utf8");
  fs.writeFileSync(path.join(root, "code.ts"), "export const NEEDLE_TOKEN = 1;\n", "utf8");
  execFileSync("git", ["add", "notes.txt", "code.ts"], { cwd: root });

  const seenContexts: string[] = [];

  const { state } = await runDirectLoop(
    { cwd: root, taskId: "t-repeat-ledger", goal: "Inspect once then build" },
    {
      maxTurns: 6,
      modelTurn: (turn, context) => {
        seenContexts.push(context);
        if (turn === 1) {
          return { read: "notes.txt" };
        }
        if (turn === 2) {
          // Mutate file on disk before duplicate read: if re-executed, ALPHA_V2 would appear.
          fs.writeFileSync(path.join(root, "notes.txt"), "ALPHA_V2_SHOULD_NOT_APPEAR\n", "utf8");
          return { read: "  notes.txt  " };
        }
        if (turn === 3) {
          return { search: "NEEDLE_TOKEN" };
        }
        if (turn === 4) {
          // Mutate tracked file before duplicate search: if re-executed, NEW_MATCH_LINE would appear.
          fs.writeFileSync(
            path.join(root, "code.ts"),
            "export const NEEDLE_TOKEN = 2; // NEW_MATCH_LINE\n",
            "utf8"
          );
          return { search: "  NEEDLE_TOKEN  " };
        }
        return { message: "FINISH", noChangeReason: "verified repeat guard" };
      },
      finish: () => ({ ok: true, blocked: false, results: [] }),
    }
  );

  // Turn 2 saw ALPHA_V1 from turn 1.
  assert.match(seenContexts[1], /ALPHA_V1/);
  // Turn 3 saw the duplicate-read refusal and NEVER ALPHA_V2.
  assert.ok(
    seenContexts[2].includes("Already read notes.txt on turn 1 — proceed to writes[]."),
    `expected repeat read observation on turn 3, got:\n${seenContexts[2]}`
  );
  assert.equal(seenContexts[2].includes("ALPHA_V2_SHOULD_NOT_APPEAR"), false);

  // Turn 4 saw the initial search output from turn 3.
  assert.match(seenContexts[3], /code\.ts:1:.*NEEDLE_TOKEN/);
  // Turn 5 saw the duplicate-search refusal and NEVER NEW_MATCH_LINE.
  assert.ok(
    seenContexts[4].includes("Already searched NEEDLE_TOKEN on turn 3 — proceed to writes[]."),
    `expected repeat search observation on turn 5, got:\n${seenContexts[4]}`
  );
  assert.equal(seenContexts[4].includes("NEW_MATCH_LINE"), false);
  assert.equal(state.actionLedger.get("read:notes.txt"), 1);
  assert.equal(state.actionLedger.get("search:NEEDLE_TOKEN"), 3);
});

test("Test 4: malformed model reply produces parse-error observation on next turn; 3 consecutive malformed replies park blocked", async () => {
  const { createProductionDirectModelTurn, parseDirectTurnPlan } =
    await import("../lib/subagents/directModelTurn");

  // Direct parser check: malformed JSON returns structured parseError (never silent {}).
  const badParsed = parseDirectTurnPlan("{not valid json");
  assert.ok(badParsed.parseError && badParsed.parseError.length > 0);
  assert.equal(badParsed.rawOutput, "{not valid json");

  // Empty model reply still throws from production modelTurn.
  const emptyTurn = createProductionDirectModelTurn({
    goal: "Empty reply test",
    cwd: tmpRoot(),
    taskId: "t-empty-reply",
    model: "test-model",
    generate: async (req) => ({ text: "   ", model: req.model }),
  });
  await assert.rejects(() => emptyTurn.modelTurn(1, "turn=1"), /empty response/i);

  // Full loop test: malformed (1) -> valid (resets strikes to 0) -> malformed (1, 2, 3) -> blocked.
  const replies = [
    "{broken-first",
    JSON.stringify({ writes: [{ path: "PLAN.md", content: "# PLAN\n" }] }),
    "not json at all 1",
    "[1, 2, 3]",
    "{broken-final",
  ];
  let idx = 0;
  const seenContexts: string[] = [];
  const events: DirectLoopEvent[] = [];

  const { modelTurn } = createProductionDirectModelTurn({
    goal: "Parse strike test",
    cwd: tmpRoot(),
    taskId: "t-parse-strikes",
    model: "test-model",
    generate: async (req) => {
      const text = replies[idx++] ?? "{fallback-broken";
      return { text, model: req.model };
    },
  });

  const { state } = await runDirectLoop(
    { cwd: tmpRoot(), taskId: "t-parse-strikes", goal: "Parse strike test" },
    {
      maxTurns: 10,
      emit: (e) => events.push(e),
      modelTurn: async (turn, context) => {
        seenContexts.push(context);
        return modelTurn(turn, context);
      },
    }
  );

  // Turn 2 received the exact parse error observation from turn 1's malformed reply.
  assert.match(
    seenContexts[1],
    /Your last reply was not a valid plan JSON object:/,
    `expected parse error observation on turn 2, got:\n${seenContexts[1]}`
  );
  // Turn 2 was valid, resetting strikes; turns 3, 4, 5 were malformed -> blocked on turn 5.
  assert.equal(
    state.turn,
    5,
    "valid turn 2 resets strikes so 3 consecutive failures park on turn 5"
  );
  assert.equal(state.blocked, true);
  assert.equal(state.consecutiveParseFailures, 3);
  assert.match(state.blockedReason || "", /3 consecutive malformed/i);

  // Raw model outputs were logged via emit (never silent).
  const parseEvents = events.filter((e) => e.type === "parse_error");
  assert.equal(parseEvents.length, 4);
  assert.ok(parseEvents[0].message.includes("{broken-first"));
  assert.ok(parseEvents[3].message.includes("{broken-final"));
});

test("Test 2: pre-cap plan with a real (non-PLAN.md) write ends exploration immediately while PLAN.md does not", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "later.txt"), "SHOULD_NOT_READ_AFTER_EARLY_END\n", "utf8");
  const seenContexts: string[] = [];

  const { state, finish } = await runDirectLoop(
    { cwd: root, taskId: "t-early-write", goal: "Write src/early.ts immediately" },
    {
      maxTurns: 8,
      modelTurn: (turn, context) => {
        seenContexts.push(context);
        if (turn === 1) {
          // PLAN.md write must NOT end exploration early.
          return { writes: [{ path: "PLAN.md", content: "# PLAN\n- src/early.ts\n" }] };
        }
        if (turn === 2) {
          // Real non-PLAN.md write on turn 2 must land immediately AND end exploration.
          return {
            writes: [{ path: "src/early.ts", content: "export const early = true;\n" }],
          };
        }
        if (turn === 3) {
          // Now exploration is closed, so a read-only plan must be rejected.
          return { read: "later.txt" };
        }
        return {
          writes: [{ path: "src/early.ts", content: "export const early = 2;\n" }],
          message: "Done. FINISH",
        };
      },
      finish: () => ({ ok: true, blocked: false, results: [] }),
    }
  );

  // Turn 2 context is still READ-ONLY EXPLORATION (PLAN.md on turn 1 did not end it).
  assert.match(seenContexts[1], /READ-ONLY EXPLORATION \(2\/10\)/);
  // Turn 3 context is BUILDING because turn 2's real write ended exploration immediately.
  assert.match(seenContexts[2], /BUILDING:/);
  // Turn 4 context saw EXPLORATION_CLOSED_OBSERVATION from turn 3's rejected read.
  assert.ok(
    seenContexts[3].includes(EXPLORATION_CLOSED_OBSERVATION),
    `expected exploration-closed observation on turn 4, got:\n${seenContexts[3]}`
  );
  assert.equal(
    seenContexts.some((c) => c.includes("SHOULD_NOT_READ_AFTER_EARLY_END")),
    false
  );
  assert.equal(state.explorationEnded, true);
  assert.equal(state.finished, true);
  assert.equal(finish?.ok, true);
  assert.equal(fs.existsSync(path.join(root, "src", "early.ts")), true);
  assert.match(fs.readFileSync(path.join(root, "src", "early.ts"), "utf8"), /early = 2/);
});

test("Test 7: a plan with reads: [a, b] returns both files' observations in one turn and modelTurn prompt documents reads + closed exploration", async () => {
  const { createProductionDirectModelTurn, parseDirectTurnPlan } =
    await import("../lib/subagents/directModelTurn");
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "a.txt"), "CONTENT_A_LINE\n", "utf8");
  fs.writeFileSync(path.join(root, "b.txt"), "CONTENT_B_LINE\n", "utf8");

  const parsed = parseDirectTurnPlan(JSON.stringify({ reads: ["a.txt", "b.txt"] }));
  assert.deepEqual(parsed.reads, ["a.txt", "b.txt"]);

  const seenPrompts: string[] = [];
  let call = 0;
  const { modelTurn } = createProductionDirectModelTurn({
    goal: "Read both a.txt and b.txt in one turn",
    cwd: root,
    taskId: "t-multi-read",
    model: "test-model",
    generate: async (req) => {
      call += 1;
      seenPrompts.push(req.prompt);
      if (call === 1) {
        return { text: JSON.stringify({ reads: ["a.txt", "b.txt"] }), model: req.model };
      }
      return {
        text: JSON.stringify({
          writes: [{ path: "out.ts", content: "export const combined = true;\n" }],
          message: "Combined. FINISH",
        }),
        model: req.model,
      };
    },
  });

  const { state, finish } = await runDirectLoop(
    { cwd: root, taskId: "t-multi-read", goal: "Read both a.txt and b.txt in one turn" },
    {
      maxTurns: 5,
      modelTurn,
      finish: () => ({ ok: true, blocked: false, results: [] }),
    }
  );

  assert.equal(call, 2);
  assert.equal(state.finished, true);
  assert.equal(finish?.ok, true);
  // Turn 1 prompt schema documents `reads` and exploration closure.
  assert.match(seenPrompts[0], /"reads":/);
  assert.match(seenPrompts[0], /CLOSED/i);
  // Turn 2 prompt carries BOTH files' observations from turn 1 in separate blocks.
  assert.match(seenPrompts[1], /read\(a\.txt\):[\s\S]*CONTENT_A_LINE/);
  assert.match(seenPrompts[1], /read\(b\.txt\):[\s\S]*CONTENT_B_LINE/);
  assert.equal(state.actionLedger.get("read:a.txt"), 1);
  assert.equal(state.actionLedger.get("read:b.txt"), 1);
});
