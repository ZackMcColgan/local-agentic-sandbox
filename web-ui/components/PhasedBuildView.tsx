"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Camera,
  Check,
  ChevronRight,
  ClipboardList,
  Copy,
  FileCode2,
  FlaskConical,
  GitPullRequest,
  Hammer,
  Loader2,
  Pause,
  Search,
  Square,
  Terminal,
  X,
} from "lucide-react";
import {
  normalizeBuildTraces,
  type BuildArtifactChip,
  type BuildPhaseGroup,
  type CoalescedReadGroup,
  type NormalizedTraceEntry,
  type VisualGateScreenshot,
} from "../lib/traceNormalizer";
import {
  hasRenderableDiffCard,
  hasWriteDiffStats,
  type TimelineTraceInput,
  type TimelineWriteDiff,
} from "../lib/activityTimeline";
import type { TimelineMilestoneItem } from "../lib/taskTimelineProjection";
import type { StintTestsSummary } from "../lib/stintDerivation";
import { copyText } from "../lib/clipboard";
import { formatElapsedDuration } from "../lib/chatUtils";

export interface PhasedBuildViewProps {
  traces: TimelineTraceInput[];
  milestones?: TimelineMilestoneItem[];
  planProse?: string;
  prUrl?: string;
  testSummary?: StintTestsSummary;
  isStreaming?: boolean;
  maxPhases?: number;
  onPauseRun?: () => void;
  onStopRun?: () => void;
  isStopping?: boolean;
  onOpenCanvasDiff?: (diff: TimelineWriteDiff, allTurnDiffs: TimelineWriteDiff[]) => void;
}

function formatDurationCompact(durationMs?: number): string | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs <= 0) {
    return null;
  }
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  if (durationMs >= 60_000) return formatElapsedDuration(Math.round(durationMs / 1000));
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function ArtifactChipIcon({ kind }: { kind: BuildArtifactChip["kind"] }) {
  switch (kind) {
    case "plan":
      return <ClipboardList className="h-3 w-3 shrink-0" aria-hidden="true" />;
    case "files":
      return <FileCode2 className="h-3 w-3 shrink-0" aria-hidden="true" />;
    case "tests":
      return <FlaskConical className="h-3 w-3 shrink-0" aria-hidden="true" />;
    case "shots":
      return <Camera className="h-3 w-3 shrink-0" aria-hidden="true" />;
    case "pr":
      return <GitPullRequest className="h-3 w-3 shrink-0" aria-hidden="true" />;
  }
}

function PhaseIcon({
  phase,
  status,
}: {
  phase: BuildPhaseGroup["phase"];
  status: BuildPhaseGroup["status"];
}) {
  if (status === "active") {
    return (
      <Loader2
        aria-hidden="true"
        className="h-3.5 w-3.5 animate-spin text-emerald-600 dark:text-emerald-400 shrink-0 motion-reduce:animate-none"
      />
    );
  }
  if (status === "error") {
    return (
      <AlertCircle
        aria-hidden="true"
        className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0"
      />
    );
  }
  switch (phase) {
    case "explore":
      return (
        <Search
          aria-hidden="true"
          className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 shrink-0"
        />
      );
    case "edit":
      return (
        <Hammer
          aria-hidden="true"
          className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 shrink-0"
        />
      );
    case "verify":
      return (
        <Check
          aria-hidden="true"
          className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 shrink-0"
        />
      );
  }
}

