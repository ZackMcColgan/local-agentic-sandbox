"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Columns3,
  EyeOff,
  FileText,
  FolderGit2,
  FolderTree,
  Hammer,
  Layers,
  List,
  MoreHorizontal,
  Plus,
  Search,
  Settings,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { Thread } from "@/lib/threads/threadStore";
import { deriveThreadDisplayTitle } from "../lib/chatUtils";
import {
  buildVirtualLayout,
  computeVirtualWindow,
  type VirtualItem,
} from "../lib/threads/virtualList";

export type NavView =
  | "sessions"
  | "thread"
  | "builds"
  | "board"
  | "skills"
  | "morning-report"
  | "settings"
  | "security"
  | "projects";

type StatusFilter = "all" | "running" | "pinned";

interface NavigationDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  activeView: NavView;
  onNavigate: (view: NavView) => void;
  onNewSession: () => void;
  onNewTempSession?: () => void;
  pendingSkillsCount?: number;
  threads?: Thread[];
  selectedThreadId?: string | null;
  onSelectThread?: (threadId: string) => void;
  onDeleteThread?: (threadId: string) => void;
  isLoadingThreads?: boolean;
  onOpenExplorer?: () => void;
}

const STATUS_FILTERS: { id: StatusFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "pinned", label: "Pinned" },
];

const DAY_LABELS = { today: "Today", yesterday: "Yesterday" } as const;
const DAY_HEADER_HEIGHT = 28;
const THREAD_ROW_HEIGHT = 48;
const VIRTUAL_OVERSCAN = 6;
const DEFAULT_VIEWPORT_HEIGHT = 560;
const PINNED_STORAGE_KEY = "las.pinnedThreads";

function loadPinnedIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(PINNED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function savePinnedIds(ids: string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(ids));
  } catch {}
}

function isLiveThread(thread: Thread): boolean {
  return (
    thread.status === "running" ||
    thread.status === "active" ||
    thread.status === "paused" ||
    (thread as { hasStreamingMessage?: boolean }).hasStreamingMessage === true ||
    thread.liveness === "alive"
  );
}

function statusDotClass(thread: Thread): string {
  if (
    thread.status === "blocked" ||
    thread.status === "failed" ||
    thread.status === "needs_input"
  ) {
    return "bg-rose-500";
  }
  if (isLiveThread(thread)) return "bg-amber-500";
  if (thread.status === "completed") return "bg-emerald-500";
  return "bg-zinc-600";
}

function statusDotLabel(thread: Thread): string {
  if (thread.status === "blocked") return "Blocked";
  if (thread.status === "failed" || thread.status === "needs_input") return "Needs input";
  if (isLiveThread(thread)) return "Running";
  if (thread.status === "completed") return "Completed";
  return thread.status;
}

function matchesFilter(thread: Thread, filter: StatusFilter, pinnedSet: Set<string>): boolean {
  if (filter === "all") return true;
  if (filter === "running") return isLiveThread(thread);
  return pinnedSet.has(thread.id);
}

