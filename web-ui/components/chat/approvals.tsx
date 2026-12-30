"use client";

import React from "react";
import { Loader2, ShieldAlert } from "lucide-react";
import type { UiHostApproval } from "../ChatStream";

export interface HostApprovalsPanelProps {
  approvals: UiHostApproval[];
  onDecision: (
    id: string,
    decision: "approved" | "rejected",
    options?: { allowDomainForSession?: boolean }
  ) => void;
}

function getPlainApprovalTitle(approval: UiHostApproval): string {
  const domain = approval.targetDomain || "";
  switch (approval.category) {
    case "cross_domain_navigation":
      return domain ? `Open ${domain}?` : "Open external site?";
    case "form_submit":
      return domain ? `Submit action on ${domain}?` : "Submit page action?";
    case "file_upload":
      return domain ? `Upload file to ${domain}?` : "Upload file?";
    case "cross_lane_taint":
      return "Run host action after web read?";
    default:
      return "Security Approval Required";
  }
}

export function HostApprovalsPanel({ approvals, onDecision }: HostApprovalsPanelProps) {
  if (approvals.length === 0) return null;

  return (
    <div className="w-full max-w-[840px] space-y-3">
      {approvals.map((approval) => {
        const isExpiredPending =
          approval.status === "pending" &&
          Boolean(approval.expiresAt && approval.expiresAt <= Date.now());
        const isPending = approval.status === "pending" && !isExpiredPending;
        const effectiveStatus = isExpiredPending ? "expired" : approval.status;
        const title = getPlainApprovalTitle(approval);

        if (isPending) {
          return (
            <div
              key={approval.id}
              data-testid="host-approval-card"
              className="w-full rounded-2xl border border-zinc-500/40 bg-white dark:bg-zinc-900 shadow-md p-4 sm:p-5 space-y-3"
            >
              <div className="flex items-center justify-between gap-2 border-b border-slate-100 dark:border-zinc-800 pb-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <ShieldAlert className="h-4 w-4 text-zinc-600 dark:text-zinc-400 shrink-0" />
                  <span className="text-xs font-bold tracking-wide text-zinc-800 dark:text-zinc-200">
                    {title}
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-800 text-[11px] font-mono font-medium text-slate-700 dark:text-zinc-300">
                    {approval.tool}
                  </span>
                  {approval.coalescedCount && approval.coalescedCount > 1 && (
                    <span
                      data-testid="host-approval-coalesced-badge"
                      className="px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20 text-[11px] font-semibold"
                    >
                      {approval.coalescedCount} actions
                    </span>
                  )}
                </div>
                {approval.expiresAt && (
                  <span className="text-[11px] text-slate-500 dark:text-zinc-400 font-mono">
                    Expires:{" "}
                    {new Date(approval.expiresAt).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                )}
              </div>

              <div className="text-xs text-slate-700 dark:text-zinc-300 font-medium">
                {approval.riskReason}
              </div>

              {(approval.args?.command ||
                approval.args?.path ||
                approval.targetUrl ||
                approval.args?.url ||
                approval.args?.filePath) && (
                <div className="rounded-xl bg-slate-950 p-3 overflow-x-auto text-xs text-zinc-200 font-mono">
                  <pre className="whitespace-pre-wrap break-all">
                    <code>
                      {String(
                        approval.args?.command ||
                          approval.args?.path ||
                          approval.targetUrl ||
                          approval.args?.url ||
                          approval.args?.filePath
                      )}
                    </code>
                  </pre>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                {approval.targetDomain && (
                  <span className="px-2 py-0.5 rounded-md bg-zinc-500/10 text-zinc-700 dark:text-zinc-300 border border-zinc-500/20 font-mono">
                    domain: {approval.targetDomain}
                  </span>
                )}
                {approval.elementRef && (
                  <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-700 dark:text-zinc-300 border border-slate-200 dark:border-zinc-700 font-mono">
                    element: {approval.elementRef}
                    {approval.elementName ? ` "${approval.elementName}"` : ""}
                  </span>
                )}
                {approval.args?.cwd && (
                  <span className="text-slate-500 dark:text-zinc-400 font-mono">
                    cwd:{" "}
                    <span className="text-slate-700 dark:text-zinc-200">{approval.args.cwd}</span>
                  </span>
                )}
                {approval.args?.recursive && (
                  <span className="px-2 py-0.5 rounded-md bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/20 font-mono font-semibold">
                    recursive: true
                  </span>
                )}
              </div>

              {Array.isArray(approval.formSummary) && approval.formSummary.length > 0 && (
                <div className="rounded-lg bg-slate-50 dark:bg-zinc-800/70 px-3 py-2 text-[11px] text-slate-600 dark:text-zinc-300 space-y-1">
                  <div className="font-semibold text-slate-700 dark:text-zinc-200">
                    Form fields summary:
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {approval.formSummary.map((field, idx) => (
                      <span
                        key={`${field.label}-${idx}`}
                        className="px-1.5 py-0.5 rounded bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 font-mono"
                      >
                        {field.label}: {field.filled ? "filled" : "empty"}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2.5 pt-1">
                <button
                  type="button"
                  data-testid="host-deny-btn"
                  disabled={approval.isSubmitting}
                  onClick={() => onDecision(approval.id, "rejected")}
                  className="min-h-[38px] px-4 py-1.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-700 text-xs font-semibold transition-colors disabled:opacity-50"
                >
                  {approval.isSubmitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin inline mr-1" />
                  ) : null}
                  Deny
                </button>
                {approval.category === "cross_domain_navigation" && approval.targetDomain && (
                  <button
                    type="button"
                    data-testid="host-allow-domain-btn"
                    disabled={approval.isSubmitting}
                    onClick={() =>
                      onDecision(approval.id, "approved", { allowDomainForSession: true })
                    }
                    className="min-h-[38px] px-4 py-1.5 rounded-xl border border-emerald-600 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                  >
                    Allow {approval.targetDomain} for session
                  </button>
                )}
                <button
                  type="button"
                  data-testid="host-approve-btn"
                  disabled={approval.isSubmitting}
                  onClick={() => onDecision(approval.id, "approved")}
                  className={
                    approval.category === "cross_domain_navigation" && approval.targetDomain
                      ? "min-h-[38px] px-4 py-1.5 rounded-xl border border-emerald-600/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                      : "min-h-[38px] px-4 py-1.5 rounded-xl border border-emerald-600 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-sm transition-colors disabled:opacity-50"
                  }
                >
                  {approval.isSubmitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin inline mr-1" />
                  ) : null}
                  {approval.category === "cross_domain_navigation" ? "Allow once" : "Approve"}
                </button>
              </div>
            </div>
          );
        }

        const receiptDetail =
          approval.args?.command ||
          approval.args?.path ||
          approval.targetDomain ||
          approval.targetUrl ||
          approval.args?.url ||
          approval.elementName ||
          approval.riskReason;

        return (
          <div
            key={approval.id}
            data-testid="host-approval-receipt"
            className="w-full rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/80 dark:bg-zinc-900/60 p-3 sm:p-4 text-xs space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span
                  className={`px-2 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider ${
                    effectiveStatus === "executed"
                      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20"
                      : effectiveStatus === "denied"
                        ? "bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/20"
                        : effectiveStatus === "expired"
                          ? "bg-zinc-500/10 text-zinc-700 dark:text-zinc-400 border border-zinc-500/20"
                          : "bg-red-500/10 text-red-700 dark:text-red-400 border border-red-500/20"
                  }`}
                >
                  {effectiveStatus === "executed"
                    ? "Executed"
                    : effectiveStatus === "denied"
                      ? "Denied"
                      : effectiveStatus === "expired"
                        ? "Expired"
                        : "Error"}
                </span>
                <span className="font-mono text-slate-700 dark:text-zinc-300 font-semibold">
                  {approval.tool}
                </span>
              </div>
            </div>

            {receiptDetail && (
              <div className="text-slate-600 dark:text-zinc-400 font-mono text-[11px] truncate">
                {String(receiptDetail)}
              </div>
            )}

            {approval.error && (
              <div className="text-rose-600 dark:text-rose-400 text-[11px]">{approval.error}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}
