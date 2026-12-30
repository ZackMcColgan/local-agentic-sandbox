"use client";

import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, ChevronRight, Clock, Loader2, X } from "lucide-react";
import type { UiHostApproval } from "../ChatStream";
import { formatApprovalPresentation } from "@/lib/browserLiveView";

export interface HostApprovalsPanelProps {
  approvals: UiHostApproval[];
  onDecision: (
    id: string,
    decision: "approved" | "rejected",
    options?: { allowDomainForSession?: boolean }
  ) => void;
  onDismiss?: (id: string) => void;
  compact?: boolean;
}

export interface ResolvedApprovalsSummary {
  label: string;
  approvedCount: number;
  deniedCount: number;
  expiredCount: number;
  isAllApproved: boolean;
}

function summarizeApprovalTarget(approval: UiHostApproval): string {
  return String(
    approval.targetDomain ||
      approval.elementName ||
      approval.args?.path ||
      approval.args?.command ||
      approval.targetUrl ||
      approval.args?.url ||
      approval.tool
  );
}

export function formatResolvedApprovalsSummary(
  items: Array<{ approval: UiHostApproval; effectiveStatus: "executed" | "denied" | "expired" }>
): ResolvedApprovalsSummary {
  let approvedCount = 0;
  let deniedCount = 0;
  let expiredCount = 0;
  for (const item of items) {
    if (item.effectiveStatus === "executed") approvedCount += 1;
    else if (item.effectiveStatus === "denied") deniedCount += 1;
    else expiredCount += 1;
  }

  const total = items.length;
  const isAllApproved = total > 0 && approvedCount === total;

  if (isAllApproved) {
    return {
      label: total === 1 ? "1 action · approved" : `${total} actions · all approved`,
      approvedCount,
      deniedCount,
      expiredCount,
      isAllApproved: true,
    };
  }

  if (total === 1 && expiredCount === 1) {
    return {
      label: `Expired · ${summarizeApprovalTarget(items[0].approval)}`,
      approvedCount,
      deniedCount,
      expiredCount,
      isAllApproved: false,
    };
  }

  const parts: string[] = [];
  if (approvedCount > 0) parts.push(`${approvedCount} approved`);
  if (deniedCount > 0) parts.push(`${deniedCount} declined`);
  if (expiredCount > 0) parts.push(`${expiredCount} expired`);

  return {
    label: `${total} ${total === 1 ? "action" : "actions"} · ${parts.join(" · ")}`,
    approvedCount,
    deniedCount,
    expiredCount,
    isAllApproved: false,
  };
}

