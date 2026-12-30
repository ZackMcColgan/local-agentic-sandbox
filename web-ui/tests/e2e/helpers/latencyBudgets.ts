import fs from "node:fs";
import path from "node:path";

export type DelightLatencyMetric =
  "firstTokenMs" | "approvalCardRenderMs" | "approvalResumeMs" | "copyFeedbackMs";

export interface LatencyBudgetSpec {
  metric: DelightLatencyMetric;
  label: string;
  /** Hard failure threshold in milliseconds for stubbed/hermetic CI test runs. */
  budgetMs: number;
  /** Soft warning threshold in milliseconds recorded in annotations/JSON report. */
  warnMs: number;
  measurement: string;
}

/**
 * Hermetic test-environment latency budgets (local loopback stub / Playwright).
 * Documented in docs/testing/delight-latency-budgets.md.
 * Live GPU/network latencies are intentionally tracked separately.
 */
export const DELIGHT_LATENCY_BUDGETS: Record<DelightLatencyMetric, LatencyBudgetSpec> = {
  firstTokenMs: {
    metric: "firstTokenMs",
    label: "First token visible",
    budgetMs: 3000,
    warnMs: 1500,
    measurement:
      "Send action to first streamed assistant token visible in assistant-summary-content",
  },
  approvalCardRenderMs: {
    metric: "approvalCardRenderMs",
    label: "Approval card render",
    budgetMs: 2000,
    warnMs: 750,
    measurement: "Trigger / approval_required SSE emission to host-approval-card visible",
  },
  approvalResumeMs: {
    metric: "approvalResumeMs",
    label: "Approval resume to token",
    budgetMs: 3000,
    warnMs: 1500,
    measurement: "Approve button click to resumed assistant token visible",
  },
  copyFeedbackMs: {
    metric: "copyFeedbackMs",
    label: "Code copy feedback",
    budgetMs: 1000,
    warnMs: 400,
    measurement: "CodeBlock Copy button click to Copied confirmation visible",
  },
};

export interface LatencyEvaluation {
  metric: DelightLatencyMetric;
  measuredMs: number;
  budgetMs: number;
  warnMs: number;
  status: "pass" | "warn" | "fail";
  message: string;
}

export interface LatencyReportEntry extends LatencyEvaluation {
  testTitle: string;
  viewport: string;
  recordedAt: string;
}

export function evaluateLatencyBudget(
  metric: DelightLatencyMetric,
  measuredMs: number
): LatencyEvaluation {
  const spec = DELIGHT_LATENCY_BUDGETS[metric];
  const rounded = Math.round(measuredMs * 10) / 10;

  if (!Number.isFinite(rounded) || rounded < 0) {
    return {
      metric,
      measuredMs: rounded,
      budgetMs: spec.budgetMs,
      warnMs: spec.warnMs,
      status: "fail",
      message: `${spec.label} produced invalid measurement (${String(measuredMs)}ms)`,
    };
  }

  if (rounded > spec.budgetMs) {
    return {
      metric,
      measuredMs: rounded,
      budgetMs: spec.budgetMs,
      warnMs: spec.warnMs,
      status: "fail",
      message: `${spec.label} regressed: ${rounded}ms exceeded budget of ${spec.budgetMs}ms`,
    };
  }

  if (rounded > spec.warnMs) {
    return {
      metric,
      measuredMs: rounded,
      budgetMs: spec.budgetMs,
      warnMs: spec.warnMs,
      status: "warn",
      message: `${spec.label}: ${rounded}ms (above warn ${spec.warnMs}ms, within budget ${spec.budgetMs}ms)`,
    };
  }

  return {
    metric,
    measuredMs: rounded,
    budgetMs: spec.budgetMs,
    warnMs: spec.warnMs,
    status: "pass",
    message: `${spec.label}: ${rounded}ms (budget ${spec.budgetMs}ms)`,
  };
}

export function getLatencyReportPath(): string {
  return (
    process.env.DELIGHT_LATENCY_REPORT_PATH ||
    path.resolve(process.cwd(), "test-results", "delight-latency.json")
  );
}

export function recordLatencyReportEntry(entry: LatencyReportEntry): void {
  const reportPath = getLatencyReportPath();
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });

  let existing: LatencyReportEntry[] = [];
  if (fs.existsSync(reportPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(reportPath, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        existing = parsed as LatencyReportEntry[];
      }
    } catch {
      existing = [];
    }
  }

  existing.push(entry);
  fs.writeFileSync(reportPath, JSON.stringify(existing, null, 2) + "\n", "utf8");
}