function ScreenshotLightbox({
  shot,
  onClose,
}: {
  shot: VisualGateScreenshot | null;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!shot || !el) return;
    if (typeof el.showModal === "function" && !el.open) {
      el.showModal();
    }
    const onCancel = (e: Event) => {
      e.preventDefault();
      onClose();
    };
    el.addEventListener("cancel", onCancel);
    return () => {
      el.removeEventListener("cancel", onCancel);
      if (typeof el.close === "function" && el.open) {
        el.close();
      }
    };
  }, [shot, onClose]);

  if (!shot) return null;

  return (
    <dialog
      ref={dialogRef}
      data-testid="visual-gate-lightbox"
      aria-label={`Screenshot preview: ${shot.label}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 m-auto max-w-4xl w-[94vw] rounded-2xl border border-stone-300 dark:border-zinc-700 bg-white dark:bg-[#0e0e12] p-0 text-stone-900 dark:text-stone-100 shadow-2xl backdrop:bg-black/75"
    >
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-stone-200 dark:border-zinc-800">
        <div className="flex items-center gap-2 min-w-0">
          <Camera
            className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0"
            aria-hidden="true"
          />
          <span className="text-sm font-semibold truncate">{shot.label}</span>
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold ${
              shot.status === "fail"
                ? "bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-400 border border-rose-200 dark:border-rose-800"
                : "bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800"
            }`}
          >
            {shot.status === "fail" ? "FAIL" : shot.status === "pass" ? "PASS" : "SHOT"}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close screenshot preview"
          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-xl text-stone-600 dark:text-zinc-400 hover:bg-stone-100 dark:hover:bg-zinc-800 cursor-pointer"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="p-3 bg-stone-50 dark:bg-black flex items-center justify-center max-h-[78vh] overflow-auto">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={shot.src}
          alt={shot.label}
          className="max-w-full max-h-[72vh] w-auto h-auto rounded-lg border border-stone-200 dark:border-zinc-800 object-contain"
        />
      </div>
    </dialog>
  );
}

