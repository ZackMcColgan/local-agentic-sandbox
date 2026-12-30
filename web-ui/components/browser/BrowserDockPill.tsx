"use client";

import React from "react";
import { ChevronUp } from "lucide-react";
import type { UiBrowserHandoff } from "../ChatStream";
import { formatCompactUrl } from "@/lib/browserLiveView";

export interface BrowserDockPillProps {
  visible: boolean;
  isOpen: boolean;
  isActing: boolean;
  pendingApprovalCount: number;
  handoff: UiBrowserHandoff | null;
  activeUrl?: string | null;
  profileMode: "ephemeral" | "dedicated";
  onOpen: () => void;
}

export function BrowserDockPill({
  visible,
  isOpen,
  isActing,
  pendingApprovalCount,
  handoff,
  activeUrl,
  profileMode,
  onOpen,
}: BrowserDockPillProps) {
  if (!visible || isOpen) return null;

  const hasPending = pendingApprovalCount > 0;
  const isTakeover = handoff?.code === "OWNER_TAKEOVER";
  const isPausedHandoff = Boolean(handoff && !isTakeover);
  const { host } = formatCompactUrl(activeUrl || handoff?.url);

  const dotClass =
    hasPending || isPausedHandoff
      ? "bg-amber-500"
      : isTakeover
        ? "bg-emerald-500"
        : isActing
          ? "bg-emerald-500 animate-pulse"
          : "bg-stone-400 dark:bg-zinc-600";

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
          : `Browser ready · ${profileMode === "dedicated" ? "Dedicated" : "Ephemeral"}`;

  const borderClass =
    hasPending || isPausedHandoff
      ? "border-amber-500/40 dark:border-amber-500/35"
      : isActing || isTakeover
        ? "border-emerald-500/35 dark:border-emerald-500/30"
        : "border-stone-200 dark:border-white/[0.11]";

  return (
    <div className="max-w-[840px] mx-auto mb-2.5">
      <button
        type="button"
        data-testid="browser-dock-pill"
        onClick={onOpen}
        aria-label={`Open browser view: ${statusText}`}
        className={`w-full min-h-[48px] px-3.5 py-2 rounded-2xl border ${borderClass} bg-stone-50 dark:bg-zinc-900 hover:bg-stone-100 dark:hover:bg-zinc-800 flex items-center justify-between gap-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-emerald-500`}
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <span aria-hidden="true" className={`h-2.5 w-2.5 rounded-full shrink-0 ${dotClass}`} />
          <span className="text-[13px] font-medium text-stone-900 dark:text-zinc-100 truncate">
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
            className="h-4 w-4 text-stone-600 dark:text-zinc-400 shrink-0"
            aria-hidden="true"
          />
        </div>
      </button>
    </div>
  );
}