function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins <= 0) return `${secs}s`;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function HostApprovalsPanel({
  approvals,
  onDecision,
  onDismiss,
  compact = false,
}: HostApprovalsPanelProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [isResolvedExpanded, setIsResolvedExpanded] = useState(false);

  const hasLiveCountdown = approvals.some(
    (a) => a.status === "pending" && typeof a.expiresAt === "number" && a.expiresAt > nowMs
  );

  useEffect(() => {
    if (!hasLiveCountdown) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasLiveCountdown]);

  const pendingItems: UiHostApproval[] = [];
  const failedItems: UiHostApproval[] = [];
  const resolvedItems: Array<{
    approval: UiHostApproval;
    effectiveStatus: "executed" | "denied" | "expired";
  }> = [];

  for (const approval of approvals) {
    const isExpiredPending =
      approval.status === "pending" &&
      typeof approval.expiresAt === "number" &&
      approval.expiresAt <= nowMs;
    const isPending = approval.status === "pending" && !isExpiredPending;
    const effectiveStatus = isExpiredPending ? "expired" : approval.status;
    const isBrowserTool = String(approval.tool || "").startsWith("browser_");

    if (isPending) {
      pendingItems.push(approval);
      continue;
    }

    // Resolved browser approvals disappear cleanly (zero permanent EXECUTED blocks in chat).
    if (isBrowserTool && effectiveStatus === "executed") {
      continue;
    }

    if (effectiveStatus === "error") {
      failedItems.push(approval);
      continue;
    }

    if (
      effectiveStatus === "executed" ||
      effectiveStatus === "denied" ||
      effectiveStatus === "expired"
    ) {
      resolvedItems.push({ approval, effectiveStatus });
    }
  }

  // Auto-collapse resolved receipts whenever new actions finish.
  const prevResolvedCountRef = useRef(resolvedItems.length);
  useEffect(() => {
    if (resolvedItems.length > prevResolvedCountRef.current) {
      setIsResolvedExpanded(false);
    }
    prevResolvedCountRef.current = resolvedItems.length;
  }, [resolvedItems.length]);

  if (pendingItems.length === 0 && failedItems.length === 0 && resolvedItems.length === 0) {
    return null;
  }

  const resolvedSummary =
    resolvedItems.length > 0 ? formatResolvedApprovalsSummary(resolvedItems) : null;

  return (
    <div className="w-full max-w-[840px] space-y-2.5">
      {/* Collapsed single quiet summary line for resolved non-browser approvals */}
      {resolvedSummary && (
        <div className="w-full" data-testid="host-approval-summary">
          <button
            type="button"
            data-testid="host-approval-summary-toggle"
            aria-expanded={isResolvedExpanded}
            onClick={() => setIsResolvedExpanded((v) => !v)}
            className="w-fit max-w-full min-h-[44px] sm:min-h-[36px] inline-flex items-center gap-1.5 px-1 py-1 rounded-lg text-xs text-stone-600 dark:text-zinc-400 hover:text-stone-900 dark:hover:text-zinc-100 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-emerald-500"
          >
            {resolvedSummary.isAllApproved ? (
              <Check
                className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400"
                aria-hidden="true"
              />
            ) : resolvedSummary.expiredCount > 0 && resolvedSummary.approvedCount === 0 ? (
              <Clock
                className="h-3.5 w-3.5 shrink-0 text-stone-600 dark:text-zinc-400"
                aria-hidden="true"
              />
            ) : (
              <X
                className="h-3.5 w-3.5 shrink-0 text-stone-600 dark:text-zinc-400"
                aria-hidden="true"
              />
            )}
            <span className="truncate font-mono text-[12px]">{resolvedSummary.label}</span>
            <ChevronRight
              className={`h-3.5 w-3.5 shrink-0 text-stone-600 dark:text-zinc-400 transition-transform duration-150 ${
                isResolvedExpanded ? "rotate-90" : ""
              }`}
              aria-hidden="true"
            />
          </button>

          {isResolvedExpanded && (
            <div
              data-testid="host-approval-summary-details"
              className="mt-1 ml-2 pl-3 border-l border-stone-200 dark:border-zinc-800 space-y-1"
            >
              {resolvedItems.map(({ approval, effectiveStatus }) => {
                const summaryTarget = summarizeApprovalTarget(approval);
                const statusLabel =
                  effectiveStatus === "executed"
                    ? "Approved"
                    : effectiveStatus === "denied"
                      ? "Declined"
                      : "Expired";

                return (
                  <div
                    key={approval.id}
                    data-testid="host-approval-receipt"
                    className="w-full flex items-center gap-2 py-0.5 text-xs text-stone-600 dark:text-zinc-400"
                  >
                    {effectiveStatus === "executed" ? (
                      <Check
                        className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400"
                        aria-hidden="true"
                      />
                    ) : effectiveStatus === "expired" ? (
                      <Clock
                        className="h-3.5 w-3.5 shrink-0 text-stone-600 dark:text-zinc-400"
                        aria-hidden="true"
                      />
                    ) : (
                      <X
                        className="h-3.5 w-3.5 shrink-0 text-stone-600 dark:text-zinc-400"
                        aria-hidden="true"
                      />
                    )}
                    <span className="font-medium text-stone-700 dark:text-zinc-300 shrink-0">
                      {statusLabel}
                    </span>
                    <span className="truncate font-mono text-[11px]">{summaryTarget}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Failed actions stay immediately visible with reason */}
      {failedItems.map((approval) => {
        const summaryTarget = summarizeApprovalTarget(approval);
        return (
          <div
            key={approval.id}
            data-testid="host-approval-receipt"
            role="status"
            className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-rose-200 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/30 text-xs text-rose-800 dark:text-rose-200"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle
                className="h-3.5 w-3.5 shrink-0 text-rose-700 dark:text-rose-300"
                aria-hidden="true"
              />
              <span className="font-semibold shrink-0">Failed</span>
              <span className="truncate text-rose-700 dark:text-rose-300">
                {approval.error || summaryTarget}
              </span>
            </div>
            {onDismiss && (
              <button
                type="button"
                onClick={() => onDismiss(approval.id)}
                aria-label="Dismiss failure notice"
                className="min-h-[44px] min-w-[44px] -my-2 -mr-1.5 inline-flex items-center justify-center rounded-lg text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/40 shrink-0"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        );
      })}

      {/* Plain approval card(s) only when paused for decision */}
      {pendingItems.map((approval) => {
        const isBrowserTool = String(approval.tool || "").startsWith("browser_");
        const copy = formatApprovalPresentation(approval);
        const remainingMs =
          typeof approval.expiresAt === "number" ? Math.max(0, approval.expiresAt - nowMs) : null;
        const isExpiringSoon = remainingMs !== null && remainingMs <= 60_000;
        const hasDetails = Boolean(
          copy.detailsText ||
          approval.targetDomain ||
          approval.elementRef ||
          approval.args?.cwd ||
          approval.args?.recursive
        );

        return (
          <section
            key={approval.id}
            data-testid="host-approval-card"
            aria-label={copy.title}
            className={`w-full rounded-2xl border border-stone-200 dark:border-white/[0.11] bg-stone-50 dark:bg-[#0e0e12] shadow-sm ${
              compact ? "p-3.5 space-y-3" : "p-4 sm:p-5 space-y-3.5"
            }`}
          >
            {/* Title + subtle countdown / coalesced pill */}
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[15px] leading-snug font-semibold text-stone-900 dark:text-zinc-50">
                    {copy.title}
                  </h3>
                  {approval.coalescedCount && approval.coalescedCount > 1 && (
                    <span
                      data-testid="host-approval-coalesced-badge"
                      className="px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-500/30 text-[11px] font-semibold"
                    >
                      {approval.coalescedCount} actions
                    </span>
                  )}
                </div>
                <p className="text-[13px] leading-relaxed text-stone-700 dark:text-zinc-300">
                  {copy.body}
                </p>
              </div>

              {remainingMs !== null && (
                <span
                  data-testid="host-approval-countdown"
                  className={`inline-flex items-center gap-1 text-[11px] font-mono tabular-nums shrink-0 pt-0.5 ${
                    isExpiringSoon
                      ? "text-rose-700 dark:text-rose-300 font-semibold"
                      : "text-stone-600 dark:text-zinc-400"
                  }`}
                >
                  <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{formatCountdown(remainingMs)}</span>
                </span>
              )}
            </div>

            {/* Nothing-sent-yet reassurance (quiet single line when body doesn't already state it) */}
            {!copy.body.toLowerCase().includes("nothing sent yet") &&
              !copy.body.toLowerCase().includes("nothing has") && (
                <p
                  data-testid="host-approval-reassurance"
                  className="text-xs text-stone-600 dark:text-zinc-400"
                >
                  {copy.body.toLowerCase().includes("only kind of step")
                    ? "Paused — nothing sent yet."
                    : copy.reassurance}
                </p>
              )}

            {/* Compact form field pills if present */}
            {Array.isArray(approval.formSummary) && approval.formSummary.length > 0 && (
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                {approval.formSummary.map((field, idx) => (
                  <span
                    key={`${field.label}-${idx}`}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white dark:bg-zinc-800 border border-stone-200 dark:border-zinc-700 text-stone-700 dark:text-zinc-300 font-mono"
                  >
                    <span>{field.label}</span>
                    {field.filled ? (
                      <Check
                        className="h-3 w-3 text-emerald-700 dark:text-emerald-400"
                        aria-hidden="true"
                      />
                    ) : null}
                  </span>
                ))}
              </div>
            )}

            {/* Native <details> progressive disclosure: quiet link on browser cards, open on shell/host cards */}
            {hasDetails && (
              <details
                open={!isBrowserTool}
                className={
                  isBrowserTool
                    ? "group text-xs"
                    : "group rounded-xl border border-stone-200/80 dark:border-white/[0.08] bg-white/80 dark:bg-black text-xs"
                }
              >
                <summary
                  className={`list-none cursor-pointer select-none min-h-[44px] flex items-center gap-1.5 text-[12px] font-medium text-stone-600 dark:text-zinc-400 hover:text-stone-900 dark:hover:text-zinc-100 rounded-xl focus-visible:outline-2 focus-visible:outline-emerald-500 ${
                    isBrowserTool ? "px-0.5 py-1" : "px-3 py-2"
                  }`}
                >
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 transition-transform duration-150 group-open:rotate-90 text-stone-600 dark:text-zinc-400"
                    aria-hidden="true"
                  />
                  <span>{isBrowserTool ? "Details" : `Command details (${approval.tool})`}</span>
                </summary>
                <div className={isBrowserTool ? "pt-1.5 space-y-2" : "px-3 pb-3 pt-0.5 space-y-2"}>
                  {copy.detailsText && (
                    <div className="rounded-lg bg-stone-100 dark:bg-black border border-stone-200 dark:border-zinc-800 p-2.5 overflow-x-auto text-[11px] text-stone-800 dark:text-zinc-200 font-mono">
                      <pre className="whitespace-pre-wrap break-all m-0">
                        <code>{copy.detailsText}</code>
                      </pre>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                    {approval.targetDomain && (
                      <span className="px-2 py-0.5 rounded-md bg-stone-100 dark:bg-zinc-800 text-stone-700 dark:text-zinc-300">
                        {approval.targetDomain}
                      </span>
                    )}
                    {approval.elementRef && (
                      <span className="px-2 py-0.5 rounded-md bg-stone-100 dark:bg-zinc-800 text-stone-700 dark:text-zinc-300">
                        {approval.elementRef}
                        {approval.elementName ? ` "${approval.elementName}"` : ""}
                      </span>
                    )}
                    {approval.args?.cwd && (
                      <span className="text-stone-600 dark:text-zinc-400">
                        cwd: {String(approval.args.cwd)}
                      </span>
                    )}
                    {approval.args?.recursive && (
                      <span className="px-2 py-0.5 rounded-md bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 font-semibold">
                        recursive
                      </span>
                    )}
                  </div>
                </div>
              </details>
            )}

            {/* Two-button thumb-zone action row (min 44px touch targets) */}
            {copy.allowSessionLabel ? (
              <div className="space-y-2 pt-0.5">
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    data-testid="host-deny-btn"
                    disabled={approval.isSubmitting}
                    onClick={() => onDecision(approval.id, "rejected")}
                    className="min-h-[44px] px-3.5 py-2 rounded-xl border border-stone-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 hover:bg-stone-100 dark:hover:bg-zinc-700 text-stone-800 dark:text-zinc-100 text-[13px] font-semibold transition-colors disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-emerald-500"
                  >
                    {approval.isSubmitting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin inline mr-1.5" />
                    ) : null}
                    {copy.secondaryLabel}
                  </button>
                  <button
                    type="button"
                    data-testid="host-allow-domain-btn"
                    disabled={approval.isSubmitting}
                    onClick={() =>
                      onDecision(approval.id, "approved", { allowDomainForSession: true })
                    }
                    className="min-h-[44px] px-3.5 py-2 rounded-xl border border-emerald-600 dark:border-emerald-500 bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-400 text-white dark:text-black text-[13px] font-semibold transition-colors disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-emerald-500 truncate"
                  >
                    {copy.allowSessionLabel}
                  </button>
                </div>
                <button
                  type="button"
                  data-testid="host-approve-btn"
                  disabled={approval.isSubmitting}
                  onClick={() => onDecision(approval.id, "approved")}
                  className="w-full min-h-[44px] px-3 py-1.5 rounded-xl text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 transition-colors disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-emerald-500"
                >
                  {copy.primaryLabel}
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2.5 pt-0.5">
                <button
                  type="button"
                  data-testid="host-deny-btn"
                  disabled={approval.isSubmitting}
                  onClick={() => onDecision(approval.id, "rejected")}
                  className="min-h-[44px] px-3.5 py-2 rounded-xl border border-stone-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 hover:bg-stone-100 dark:hover:bg-zinc-700 text-stone-800 dark:text-zinc-100 text-[13px] font-semibold transition-colors disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-emerald-500"
                >
                  {approval.isSubmitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin inline mr-1.5" />
                  ) : null}
                  {copy.secondaryLabel}
                </button>
                <button
                  type="button"
                  data-testid="host-approve-btn"
                  disabled={approval.isSubmitting}
                  onClick={() => onDecision(approval.id, "approved")}
                  className={`min-h-[44px] px-3.5 py-2 rounded-xl text-[13px] font-semibold transition-colors disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-emerald-500 ${
                    copy.isDestructive
                      ? "border border-rose-600 bg-rose-600 hover:bg-rose-700 text-white"
                      : "border border-emerald-600 dark:border-emerald-500 bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-400 text-white dark:text-black"
                  }`}
                >
                  {approval.isSubmitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin inline mr-1.5" />
                  ) : null}
                  {copy.primaryLabel}
                </button>
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