function CmdOutDrawer({
  entry,
  onOpenCanvasDiff,
  allTurnDiffs,
}: {
  entry: NormalizedTraceEntry;
  onOpenCanvasDiff?: (diff: TimelineWriteDiff, allTurnDiffs: TimelineWriteDiff[]) => void;
  allTurnDiffs: TimelineWriteDiff[];
}) {
  const [showRaw, setShowRaw] = useState(false);
  const [copiedField, setCopiedField] = useState<"cmd" | "out" | null>(null);

  const displayedCmd = showRaw
    ? (entry.rawCommand ?? entry.rawPayload)
    : (entry.command ?? entry.rawPayload);
  const displayedOut = showRaw ? entry.rawPayload : (entry.output ?? entry.errorSummary ?? "");
  const isError = entry.status === "error";

  const handleCopy = async (field: "cmd" | "out", text: string) => {
    const ok = await copyText(text);
    if (ok) {
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 1800);
    }
  };

  return (
    <div
      data-testid="cmd-out-drawer"
      className={`border-t px-3 py-2.5 space-y-2.5 ${
        isError
          ? "border-rose-200 dark:border-rose-900/60 bg-rose-50/40 dark:bg-rose-950/15"
          : "border-stone-200 dark:border-zinc-800 bg-stone-50/80 dark:bg-black/70"
      }`}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-[10px] font-mono uppercase tracking-wider text-zinc-600 dark:text-zinc-400">
          {showRaw ? "Raw trace" : "Cleaned CMD / OUT"}
        </span>
        <div className="flex items-center gap-2">
          {entry.writeDiff && hasRenderableDiffCard(entry.writeDiff) && onOpenCanvasDiff && (
            <button
              type="button"
              data-testid="open-in-canvas-btn"
              onClick={() => onOpenCanvasDiff(entry.writeDiff!, allTurnDiffs)}
              className="min-h-[32px] px-2 py-1 rounded-md border border-emerald-300 dark:border-emerald-700 text-[11px] font-mono font-semibold text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 cursor-pointer"
            >
              Open diff
            </button>
          )}
          <button
            type="button"
            data-testid="cmd-out-raw-toggle"
            aria-pressed={showRaw}
            onClick={() => setShowRaw((v) => !v)}
            className={`min-h-[32px] px-2.5 py-1 rounded-md border text-[11px] font-mono font-semibold transition-colors cursor-pointer ${
              showRaw
                ? "border-emerald-500 bg-emerald-50 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300"
                : "border-stone-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-stone-700 dark:text-zinc-300 hover:border-stone-400 dark:hover:border-zinc-500"
            }`}
          >
            RAW
          </button>
        </div>
      </div>

      {/* CMD */}
      <div className="space-y-1">
        <div className="flex items-center justify-between text-[10px] font-mono uppercase tracking-wider text-zinc-600 dark:text-zinc-400">
          <span>CMD</span>
          <button
            type="button"
            onClick={() => handleCopy("cmd", displayedCmd)}
            className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-zinc-100 cursor-pointer"
          >
            {copiedField === "cmd" ? (
              <>
                <Check
                  className="h-3 w-3 text-emerald-600 dark:text-emerald-400"
                  aria-hidden="true"
                />
                <span className="text-emerald-700 dark:text-emerald-400">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" aria-hidden="true" />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
        <pre
          data-testid="cmd-out-cmd"
          className="max-h-48 overflow-y-auto overflow-x-auto overscroll-contain rounded-lg border border-stone-200 dark:border-zinc-800 bg-white dark:bg-black px-2.5 py-2 font-mono text-[11px] text-zinc-800 dark:text-zinc-200 whitespace-pre-wrap break-words"
        >
          {displayedCmd}
        </pre>
      </div>

      {/* OUT */}
      {displayedOut && (
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[10px] font-mono uppercase tracking-wider text-zinc-600 dark:text-zinc-400">
            <span>OUT</span>
            <button
              type="button"
              onClick={() => handleCopy("out", displayedOut)}
              className="inline-flex items-center gap-1 hover:text-zinc-900 dark:hover:text-zinc-100 cursor-pointer"
            >
              {copiedField === "out" ? (
                <>
                  <Check
                    className="h-3 w-3 text-emerald-600 dark:text-emerald-400"
                    aria-hidden="true"
                  />
                  <span className="text-emerald-700 dark:text-emerald-400">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" aria-hidden="true" />
                  <span>Copy</span>
                </>
              )}
            </button>
          </div>
          <pre
            data-testid="cmd-out-output"
            className={`max-h-64 overflow-y-auto overflow-x-auto overscroll-contain rounded-lg border px-2.5 py-2 font-mono text-[11px] whitespace-pre-wrap break-words ${
              isError && !showRaw
                ? "border-rose-300 bg-rose-50 text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-300"
                : "border-stone-200 bg-white text-zinc-800 dark:border-zinc-800 dark:bg-black dark:text-zinc-200"
            }`}
          >
            {displayedOut}
          </pre>
        </div>
      )}
    </div>
  );
}

function PhaseEntryRow({
  entry,
  onSelectShot,
  onOpenCanvasDiff,
  allTurnDiffs,
}: {
  entry: NormalizedTraceEntry;
  onSelectShot: (shot: VisualGateScreenshot) => void;
  onOpenCanvasDiff?: (diff: TimelineWriteDiff, allTurnDiffs: TimelineWriteDiff[]) => void;
  allTurnDiffs: TimelineWriteDiff[];
}) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const durationLabel = formatDurationCompact(entry.durationMs);
  const isError = entry.status === "error";
  const isRunning = entry.status === "running";

  return (
    <div
      data-testid="phase-entry-row"
      data-entry-phase={entry.phase}
      data-entry-status={entry.status}
      className={`rounded-xl border overflow-hidden ${
        isError
          ? "border-rose-300 bg-rose-50/70 dark:border-rose-900/70 dark:bg-rose-950/25"
          : isRunning
            ? "border-emerald-300/80 bg-emerald-50/40 dark:border-emerald-800/70 dark:bg-[#0e0e12]"
            : "border-stone-200 bg-white dark:border-zinc-800/90 dark:bg-[#0e0e12]"
      }`}
    >
      <button
        type="button"
        aria-label={`Tool: ${entry.tool}`}
        aria-expanded={drawerOpen}
        onClick={() => setDrawerOpen((v) => !v)}
        className="w-full min-h-[40px] px-3 py-1.5 flex items-center justify-between gap-2 text-left text-xs hover:bg-stone-50 dark:hover:bg-zinc-900/70 transition-colors cursor-pointer"
      >
        <span className="inline-flex items-center gap-2 min-w-0">
          <ChevronRight
            aria-hidden="true"
            className={`h-3 w-3 shrink-0 text-zinc-600 dark:text-zinc-400 transition-transform duration-150 motion-reduce:transition-none ${
              drawerOpen ? "rotate-90" : ""
            }`}
          />
          {isRunning ? (
            <Loader2
              aria-hidden="true"
              className="h-3.5 w-3.5 animate-spin text-emerald-600 dark:text-emerald-400 shrink-0 motion-reduce:animate-none"
            />
          ) : isError ? (
            <AlertCircle
              aria-hidden="true"
              className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0"
            />
          ) : entry.command ? (
            <Terminal
              aria-hidden="true"
              className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 shrink-0"
            />
          ) : entry.screenshot ? (
            <Camera
              aria-hidden="true"
              className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 shrink-0"
            />
          ) : (
            <Check
              aria-hidden="true"
              className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 shrink-0"
            />
          )}
          <span
            className={`truncate font-medium ${
              isError
                ? "text-rose-700 dark:text-rose-300"
                : isRunning
                  ? "text-emerald-800 dark:text-emerald-300"
                  : "text-zinc-900 dark:text-zinc-100"
            }`}
          >
            {entry.summary}
          </span>
        </span>

        <span className="inline-flex items-center gap-2 shrink-0 font-mono text-[11px]">
          {entry.writeDiff && hasWriteDiffStats(entry.writeDiff) && (
            <span className="inline-flex items-center gap-1">
              <span className="text-emerald-700 dark:text-emerald-400">
                +{entry.writeDiff.addedLines}
              </span>
              <span className="text-rose-700 dark:text-rose-400">
                −{entry.writeDiff.removedLines}
              </span>
            </span>
          )}
          {entry.testPassed !== undefined && (
            <span
              className={
                entry.testFailed && entry.testFailed > 0
                  ? "text-rose-700 dark:text-rose-400"
                  : "text-emerald-700 dark:text-emerald-400"
              }
            >
              {entry.testFailed && entry.testFailed > 0
                ? `${entry.testPassed}/${entry.testPassed + entry.testFailed}`
                : `${entry.testPassed} pass`}
            </span>
          )}
          {durationLabel && (
            <span className="text-zinc-600 dark:text-zinc-400">{durationLabel}</span>
          )}
        </span>
      </button>

      {isError && entry.errorSummary && !drawerOpen && (
        <div className="px-3 pb-2 pl-8 text-[11px] font-mono text-rose-700 dark:text-rose-300 truncate">
          {entry.errorSummary}
        </div>
      )}

      {entry.screenshot && (
        <div className="px-3 pb-2.5 pl-8">
          <button
            type="button"
            data-testid="visual-gate-thumb"
            onClick={() => onSelectShot(entry.screenshot!)}
            aria-label={`Inspect screenshot: ${entry.screenshot.label}`}
            className="group inline-flex items-center gap-2.5 rounded-xl border border-stone-200 dark:border-zinc-800 bg-stone-50 dark:bg-black p-1.5 pr-3 hover:border-emerald-500/60 transition-colors cursor-pointer text-left"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={entry.screenshot.src}
              alt={entry.screenshot.label}
              width={96}
              height={64}
              loading="lazy"
              className="w-24 h-16 rounded-lg object-cover border border-stone-200 dark:border-zinc-800 shrink-0"
            />
            <span className="flex flex-col gap-0.5 min-w-0">
              <span className="text-[11px] font-semibold text-zinc-900 dark:text-zinc-100 truncate max-w-[160px]">
                {entry.screenshot.label}
              </span>
              <span
                className={`text-[10px] font-mono font-semibold ${
                  entry.screenshot.status === "fail"
                    ? "text-rose-700 dark:text-rose-400"
                    : "text-emerald-700 dark:text-emerald-400"
                }`}
              >
                {entry.screenshot.status === "fail"
                  ? "Visual gate FAIL"
                  : entry.screenshot.status === "pass"
                    ? "Visual gate PASS"
                    : "Inspect shot"}
              </span>
            </span>
          </button>
        </div>
      )}

      {drawerOpen && (
        <CmdOutDrawer
          entry={entry}
          allTurnDiffs={allTurnDiffs}
          onOpenCanvasDiff={onOpenCanvasDiff}
        />
      )}
    </div>
  );
}

