"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Eye, EyeOff, Hand, Monitor, Play, ShieldAlert, ShieldCheck, X } from "lucide-react";
import type { UiBrowserHandoff, UiHostApproval } from "./ChatStream";
import { HostApprovalsPanel } from "./chat/approvals";
import {
  buildCdpKeyPayload,
  computeCdpModifiers,
  describeLiveSessionState,
  formatLiveActionSummary,
  mapClientPointToViewport,
  mapMouseButtonToCdp,
  type CdpLiveInputPayload,
  type LiveAuditActionItem,
  type LiveFrameData,
  type LiveSessionState,
} from "@/lib/browserLiveView";

export interface BrowserLivePanelProps {
  open: boolean;
  threadId: string;
  approvals: UiHostApproval[];
  handoff: UiBrowserHandoff | null;
  profileMode: "ephemeral" | "dedicated";
  onClose: () => void;
  onApprovalDecision: (
    id: string,
    decision: "approved" | "rejected",
    options?: { allowDomainForSession?: boolean }
  ) => void;
  onTakeoverStarted?: (handoff: UiBrowserHandoff) => void;
  onResumeCompleted?: (continuationId?: string) => Promise<void> | void;
}

const MAX_FEED_ITEMS = 30;
const POINTER_MOVE_THROTTLE_MS = 45;

