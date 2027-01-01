"use client";

import React from "react";
import { ChevronUp } from "lucide-react";
import type { UiBrowserHandoff } from "../ChatStream";
import { formatCompactUrl } from "@/lib/browserLiveView";

export interface BrowserDockPillProps {
  visible: boolean;
  isOpen: boolean;
  isActing: boolean;
  isTainted?: boolean;
  pendingApprovalCount: number;
  handoff: UiBrowserHandoff | null;
  activeUrl?: string | null;
  profileMode: "ephemeral" | "dedicated";
  onOpen: () => void;
}

/**
 * PR1 Browser Dock Strip rule:
 * Strip mounts ONLY when the browser is live (acting), web-content-tainted,
 * in owner takeover, or awaiting approval/handoff decision.
 * When idle, the dock collapses into the globe icon inside UnifiedComposer.
 */
export function shouldShowBrowserStrip(opts: {
  visible: boolean;
  isOpen: boolean;
  isActing: boolean;
  isTainted?: boolean;
  pendingApprovalCount: number;
  handoff: UiBrowserHandoff | null;
}): boolean {
  if (!opts.visible || opts.isOpen) return false;
  return Boolean(opts.isActing || opts.isTainted || opts.pendingApprovalCount > 0 || opts.handoff);
}

export function BrowserDockPill({
  visible,
  isOpen,
  isActing,
  isTainted = false,
  pendingApprovalCount,
  handoff,
  activeUrl,
  onOpen,
}: BrowserDockPillProps) {
  if (
    !shouldShowBrowserStrip({
      visible,
      isOpen,
      isActing,
      isTainted,
      pendingApprovalCount,
      handoff,
    })
  ) {
    return null;
  }

  const hasPending = pendingApprovalCount > 0;
  const isTakeover = handoff?.code === "OWNER_TAKEOVER";
  const isPausedHandoff = Boolean(handoff && !isTakeover);
  const { host } = formatCompactUrl(activeUrl || handoff?.url);

  const dotClass =
    hasPending || isPausedHandoff || isTainted
      ? "bg-amber-500"
      : isTakeover
        ? "bg-emerald-500"
        : "bg-emerald-500 animate-pulse";

  const statusText = hasPending
    ? host
      ? `Needs your call · ${host}`
      : "Needs your call · paused"
    : isTakeover
      ? host
        ? `You're in control · ${host}`
        : "You're in control"
      : isPausedHandoff
        ? "Paused for you"
        : isActing
          ? host
            ? `Browsing · ${host}`
            : "Browsing…"
          : host
            ? `Tainted · ${host}`
            : "Web-tainted session";

  const borderClass =
    hasPending || isPausedHandoff || isTainted
      ? "border-amber-500/45 dark:border-amber-500/40"
      : "border-emerald-500/35 dark:border-emerald-500/30";

  return (
    <div className="max-w-[840px] mx-auto mb-2">
      <button
        type="button"
        data-testid="browser-dock-pill"
        onClick={onOpen}
        aria-label={`Open browser view: ${statusText}`}
        className={`w-full min-h-[48px] px-3.5 py-2 rounded-2xl border ${borderClass} bg-stone-50 dark:bg-[#111111] hover:bg-stone-100 dark:hover:bg-[#181818] flex items-center justify-between gap-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-emerald-500`}
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <span aria-hidden="true" className={`h-2 w-2 rounded-full shrink-0 ${dotClass}`} />
          <span className="text-[13px] font-medium text-stone-900 dark:text-[#e5e7eb] truncate">
            {statusText}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {hasPending && (
            <span
              data-testid="browser-dock-pending-badge"
              className="px-2 py-0.5 rounded-full bg-amber-500 text-black text-[11px] font-bold tabular-nums"
            >
              {pendingApprovalCount}
            </span>
          )}
          <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">Open</span>
          <ChevronUp
            className="h-4 w-4 text-stone-600 dark:text-[#9ca3af] shrink-0"
            aria-hidden="true"
          />
        </div>
      </button>
    </div>
  );
}
