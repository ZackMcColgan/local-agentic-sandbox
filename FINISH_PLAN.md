# Finish plan — async host jobs (run 2, one test short)

Status: **done** — all 8 host tests pass, tsc --noEmit clean.

1. Ran `web-ui/tests/hostAsyncJobs.test.ts` → 7/8; the orphan-by-daemon-restart
   test read `cancelled` in jobs.json instead of `interrupted`.
2. Root cause (in `host-bridge/jobStore.ts`): on daemon shutdown
   `interruptActive()` kills each active process via its kill fn (which is
   `cancelTree` → sets `cancelled = true`), stamps `interrupted`, then the
   process `close` handler fired and **overwrote** the stamp with `"cancelled"`.
3. Fix (minimal, two edits in jobStore.ts):
   - `runPowershellJob`'s `proc.on("close")` no longer overwrites a terminal
     status the store already holds (interrupted/cancelled/done/failed) —
     shutdown/orphan recovery verdicts now survive.
   - `cancelOwnerJobs` stamps `cancelled` itself for jobs whose kill fn is not
     registered (pending/non-spawned), instead of relying on `cancelJob`'s
     pre-spawn side effect. `cancelJob` stays as the pure kill path used by
     `POST /jobs/:id/cancel`.
4. Removed committed test output `t1.txt` with `git rm` (amended into WIP).
5. Verified: 8/8 pass, `npx tsc --noEmit` clean.

No other files touched; everything that already passed was left alone.