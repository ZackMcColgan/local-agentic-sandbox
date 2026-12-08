# PLAN — In-Product Anchored Task Loop (Phase 1: Direct Loop Core)

Goal: opt-in direct loop behind `TASK_EXECUTOR_MODE=direct` (default `tower`), hybrid writes,
pinned verification tools, 3-strike command guard, CI-parity finish gate. Default tower path untouched.

## Files to create (in order)

1. **web-ui/lib/subagents/directTools.ts** (~150 lines)
   - read_file, search, write_file, edit_file, run_command (pinned to run loop cwd).
   - Pinned verification: run_typecheck (`npx tsc --noEmit`), run_tests (target `tsx --test`),
     run_format (`npx prettier --check`) — always run in the right directory with canonical commands.
   - Wrong-directory hint: generic run_command invoking tsc/vitest/next outside a project dir returns
     a one-line hint naming the pinned tool + correct cwd.
   - 3-strike guard: normalized (command, exit code, first stderr line) failing 3x -> hard nudge.

2. **web-ui/lib/subagents/fileMutationGateway.ts** (edit — add ~60 lines)
   - Export `gatewayWriteLandThenRepair`: L1 protocol leaks hard-rejected (0 bytes written);
     everything else LANDS, returning parse diagnostics with exact line:col + ~10 numbered context lines.

3. **web-ui/lib/subagents/directFinishGate.ts** (~150 lines)
   - Auto-format changed files, host-bridge manifest/integrity check (reuse existing check),
     stray-artifact check on git status, `tsc --noEmit`, targeted tests + root host tests.
   - Failure -> { step, output }; two consecutive identical failure signatures => blocked.

4. **web-ui/lib/subagents/directLoop.ts** (~150 lines)
   - PLAN.md in turns 1-3; 10-turn read-only cap; forced start-building injection at turn 11.
   - Auto-WIP commit every 3 mutations; stream heartbeat (stall_state); runs in existing worktree.

5. **web-ui/lib/threads/directExecutorRoute.ts** (~25 lines)
   - Flag router: TASK_EXECUTOR_MODE=direct -> direct loop, else tower. Keep host-tool
     prohibitions and liveness behavior intact.

## Tests

- **web-ui/tests/directTools.test.ts** — pinned tools run in right dir; wrong-dir hint; 3-strike guard.
- **web-ui/tests/directLoop.test.ts** — L1 reject (0 bytes); L2 lands with line:col + context;
  turn-11 forced-build injection; finish gate rejects unformatted files / stray artifacts / failing tests.

## Verification

`npx tsc --noEmit` from web-ui, then `npx tsx --test tests/directTools.test.ts tests/directLoop.test.ts`.
PR into develop. No vendor/model names, no personal names.

## Status — FINISH run complete

- `tsc_out.txt` / `npm_out.txt` removed from the worktree root and the index.
- Flag routing landed in `web-ui/lib/threads/directExecutorRoute.ts` (pure router:
  `readExecutorMode` + `routeTaskExecutor`; `TASK_EXECUTOR_MODE=direct` selects
  `runDirectLoop`, tower stays the default, no tower/liveness/host-tool change).
- Tests: 10/10 green in `web-ui/tests/directTools.test.ts` and `web-ui/tests/directLoop.test.ts`.
- `npx tsc --noEmit` from web-ui: clean.

Caveat worth noting: no existing task-dispatch entrypoint imports the direct modules, so the
router is currently an unwired library hook rather than a call site inside the dispatch path.