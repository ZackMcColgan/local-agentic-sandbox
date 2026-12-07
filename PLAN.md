# PLAN — Async host jobs (never freeze a thread)

Branch: `exp/direct-mode-host-jobs` → PR into develop.

## Current state (from exploration)

- `host-bridge/jobStore.ts` + `host-bridge/server.ts` already have a working async
  job path (`POST /execute-async`, `GET /jobs/:id`, `GET /jobs/:id/output`, kill-tree,
  orphan stamping) tested by `web-ui/tests/hostAsyncJobs.test.ts`.
- The **tool layer never uses it**: `web-ui/lib/hostMode.ts:executeHostTool` calls
  `POST /execute` synchronously (up to 605s) — this is the freeze.
- No cancel-from-tool-layer path, no per-thread job ownership, no stop-reaps-jobs.
- Activity timeline (`web-ui/components/ActivityTimeline.tsx`, `lib/activityTimeline.ts`)
  renders running rows; no live host-job progress (elapsed + output tail).

## Files to create / modify (in order)

1. **`host-bridge/server.ts` + `host-bridge/jobStore.ts`** (bridge):
   - Add `ownerKey` (thread id) to `JobRecord`; accept `ownerKey` on `/execute-async`.
   - Add `POST /jobs/:id/cancel` (kill whole tree, stamp `cancelled`) and
     `POST /jobs/cancel-owner` (cancel every job for one ownerKey → stop reaping).
   - Add `cancelled` to JobStatus; extend tests.

2. **`web-ui/lib/hostJobs.ts`** (NEW — in-process job registry, small skeleton):
   - Map jobId → { ownerKey, tool, command, startedAt, lastTail }; register/unregister;
     `jobsForOwner(ownerKey)`; used by stop path and activity view.

3. **`web-ui/lib/hostMode.ts`** (tool layer sync→async conversion):
   - `HOST_SYNC_BUDGET_MS = 60_000` (single named constant, the only place).
   - `executeHostTool` for `host_run_powershell`: start via `/execute-async`, poll
     status; if finished inside budget → inline result (unchanged shape); else return
     `{ asyncJob: true, jobId, partialOutput, message }` to the model.
   - New tools: `host_job_status`, `host_job_output`, `host_job_cancel` (definitions +
     dispatch), advertised with host tools.

4. **Stop reaps jobs**: thread stop handler (find `app/api/threads/[id]` stop route /
   lib) → `POST /jobs/cancel-owner` + mark registry jobs cancelled.

5. **Live progress in chat**: expose in-flight host jobs per thread in the thread GET;
   render in `ActivityTimeline.tsx` as a running host row with ticking elapsed
   (`formatElapsedDuration`) + latest output tail (fit existing row design).

6. **Tests** (`web-ui/tests/`): extend `hostAsyncJobs.test.ts` with cancel +
   cancel-owner + owner-key; new `hostModeAsyncConversion.test.ts` for budget
   conversion logic (mock fetch); regression: existing suites must pass.

## Rules respected

- Host access stays behind existing switch/approval flow; scheduled/subagent still
  prohibited (no changes to those policies). No engine/serve/model-config edits.
- Milestone 6 (timeline/stall) already shipped — do not rebuild; journal regressions.