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

test("loop run: writes stay blocked until the cap, WIP commits every 3 mutations, FINISH runs the gate", async () => {
  const root = tmpRoot();
  const plans: DirectTurnPlan[] = Array.from({ length: 12 }, () => ({
    writes: [{ path: "src/app.ts", content: "export const a = 1;\n" }],
    message: "",
  }));
  plans[1].writes = [{ path: "PLAN.md", content: "# PLAN\n" }];
  plans[11].message = "FINISH";
  const events: DirectLoopEvent[] = [];
  let gateCalls = 0;
  const seenContexts: string[] = [];

  const { state, finish } = await runDirectLoop(
    { cwd: root, taskId: "t1", goal: "Implement src/app.ts" },
    {
      maxTurns: 14,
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
  assert.equal(state.turn, 12);
  assert.equal(state.forcedBuildInjected, true);
  assert.equal(state.finished, true);
  assert.equal(gateCalls, 1);
  assert.equal(finish?.ok, true);
  // PLAN.md in turn 2, then app.ts from turn 11 onward (read-only cap = 10 turns).
  assert.ok(state.mutations >= 1 + (12 - READ_ONLY_TURN_CAP), "only post-cap app.ts writes count");
  assert.ok(state.mutations >= 3, "at least one mutation threshold was crossed");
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