export function BrowserLivePanel({
  open,
  threadId,
  approvals,
  handoff,
  profileMode,
  onClose,
  onApprovalDecision,
  onTakeoverStarted,
  onResumeCompleted,
}: BrowserLivePanelProps) {
  const [sessionState, setSessionState] = useState<LiveSessionState>("idle");
  const [sessionActive, setSessionActive] = useState(false);
  const [takeoverActive, setTakeoverActive] = useState(false);
  const [privacyBlurred, setPrivacyBlurred] = useState(false);
  const [privacyReason, setPrivacyReason] = useState<string | null>(null);
  const [pageUrl, setPageUrl] = useState<string>("");
  const [pageTitle, setPageTitle] = useState<string>("");
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: 1280,
    height: 800,
  });
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [frameMeta, setFrameMeta] = useState<{
    seq: number;
    bytes: number;
    droppedFrames: number;
  } | null>(null);
  const [recentActions, setRecentActions] = useState<LiveAuditActionItem[]>([]);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isBusyAction, setIsBusyAction] = useState(false);
  const [viewportFocused, setViewportFocused] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const lastMoveSentRef = useRef<number>(0);
  const eventSourceRef = useRef<EventSource | null>(null);

  const browserApprovals = useMemo(
    () => approvals.filter((a) => String(a.tool || "").startsWith("browser_")),
    [approvals]
  );
  const hasPendingBrowserApproval = useMemo(
    () =>
      browserApprovals.some(
        (a) => a.status === "pending" && (!a.expiresAt || a.expiresAt > Date.now())
      ),
    [browserApprovals]
  );

  // Sync handoff prop from chat SSE (e.g. CREDENTIAL_FIELD_BLOCKED or LOGIN_REQUIRED)
  useEffect(() => {
    if (!handoff) return;
    if (handoff.code === "CREDENTIAL_FIELD_BLOCKED" || handoff.code === "LOGIN_REQUIRED") {
      setPrivacyBlurred(true);
      setPrivacyReason(handoff.reason);
      setFrameSrc(null);
    }
    if (handoff.code === "OWNER_TAKEOVER") {
      setTakeoverActive(true);
      setSessionState("owner_takeover");
    }
  }, [handoff]);

  // Open SSE stream ONLY while panel is open; close cleanly on panel close / unmount / thread switch
  useEffect(() => {
    if (!open) {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      setFrameSrc(null);
      setIsConnecting(false);
      return;
    }

    let cancelled = false;
    setIsConnecting(true);
    setStreamError(null);

    const connect = async () => {
      try {
        // Establish authenticated local UI session cookie (HttpOnly; SameSite=Strict)
        const authRes = await fetch("/api/host/browser/live/session", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
        });
        if (cancelled) return;
        if (!authRes.ok) {
          const err = await authRes.json().catch(() => ({}));
          setStreamError(err.error || "Unable to authenticate local live view session.");
          setIsConnecting(false);
          return;
        }

        const url = `/api/host/browser/live/stream?threadId=${encodeURIComponent(threadId)}`;
        const es = new EventSource(url, { withCredentials: true });
        eventSourceRef.current = es;

        es.onopen = () => {
          if (cancelled) return;
          setIsConnecting(false);
          setStreamError(null);
        };

        es.addEventListener("state", (evt) => {
          if (cancelled) return;
          try {
            const payload = JSON.parse((evt as MessageEvent).data) as {
              sessionActive?: boolean;
              sessionState?: LiveSessionState;
              privacyBlurred?: boolean;
              privacyReason?: string;
              takeoverActive?: boolean;
              url?: string | null;
              title?: string;
              viewportWidth?: number;
              viewportHeight?: number;
              recentActions?: LiveAuditActionItem[];
            };
            setIsConnecting(false);
            if (typeof payload.sessionActive === "boolean") {
              setSessionActive(payload.sessionActive);
              if (!payload.sessionActive) {
                setFrameSrc(null);
              }
            }
            if (payload.sessionState) {
              setSessionState(payload.sessionState);
            }
            if (typeof payload.takeoverActive === "boolean") {
              setTakeoverActive(payload.takeoverActive);
            }
            if (typeof payload.privacyBlurred === "boolean") {
              setPrivacyBlurred(payload.privacyBlurred);
              if (payload.privacyBlurred) {
                setFrameSrc(null);
              }
            }
            if (typeof payload.privacyReason === "string") {
              setPrivacyReason(payload.privacyReason);
            } else if (payload.privacyBlurred === false) {
              setPrivacyReason(null);
            }
            if (typeof payload.url === "string") setPageUrl(payload.url);
            if (typeof payload.title === "string") setPageTitle(payload.title);
            if (
              typeof payload.viewportWidth === "number" &&
              typeof payload.viewportHeight === "number" &&
              payload.viewportWidth > 0 &&
              payload.viewportHeight > 0
            ) {
              setViewportSize({ width: payload.viewportWidth, height: payload.viewportHeight });
            }
            if (Array.isArray(payload.recentActions)) {
              setRecentActions(payload.recentActions.slice(-MAX_FEED_ITEMS));
            }
          } catch {}
        });

        es.addEventListener("frame", (evt) => {
          if (cancelled) return;
          try {
            const frame = JSON.parse((evt as MessageEvent).data) as LiveFrameData & {
              sessionState?: LiveSessionState;
            };
            setIsConnecting(false);
            setSessionActive(true);
            if (frame.sessionState) setSessionState(frame.sessionState);
            if (frame.privacyBlurred) {
              setPrivacyBlurred(true);
              setFrameSrc(null);
              return;
            }
            if (typeof frame.data === "string" && frame.data.length > 0) {
              setFrameSrc(`data:${frame.mimeType || "image/jpeg"};base64,${frame.data}`);
              setFrameMeta({
                seq: frame.seq,
                bytes: frame.bytes,
                droppedFrames: frame.droppedFrames ?? 0,
              });
            }
            if (typeof frame.url === "string") setPageUrl(frame.url);
            if (typeof frame.title === "string") setPageTitle(frame.title);
            if (frame.viewportWidth > 0 && frame.viewportHeight > 0) {
              setViewportSize({ width: frame.viewportWidth, height: frame.viewportHeight });
            }
          } catch {}
        });

        es.addEventListener("action", (evt) => {
          if (cancelled) return;
          try {
            const item = JSON.parse((evt as MessageEvent).data) as LiveAuditActionItem;
            setRecentActions((prev) => [...prev, item].slice(-MAX_FEED_ITEMS));
          } catch {}
        });

        es.onerror = () => {
          if (cancelled) return;
          setIsConnecting(false);
          setStreamError("Live stream interrupted — waiting to reconnect.");
        };
      } catch (err: unknown) {
        if (cancelled) return;
        setIsConnecting(false);
        setStreamError(err instanceof Error ? err.message : "Failed to connect to live view.");
      }
    };

    void connect();

    return () => {
      cancelled = true;
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, [open, threadId]);

  const sendLiveInput = useCallback(
    (payload: CdpLiveInputPayload) => {
      if (!takeoverActive && !handoff) return;
      void fetch("/api/host/browser/live/input", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId, event: payload }),
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data?.privacyBlurred === true) {
            setPrivacyBlurred(true);
            setPrivacyReason("Credential field focused — live frame paused and blurred.");
            setFrameSrc(null);
          }
        })
        .catch(() => {});
    },
    [handoff, takeoverActive, threadId]
  );

  const canSendInput = Boolean(sessionActive && (takeoverActive || handoff) && !privacyBlurred);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canSendInput || !viewportRef.current) return;
    e.preventDefault();
    viewportRef.current.focus();
    const pt = mapClientPointToViewport(
      e.clientX,
      e.clientY,
      viewportRef.current.getBoundingClientRect(),
      viewportSize.width,
      viewportSize.height
    );
    sendLiveInput({
      kind: "mouse",
      type: "mousePressed",
      x: pt.x,
      y: pt.y,
      button: mapMouseButtonToCdp(e.button),
      buttons: e.buttons,
      clickCount: e.detail > 0 ? Math.min(3, e.detail) : 1,
      modifiers: computeCdpModifiers(e),
    });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canSendInput || !viewportRef.current) return;
    e.preventDefault();
    const pt = mapClientPointToViewport(
      e.clientX,
      e.clientY,
      viewportRef.current.getBoundingClientRect(),
      viewportSize.width,
      viewportSize.height
    );
    sendLiveInput({
      kind: "mouse",
      type: "mouseReleased",
      x: pt.x,
      y: pt.y,
      button: mapMouseButtonToCdp(e.button),
      buttons: e.buttons,
      clickCount: 1,
      modifiers: computeCdpModifiers(e),
    });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canSendInput || !viewportRef.current) return;
    const now = Date.now();
    if (now - lastMoveSentRef.current < POINTER_MOVE_THROTTLE_MS) return;
    lastMoveSentRef.current = now;
    const pt = mapClientPointToViewport(
      e.clientX,
      e.clientY,
      viewportRef.current.getBoundingClientRect(),
      viewportSize.width,
      viewportSize.height
    );
    sendLiveInput({
      kind: "mouse",
      type: "mouseMoved",
      x: pt.x,
      y: pt.y,
      button: "none",
      buttons: e.buttons,
      modifiers: computeCdpModifiers(e),
    });
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!canSendInput || !viewportRef.current) return;
    e.preventDefault();
    const pt = mapClientPointToViewport(
      e.clientX,
      e.clientY,
      viewportRef.current.getBoundingClientRect(),
      viewportSize.width,
      viewportSize.height
    );
    sendLiveInput({
      kind: "wheel",
      x: pt.x,
      y: pt.y,
      deltaX: Math.round(e.deltaX),
      deltaY: Math.round(e.deltaY),
      modifiers: computeCdpModifiers(e),
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!canSendInput) return;
    if (e.key === "Escape" && e.shiftKey) {
      viewportRef.current?.blur();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    sendLiveInput(buildCdpKeyPayload("keyDown", e));
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!canSendInput) return;
    e.preventDefault();
    e.stopPropagation();
    sendLiveInput(buildCdpKeyPayload("keyUp", e));
  };

  const handleStartTakeover = async () => {
    if (isBusyAction) return;
    setIsBusyAction(true);
    setStreamError(null);
    try {
      const res = await fetch("/api/host/browser/live/control", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "start_takeover",
          threadId,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setTakeoverActive(true);
        setSessionState("owner_takeover");
        if (data.handoff && onTakeoverStarted) {
          onTakeoverStarted({
            id: data.handoff.id,
            threadId: data.handoff.threadId || threadId,
            code: data.handoff.code || "OWNER_TAKEOVER",
            reason: data.handoff.reason,
            url: data.handoff.url || pageUrl || undefined,
            title: data.handoff.title || pageTitle || undefined,
            headed: data.handoff.headed,
            profileMode: data.handoff.profileMode || profileMode,
            createdAt: data.handoff.createdAt || Date.now(),
          });
        }
        setTimeout(() => viewportRef.current?.focus(), 40);
      } else {
        setStreamError(data.error || "Could not start browser takeover.");
      }
    } catch (err: unknown) {
      setStreamError(err instanceof Error ? err.message : "Could not start browser takeover.");
    } finally {
      setIsBusyAction(false);
    }
  };

  const handleEndTakeover = async () => {
    if (isBusyAction) return;
    setIsBusyAction(true);
    setStreamError(null);
    try {
      const res = await fetch("/api/host/browser/live/control", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "end_takeover",
          threadId,
          handoffId: handoff?.id,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setTakeoverActive(false);
        setPrivacyBlurred(false);
        setPrivacyReason(null);
        setSessionState(data.sessionState || "agent_acting");
        await onResumeCompleted?.(
          typeof data.continuationId === "string" ? data.continuationId : undefined
        );
      } else {
        setStreamError(data.error || "Could not resume browser session.");
      }
    } catch (err: unknown) {
      setStreamError(err instanceof Error ? err.message : "Could not resume browser session.");
    } finally {
      setIsBusyAction(false);
    }
  };

  const handleTogglePrivacy = async () => {
    if (isBusyAction) return;
    const nextPaused = !privacyBlurred;
    setIsBusyAction(true);
    try {
      const res = await fetch("/api/host/browser/live/control", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "privacy",
          threadId,
          paused: nextPaused,
          reason: nextPaused
            ? "Frame paused and blurred by owner for credential entry."
            : undefined,
        }),
      });
      if (res.ok) {
        setPrivacyBlurred(nextPaused);
        if (nextPaused) {
          setPrivacyReason("Frame paused and blurred by owner for credential entry.");
          setFrameSrc(null);
        } else {
          setPrivacyReason(null);
        }
      }
    } finally {
      setIsBusyAction(false);
    }
  };

  if (!open) return null;

  const badge = describeLiveSessionState({
    sessionState,
    hasPendingApproval: hasPendingBrowserApproval,
    hasHandoff: Boolean(handoff),
    privacyBlurred,
  });

  const isTakeoverOrHandoff = Boolean(takeoverActive || handoff);

  return (
    <aside
      data-testid="browser-live-panel"
      aria-label="Browser live view"
      className="fixed inset-0 z-40 lg:static lg:inset-auto lg:z-auto w-full lg:w-[460px] xl:w-[540px] shrink-0 flex flex-col bg-white dark:bg-zinc-950 border-l border-stone-200 dark:border-zinc-800 h-full overflow-hidden"
    >
      {/* Header bar */}
      <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 border-b border-stone-200 dark:border-zinc-800 bg-stone-50 dark:bg-zinc-900 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Monitor
            className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0"
            aria-hidden="true"
          />
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-900 dark:text-zinc-100 truncate">
            Browser Live View
          </h2>
          <span
            data-testid="browser-live-state-badge"
            role="status"
            aria-live="polite"
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-semibold border shrink-0 ${
              badge.state === "agent_acting" || badge.state === "owner_takeover"
                ? "bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-700"
                : badge.state === "waiting_approval"
                  ? "bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 border-zinc-400 dark:border-zinc-600"
                  : badge.state === "handoff"
                    ? "bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 border-zinc-300 dark:border-zinc-700"
                    : "bg-slate-100 dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-700"
            }`}
          >
            {badge.pulse ? (
              <span
                className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0"
                aria-hidden="true"
              />
            ) : null}
            <span>{badge.label}</span>
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="browser-live-privacy-btn"
            disabled={isBusyAction}
            aria-pressed={privacyBlurred}
            onClick={handleTogglePrivacy}
            title={
              privacyBlurred
                ? "Unblur and resume frame stream"
                : "Pause and blur frame for credential privacy"
            }
            aria-label={
              privacyBlurred
                ? "Unblur and resume frame stream"
                : "Pause and blur frame for credential privacy"
            }
            className="min-h-[36px] min-w-[36px] px-2 rounded-xl border border-stone-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200 hover:bg-stone-100 dark:hover:bg-zinc-800 flex items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-emerald-500"
          >
            {privacyBlurred ? (
              <EyeOff
                className="h-4 w-4 text-emerald-600 dark:text-emerald-400"
                aria-hidden="true"
              />
            ) : (
              <Eye className="h-4 w-4" aria-hidden="true" />
            )}
          </button>

          {isTakeoverOrHandoff ? (
            <button
              type="button"
              data-testid="browser-live-resume-btn"
              disabled={isBusyAction}
              onClick={handleEndTakeover}
              className="min-h-[36px] px-3 py-1 rounded-xl border border-emerald-600 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors focus-visible:outline-2 focus-visible:outline-emerald-500"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Resume</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="browser-live-takeover-btn"
              disabled={isBusyAction || !sessionActive}
              onClick={handleStartTakeover}
              className="min-h-[36px] px-3 py-1 rounded-xl border border-emerald-600/50 bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 text-emerald-800 dark:text-emerald-300 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors disabled:text-slate-500 disabled:dark:text-zinc-300 disabled:bg-slate-100 disabled:dark:bg-zinc-800 disabled:border-slate-200 disabled:dark:border-zinc-700 focus-visible:outline-2 focus-visible:outline-emerald-500"
            >
              <Hand className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Take Over</span>
            </button>
          )}

          <button
            type="button"
            data-testid="browser-live-close-btn"
            onClick={onClose}
            aria-label="Close browser live view"
            title="Close browser live view"
            className="min-h-[36px] min-w-[36px] rounded-xl text-slate-600 dark:text-zinc-300 hover:bg-stone-200/70 dark:hover:bg-zinc-800 flex items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-emerald-500"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* URL & Title bar */}
      <div className="px-3.5 py-2 border-b border-stone-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-950 shrink-0 space-y-0.5">
        <div className="flex items-center justify-between gap-2">
          <div
            data-testid="browser-live-title"
            className="text-xs font-semibold text-slate-900 dark:text-zinc-100 truncate"
            title={pageTitle || "No active page"}
          >
            {pageTitle || (sessionActive ? "Active browser tab" : "No active browser session")}
          </div>
          <span className="text-[11px] font-mono text-slate-600 dark:text-zinc-400 shrink-0">
            {profileMode === "dedicated" ? "Dedicated" : "Ephemeral"}
          </span>
        </div>
        <div
          data-testid="browser-live-url"
          className="text-[11px] font-mono text-slate-600 dark:text-zinc-400 truncate"
          title={pageUrl || ""}
        >
          {pageUrl || badge.description}
        </div>
      </div>

      {/* Scrollable body: Viewport + Approvals + Action Feed */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-3.5">
        {streamError && (
          <div
            role="alert"
            className="flex items-center gap-2 px-3 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-300 dark:border-rose-800 text-rose-800 dark:text-rose-200 text-xs"
          >
            <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{streamError}</span>
          </div>
        )}

        {/* Interactive Live Frame Viewport */}
        <div
          ref={viewportRef}
          data-testid="browser-live-viewport"
          tabIndex={canSendInput ? 0 : -1}
          role={canSendInput ? "application" : undefined}
          aria-label={
            canSendInput
              ? "Interactive browser live viewport — click and type to control the browser"
              : undefined
          }
          onFocus={() => setViewportFocused(true)}
          onBlur={() => setViewportFocused(false)}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onPointerMove={handlePointerMove}
          onWheel={handleWheel}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          className={`relative w-full aspect-[16/10] rounded-2xl overflow-hidden border bg-zinc-950 select-none transition-colors ${
            canSendInput
              ? viewportFocused
                ? "border-emerald-500 ring-2 ring-emerald-500/30 cursor-crosshair"
                : "border-emerald-500/60 cursor-pointer"
              : "border-stone-200 dark:border-zinc-800"
          }`}
        >
          {privacyBlurred ? (
            <div
              data-testid="browser-live-privacy-overlay"
              className="absolute inset-0 flex flex-col items-center justify-center text-center p-5 bg-zinc-900/95 backdrop-blur-xl text-zinc-100 space-y-2.5"
            >
              <ShieldCheck className="h-8 w-8 text-emerald-300" aria-hidden="true" />
              <div className="text-sm font-bold text-white">Live Frame Paused &amp; Blurred</div>
              <p className="text-xs text-zinc-300 max-w-xs leading-relaxed">
                {privacyReason ||
                  "Credential entry detected. Enter passwords or 2FA codes directly in the headed Chromium window, then click Resume."}
              </p>
              <div className="flex items-center gap-2 pt-1">
                {isTakeoverOrHandoff && (
                  <button
                    type="button"
                    onClick={handleEndTakeover}
                    disabled={isBusyAction}
                    className="min-h-[36px] px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition-colors"
                  >
                    Done — Resume Agent
                  </button>
                )}
              </div>
            </div>
          ) : frameSrc ? (
            <>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                data-testid="browser-live-frame-img"
                src={frameSrc}
                alt={
                  pageTitle ? `Live browser view of ${pageTitle}` : "Live browser viewport frame"
                }
                draggable={false}
                className="w-full h-full object-contain bg-zinc-950 pointer-events-none"
              />
              {canSendInput && (
                <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between px-2.5 py-1 rounded-lg bg-zinc-950/85 border border-emerald-500/40 text-[11px] text-emerald-300 pointer-events-none">
                  <span>Takeover active — click &amp; type directly here</span>
                  <span className="font-mono text-zinc-300">
                    {viewportSize.width}×{viewportSize.height}
                  </span>
                </div>
              )}
            </>
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-5 text-zinc-300 space-y-1.5">
              <Monitor className="h-7 w-7 text-zinc-300" aria-hidden="true" />
              <div className="text-xs font-semibold text-zinc-200">
                {isConnecting
                  ? "Connecting to browser live stream..."
                  : sessionActive
                    ? "Waiting for next browser frame..."
                    : "Browser session is idle"}
              </div>
              <p className="text-[11px] text-zinc-300 max-w-xs">
                {sessionActive
                  ? "Frames stream only while this panel is open."
                  : "Ask the agent to open a page to watch live actions in real time."}
              </p>
            </div>
          )}
        </div>

        {/* Stream telemetry footer (in-memory only, zero disk persistence) */}
        <div className="flex items-center justify-between text-[11px] font-mono text-slate-600 dark:text-zinc-400 px-0.5">
          <span>
            {frameMeta
              ? `Frame #${frameMeta.seq} · ${(frameMeta.bytes / 1024).toFixed(1)} KB${
                  frameMeta.droppedFrames > 0 ? ` · ${frameMeta.droppedFrames} dropped` : ""
                }`
              : "In-memory stream · no disk recording"}
          </span>
          <span>5–10 fps max</span>
        </div>

        {/* Inline Browser Approval Cards */}
        {browserApprovals.length > 0 && (
          <div data-testid="browser-live-approvals" className="space-y-2">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-zinc-300">
              Pending Approvals
            </h3>
            <HostApprovalsPanel approvals={browserApprovals} onDecision={onApprovalDecision} />
          </div>
        )}

        {/* Recent Browser Action Feed (from browser-ops audit; never shows keystrokes) */}
        <div data-testid="browser-live-action-feed" className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-zinc-300">
              Recent Browser Actions
            </h3>
            <span className="text-[11px] font-mono text-slate-600 dark:text-zinc-400">
              {recentActions.length}
            </span>
          </div>

          {recentActions.length === 0 ? (
            <div className="rounded-xl border border-stone-200 dark:border-zinc-800 bg-stone-50 dark:bg-zinc-900/60 p-3 text-xs text-slate-600 dark:text-zinc-400">
              Actions (navigate, click, type, takeover) appear here in real time.
            </div>
          ) : (
            <ol className="space-y-1.5" aria-label="Recent browser actions">
              {[...recentActions].reverse().map((item, idx) => {
                const summary = formatLiveActionSummary(item);
                const tsLabel = (() => {
                  try {
                    return new Date(item.ts).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                    });
                  } catch {
                    return "";
                  }
                })();
                return (
                  <li
                    key={`${item.ts}-${item.tool}-${idx}`}
                    data-testid="browser-live-action-item"
                    className="flex items-start justify-between gap-2 rounded-xl border border-stone-200/80 dark:border-zinc-800 bg-stone-50/70 dark:bg-zinc-900/60 px-2.5 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                          {summary.verb}
                        </span>
                        {summary.refLabel && (
                          <span className="px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-zinc-800 text-[10px] font-mono text-slate-800 dark:text-zinc-200">
                            {summary.refLabel}
                          </span>
                        )}
                        {item.outcome && item.outcome !== "ok" && (
                          <span className="px-1.5 py-0.5 rounded bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border border-rose-300 dark:border-rose-800 text-[10px] font-semibold uppercase">
                            {item.outcome}
                          </span>
                        )}
                      </div>
                      {summary.target && (
                        <div className="text-[11px] font-mono text-slate-600 dark:text-zinc-400 truncate">
                          {summary.target}
                        </div>
                      )}
                    </div>
                    {tsLabel && (
                      <time
                        dateTime={item.ts}
                        className="text-[10px] font-mono text-slate-600 dark:text-zinc-400 shrink-0 pt-0.5"
                      >
                        {tsLabel}
                      </time>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </div>
    </aside>
  );
}