function PhaseReadGroupCard({
  group,
  onSelectShot,
  onOpenCanvasDiff,
  allTurnDiffs,
}: {
  group: CoalescedReadGroup;
  onSelectShot: (shot: VisualGateScreenshot) => void;
  onOpenCanvasDiff?: (diff: TimelineWriteDiff, allTurnDiffs: TimelineWriteDiff[]) => void;
  allTurnDiffs: TimelineWriteDiff[];
}) {
  const [expanded, setExpanded] = useState(false);
  const durationLabel = formatDurationCompact(group.totalDurationMs);

  return (
    <div
      data-testid="phase-read-group"
      className="rounded-xl border border-stone-200 dark:border-zinc-800 bg-white dark:bg-[#0e0e12] overflow-hidden"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="w-full min-h-[40px] px-3 py-1.5 flex items-center justify-between gap-2 text-left text-xs hover:bg-stone-50 dark:hover:bg-zinc-900/70 transition-colors cursor-pointer"
      >
        <span className="inline-flex items-center gap-2 min-w-0">
          <ChevronRight
            aria-hidden="true"
            className={`h-3 w-3 shrink-0 text-zinc-600 dark:text-zinc-400 transition-transform duration-150 motion-reduce:transition-none ${
              expanded ? "rotate-90" : ""
            }`}
          />
          <Search
            className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 shrink-0"
            aria-hidden="true"
          />
          <span className="font-semibold text-zinc-900 dark:text-zinc-100 shrink-0">
            {group.label}
          </span>
          <span className="text-[11px] font-mono text-zinc-600 dark:text-zinc-400 truncate">
            {group.subline}
          </span>
        </span>
        {durationLabel && (
          <span className="font-mono text-[11px] text-zinc-600 dark:text-zinc-400 shrink-0">
            {durationLabel}
          </span>
        )}
      </button>

      {expanded && (
        <div className="p-2 border-t border-stone-200 dark:border-zinc-800 bg-stone-50/60 dark:bg-black/50 space-y-1.5">
          {group.entries.map((entry) => (
            <PhaseEntryRow
              key={entry.id}
              entry={entry}
              onSelectShot={onSelectShot}
              onOpenCanvasDiff={onOpenCanvasDiff}
              allTurnDiffs={allTurnDiffs}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export const PhasedBuildView = React.memo(function PhasedBuildView({
  traces,
  milestones,
  planProse,
  prUrl,
  testSummary,
  isStreaming = false,
  maxPhases = 5,
  onPauseRun,
  onStopRun,
  isStopping = false,
  onOpenCanvasDiff,
}: PhasedBuildViewProps) {
  const model = useMemo(
    () =>
      normalizeBuildTraces({
        traces,
        milestones,
        planProse,
        prUrl,
        testSummary,
        isStreaming,
        maxPhases,
      }),
    [traces, milestones, planProse, prUrl, testSummary, isStreaming, maxPhases]
  );

  // Track user overrides per phase id; unset phases follow `isCollapsedByDefault`
  // so completed phases auto-collapse to 44px and the active phase stays expanded.
  const [userExpandedById, setUserExpandedById] = useState<Record<string, boolean>>({});
  const [activeShot, setActiveShot] = useState<VisualGateScreenshot | null>(null);
  const phaseRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const allTurnDiffs = useMemo(() => {
    const out: TimelineWriteDiff[] = [];
    for (const e of model.entries) {
      if (e.writeDiff && hasRenderableDiffCard(e.writeDiff)) {
        out.push(e.writeDiff);
      }
    }
    return out;
  }, [model.entries]);

  if (model.phases.length === 0) return null;

  const isPhaseExpanded = (phase: BuildPhaseGroup): boolean => {
    if (Object.prototype.hasOwnProperty.call(userExpandedById, phase.id)) {
      return userExpandedById[phase.id];
    }
    return !phase.isCollapsedByDefault;
  };

  const togglePhase = (phase: BuildPhaseGroup) => {
    setUserExpandedById((prev) => ({
      ...prev,
      [phase.id]: !isPhaseExpanded(phase),
    }));
  };

  const jumpToPhase = (phaseId?: string) => {
    if (!phaseId) return;
    setUserExpandedById((prev) => ({ ...prev, [phaseId]: true }));
    const scroll = () =>
      phaseRefs.current[phaseId]?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(scroll);
    } else {
      scroll();
    }
  };

  return (
    <div data-testid="phased-build-view" className="w-full space-y-2">
      {/* Artifact chips strip: Plan / Files / Tests / Shots / PR */}
      {model.artifacts.length > 0 && (
        <div data-testid="build-artifact-chips" className="flex flex-wrap items-center gap-1.5">
          {model.artifacts.map((chip) => {
            const toneClass =
              chip.tone === "success"
                ? "bg-emerald-50 border-emerald-300 text-emerald-800 dark:bg-emerald-950/40 dark:border-emerald-500/40 dark:text-emerald-300"
                : chip.tone === "error"
                  ? "bg-rose-50 border-rose-300 text-rose-800 dark:bg-rose-950/40 dark:border-rose-500/40 dark:text-rose-300"
                  : chip.tone === "warning"
                    ? "bg-amber-50 border-amber-300 text-amber-900 dark:bg-amber-950/40 dark:border-amber-500/40 dark:text-amber-300"
                    : "bg-stone-100 border-stone-300 text-stone-800 dark:bg-[#0e0e12] dark:border-zinc-700 dark:text-zinc-200";

            if (chip.href) {
              return (
                <a
                  key={chip.kind}
                  data-testid={`artifact-chip-${chip.kind}`}
                  href={chip.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-mono font-semibold hover:border-emerald-500 transition-colors ${toneClass}`}
                >
                  <ArtifactChipIcon kind={chip.kind} />
                  <span>{chip.label}</span>
                </a>
              );
            }

            if (chip.phaseId) {
              return (
                <button
                  key={chip.kind}
                  type="button"
                  data-testid={`artifact-chip-${chip.kind}`}
                  onClick={() => jumpToPhase(chip.phaseId)}
                  title={chip.detail}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-mono font-semibold hover:border-emerald-500 transition-colors cursor-pointer ${toneClass}`}
                >
                  <ArtifactChipIcon kind={chip.kind} />
                  <span>{chip.label}</span>
                </button>
              );
            }

            return (
              <span
                key={chip.kind}
                data-testid={`artifact-chip-${chip.kind}`}
                title={chip.detail}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[11px] font-mono font-semibold ${toneClass}`}
              >
                <ArtifactChipIcon kind={chip.kind} />
                <span>{chip.label}</span>
              </span>
            );
          })}
        </div>
      )}

      {/* Phase cards (auto-collapsed done at 44px, active expanded) */}
      <div className="space-y-2" data-testid="phase-card-list">
        {model.phases.map((phase) => {
          const expanded = isPhaseExpanded(phase);
          const durationLabel = formatDurationCompact(phase.durationMs);
          const isActive = phase.status === "active";
          const isError = phase.status === "error";

          return (
            <div
              key={phase.id}
              ref={(el) => {
                phaseRefs.current[phase.id] = el;
              }}
              data-testid="phase-card"
              data-phase={phase.phase}
              data-phase-status={phase.status}
              data-collapsed={expanded ? "false" : "true"}
              className={`rounded-xl border overflow-hidden ${
                isActive
                  ? "border-emerald-400/70 bg-emerald-50/30 dark:border-emerald-500/40 dark:bg-[#0e0e12]"
                  : isError
                    ? "border-rose-300 bg-rose-50/60 dark:border-rose-900/70 dark:bg-rose-950/20"
                    : "border-stone-200 bg-stone-50/90 dark:border-zinc-800 dark:bg-[#0e0e12]"
              }`}
            >
              {/* Single-line 44px header */}
              <button
                type="button"
                data-testid="phase-header"
                aria-expanded={expanded}
                onClick={() => togglePhase(phase)}
                className="w-full h-[44px] min-h-[44px] px-3 flex items-center justify-between gap-2 text-left hover:bg-stone-100/80 dark:hover:bg-zinc-900/70 transition-colors cursor-pointer"
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <ChevronRight
                    aria-hidden="true"
                    className={`h-3.5 w-3.5 shrink-0 text-zinc-600 dark:text-zinc-400 transition-transform duration-150 motion-reduce:transition-none ${
                      expanded ? "rotate-90" : ""
                    }`}
                  />
                  <PhaseIcon phase={phase.phase} status={phase.status} />
                  <span
                    className={`text-xs font-semibold shrink-0 ${
                      isActive
                        ? "text-emerald-800 dark:text-emerald-300"
                        : isError
                          ? "text-rose-800 dark:text-rose-300"
                          : "text-zinc-900 dark:text-zinc-100"
                    }`}
                  >
                    {phase.label}
                  </span>
                  <span className="text-[11px] font-mono text-zinc-600 dark:text-zinc-400 truncate">
                    {phase.summaryText}
                  </span>
                </span>

                <span className="inline-flex items-center gap-2 shrink-0 font-mono text-[11px]">
                  {isActive && (
                    <span
                      data-testid="phase-active-badge"
                      className="px-1.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-[10px] font-semibold text-emerald-800 dark:text-emerald-300"
                    >
                      Live
                    </span>
                  )}
                  {durationLabel && (
                    <span className="text-zinc-600 dark:text-zinc-400">{durationLabel}</span>
                  )}
                </span>
              </button>

              {expanded && (
                <div
                  data-testid="phase-body"
                  className="px-2.5 pb-2.5 pt-1.5 border-t border-stone-200/80 dark:border-zinc-800/80 space-y-1.5 bg-stone-50/40 dark:bg-black/40"
                >
                  {phase.steps.map((step) =>
                    step.kind === "read_group" ? (
                      <PhaseReadGroupCard
                        key={step.group.id}
                        group={step.group}
                        onSelectShot={setActiveShot}
                        onOpenCanvasDiff={onOpenCanvasDiff}
                        allTurnDiffs={allTurnDiffs}
                      />
                    ) : (
                      <PhaseEntryRow
                        key={step.entry.id}
                        entry={step.entry}
                        onSelectShot={setActiveShot}
                        onOpenCanvasDiff={onOpenCanvasDiff}
                        allTurnDiffs={allTurnDiffs}
                      />
                    )
                  )}

                  {/* Pause / Stop controls rendered ONCE inside the active phase */}
                  {isActive && (onPauseRun || onStopRun) && (
                    <div
                      data-testid="active-phase-controls"
                      className="flex items-center gap-2 pt-1.5 border-t border-emerald-200/70 dark:border-emerald-900/40"
                    >
                      {onPauseRun && (
                        <button
                          type="button"
                          onClick={onPauseRun}
                          disabled={isStopping}
                          className="min-h-[44px] flex-1 py-2 px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white hover:bg-zinc-50 dark:bg-black dark:hover:bg-zinc-900 text-zinc-800 dark:text-zinc-200 font-semibold text-xs flex items-center justify-center gap-2 transition-colors disabled:opacity-50 cursor-pointer"
                        >
                          <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Pause</span>
                        </button>
                      )}
                      {onStopRun && (
                        <button
                          type="button"
                          onClick={onStopRun}
                          disabled={isStopping}
                          className="min-h-[44px] flex-1 py-2 px-3 rounded-xl bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/50 dark:hover:bg-rose-900/70 text-rose-700 dark:text-rose-400 font-semibold text-xs flex items-center justify-center gap-2 transition-colors disabled:opacity-50 border border-rose-300 dark:border-rose-800 cursor-pointer"
                        >
                          <Square
                            className="h-3.5 w-3.5 stroke-[2.5] fill-none"
                            aria-hidden="true"
                          />
                          <span>{isStopping ? "Stopping run..." : "Stop run"}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <ScreenshotLightbox shot={activeShot} onClose={() => setActiveShot(null)} />
    </div>
  );
});
