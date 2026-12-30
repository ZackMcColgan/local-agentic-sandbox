# Delight Program Rung 1 — Golden-Path E2E & Latency Budgets

This document defines the golden-path test matrix, 2026-12-30 owner screenshot
regressions, screenshot baselines, and hermetic test-environment latency budgets
for Sandy's web UI (`web-ui/tests/e2e/delightGoldenPath.spec.ts` and
`web-ui/tests/delightRegressions.test.ts`).

## Latency Budgets (Hermetic Test Environment)

These budgets guard UI rendering and client SSE handling regressions against the
local stubbed/loopback server in Playwright (`390x844` phone portrait primary).
They intentionally measure client + Next.js UI overhead rather than live GPU
model inference.

| Metric                 | Warn (ms) | Hard Budget (ms) | Measurement                                                                          |
| ---------------------- | --------: | ---------------: | ------------------------------------------------------------------------------------ |
| `firstTokenMs`         |      1500 |             3000 | Send action to first streamed assistant token visible in `assistant-summary-content` |
| `approvalCardRenderMs` |       750 |             2000 | Trigger / `approval_required` SSE emission to `host-approval-card` visible           |
| `approvalResumeMs`     |      1500 |             3000 | `Approve` button click to resumed assistant token visible                            |
| `copyFeedbackMs`       |       400 |             1000 | `CodeBlock` `Copy` button click to `Copied` confirmation visible                     |

### Failure Policy

- `measuredMs <= warnMs`: `pass`
- `warnMs < measuredMs <= budgetMs`: `warn` (recorded in Playwright annotations and `test-results/delight-latency.json`)
- `measuredMs > budgetMs`: `fail` (test fails the CI run)

Source of truth: `web-ui/tests/e2e/helpers/latencyBudgets.ts`.
CI artifact: `delight-golden-path-artifacts` (`test-results/delight-latency.json` and `test-results/delight-screenshots/`).

## 2026-12-30 Owner Screenshot Regression Lock

| Regression Name                                                | Source PR                                 | Status on `develop`                                      | Coverage                                                   |
| -------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------- |
| `REGRESSION_2026_12_30_0232_CT_BROWSER_PERMISSION_CALM`        | PR #340 (merged)                          | Active                                                   | `delightRegressions.test.ts` + `delightGoldenPath.spec.ts` |
| `REGRESSION_2026_12_30_1020_CT_TAINT_READONLY_INSPECTION`      | PR #342 (merged)                          | Active                                                   | `delightRegressions.test.ts`                               |
| `REGRESSION_2026_12_30_1025_CT_HARD_ROUND_CAP_40`              | PR #343 (merged)                          | Active                                                   | `delightRegressions.test.ts` + `delightGoldenPath.spec.ts` |
| `REGRESSION_2026_12_30_1025_CT_SYNTHESIS_EMPTY_DEAD_END`       | PR #343 (merged)                          | Active                                                   | `delightRegressions.test.ts`                               |
| `REGRESSION_2026_12_30_1108_CT_REPETITION_LOOP_ROUNDS_1`       | PR #343 (merged)                          | Active                                                   | `delightRegressions.test.ts`                               |
| `REGRESSION_2026_12_30_1101_CT_SCROLL_YANK_AND_APPROVED_LINES` | PR #344 (open)                            | Active baseline + `test.fixme` for PR #344-only contract | `delightGoldenPath.spec.ts`                                |
| `GOLDEN_PATH_TEMP_CHAT_NOT_PERSISTED`                          | `feat/temp-mode-thread-delete` (parallel) | `test.fixme` until branch merges                         | `delightGoldenPath.spec.ts`                                |

Once PR #344 and `feat/temp-mode-thread-delete` merge into `develop`, remove the
corresponding `test.fixme` markers in `web-ui/tests/e2e/delightGoldenPath.spec.ts`
so those assertions enforce unconditionally.

## Screenshot Baselines

Phone portrait (`390x844`) captures are always written to
`web-ui/test-results/delight-screenshots/` during runs and uploaded as CI
artifacts. When a matching platform snapshot exists under
`web-ui/tests/e2e/__snapshots__/delightGoldenPath.spec.ts-snapshots/`, Playwright
also executes `expect(page).toHaveScreenshot(...)` pixel comparison
(`maxDiffPixelRatio: 0.08`, animations disabled).

Linux CI baselines can be added from the `delight-golden-path-artifacts` output
once verified.