function dayKeyOf(iso: string | undefined): string {
  const d = new Date(iso || "");
  if (Number.isNaN(d.getTime())) return "unknown";
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayLabelOf(iso: string | undefined): string {
  const d = new Date(iso || "");
  if (Number.isNaN(d.getTime())) return "Earlier";
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayMs = 86400000;
  if (d.getTime() >= startOfToday) return DAY_LABELS.today;
  if (d.getTime() >= startOfToday - dayMs) return DAY_LABELS.yesterday;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function NavigationDrawer({
  isOpen,
  onClose,
  activeView,
  onNavigate,
  onNewSession,
  onNewTempSession,
  pendingSkillsCount = 0,
  threads = [],
  selectedThreadId,
  onSelectThread,
  onDeleteThread,
  isLoadingThreads = false,
  onOpenExplorer,
}: NavigationDrawerProps) {
  const [actionSheetThread, setActionSheetThread] = useState<Thread | null>(null);
  const [confirmDeleteThread, setConfirmDeleteThread] = useState<Thread | null>(null);
  const [swipedThreadId, setSwipedThreadId] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => loadPinnedIds());
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT);

  const lastActiveElementRef = useRef<HTMLElement | null>(null);
  const longPressTimerRef = useRef<NodeJS.Timeout | null>(null);
  const touchStartPosRef = useRef<{ x: number; y: number } | null>(null);
  const touchStartThreadIdRef = useRef<string | null>(null);
  const didSwipeRef = useRef<boolean>(false);
  const didLongPressRef = useRef<boolean>(false);
  const confirmDialogRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  const closeConfirmDialog = () => {
    setConfirmDeleteThread(null);
    setTimeout(() => {
      lastActiveElementRef.current?.focus();
    }, 0);
  };

  useEffect(() => {
    const handleOverlayOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ source?: string }>).detail;
      if (detail?.source !== "session-action-sheet") {
        setActionSheetThread(null);
      }
    };
    window.addEventListener("ui:overlay-open", handleOverlayOpen);
    return () => window.removeEventListener("ui:overlay-open", handleOverlayOpen);
  }, []);

  useEffect(() => {
    if (actionSheetThread && typeof window !== "undefined") {
      const Evt = window.CustomEvent ?? globalThis.CustomEvent;
      if (Evt) {
        window.dispatchEvent(
          new Evt("ui:overlay-open", { detail: { source: "session-action-sheet" } })
        );
      }
    }
  }, [actionSheetThread]);

  // Move initial focus to Cancel (safe action) when the destructive confirm dialog opens.
  useEffect(() => {
    if (confirmDeleteThread) {
      cancelBtnRef.current?.focus();
    }
  }, [confirmDeleteThread]);

  // Close drawer, action sheet, or confirm dialog on Escape; trap Tab inside dialogs.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Tab" && (confirmDeleteThread || actionSheetThread)) {
        const rootEl = confirmDialogRef.current;
        if (rootEl) {
          const focusables = rootEl.querySelectorAll<HTMLElement>(
            'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
          );
          if (focusables.length > 0) {
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            if (e.shiftKey && document.activeElement === first) {
              e.preventDefault();
              last.focus();
            } else if (!e.shiftKey && document.activeElement === last) {
              e.preventDefault();
              first.focus();
            }
          }
        }
        return;
      }
      if (e.key === "Escape") {
        if (confirmDeleteThread) {
          e.preventDefault();
          e.stopPropagation();
          closeConfirmDialog();
          return;
        }
        if (actionSheetThread) {
          e.preventDefault();
          e.stopPropagation();
          setActionSheetThread(null);
          lastActiveElementRef.current?.focus();
          return;
        }
        if (isOpen) {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, confirmDeleteThread, actionSheetThread]);

  // Focus the search field as soon as the search affordance is opened
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  // Measure the virtualized scroll viewport whenever the drawer opens or resizes
  useEffect(() => {
    if (!isOpen) return;
    const el = scrollerRef.current;
    if (!el) return;

    const measure = () => {
      if (el.clientHeight > 0) {
        setViewportHeight(el.clientHeight);
      }
    };
    measure();

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => measure());
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, [isOpen, searchOpen, moreOpen]);

  // Reset scroll offset to top when switching filter or search query
  useEffect(() => {
    setScrollTop(0);
    if (scrollerRef.current) {
      scrollerRef.current.scrollTop = 0;
    }
  }, [statusFilter, searchQuery]);

  const handleRecentsScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  const handleTouchStart = (thread: Thread, e: React.TouchEvent) => {
    didLongPressRef.current = false;
    didSwipeRef.current = false;
    touchStartThreadIdRef.current = thread.id;
    const touch = e.touches?.[0];
    touchStartPosRef.current = touch ? { x: touch.clientX, y: touch.clientY } : { x: 0, y: 0 };
    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = setTimeout(() => {
      didLongPressRef.current = true;
      if (typeof navigator !== "undefined" && navigator.vibrate) {
        try {
          navigator.vibrate(40);
        } catch {}
      }
      lastActiveElementRef.current = document.activeElement as HTMLElement;
      setActionSheetThread(thread);
    }, 500);
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (!touchStartPosRef.current) return;
    const touch = e.touches?.[0];
    if (!touch) return;
    const rawDx = touch.clientX - touchStartPosRef.current.x;
    const deltaX = Math.abs(rawDx);
    const deltaY = Math.abs(touch.clientY - touchStartPosRef.current.y);
    if (deltaX > 10 || deltaY > 10) {
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
    }
    if (rawDx < -56 && deltaX > deltaY * 1.4 && touchStartThreadIdRef.current) {
      didSwipeRef.current = true;
      setSwipedThreadId(touchStartThreadIdRef.current);
    } else if (
      rawDx > 40 &&
      deltaX > deltaY * 1.4 &&
      swipedThreadId === touchStartThreadIdRef.current
    ) {
      didSwipeRef.current = true;
      setSwipedThreadId(null);
    }
  };

  const handleTouchEnd = (e?: React.TouchEvent) => {
    if (e && (e.target as HTMLElement).closest("button")) return;
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    touchStartPosRef.current = null;
    touchStartThreadIdRef.current = null;
  };

  const togglePin = (threadId: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(threadId)
        ? prev.filter((id) => id !== threadId)
        : [...prev, threadId];
      savePinnedIds(next);
      return next;
    });
  };

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  const visibleThreads = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    const filtered = threads.filter(
      (thread) =>
        matchesFilter(thread, statusFilter, pinnedSet) &&
        (needle ? (thread.title || "").toLowerCase().includes(needle) : true)
    );
    const byRecency = [...filtered].sort((a, b) => {
      const at = Date.parse(a.updatedAt || a.createdAt || "");
      const bt = Date.parse(b.updatedAt || b.createdAt || "");
      if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return bt - at;
      return 0;
    });
    return [
      ...byRecency.filter((t) => pinnedSet.has(t.id)),
      ...byRecency.filter((t) => !pinnedSet.has(t.id)),
    ];
  }, [threads, searchQuery, statusFilter, pinnedSet]);

  const dayGroups = useMemo(() => {
    const groups: { key: string; label: string; threads: Thread[] }[] = [];
    for (const thread of visibleThreads) {
      const key = dayKeyOf(thread.updatedAt || thread.createdAt);
      const last = groups[groups.length - 1];
      if (last && last.key === key) last.threads.push(thread);
      else
        groups.push({
          key,
          label: dayLabelOf(thread.updatedAt || thread.createdAt),
          threads: [thread],
        });
    }
    return groups;
  }, [visibleThreads]);

  const virtualLayout = useMemo(() => {
    const items: VirtualItem<Thread>[] = [];
    for (const group of dayGroups) {
      items.push({
        kind: "header",
        key: `hdr-${group.key}`,
        label: group.label,
        height: DAY_HEADER_HEIGHT,
      });
      for (const thread of group.threads) {
        items.push({
          kind: "thread",
          key: thread.id,
          item: thread,
          height: THREAD_ROW_HEIGHT,
        });
      }
    }
    return buildVirtualLayout(items);
  }, [dayGroups]);

  const virtualWindow = useMemo(
    () => computeVirtualWindow(virtualLayout, scrollTop, viewportHeight, VIRTUAL_OVERSCAN),
    [virtualLayout, scrollTop, viewportHeight]
  );

  const visibleSlice = useMemo(
    () => virtualLayout.items.slice(virtualWindow.startIndex, virtualWindow.endIndex),
    [virtualLayout.items, virtualWindow.startIndex, virtualWindow.endIndex]
  );

  const renderedThreadCount = useMemo(
    () => visibleSlice.reduce((sum, entry) => sum + (entry.kind === "thread" ? 1 : 0), 0),
    [visibleSlice]
  );

  if (!isOpen) return null;

  const formatThreadTimestamp = (dateStr?: string) => {
    if (!dateStr) return "";
    try {
      const d = new Date(dateStr);
      const now = new Date();
      const diffMs = now.getTime() - d.getTime();
      const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
      if (diffHours < 1) return "Just now";
      if (diffHours < 24) return `${diffHours}h ago`;
      const days = Math.floor(diffHours / 24);
      if (days === 1) return "Yesterday";
      if (days < 7) return `${days}d ago`;
      return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    } catch {
      return "";
    }
  };

  const navRowClass = (isActive: boolean) =>
    `w-full h-[40px] min-h-[40px] flex items-center gap-3 px-3 rounded-full text-sm transition-colors text-left ${
      isActive
        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold"
        : "text-stone-700 dark:text-stone-200 font-medium hover:bg-zinc-100 dark:hover:bg-white/[0.06]"
    }`;

  return (
    <div className="fixed inset-0 z-50 flex animate-in fade-in duration-150">
      {/* Dimmed backdrop */}
      <div
        onClick={onClose}
        className="fixed inset-0 bg-black/80 transition-opacity"
        aria-hidden="true"
      />

      {/* Drawer Surface - clean full-width overlay on mobile (no chat sliver), OLED flat sheet */}
      <div
        data-testid="navigation-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Navigation Drawer"
        className="relative w-full sm:w-[400px] sm:max-w-[92vw] h-full bg-white dark:bg-black flex flex-col pt-0 pb-0 px-2.5 z-50 sm:border-r border-zinc-200 dark:border-white/[0.08] transition-transform animate-in slide-in-from-left duration-200"
      >
        {/* Header: title + search + close */}
        <div className="flex items-center gap-1 h-[40px] min-h-[40px] px-1.5 shrink-0">
          <span className="flex-1 text-base font-semibold tracking-tight text-zinc-900 dark:text-zinc-100">
            Agent
          </span>

          <button
            type="button"
            data-testid="drawer-search-toggle"
            onClick={() => setSearchOpen((v) => !v)}
            className="h-[40px] w-[40px] min-h-[40px] min-w-[40px] flex items-center justify-center rounded-full text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.08] transition-colors"
            title="Search sessions"
            aria-label="Search sessions"
            aria-pressed={searchOpen}
          >
            <Search className="h-5 w-5" />
          </button>

          <button
            type="button"
            onClick={onClose}
            className="h-[40px] w-[40px] min-h-[40px] min-w-[40px] flex items-center justify-center rounded-full text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.08] transition-colors"
            title="Close drawer"
            aria-label="Close drawer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {searchOpen && (
          <div className="px-1.5 pb-1.5 pt-1 shrink-0">
            <input
              ref={searchInputRef}
              type="search"
              data-testid="drawer-search-input"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search all sessions"
              aria-label="Search all sessions"
              className="w-full h-[40px] min-h-[40px] px-3 rounded-full bg-zinc-50 dark:bg-black text-zinc-900 dark:text-zinc-100 text-sm placeholder:text-zinc-600 dark:placeholder:text-zinc-400 border border-zinc-300 dark:border-white/[0.10] focus:outline-none focus:border-emerald-500/60"
            />
          </div>
        )}

        {/* Nav rows - flat 40px icon rows, no boxes */}
        <nav aria-label="Main Navigation" className="px-0.5 shrink-0">
          {/* Destination: Sessions */}
          <button
            type="button"
            onClick={() => {
              onNavigate("sessions");
              onClose();
            }}
            aria-current={activeView === "sessions" || activeView === "thread" ? "page" : undefined}
            className={navRowClass(activeView === "sessions" || activeView === "thread")}
          >
            <List className="h-5 w-5 shrink-0" />
            <span>Sessions</span>
          </button>

          {/* Destination: Board */}
          <button
            type="button"
            onClick={() => {
              onNavigate("board");
              onClose();
            }}
            aria-current={activeView === "board" ? "page" : undefined}
            title="Board"
            className={navRowClass(activeView === "board")}
          >
            <Columns3 className="h-5 w-5 shrink-0" />
            <span>Board</span>
          </button>

          {/* Destination: Builds */}
          <button
            type="button"
            onClick={() => {
              onNavigate("builds");
              onClose();
            }}
            aria-current={activeView === "builds" ? "page" : undefined}
            className={navRowClass(activeView === "builds")}
          >
            <Hammer className="h-5 w-5 shrink-0" />
            <span>Builds</span>
          </button>

          {/* Destination: Projects & Folders */}
          <button
            type="button"
            title="Projects & Folders"
            aria-label="Projects & Folders"
            onClick={() => {
              onNavigate("projects");
              onClose();
            }}
            aria-current={activeView === "projects" ? "page" : undefined}
            className={navRowClass(activeView === "projects")}
          >
            <FolderGit2 className="h-5 w-5 shrink-0" />
            <span>Projects</span>
          </button>

          {/* Destination: Files */}
          <button
            type="button"
            data-testid="explorer-drawer-entry"
            title="Files"
            onClick={() => {
              if (onOpenExplorer) onOpenExplorer();
              else onNavigate("projects");
              onClose();
            }}
            className={navRowClass(false)}
          >
            <FolderTree className="h-5 w-5 shrink-0" />
            <span>Files</span>
          </button>

          {/* Destination group: More (Skills, Morning report, Settings) */}
          <button
            type="button"
            data-testid="drawer-more-toggle"
            onClick={() => setMoreOpen((v) => !v)}
            aria-expanded={moreOpen}
            className={navRowClass(
              activeView === "skills" ||
                activeView === "morning-report" ||
                activeView === "settings" ||
                moreOpen
            )}
          >
            <Layers className="h-5 w-5 shrink-0" />
            <span>More</span>
            {!moreOpen && pendingSkillsCount > 0 && (
              <span className="ml-auto px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-bold text-[11px] tabular-nums">
                {`${pendingSkillsCount} pending`}
              </span>
            )}
          </button>

          <div className={moreOpen ? "block pl-6" : "hidden pl-6"}>
            <button
              type="button"
              onClick={() => {
                onNavigate("skills");
                onClose();
              }}
              aria-current={activeView === "skills" ? "page" : undefined}
              className={navRowClass(activeView === "skills")}
            >
              <Wrench className="h-4 w-4 shrink-0" />
              <span>Skills</span>
              {pendingSkillsCount > 0 && (
                <span className="ml-auto px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-bold text-[11px] tabular-nums">
                  {`${pendingSkillsCount} pending`}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                onNavigate("morning-report");
                onClose();
              }}
              aria-current={activeView === "morning-report" ? "page" : undefined}
              className={navRowClass(activeView === "morning-report")}
            >
              <FileText className="h-4 w-4 shrink-0" />
              <span>Morning report</span>
            </button>
            <button
              type="button"
              data-testid="drawer-more-settings-item"
              onClick={() => {
                onNavigate("settings");
                onClose();
              }}
              aria-current={activeView === "settings" ? "page" : undefined}
              className={navRowClass(activeView === "settings")}
            >
              <Settings className="h-4 w-4 shrink-0" />
              <span>Settings</span>
            </button>
          </div>
        </nav>

        {/* Recents section - claims 60%+ of drawer height */}
        <section
          data-testid="drawer-recents-section"
          aria-label="Recent sessions"
          className="flex-1 min-h-0 flex flex-col mt-0 border-t border-zinc-200 dark:border-white/[0.08]"
        >
          {/* Recents header: label + All / Running / Pinned filters */}
          <div className="h-[36px] min-h-[36px] px-1.5 flex items-center gap-1.5 shrink-0">
            <span className="text-[11px] font-semibold text-zinc-900 dark:text-zinc-100 uppercase tracking-[0.1em] mr-auto">
              Recents
            </span>
            {STATUS_FILTERS.map((filter) => (
              <button
                key={filter.id}
                type="button"
                data-testid={`drawer-filter-${filter.id}`}
                onClick={() => setStatusFilter(filter.id)}
                aria-pressed={statusFilter === filter.id}
                className={`h-7 px-2.5 rounded-full text-[11px] transition-colors whitespace-nowrap ${
                  statusFilter === filter.id
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold"
                    : "text-stone-700 dark:text-stone-200 hover:bg-zinc-100 dark:hover:bg-white/[0.06]"
                }`}
              >
                {filter.label}
              </button>
            ))}
          </div>

          {/* Virtualized sessions list - dense 48px flat rows */}
          <div
            ref={scrollerRef}
            data-testid="drawer-recents-scroller"
            data-virtualized="true"
            data-total-count={visibleThreads.length}
            data-rendered-count={renderedThreadCount}
            onScroll={handleRecentsScroll}
            className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-0.5 pb-1"
          >
            {isLoadingThreads && threads.length === 0 ? (
              <div className="space-y-1 px-2 py-1" aria-label="Loading sessions">
                {[0, 1, 2].map((i) => (
                  <div
                    key={i}
                    className="h-10 rounded-full bg-zinc-200/60 dark:bg-white/[0.06] animate-pulse"
                  />
                ))}
              </div>
            ) : visibleThreads.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-zinc-600 dark:text-zinc-400">
                {statusFilter === "pinned" ? "No pinned sessions" : "No recent sessions"}
              </div>
            ) : (
              <div
                style={{
                  height: `${virtualLayout.totalHeight}px`,
                  position: "relative",
                  width: "100%",
                }}
              >
                <div
                  style={{
                    transform: `translateY(${virtualWindow.offsetY}px)`,
                    width: "100%",
                  }}
                >
                  {visibleSlice.map((entry) => {
                    if (entry.kind === "header") {
                      return (
                        <div
                          key={entry.key}
                          style={{ height: `${DAY_HEADER_HEIGHT}px` }}
                          className="px-2.5 flex items-center text-[10px] font-semibold uppercase tracking-[0.08em] text-zinc-600 dark:text-stone-400"
                        >
                          {entry.label}
                        </div>
                      );
                    }

                    const thread = entry.item;
                    const isSelected = thread.id === selectedThreadId;
                    const isPinned = pinnedSet.has(thread.id);
                    const isLive = isLiveThread(thread);
                    const timeLabel = formatThreadTimestamp(thread.updatedAt || thread.createdAt);
                    const matchSnippet = (thread as Thread & { matchSnippet?: string })
                      .matchSnippet;

                    return (
                      <div
                        key={thread.id}
                        data-testid={`thread-row-${thread.id}`}
                        aria-label={`Session: ${thread.title || "Untitled session"}`}
                        style={{ height: `${THREAD_ROW_HEIGHT}px` }}
                        onTouchStart={(e) => handleTouchStart(thread, e)}
                        onTouchMove={handleTouchMove}
                        onTouchEnd={handleTouchEnd}
                        onTouchCancel={handleTouchEnd}
                        className="group relative h-[48px] min-h-[48px] overflow-hidden text-xs transition-colors"
                      >
                        {onDeleteThread && swipedThreadId === thread.id && (
                          <button
                            type="button"
                            data-testid={`swipe-delete-btn-${thread.id}`}
                            onClick={() => {
                              setSwipedThreadId(null);
                              setConfirmDeleteThread(thread);
                            }}
                            className="absolute inset-y-0 right-0 z-10 min-w-[76px] px-3 flex items-center justify-center gap-1 bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold transition-colors"
                          >
                            <Trash2 className="h-4 w-4" />
                            <span>Delete</span>
                          </button>
                        )}
                        <div
                          className={`flex items-center gap-2 h-[48px] min-h-[48px] px-2 rounded-full transition-transform duration-150 ${
                            onDeleteThread && swipedThreadId === thread.id
                              ? "-translate-x-[76px]"
                              : ""
                          } ${
                            isSelected
                              ? "bg-emerald-500/10"
                              : "hover:bg-zinc-100 dark:hover:bg-white/[0.05]"
                          }`}
                        >
                          <span
                            data-testid={`drawer-thread-status-dot-${thread.id}`}
                            className={`relative h-2 w-2 rounded-full shrink-0 ${statusDotClass(thread)}`}
                            title={statusDotLabel(thread)}
                            aria-label={statusDotLabel(thread)}
                          >
                            {isLive && (
                              <span
                                data-testid="drawer-thread-live-dot"
                                aria-hidden="true"
                                className="absolute inset-0 rounded-full bg-amber-500 animate-ping opacity-75"
                              />
                            )}
                          </span>
                          <button
                            type="button"
                            tabIndex={0}
                            onClick={() => {
                              if (didLongPressRef.current) {
                                didLongPressRef.current = false;
                                return;
                              }
                              if (didSwipeRef.current) {
                                didSwipeRef.current = false;
                                return;
                              }
                              if (swipedThreadId === thread.id) {
                                setSwipedThreadId(null);
                                return;
                              }
                              if (onSelectThread) onSelectThread(thread.id);
                              onClose();
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Delete" || e.key === "Backspace") {
                                e.preventDefault();
                                e.stopPropagation();
                                lastActiveElementRef.current = e.currentTarget;
                                setConfirmDeleteThread(thread);
                              }
                            }}
                            className="flex-1 min-w-0 h-full text-left flex items-center gap-2 focus:outline-none"
                            title={thread.title}
                          >
                            <div className="flex-1 min-w-0 flex flex-col justify-center">
                              <span
                                className={`text-[13px] leading-[17px] break-words ${
                                  matchSnippet ? "line-clamp-1" : "line-clamp-2"
                                } ${
                                  isSelected
                                    ? "text-emerald-900 dark:text-emerald-300 font-semibold"
                                    : "text-zinc-900 dark:text-zinc-100"
                                }`}
                              >
                                {deriveThreadDisplayTitle(thread.title)}
                              </span>
                              {matchSnippet && (
                                <span
                                  data-testid={`thread-match-snippet-${thread.id}`}
                                  className="text-[11px] leading-[14px] line-clamp-1 text-zinc-600 dark:text-zinc-400"
                                >
                                  {matchSnippet}
                                </span>
                              )}
                            </div>
                            {timeLabel && (
                              <span className="shrink-0 text-[10px] text-zinc-600 dark:text-zinc-400 font-mono tabular-nums">
                                {timeLabel}
                              </span>
                            )}
                          </button>
                          <button
                            type="button"
                            data-testid={`thread-pin-toggle-${thread.id}`}
                            aria-pressed={isPinned}
                            aria-label={`${isPinned ? "Unpin" : "Pin"} ${thread.title || "session"}`}
                            title={isPinned ? "Unpin session" : "Pin session"}
                            onClick={(e) => {
                              e.stopPropagation();
                              togglePin(thread.id);
                            }}
                            className={`h-9 w-9 min-h-[36px] min-w-[36px] shrink-0 flex items-center justify-center rounded-full border transition-colors ${
                              isPinned
                                ? "border-emerald-600 text-emerald-700 dark:text-emerald-400"
                                : "border-zinc-300 dark:border-white/[0.12] text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                            }`}
                          >
                            <svg
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2"
                              className="h-4 w-4"
                            >
                              <path d="M12 17v5" />
                              <path d="M9 3h6l-1 6 3 3v3H7v-3l3-3-1-6Z" />
                            </svg>
                          </button>
                          <button
                            type="button"
                            data-testid="thread-overflow-btn"
                            aria-label={`Session options for ${thread.title || "session"}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              lastActiveElementRef.current = e.currentTarget;
                              setActionSheetThread(thread);
                            }}
                            className="h-9 w-9 min-h-[36px] min-w-[36px] shrink-0 flex items-center justify-center rounded-full text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.08] transition-colors"
                            title="Session actions"
                          >
                            <MoreHorizontal className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Bottom: settings gear circle, eye-off temporary chat icon, emerald +New pill FAB */}
        <div className="relative py-[4px] border-t border-zinc-200 dark:border-white/[0.08] px-1 shrink-0">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  onNavigate("settings");
                  onClose();
                }}
                className="h-[40px] w-[40px] min-h-[40px] min-w-[40px] flex items-center justify-center rounded-full border border-zinc-300 dark:border-white/[0.12] text-zinc-900 dark:text-zinc-100 hover:text-emerald-700 dark:hover:text-emerald-300 hover:border-emerald-500/50 transition-colors"
                title="Settings"
                aria-label="Settings"
              >
                <Settings className="h-5 w-5" />
                <span className="sr-only">Settings</span>
              </button>

              {onNewTempSession && (
                <button
                  type="button"
                  data-testid="new-temp-thread-btn"
                  onClick={() => {
                    onNewTempSession();
                    onClose();
                  }}
                  className="h-[40px] w-[40px] min-h-[40px] min-w-[40px] flex items-center justify-center rounded-full border border-zinc-300 dark:border-white/[0.12] text-zinc-900 dark:text-zinc-100 hover:text-emerald-700 dark:hover:text-emerald-300 hover:border-emerald-500/50 transition-colors"
                  title="Start a temporary chat that is never saved"
                  aria-label="New temporary chat"
                >
                  <EyeOff className="h-5 w-5" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                onNewSession();
                onClose();
              }}
              className="h-[40px] min-h-[40px] px-5 flex items-center gap-2 rounded-full bg-emerald-500 hover:bg-emerald-400 active:scale-[0.98] text-black font-semibold text-sm shadow-sm transition-all"
              title="New session"
              aria-label="New session"
              data-testid="drawer-new-session-btn"
            >
              <Plus className="h-4 w-4 stroke-[2.5]" />
              <span>New</span>
            </button>
          </div>
        </div>
      </div>

      {/* Material 3 Bottom Sheet for Actions */}
      {actionSheetThread && (
        <div
          data-testid="thread-action-sheet"
          className="fixed inset-0 z-[60] bg-black/70 flex items-end sm:items-center justify-center p-0 sm:p-4 animate-in fade-in duration-150"
          onClick={() => {
            setActionSheetThread(null);
            lastActiveElementRef.current?.focus();
          }}
        >
          <div
            ref={confirmDialogRef}
            className="w-full sm:max-w-md bg-white dark:bg-black border-t sm:border border-zinc-200 dark:border-white/[0.10] rounded-t-3xl sm:rounded-3xl shadow-2xl p-4 sm:p-6 space-y-4 animate-in slide-in-from-bottom duration-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100 break-words leading-snug pr-2">
                {actionSheetThread.title}
              </h3>
              <button
                type="button"
                data-testid="action-sheet-close-btn"
                onClick={() => setActionSheetThread(null)}
                className="min-h-[36px] min-w-[36px] flex items-center justify-center p-1 rounded-full text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-white/[0.08]"
                title="Close"
                aria-label="Close session actions"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                data-testid="action-sheet-open-btn"
                onClick={() => {
                  if (onSelectThread) onSelectThread(actionSheetThread.id);
                  setActionSheetThread(null);
                  onClose();
                }}
                className="w-full min-h-[44px] flex items-center gap-2.5 px-4 py-3 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-semibold text-sm hover:bg-emerald-500/25 transition-colors"
              >
                <List className="h-4 w-4" />
                <span>Open session</span>
              </button>

              <button
                type="button"
                data-testid="action-sheet-pin-btn"
                onClick={() => {
                  togglePin(actionSheetThread.id);
                  setActionSheetThread(null);
                }}
                className="w-full min-h-[44px] flex items-center gap-2.5 px-4 py-3 rounded-full border border-zinc-200 dark:border-white/[0.10] text-zinc-900 dark:text-zinc-100 font-semibold text-sm hover:bg-zinc-100 dark:hover:bg-white/[0.06] transition-colors"
              >
                <span>{pinnedSet.has(actionSheetThread.id) ? "Unpin session" : "Pin session"}</span>
              </button>

              {onDeleteThread && (
                <button
                  type="button"
                  data-testid="action-sheet-delete-btn"
                  onClick={() => {
                    setConfirmDeleteThread(actionSheetThread);
                    setActionSheetThread(null);
                  }}
                  className="w-full min-h-[44px] flex items-center gap-2.5 px-4 py-3 rounded-full bg-rose-500/10 text-rose-700 dark:text-rose-500 font-semibold text-sm hover:bg-rose-500/20 transition-colors"
                >
                  <Trash2 className="h-4 w-4" />
                  <span>Delete session</span>
                </button>
              )}

              <button
                type="button"
                data-testid="action-sheet-cancel-btn"
                onClick={() => setActionSheetThread(null)}
                className="w-full min-h-[44px] px-4 py-2.5 rounded-full border border-zinc-200 dark:border-white/[0.10] text-zinc-900 dark:text-zinc-100 font-medium text-xs hover:bg-zinc-100 dark:hover:bg-white/[0.06] transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDeleteThread && (
        <div
          data-testid="thread-delete-dialog"
          role="alertdialog"
          aria-modal="true"
          className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4 animate-in fade-in duration-150"
          onClick={() => closeConfirmDialog()}
        >
          <div
            ref={confirmDialogRef}
            className="w-full max-w-md bg-white dark:bg-black border border-zinc-200 dark:border-white/[0.10] rounded-3xl shadow-2xl p-6 space-y-4 animate-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-full bg-rose-500/10 text-rose-600 dark:text-rose-500 shrink-0">
                <Trash2 className="h-5 w-5" />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="text-base font-bold text-zinc-900 dark:text-zinc-100 line-clamp-2">
                  {deriveThreadDisplayTitle(confirmDeleteThread.title)}
                </h3>
                <p className="mt-1.5 text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                  This action is permanent and cannot be undone.{" "}
                  {confirmDeleteThread.taskId &&
                  (confirmDeleteThread.id === `thread-${confirmDeleteThread.taskId}` ||
                    confirmDeleteThread.id.startsWith("thread-task-"))
                    ? "All messages and the task checkpoint for this session will be removed, along with its transcript, traces, attachments, and browser-ops entries."
                    : confirmDeleteThread.taskId
                      ? "All messages for this session will be removed, along with its transcript, traces, attachments, and browser-ops entries. The task checkpoint is retained and the task will be marked cancelled."
                      : "All messages for this session will be removed, along with its transcript, traces, attachments, and browser-ops entries."}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                ref={cancelBtnRef}
                autoFocus
                data-testid="cancel-delete-btn"
                onClick={() => closeConfirmDialog()}
                className="min-h-[44px] px-4 py-2 rounded-full text-xs font-semibold text-zinc-900 dark:text-zinc-100 bg-zinc-100 dark:bg-white/[0.06] hover:bg-zinc-200 dark:hover:bg-white/[0.12] transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                ref={confirmBtnRef}
                data-testid="confirm-delete-btn"
                onClick={() => {
                  if (onDeleteThread) {
                    onDeleteThread(confirmDeleteThread.id);
                  }
                  closeConfirmDialog();
                }}
                className="min-h-[44px] px-4 py-2 rounded-full text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 shadow-sm transition-colors"
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
