"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronRight,
  CornerDownLeft,
  Delete,
  Eye,
  EyeOff,
  Globe,
  Hand,
  Lock,
  MoreHorizontal,
  Play,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import type { UiBrowserHandoff, UiHostApproval } from "./ChatStream";
import { HostApprovalsPanel } from "./chat/approvals";
import {
  buildCdpKeyPayload,
  computeCdpModifiers,
  deriveBrowserStatusLine,
  deriveBrowserSurfaceHeader,
  describeLiveSessionState,
  formatCompactUrl,
  formatQuietActionLine,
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
  onDismissApproval?: (id: string) => void;
  onToggleProfileMode?: () => void;
  onTakeoverStarted?: (handoff: UiBrowserHandoff) => void;
  onResumeCompleted?: (continuationId?: string) => Promise<void> | void;
  onSendMessage?: (text: string) => void;
}

const MAX_FEED_ITEMS = 30;
const VISIBLE_QUIET_STEPS = 3;
const POINTER_MOVE_THROTTLE_MS = 45;

export function BrowserLivePanel({
  open,
  threadId,
  approvals,
  handoff,
  profileMode,
  onClose,
  onApprovalDecision,
  onDismissApproval,
  onToggleProfileMode,
  onTakeoverStarted,
  onResumeCompleted,
  onSendMessage,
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
  const [showOverflowMenu, setShowOverflowMenu] = useState(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  // Mobile takeover controls
  const [touchMode, setTouchMode] = useState<"tap" | "scroll">("tap");
  const [keyboardText, setKeyboardText] = useState("");
  const [quickMessage, setQuickMessage] = useState("");

  // Elapsed timer for acting state
  const [actingStartedAt, setActingStartedAt] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState<number>(0);

  const viewportRef = useRef<HTMLDivElement>(null);
  const lastMoveSentRef = useRef<number>(0);
  const lastTouchYRef = useRef<number | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const overflowRef = useRef<HTMLDivElement>(null);

  const browserApprovals = useMemo(
    () => approvals.filter((a) => String(a.tool || "").startsWith("browser_")),
    [approvals]
  );

  const pendingBrowserApprovals = useMemo(
    () =>
      browserApprovals.filter(
        (a) => a.status === "pending" && (!a.expiresAt || a.expiresAt > Date.now())
      ),
    [browserApprovals]
  );
  const hasPendingBrowserApproval = pendingBrowserApprovals.length > 0;
  const primaryPendingApproval = pendingBrowserApprovals[0] ?? null;

  // Reset ephemeral display state synchronously on thread switch (prevents cross-thread leaks)
  useEffect(() => {
    setSessionState("idle");
    setSessionActive(false);
    setTakeoverActive(false);
    setPrivacyBlurred(false);
    setPrivacyReason(null);
    setPageUrl("");
    setPageTitle("");
    setFrameSrc(null);
    setFrameMeta(null);
    setRecentActions([]);
    setStreamError(null);
    setActingStartedAt(null);
    setElapsedSec(0);
    setShowOverflowMenu(false);
  }, [threadId]);

  // Close overflow menu on outside click or Escape
  useEffect(() => {
    if (!showOverflowMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (overflowRef.current && !overflowRef.current.contains(e.target as Node)) {
        setShowOverflowMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowOverflowMenu(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [showOverflowMenu]);

  // Track elapsed time while actively browsing
  useEffect(() => {
    if (sessionState === "agent_acting" && !hasPendingBrowserApproval && !handoff) {
      setActingStartedAt((prev) => prev ?? Date.now());
    } else if (sessionState === "idle") {
      setActingStartedAt(null);
      setElapsedSec(0);
    }
  }, [sessionState, hasPendingBrowserApproval, handoff]);

  useEffect(() => {
    if (actingStartedAt === null || sessionState !== "agent_acting") return;
    const update = () => {
      setElapsedSec(Math.max(1, Math.floor((Date.now() - actingStartedAt) / 1000)));
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [actingStartedAt, sessionState]);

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
    if (handoff.url && !pageUrl) {
      setPageUrl(handoff.url);
    }
    if (handoff.title && !pageTitle) {
      setPageTitle(handoff.title);
    }
  }, [handoff, pageTitle, pageUrl]);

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
        const authRes = await fetch("/api/host/browser/live/session", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
        });
        if (cancelled) return;
        if (!authRes.ok) {
          const err = await authRes.json().catch(() => ({}));
          setStreamError(err.error || "Unable to connect to local browser view.");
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
              error?: string;
            };
            setIsConnecting(false);
            if (typeof payload.error === "string" && payload.error.trim()) {
              setStreamError(payload.error.trim());
            } else {
              setStreamError(null);
            }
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
            setStreamError(null);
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
          setStreamError("Live stream interrupted — tap retry or take over.");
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
  }, [open, threadId, reconnectNonce]);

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
    if (e.pointerType === "touch" && touchMode === "scroll") {
      lastTouchYRef.current = e.clientY;
      return;
    }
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
    if (e.pointerType === "touch" && touchMode === "scroll") {
      lastTouchYRef.current = null;
      return;
    }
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

    if (e.pointerType === "touch" && touchMode === "scroll") {
      if (lastTouchYRef.current !== null) {
        const deltaY = Math.round((lastTouchYRef.current - e.clientY) * 2.2);
        lastTouchYRef.current = e.clientY;
        if (Math.abs(deltaY) > 2) {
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
            deltaX: 0,
            deltaY,
            modifiers: 0,
          });
        }
      }
      return;
    }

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

  const sendSpecialKey = (key: string, code: string) => {
    if (!canSendInput) return;
    sendLiveInput(buildCdpKeyPayload("keyDown", { key, code }));
    sendLiveInput(buildCdpKeyPayload("keyUp", { key, code }));
  };

  const handleMobileKeyboardSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSendInput || !keyboardText) return;
    sendLiveInput({ kind: "text", text: keyboardText });
    setKeyboardText("");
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
    setShowOverflowMenu(false);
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

  const handleQuickMessageSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = quickMessage.trim();
    if (!trimmed || !onSendMessage) return;
    setQuickMessage("");
    onSendMessage(trimmed);
  };

  if (!open) return null;

  const effectiveUrl =
    pageUrl ||
    primaryPendingApproval?.targetUrl ||
    primaryPendingApproval?.args?.url ||
    handoff?.url ||
    "";
  const compactUrl = formatCompactUrl(effectiveUrl);

  const legacyBadge = describeLiveSessionState({
    sessionState,
    hasPendingApproval: hasPendingBrowserApproval,
    hasHandoff: Boolean(handoff),
    privacyBlurred,
  });

  const headerModel = deriveBrowserSurfaceHeader({
    sessionState,
    hasPendingApproval: hasPendingBrowserApproval,
    hasHandoff: Boolean(handoff),
    privacyBlurred,
    hasError: Boolean(streamError),
    errorSummary: streamError,
    profileMode,
    url: effectiveUrl,
  });

  const statusLine = deriveBrowserStatusLine({
    visualState: headerModel.visualState,
    recentActions,
    pageTitle,
    url: effectiveUrl,
    elapsedSeconds: elapsedSec,
  });

  const isTakeoverOrHandoff = Boolean(takeoverActive || handoff);
  const isIdleSurface = headerModel.visualState === "idle" && !sessionActive && !isConnecting;

  const visibleSteps = recentActions.slice(-VISIBLE_QUIET_STEPS);
  const earlierSteps =
    recentActions.length > VISIBLE_QUIET_STEPS
      ? [...recentActions.slice(0, recentActions.length - VISIBLE_QUIET_STEPS)].reverse()
      : [];

  const dotColorClass =
    headerModel.dotTone === "emerald"
      ? headerModel.dotPulse
        ? "bg-emerald-500 animate-pulse shadow-[0_0_8px_rgba(16,185,129,0.75)]"
        : "bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.55)]"
      : headerModel.dotTone === "amber"
        ? "bg-amber-500 shadow-[0_0_8px_rgba(245,158,11,0.65)]"
        : headerModel.dotTone === "rose"
          ? "bg-rose-500"
          : "bg-stone-400 dark:bg-zinc-600";

  return (
    <>
      {/* Dimmed backdrop on phone/tablet — tap outside to collapse back to chat */}
      <div
        data-testid="browser-live-backdrop"
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 z-30 bg-black/65 backdrop-blur-[2px] lg:hidden"
      />

      <aside
        data-testid="browser-live-panel"
        data-browser-state={headerModel.visualState}
        aria-label="Browser live view"
        className="browser-surface-container fixed inset-x-0 bottom-0 z-40 h-[92dvh] max-h-[100dvh] rounded-t-[28px] md:inset-y-0 md:left-auto md:right-0 md:h-full md:w-[430px] md:max-w-[92vw] md:rounded-none lg:static lg:inset-auto lg:z-auto lg:w-[430px] xl:w-[470px] shrink-0 flex flex-col bg-white dark:bg-black border-t md:border-t-0 md:border-l border-stone-200 dark:border-white/[0.10] shadow-2xl lg:shadow-none overflow-hidden"
      >
        {/* Mobile grab handle */}
        <div className="md:hidden flex justify-center pt-2 pb-0.5 shrink-0">
          <button
            type="button"
            onClick={onClose}
            aria-label="Collapse browser view"
            className="w-16 h-4 flex items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-emerald-500"
          >
            <span className="w-9 h-1 rounded-full bg-stone-300 dark:bg-zinc-700" />
          </button>
        </div>

        {/* Single-surface header: status dot + title/subtitle + Take over pill */}
        <header className="flex items-center justify-between gap-2 px-4 py-2.5 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <span
              data-testid="browser-live-status-dot"
              aria-hidden="true"
              className={`h-2.5 w-2.5 rounded-full shrink-0 ${dotColorClass}`}
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <h2
                  data-testid="browser-live-title"
                  className="text-[15px] font-semibold leading-tight text-stone-900 dark:text-zinc-50 truncate"
                >
                  {headerModel.title}
                </h2>
                <span
                  data-testid="browser-live-state-badge"
                  role="status"
                  aria-live="polite"
                  className="sr-only"
                >
                  {legacyBadge.label}
                </span>
              </div>
              <p
                data-testid="browser-live-subtitle"
                className="text-xs leading-snug text-stone-600 dark:text-zinc-400 truncate"
              >
                {headerModel.subtitle}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {isTakeoverOrHandoff ? (
              <button
                type="button"
                data-testid="browser-live-resume-btn"
                disabled={isBusyAction}
                onClick={handleEndTakeover}
                className="min-h-[44px] px-4 py-2 rounded-full border border-emerald-600 dark:border-emerald-500 bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-400 text-white dark:text-black text-xs font-semibold inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-emerald-500"
              >
                <Play className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Resume</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="browser-live-takeover-btn"
                disabled={isBusyAction || !sessionActive}
                onClick={handleStartTakeover}
                className="min-h-[44px] px-3.5 py-2 rounded-full border border-stone-300 dark:border-white/[0.16] bg-stone-50 dark:bg-zinc-900 hover:bg-stone-100 dark:hover:bg-zinc-800 text-stone-900 dark:text-zinc-100 text-xs font-medium inline-flex items-center gap-1.5 transition-colors disabled:text-stone-600 disabled:bg-stone-100 disabled:border-stone-200 disabled:dark:text-zinc-400 disabled:dark:bg-zinc-900 disabled:dark:border-zinc-800 focus-visible:outline-2 focus-visible:outline-emerald-500"
              >
                <span>Take over</span>
              </button>
            )}

            {/* Secondary actions overflow menu (privacy toggle, profile mode, telemetry) */}
            <div ref={overflowRef} className="relative">
              <button
                type="button"
                data-testid="browser-live-more-btn"
                aria-haspopup="menu"
                aria-expanded={showOverflowMenu}
                aria-label="Browser options"
                onClick={() => setShowOverflowMenu((prev) => !prev)}
                className="min-h-[44px] min-w-[44px] rounded-full text-stone-700 dark:text-zinc-300 hover:bg-stone-100 dark:hover:bg-zinc-900 flex items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-emerald-500"
              >
                <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
              </button>

              {showOverflowMenu && (
                <div
                  role="menu"
                  className="absolute right-0 mt-1.5 w-56 rounded-2xl border border-stone-200 dark:border-white/[0.12] bg-white dark:bg-zinc-900 shadow-xl p-1.5 z-50 space-y-0.5"
                >
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    data-testid="browser-live-privacy-btn"
                    disabled={isBusyAction}
                    aria-checked={privacyBlurred}
                    onClick={handleTogglePrivacy}
                    className="w-full min-h-[44px] px-3 py-2 rounded-xl text-left text-xs font-medium text-stone-800 dark:text-zinc-200 hover:bg-stone-100 dark:hover:bg-zinc-800 flex items-center gap-2.5 transition-colors"
                  >
                    {privacyBlurred ? (
                      <EyeOff
                        className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0"
                        aria-hidden="true"
                      />
                    ) : (
                      <Eye
                        className="h-4 w-4 text-stone-600 dark:text-zinc-400 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span>{privacyBlurred ? "Unblur live screen" : "Hide screen for privacy"}</span>
                  </button>

                  {onToggleProfileMode && (
                    <button
                      type="button"
                      role="menuitem"
                      data-testid="browser-live-profile-toggle"
                      onClick={() => {
                        setShowOverflowMenu(false);
                        onToggleProfileMode();
                      }}
                      className="w-full min-h-[44px] px-3 py-2 rounded-xl text-left text-xs font-medium text-stone-800 dark:text-zinc-200 hover:bg-stone-100 dark:hover:bg-zinc-800 flex items-center justify-between gap-2 transition-colors"
                    >
                      <span>Profile mode</span>
                      <span className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400">
                        {profileMode === "dedicated" ? "Dedicated" : "Ephemeral"}
                      </span>
                    </button>
                  )}

                  <div className="px-3 py-2 border-t border-stone-100 dark:border-zinc-800 text-[11px] font-mono text-stone-600 dark:text-zinc-400">
                    {frameMeta
                      ? `Frame #${frameMeta.seq} · ${(frameMeta.bytes / 1024).toFixed(1)} KB`
                      : "In-memory stream · no disk recording"}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              data-testid="browser-live-close-btn"
              onClick={onClose}
              aria-label="Close browser live view"
              className="min-h-[44px] min-w-[44px] rounded-full text-stone-700 dark:text-zinc-300 hover:bg-stone-100 dark:hover:bg-zinc-900 flex items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-emerald-500"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Scrollable single-surface body */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pb-4 space-y-4">
          {/* Live Frame Card (compact when idle; full 16:10 frame with URL bar + LIVE/PAUSED badge when active) */}
          {isIdleSurface ? (
            <div
              data-testid="browser-live-idle-card"
              className="w-full rounded-2xl border border-stone-200 dark:border-white/[0.10] bg-stone-50 dark:bg-zinc-900/70 px-5 py-7 flex flex-col items-center justify-center text-center space-y-2"
            >
              <div className="h-10 w-10 rounded-2xl bg-white dark:bg-zinc-800 border border-stone-200 dark:border-white/[0.08] flex items-center justify-center text-stone-700 dark:text-zinc-300">
                <Globe className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="text-sm font-semibold text-stone-900 dark:text-zinc-100">
                No active page
              </div>
              <p className="text-xs text-stone-600 dark:text-zinc-400 max-w-[260px] leading-relaxed">
                Ask to open a site or check the web to watch browsing here in real time.
              </p>
            </div>
          ) : (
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
              className={`relative w-full aspect-[16/10] rounded-2xl overflow-hidden border bg-stone-900 dark:bg-zinc-900 select-none transition-colors ${
                canSendInput
                  ? viewportFocused
                    ? "border-emerald-500 ring-2 ring-emerald-500/40 cursor-crosshair"
                    : "border-emerald-500/80 ring-1 ring-emerald-500/30 cursor-pointer"
                  : headerModel.visualState === "waiting_approval" ||
                      headerModel.visualState === "handoff"
                    ? "border-amber-500/40"
                    : headerModel.visualState === "error"
                      ? "border-rose-500/40"
                      : "border-stone-200 dark:border-white/[0.10]"
              }`}
            >
              {/* URL Bar Overlay (top inside frame, matching approved mock) */}
              {compactUrl.display && !privacyBlurred && (
                <div
                  data-testid="browser-live-url-overlay"
                  className="absolute top-2.5 inset-x-2.5 z-10 pointer-events-none"
                >
                  <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-black/70 backdrop-blur-md border border-white/[0.12] text-xs text-zinc-100 shadow-sm">
                    {compactUrl.isHttps ? (
                      <Lock className="h-3.5 w-3.5 text-amber-300 shrink-0" aria-hidden="true" />
                    ) : (
                      <Globe className="h-3.5 w-3.5 text-zinc-300 shrink-0" aria-hidden="true" />
                    )}
                    <span data-testid="browser-live-url" className="truncate font-medium">
                      {compactUrl.display}
                    </span>
                  </div>
                </div>
              )}

              {/* Frame body */}
              {privacyBlurred ? (
                <div
                  data-testid="browser-live-privacy-overlay"
                  className="absolute inset-0 flex flex-col items-center justify-center text-center p-5 bg-stone-900/95 dark:bg-black/95 backdrop-blur-xl text-zinc-100 space-y-2.5"
                >
                  <ShieldCheck className="h-8 w-8 text-emerald-300" aria-hidden="true" />
                  <div className="text-sm font-semibold text-white">Screen hidden for privacy</div>
                  <p className="text-xs text-zinc-300 max-w-xs leading-relaxed">
                    {privacyReason ||
                      "Sign in or enter sensitive details directly, then tap Resume."}
                  </p>
                  {isTakeoverOrHandoff && (
                    <button
                      type="button"
                      onClick={handleEndTakeover}
                      disabled={isBusyAction}
                      className="min-h-[44px] px-4 py-2 rounded-full bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-semibold transition-colors"
                    >
                      Done — Resume
                    </button>
                  )}
                </div>
              ) : frameSrc ? (
                /* eslint-disable-next-line @next/next/no-img-element */
                <img
                  data-testid="browser-live-frame-img"
                  src={frameSrc}
                  alt={
                    pageTitle ? `Live browser view of ${pageTitle}` : "Live browser viewport frame"
                  }
                  draggable={false}
                  className="w-full h-full object-cover bg-black pointer-events-none"
                />
              ) : headerModel.visualState === "waiting_approval" ? (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-6 pt-12 text-zinc-200 space-y-1.5 bg-zinc-900">
                  <div className="text-sm font-semibold text-white">
                    {pageTitle || compactUrl.host || "Waiting for your call"}
                  </div>
                  <p className="text-xs text-zinc-300 max-w-xs">
                    Paused before taking the next step. Nothing has been sent yet.
                  </p>
                </div>
              ) : headerModel.visualState === "error" ? (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-6 text-zinc-200 space-y-3 bg-zinc-900">
                  <AlertCircle className="h-7 w-7 text-rose-300" aria-hidden="true" />
                  <div className="text-sm font-semibold text-white">Live view interrupted</div>
                  <button
                    type="button"
                    data-testid="browser-live-retry-btn"
                    onClick={() => setReconnectNonce((n) => n + 1)}
                    className="min-h-[44px] px-4 py-2 rounded-full bg-zinc-800 hover:bg-zinc-700 text-zinc-100 border border-white/[0.14] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Retry stream</span>
                  </button>
                </div>
              ) : (
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center p-6 text-zinc-300 space-y-1.5 bg-zinc-900">
                  <Globe className="h-6 w-6 text-zinc-300" aria-hidden="true" />
                  <div className="text-xs font-medium text-zinc-200">
                    {isConnecting ? "Connecting to browser…" : "Waiting for frame…"}
                  </div>
                </div>
              )}

              {/* LIVE / PAUSED / ERROR badge (bottom-right inside frame, matching approved mock) */}
              {headerModel.frameBadge && !privacyBlurred && (
                <div
                  data-testid="browser-live-frame-badge"
                  className="absolute bottom-2.5 right-2.5 z-10 pointer-events-none"
                >
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold tracking-wide shadow-md ${
                      headerModel.frameBadge.tone === "emerald"
                        ? "bg-emerald-600 dark:bg-emerald-500 text-white dark:text-black"
                        : headerModel.frameBadge.tone === "amber"
                          ? "bg-amber-500 text-black"
                          : "bg-rose-600 text-white"
                    }`}
                  >
                    {headerModel.frameBadge.tone === "emerald" && (
                      <span
                        aria-hidden="true"
                        className={`h-1.5 w-1.5 rounded-full bg-current ${
                          headerModel.frameBadge.pulse ? "animate-pulse" : ""
                        }`}
                      />
                    )}
                    <span>{headerModel.frameBadge.label}</span>
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Mobile Takeover Controls: Tap/Scroll toggle + real <input> keyboard bridge */}
          {canSendInput && (
            <div
              data-testid="browser-live-takeover-controls"
              className="rounded-2xl border border-emerald-500/30 bg-emerald-50/50 dark:bg-zinc-900 p-3 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  role="group"
                  aria-label="Touch interaction mode"
                  className="inline-flex rounded-xl bg-stone-200/80 dark:bg-black p-0.5 border border-stone-300/70 dark:border-white/[0.10]"
                >
                  <button
                    type="button"
                    data-testid="browser-takeover-mode-tap"
                    aria-pressed={touchMode === "tap"}
                    onClick={() => setTouchMode("tap")}
                    className={`min-h-[44px] px-3.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors ${
                      touchMode === "tap"
                        ? "bg-emerald-600 dark:bg-emerald-500 text-white dark:text-black"
                        : "text-stone-700 dark:text-zinc-300"
                    }`}
                  >
                    <Hand className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Tap</span>
                  </button>
                  <button
                    type="button"
                    data-testid="browser-takeover-mode-scroll"
                    aria-pressed={touchMode === "scroll"}
                    onClick={() => setTouchMode("scroll")}
                    className={`min-h-[44px] px-3.5 rounded-lg text-xs font-semibold transition-colors ${
                      touchMode === "scroll"
                        ? "bg-emerald-600 dark:bg-emerald-500 text-white dark:text-black"
                        : "text-stone-700 dark:text-zinc-300"
                    }`}
                  >
                    Scroll
                  </button>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="Send Escape key"
                    onClick={() => sendSpecialKey("Escape", "Escape")}
                    className="min-h-[44px] min-w-[44px] px-2.5 rounded-xl border border-stone-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-stone-800 dark:text-zinc-200 text-xs font-mono font-semibold"
                  >
                    Esc
                  </button>
                  <button
                    type="button"
                    aria-label="Send Backspace key"
                    onClick={() => sendSpecialKey("Backspace", "Backspace")}
                    className="min-h-[44px] min-w-[44px] rounded-xl border border-stone-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-stone-800 dark:text-zinc-200 flex items-center justify-center"
                  >
                    <Delete className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="Send Enter key"
                    onClick={() => sendSpecialKey("Enter", "Enter")}
                    className="min-h-[44px] min-w-[44px] rounded-xl border border-stone-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-stone-800 dark:text-zinc-200 flex items-center justify-center"
                  >
                    <CornerDownLeft className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </div>

              <form onSubmit={handleMobileKeyboardSubmit} className="flex items-center gap-2">
                <input
                  type="text"
                  data-testid="browser-takeover-text-input"
                  value={keyboardText}
                  onChange={(e) => setKeyboardText(e.target.value)}
                  placeholder="Type into page…"
                  aria-label="Type text into active browser field"
                  className="flex-1 min-w-0 min-h-[44px] px-3.5 rounded-xl border border-stone-300 dark:border-zinc-700 bg-white dark:bg-black text-sm text-stone-900 dark:text-zinc-100 placeholder:text-stone-600 dark:placeholder:text-zinc-400 focus:outline-none focus:border-emerald-500"
                />
                <button
                  type="submit"
                  disabled={!keyboardText}
                  className="min-h-[44px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-400 text-white dark:text-black text-xs font-semibold disabled:opacity-40 transition-colors"
                >
                  Send
                </button>
              </form>
            </div>
          )}

          {/* Error alert (honest, non-blocking) */}
          {streamError && headerModel.visualState !== "error" && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900 text-rose-800 dark:text-rose-200 text-xs"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="truncate">{streamError}</span>
              </div>
              <button
                type="button"
                onClick={() => setReconnectNonce((n) => n + 1)}
                className="min-h-[44px] px-2.5 -my-2 rounded-xl font-semibold text-rose-800 dark:text-rose-200 hover:bg-rose-100 dark:hover:bg-rose-900/50 shrink-0"
              >
                Retry
              </button>
            </div>
          )}

          {/* Single Approval Card ONLY when consequence (matches approved mock right panel) */}
          {browserApprovals.length > 0 && (
            <div data-testid="browser-live-approvals">
              <HostApprovalsPanel
                approvals={browserApprovals}
                onDecision={onApprovalDecision}
                onDismiss={onDismissApproval}
                compact
              />
            </div>
          )}

          {/* One status line when acting (matches approved mock left panel: "Reading the forecast  step 3 · 12s") */}
          {statusLine && !hasPendingBrowserApproval && (
            <div
              data-testid="browser-live-status-line"
              className="flex items-baseline flex-wrap gap-x-2.5 gap-y-0.5 px-0.5"
            >
              <span className="text-[15px] font-semibold text-stone-900 dark:text-zinc-50">
                {statusLine.primary}
              </span>
              <span className="text-xs font-mono tabular-nums text-stone-600 dark:text-zinc-400">
                {statusLine.meta}
              </span>
            </div>
          )}

          {/* Handoff reassurance note (non-privacy CAPTCHA / manual step) */}
          {handoff && !privacyBlurred && !takeoverActive && (
            <div
              data-testid="browser-live-handoff-note"
              className="rounded-2xl border border-amber-500/35 bg-stone-50 dark:bg-zinc-900 p-3.5 space-y-1.5"
            >
              <div className="text-sm font-semibold text-stone-900 dark:text-zinc-50">
                {handoff.code === "CAPTCHA_DETECTED"
                  ? "Verification challenge paused"
                  : "Paused for your input"}
              </div>
              <p className="text-xs text-stone-700 dark:text-zinc-300 leading-relaxed">
                {handoff.reason}
              </p>
            </div>
          )}

          {/* Quiet checkmark action feed + collapsed earlier history (matches approved mock) */}
          <div data-testid="browser-live-action-feed" className="space-y-2 px-0.5">
            {visibleSteps.length > 0 && (
              <ul className="space-y-1.5" aria-label="Recent browser actions">
                {visibleSteps.map((item, idx) => {
                  const line = formatQuietActionLine(item);
                  const isCurrentLive =
                    headerModel.visualState === "acting" &&
                    idx === visibleSteps.length - 1 &&
                    !line.isError;
                  return (
                    <li
                      key={`${item.ts}-${item.tool}-${idx}`}
                      data-testid="browser-live-action-item"
                      className="flex items-center gap-2 text-[13px] leading-snug"
                    >
                      {line.isError ? (
                        <AlertCircle
                          className="h-3.5 w-3.5 text-rose-700 dark:text-rose-300 shrink-0"
                          aria-hidden="true"
                        />
                      ) : isCurrentLive ? (
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 mx-1 rounded-full bg-emerald-600 dark:bg-emerald-400 shrink-0"
                        />
                      ) : (
                        <Check
                          className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      <span
                        className={`truncate ${
                          line.isError
                            ? "text-rose-700 dark:text-rose-300 font-medium"
                            : "text-stone-600 dark:text-zinc-400"
                        }`}
                      >
                        {line.text}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}

            {earlierSteps.length > 0 && (
              <details
                data-testid="browser-live-history-disclosure"
                className="browser-history-disclosure group"
              >
                <summary className="list-none cursor-pointer select-none min-h-[44px] py-2 flex items-center gap-1.5 text-xs font-medium text-stone-600 dark:text-zinc-400 hover:text-stone-900 dark:hover:text-zinc-200 focus-visible:outline-2 focus-visible:outline-emerald-500 rounded-lg">
                  <ChevronRight
                    className="h-3.5 w-3.5 shrink-0 transition-transform duration-150 group-open:rotate-90"
                    aria-hidden="true"
                  />
                  <span>Earlier activity ({earlierSteps.length})</span>
                </summary>
                <ul className="space-y-1.5 pl-1 pt-1 pb-2 max-h-48 overflow-y-auto overscroll-contain">
                  {earlierSteps.map((item, idx) => {
                    const line = formatQuietActionLine(item);
                    return (
                      <li
                        key={`earlier-${item.ts}-${item.tool}-${idx}`}
                        className="flex items-center gap-2 text-xs text-stone-600 dark:text-zinc-400"
                      >
                        {line.isError ? (
                          <AlertCircle
                            className="h-3 w-3 text-rose-700 dark:text-rose-300 shrink-0"
                            aria-hidden="true"
                          />
                        ) : (
                          <Check
                            className="h-3 w-3 text-emerald-700 dark:text-emerald-400 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <span
                          className={`truncate ${
                            line.isError ? "text-rose-700 dark:text-rose-300" : ""
                          }`}
                        >
                          {line.text}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </details>
            )}
          </div>
        </div>

        {/* Bottom quick message pill composer (matches approved mock bottom bar) */}
        {onSendMessage && (
          <form
            onSubmit={handleQuickMessageSubmit}
            data-testid="browser-live-composer"
            className="px-4 pt-2 pb-[max(14px,env(safe-area-inset-bottom))] shrink-0 bg-white dark:bg-black"
          >
            <div className="flex items-center gap-2 rounded-full border border-stone-300 dark:border-white/[0.12] bg-stone-50 dark:bg-zinc-900 pl-4 pr-1.5 py-1 focus-within:border-emerald-500 transition-colors">
              <input
                type="text"
                value={quickMessage}
                onChange={(e) => setQuickMessage(e.target.value)}
                placeholder="Message..."
                aria-label="Send a message while browsing"
                className="flex-1 min-w-0 min-h-[44px] bg-transparent text-sm text-stone-900 dark:text-zinc-100 placeholder:text-stone-600 dark:placeholder:text-zinc-400 focus:outline-none"
              />
              <button
                type="submit"
                disabled={!quickMessage.trim()}
                aria-label="Send message"
                className="min-h-[44px] min-w-[44px] h-11 w-11 rounded-full bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-400 text-white dark:text-black flex items-center justify-center shrink-0 transition-colors disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-emerald-500"
              >
                <ArrowUp className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </form>
        )}
      </aside>
    </>
  );
}
