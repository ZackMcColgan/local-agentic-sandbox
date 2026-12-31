"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import NextImage from "next/image";
import {
  AlertCircle,
  Sparkles,
  Copy,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FileText,
  FileCode,
  ExternalLink,
  Download,
  GitPullRequest,
  RefreshCw,
} from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { classifyHostRunnerDisconnect } from "@/lib/liveActivity";
import { ExecutionTraceItem } from "../ExecutionTrace";
import { CompletionVerificationBadge } from "../CompletionVerificationBadge";
import { SvgViewer, SvgFileLink } from "../SvgViewer";
import { TaskTimelineControls } from "../TaskTimelineControls";
import { CodeBlock } from "../ArtifactRenderers";
import {
  isSvgCode,
  isSvgFilePath,
  resolveSvgUrl,
  wrapRawSvgInMarkdown,
  extractSvgsFromMessage,
  hasCompleteInlineSvg,
  extractCodeDeliverablesFromMessage,
} from "../../lib/svgUtils";
import { isMarkupOnlyToolCall, TURN_TOOL_MARKUP_MARKER } from "../../lib/toolCallIntegrity";
import {
  getServedByNote,
  extractFileWriteDiffsFromTraces,
  formatMessageTimestamp,
  coalesceTurnDiffs,
} from "../../lib/chatUtils";
import { CanvasDiffCard, CanvasFileOpenButton } from "../ArtifactCanvas";
import { TaskManifest } from "../../lib/subagents/types";
import type { BuilderActivityHeartbeat } from "../../lib/subagents/builderActivity";
import { isTaskThreadPlaceholderContent } from "../../lib/taskTimelineProjection";
import { buildUnifiedTurnStreamModel } from "../../lib/unifiedStream";
import { formatFileSize } from "../../lib/chat/attachments";
import { CompactionPill } from "./compactionPill";
import { ThinkingPreviewBlock, ActivityTimeline } from "../ActivityTimeline";
import { StintCard } from "../StintCard";
import {
  extractTraceError,
  extractTraceOutput,
  extractWriteDiffFromTrace,
  traceToTimelineRow,
  type TimelineWriteDiff,
} from "../../lib/activityTimeline";
import { deriveStintMetrics, formatCompactTurnSummary } from "../../lib/stintDerivation";
import {
  extractLanguageFromClassName,
  extractNodeText,
  isExternalHttpUrl,
  sanitizeMarkdownUrl,
} from "../../lib/markdown";
import type { ChatMessage } from "../ChatStream";

// UI-014: long user briefs (>320 chars or >6 lines) collapse behind a
// "Show full brief" toggle so a pasted job brief never walls off the thread.
const BRIEF_COLLAPSE_MAX_CHARS = 320;
const BRIEF_COLLAPSE_MAX_LINES = 6;

export function UserMessageContent({ content }: { content: string }) {
  const [expanded, setExpanded] = useState(false);
  const collapsible =
    content.length > BRIEF_COLLAPSE_MAX_CHARS ||
    content.split("\n").length > BRIEF_COLLAPSE_MAX_LINES;
  const markdown = (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={sanitizeMarkdownUrl}
      components={{
        pre: ({ children }) => <>{children}</>,
        a: ({ href, children }) => {
          const safeHref = sanitizeMarkdownUrl(href ?? "");
          if (!safeHref) return <span>{children}</span>;
          const external = isExternalHttpUrl(safeHref);
          return (
            <a
              href={safeHref}
              {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
              className="text-emerald-800 dark:text-emerald-300 underline underline-offset-2 decoration-emerald-600/60 hover:decoration-emerald-400 break-words [overflow-wrap:anywhere]"
            >
              {children}
            </a>
          );
        },
        code: ({ className, children }) => {
          const lang = extractLanguageFromClassName(className);
          const rawText = extractNodeText(children);
          if (lang || rawText.includes("\n")) {
            return (
              <pre className="my-2 overflow-x-auto rounded-lg bg-emerald-100/70 dark:bg-black/60 p-2.5 text-xs font-mono text-emerald-950 dark:text-emerald-100">
                <code>{rawText.replace(/\n$/, "")}</code>
              </pre>
            );
          }
          return (
            <code className="px-1.5 py-0.5 rounded bg-emerald-100/80 dark:bg-emerald-900/40 text-emerald-950 dark:text-emerald-200 font-mono text-xs break-words [overflow-wrap:anywhere]">
              {children}
            </code>
          );
        },
        p: ({ children }) => (
          <p className="mb-1 last:mb-0 leading-relaxed whitespace-pre-line text-emerald-950 dark:text-emerald-100">
            {children}
          </p>
        ),
        ul: ({ children }) => (
          <ul className="list-disc pl-5 my-1.5 space-y-1 text-emerald-950 dark:text-emerald-100">
            {children}
          </ul>
        ),
        ol: ({ children, start }) => (
          <ol
            start={start}
            className="list-decimal pl-5 my-1.5 space-y-1 text-emerald-950 dark:text-emerald-100"
          >
            {children}
          </ol>
        ),
        blockquote: ({ children }) => (
          <blockquote className="border-l-2 border-emerald-500 pl-3 my-1.5 italic text-emerald-900 dark:text-emerald-200">
            {children}
          </blockquote>
        ),
      }}
    >
      {content}
    </ReactMarkdown>
  );
  if (!collapsible) return <>{markdown}</>;
  return (
    <div>
      <div className={expanded ? undefined : "relative max-h-[9rem] overflow-hidden"}>
        {markdown}
        {!expanded && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-emerald-50 dark:from-[#031a12] to-transparent" />
        )}
      </div>
      <div className="mt-2 -mb-1 border-t border-emerald-200/70 dark:border-[rgba(16,185,129,0.28)]">
        <button
          type="button"
          data-testid="brief-collapse-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="w-full flex items-center justify-center gap-1.5 py-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300 hover:underline cursor-pointer"
        >
          {expanded ? (
            <>
              <span>Show less</span>
              <ChevronUp className="h-3.5 w-3.5" />
            </>
          ) : (
            <>
              <span>Show full brief ({content.length.toLocaleString()} chars)</span>
              <ChevronDown className="h-3.5 w-3.5" />
            </>
          )}
        </button>
      </div>
    </div>
  );
}

export interface ChatMessageItemProps {
  message: ChatMessage;
  idx: number;
  copiedMessageId: string | null;
  lastLinkedTaskMsgIndex: number;
  lastAssistantIndex: number;
  activeTask?: TaskManifest | null;
  builderActivity?: BuilderActivityHeartbeat | null;
  liveTraces?: ExecutionTraceItem[];
  liveTurnTraces: ExecutionTraceItem[];
  isLoading: boolean;
  isStoppingTask: boolean;
  activeAssistantMsgId: string | null;
  completedTurnMsgId: string | null;
  streamStatus?: string | null;
  turnStartedAtMs?: number | null;
  lastActivityAtMs?: number;
  expandedTraces?: Record<string, boolean>;
  expandedProofs?: Record<string, boolean>;
  hasResolvedDetachedTurn: boolean;
  activeModel: string;
  onPreviewImage: (url: string | null) => void;
  onCopyToClipboard: (text: string, id: string) => void;
  onRetry: () => void;
  onToggleProof?: (proofKey: string) => void;
  onToggleTraces?: (messageId: string) => void;
  onStopTask?: () => Promise<void> | void;
  onRunControlAction: (action: "pause" | "resume" | "restart") => void;
  onDeployRun?: (taskId: string) => Promise<void> | void;
  onOpenCanvasDiff?: (diff: TimelineWriteDiff, allTurnDiffs: TimelineWriteDiff[]) => void;
}

export const ChatMessageItem = React.memo(function ChatMessageItem({
  message: m,
  idx,
  copiedMessageId,
  lastLinkedTaskMsgIndex,
  lastAssistantIndex,
  activeTask,
  builderActivity,
  liveTraces,
  liveTurnTraces,
  isLoading,
  isStoppingTask,
  activeAssistantMsgId,
  hasResolvedDetachedTurn,
  activeModel,
  onPreviewImage,
  onCopyToClipboard,
  onRetry,
  onStopTask,
  onRunControlAction,
  onDeployRun,
  onOpenCanvasDiff,
}: ChatMessageItemProps) {
  const isUser = m.role === "user";
  const isCopied = copiedMessageId === m.id;
  const isTaskHostMessage = idx === lastLinkedTaskMsgIndex && !!activeTask;
  const isSupersededTaskMessage = !!m.taskId && !isTaskHostMessage;
  const isStreamingThis = Boolean(
    m.status === "streaming" || (isLoading && m.id === activeAssistantMsgId)
  );

  const streamModel = useMemo(
    () =>
      buildUnifiedTurnStreamModel({
        message: m,
        attachedTask: isTaskHostMessage ? activeTask : null,
        builderActivity: isTaskHostMessage ? builderActivity : null,
        liveTraces: isTaskHostMessage ? liveTraces : undefined,
        liveTurnTraces,
        isStreamingThis,
        isLoading,
        activeAssistantMsgId,
      }),
    [
      m,
      isTaskHostMessage,
      activeTask,
      builderActivity,
      liveTraces,
      liveTurnTraces,
      isStreamingThis,
      isLoading,
      activeAssistantMsgId,
    ]
  );

  const isWelcome = m.id === "initial-welcome" || m.id === "welcome";

  // Hybrid A Minimal + C Cards: stats and traces collapse into one quiet line per turn,
  // auto-collapsing when streaming finishes. Active task runs keep their live checklist visible.
  const [isDetailsExpanded, setIsDetailsExpanded] = useState(false);
  const prevIsStreamingRef = useRef(streamModel.isStreaming);
  useEffect(() => {
    if (prevIsStreamingRef.current && !streamModel.isStreaming) {
      setIsDetailsExpanded(false);
    }
    prevIsStreamingRef.current = streamModel.isStreaming;
  }, [streamModel.isStreaming]);

  const stintMetrics = useMemo(
    () => (streamModel.stintInput ? deriveStintMetrics(streamModel.stintInput) : null),
    [streamModel.stintInput]
  );

  const hasThoughtContent = Boolean(
    (streamModel.thinkingSegments &&
      streamModel.thinkingSegments.some((s) => s && s.text && s.text.trim().length > 0)) ||
    (m.thought && m.thought.trim().length > 0)
  );

  const turnSummary = useMemo(
    () =>
      formatCompactTurnSummary({
        traces: streamModel.traces,
        metrics: stintMetrics,
        isStreaming: streamModel.isStreaming,
        hasThought: hasThoughtContent,
        thinkingDurationMs:
          streamModel.traces.length === 0 &&
          hasThoughtContent &&
          !streamModel.isStreaming &&
          streamModel.roundGenerationMs?.length
            ? streamModel.roundGenerationMs.reduce((sum, v) => sum + (v > 0 ? v : 0), 0)
            : undefined,
      }),
    [
      streamModel.traces,
      stintMetrics,
      streamModel.isStreaming,
      hasThoughtContent,
      streamModel.roundGenerationMs,
    ]
  );

  const failedTraceRows = useMemo(() => {
    if (!Array.isArray(streamModel.traces) || streamModel.traces.length === 0) return [];
    const rows = [];
    for (let i = 0; i < streamModel.traces.length; i += 1) {
      const t = streamModel.traces[i];
      if (!t || t.status === "running") continue;
      if (t.isError === true || t.status === "error" || extractTraceError(t.result, t.isError)) {
        rows.push(traceToTimelineRow(t, i));
      }
    }
    return rows;
  }, [streamModel.traces]);

  const isActiveTaskStream = Boolean(
    isTaskHostMessage &&
    activeTask &&
    (streamModel.isStreaming ||
      activeTask.status === "parked" ||
      activeTask.status === "paused" ||
      activeTask.status === "blocked")
  );
  const showCollapsedTurnSummary = Boolean(
    !isUser &&
    !isWelcome &&
    !isActiveTaskStream &&
    (turnSummary.label.length > 0 || streamModel.showStream || stintMetrics)
  );
  const showLiveSummaryHeader = Boolean(
    streamModel.isStreaming &&
    !isActiveTaskStream &&
    streamModel.traces.length > 0 &&
    turnSummary.label.length > 0
  );
  const suppressInlineStream = Boolean(showCollapsedTurnSummary && !isDetailsExpanded);

  const fileDiffCards = useMemo(() => {
    if (isUser || isSupersededTaskMessage) return [];
    type TurnDiffEntry = {
      path: string;
      diff: string;
      diffFull?: string;
      addedLines: number;
      removedLines: number;
    };
    const normalizeDiffPath = (p: string) => {
      const s = p.trim().replace(/\\/g, "/").replace(/^\.\//, "");
      return /^[A-Za-z]:\//.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
    };
    const traceDiffs: TurnDiffEntry[] = extractFileWriteDiffsFromTraces(m.traces).map((d) => ({
      path: d.path,
      diff: d.diffPreview,
      diffFull: d.diffFull,
      addedLines: d.addedLines,
      removedLines: d.removedLines,
    }));
    const serverDiffs: TurnDiffEntry[] = Array.isArray(m.diffs) ? coalesceTurnDiffs(m.diffs) : [];
    const mergedMap = new Map<string, TurnDiffEntry>();
    for (const d of traceDiffs) {
      mergedMap.set(normalizeDiffPath(d.path), d);
    }
    for (const d of serverDiffs) {
      const key = normalizeDiffPath(d.path);
      const existing = mergedMap.get(key);
      const isUnified = d.removedLines > 0 || /^@@\s+-\d+/m.test(d.diff);
      if (!existing || isUnified) {
        mergedMap.set(key, d);
      }
    }
    return Array.from(mergedMap.values()).map((d) => ({
      path: d.path,
      diff: d.diffFull ?? d.diff,
      addedLines: d.addedLines,
      removedLines: d.removedLines,
    }));
  }, [isUser, isSupersededTaskMessage, m.traces, m.diffs]);

  if (isSupersededTaskMessage) {
    return null;
  }

  return (
    <div className={`flex flex-col ${isUser ? "items-end" : "items-start"} space-y-1.5`}>
      {/* Attached Files rendering in user message */}
      {isUser && m.attachments && m.attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5 justify-end max-w-md">
          {m.attachments.map((att, aIdx) => (
            <div key={aIdx} className="relative group/att">
              {att.isImage && att.previewUrl ? (
                <div
                  onClick={() => onPreviewImage(att.previewUrl || null)}
                  className="cursor-pointer overflow-hidden rounded-2xl border border-slate-200 dark:border-zinc-700 shadow-xs"
                >
                  <NextImage
                    src={att.previewUrl}
                    alt={att.name}
                    width={80}
                    height={80}
                    unoptimized
                    className="h-20 w-20 object-cover hover:scale-105 transition-transform"
                  />
                </div>
              ) : (
                <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-zinc-850 border border-slate-200 dark:border-zinc-700 text-slate-800 dark:text-zinc-200 text-xs font-medium shadow-xs">
                  <FileText className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  <span className="max-w-[140px] truncate">{att.name}</span>
                  <span className="text-[10px] text-slate-600 dark:text-zinc-400">
                    ({formatFileSize(att.size)})
                  </span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* User Bubble: soft emerald glass */}
      {isUser ? (
        <div className="flex flex-col items-end max-w-[88%] sm:max-w-lg min-w-0">
          <div className="bg-emerald-50/90 border border-emerald-200 text-emerald-950 dark:bg-[rgba(16,185,129,0.14)] dark:border-[rgba(16,185,129,0.32)] dark:text-[#d1fae5] rounded-2xl px-4 py-3.5 shadow-xs text-sm font-normal leading-relaxed min-w-0">
            <div className="prose dark:prose-invert max-w-none break-words text-sm text-emerald-950 dark:text-emerald-100">
              <UserMessageContent content={m.content} />
            </div>
          </div>
          <div className="flex items-center gap-2 mt-1 mr-1 text-[11px] text-slate-600 dark:text-zinc-400">
            <button
              type="button"
              data-testid="copy-user-message-btn"
              onClick={() => onCopyToClipboard(m.content, m.id)}
              className="inline-flex items-center gap-1 hover:text-slate-800 dark:hover:text-zinc-200 transition-colors cursor-pointer"
              title={copiedMessageId === m.id ? "Copied" : "Copy prompt"}
              aria-label={copiedMessageId === m.id ? "Copied" : "Copy prompt"}
            >
              {copiedMessageId === m.id ? (
                <>
                  <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                  <span className="text-emerald-600 dark:text-emerald-400 font-medium">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  <span>Copy</span>
                </>
              )}
            </button>
            {m.timestamp && <span>{formatMessageTimestamp(m.timestamp)}</span>}
          </div>
        </div>
      ) : (
        /* Assistant Message View */
        <div className="w-full max-w-[840px] min-w-0 space-y-3">
          {((!isUser &&
            m.compactedThisTurn &&
            m.tokensBeforeCompaction !== undefined &&
            m.tokensAfterCompaction !== undefined) ||
            m.status === "incomplete" ||
            m.status === "error" ||
            m.status === "streaming") && (
            <div className="flex flex-wrap items-center gap-2">
              {!isUser &&
                m.compactedThisTurn &&
                m.tokensBeforeCompaction !== undefined &&
                m.tokensAfterCompaction !== undefined && (
                  <CompactionPill
                    tokensBeforeCompaction={m.tokensBeforeCompaction}
                    tokensAfterCompaction={m.tokensAfterCompaction}
                    compactionActions={m.compactionActions}
                  />
                )}
              {m.status === "streaming" && (
                <div
                  data-testid="message-status-badge"
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-300 dark:border-emerald-800 text-[11px] font-mono font-medium text-emerald-800 dark:text-emerald-300 w-fit"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  <span>Streaming</span>
                </div>
              )}
              {m.status === "incomplete" && (
                <div
                  data-testid="message-status-badge"
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-300 dark:border-zinc-800 text-[11px] font-mono font-medium text-zinc-800 dark:text-zinc-300 w-fit"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-zinc-500 animate-pulse" />
                  <span>Incomplete</span>
                </div>
              )}
              {/* UI-007: recoverable-status affordance. The transient
            reconcile banner (ChatStream.tsx:1646-1652) only lives
            while actively reconciling; once reconciliation ends an
            'incomplete' turn must stay distinct from bare prose
            and expose a retry/resume control so the turn can be
            recovered from the UI. Presentation + affordance only:
            the persisted marker text and reconciliation behavior
            are untouched. */}
              {m.status === "incomplete" && !isLoading && (
                <button
                  type="button"
                  data-testid="incomplete-retry"
                  onClick={onRetry}
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-900/40 border border-zinc-400 dark:border-zinc-700 text-[11px] font-mono font-medium text-zinc-900 dark:text-zinc-200 hover:bg-zinc-200 dark:hover:bg-zinc-800/60 transition-colors cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3" />
                  <span>Retry turn</span>
                </button>
              )}
              {m.status === "error" && (
                <div
                  data-testid="message-status-badge"
                  className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-red-50 dark:bg-red-950/60 border border-red-300 dark:border-red-800 text-[11px] font-mono font-medium text-red-800 dark:text-red-300 w-fit"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
                  <span>Error</span>
                </div>
              )}
            </div>
          )}

          {/* Single unified conversational stream — hybrid A Minimal + C Cards */}
          {(showCollapsedTurnSummary ||
            showLiveSummaryHeader ||
            streamModel.showStream ||
            streamModel.showThinkingPlaceholder ||
            Boolean(isTaskHostMessage && activeTask)) && (
            <div className="w-full space-y-2">
              {(showCollapsedTurnSummary || showLiveSummaryHeader) && turnSummary.label && (
                <div className="flex flex-wrap items-center gap-2">
                  {turnSummary.isExpandable ? (
                    <button
                      type="button"
                      data-testid="turn-summary-toggle"
                      aria-expanded={isDetailsExpanded}
                      onClick={() => setIsDetailsExpanded((v) => !v)}
                      className="w-fit max-w-full min-h-[44px] sm:min-h-[32px] -my-1.5 sm:my-0 inline-flex items-center gap-1.5 py-1 rounded-lg text-[11px] font-mono text-stone-600 dark:text-zinc-400 hover:text-stone-900 dark:hover:text-zinc-100 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-emerald-500 text-left"
                    >
                      {streamModel.isStreaming ? (
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0"
                        />
                      ) : turnSummary.failedCount > 0 ? (
                        <AlertCircle
                          aria-hidden="true"
                          className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400 shrink-0"
                        />
                      ) : (
                        <Check
                          aria-hidden="true"
                          className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400 shrink-0"
                        />
                      )}
                      <span className="leading-snug">{turnSummary.label}</span>
                      <ChevronRight
                        aria-hidden="true"
                        className={`h-3.5 w-3.5 shrink-0 text-stone-600 dark:text-zinc-400 transition-transform duration-150 ${
                          isDetailsExpanded ? "rotate-90" : ""
                        }`}
                      />
                    </button>
                  ) : (
                    <div
                      data-testid="turn-summary-line"
                      className="w-fit max-w-full inline-flex items-center gap-1.5 py-0.5 text-[12px] font-mono text-stone-600 dark:text-zinc-400"
                    >
                      <span>{turnSummary.label}</span>
                    </div>
                  )}

                  {!isDetailsExpanded && stintMetrics?.pr && (
                    <a
                      data-testid="stint-pr-chip"
                      href={stintMetrics.pr.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-300 text-emerald-700 hover:border-emerald-500 dark:bg-emerald-950/40 dark:border-emerald-500/60 dark:text-emerald-400 dark:hover:border-emerald-400 text-[11px] font-mono font-semibold"
                    >
                      <GitPullRequest className="h-3 w-3" aria-hidden="true" />
                      <span>PR #{stintMetrics.pr.number}</span>
                    </a>
                  )}
                </div>
              )}

              {/* Failed actions stay immediately visible with reason even while collapsed */}
              {suppressInlineStream && failedTraceRows.length > 0 && (
                <div data-testid="turn-failed-actions" className="space-y-1.5">
                  {failedTraceRows.map((row) => {
                    const detailsText = extractTraceOutput(row.traceResult) || row.errorSummary;
                    return (
                      <div
                        key={row.id}
                        data-testid="turn-failed-action-row"
                        className="rounded-xl border border-rose-300 dark:border-rose-900/70 bg-rose-50/70 dark:bg-rose-950/25 px-3 py-2 text-xs space-y-1"
                      >
                        <div className="flex items-start gap-2 min-w-0">
                          <AlertCircle
                            aria-hidden="true"
                            className="h-3.5 w-3.5 mt-0.5 text-rose-600 dark:text-rose-400 shrink-0"
                          />
                          <div className="min-w-0 flex-1">
                            <span className="font-medium text-rose-800 dark:text-rose-200 break-words">
                              {row.label}
                            </span>
                            {row.errorSummary && (
                              <p className="mt-0.5 text-[11px] font-mono text-rose-700 dark:text-rose-300 break-words">
                                {row.errorSummary}
                              </p>
                            )}
                          </div>
                        </div>
                        {detailsText && detailsText !== row.errorSummary && (
                          <details className="pl-5 text-[11px]">
                            <summary className="cursor-pointer select-none font-mono text-rose-700 dark:text-rose-400 hover:underline">
                              Output
                            </summary>
                            <pre className="mt-1 max-h-48 overflow-y-auto overflow-x-auto overscroll-contain whitespace-pre-wrap rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-black p-2 font-mono text-[11px] text-rose-800 dark:text-rose-300 break-words">
                              {detailsText}
                            </pre>
                          </details>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {streamModel.showThinkingPlaceholder && !suppressInlineStream && (
                <ThinkingPreviewBlock
                  thought={undefined}
                  isStreaming={true}
                  hasContent={streamModel.hasSummaryContent}
                />
              )}

              {/* Owner intent: thought content stays visible even when the turn is
                  collapsed behind a summary; task milestone checklists are real items,
                  never a raw prompt dump hidden behind a toggle. */}
              {showCollapsedTurnSummary &&
                !isDetailsExpanded &&
                hasThoughtContent &&
                streamModel.showStream && (
                  <div className="ml-2 pl-3 border-l border-stone-200 dark:border-zinc-800">
                    {streamModel.thinkingSegments && streamModel.thinkingSegments.length > 0 ? (
                      streamModel.thinkingSegments.map((segment, i) => (
                        <ThinkingPreviewBlock
                          key={i}
                          thought={segment.text}
                          durationMs={undefined}
                          isStreaming={streamModel.isStreaming}
                          hasContent={streamModel.hasSummaryContent}
                        />
                      ))
                    ) : (
                      <ThinkingPreviewBlock
                        thought={m.thought}
                        durationMs={undefined}
                        isStreaming={streamModel.isStreaming}
                        hasContent={streamModel.hasSummaryContent}
                      />
                    )}
                  </div>
                )}

              {/* Owner intent: task milestone checklists are real items and stay
                  visible even when the turn summary collapses; other messages keep
                  the decluttered collapsed state. */}
              {(streamModel.showStream || (isDetailsExpanded && streamModel.stintInput)) &&
                (!suppressInlineStream || isTaskHostMessage) && (
                  <div
                    data-testid={showCollapsedTurnSummary ? "turn-summary-details" : undefined}
                    className={
                      showCollapsedTurnSummary
                        ? "ml-2 pl-3 border-l border-stone-200 dark:border-zinc-800 space-y-2.5"
                        : "space-y-2"
                    }
                  >
                    {streamModel.showStream && (
                      <ActivityTimeline
                        traces={streamModel.traces}
                        thinkingSegments={streamModel.thinkingSegments}
                        roundNarrations={streamModel.roundNarrations}
                        roundGenerationMs={streamModel.roundGenerationMs}
                        streamEvents={streamModel.streamEvents}
                        persistedDiffs={m.diffs}
                        planProse={streamModel.planProse}
                        milestones={streamModel.milestones}
                        milestoneGoal={
                          isTaskHostMessage && activeTask ? activeTask.goal : undefined
                        }
                        taskStatusLabel={streamModel.taskStatusLabel}
                        isStreaming={streamModel.isStreaming}
                        hasContent={streamModel.hasSummaryContent}
                        onOpenCanvasDiff={onOpenCanvasDiff}
                      />
                    )}
                    {showCollapsedTurnSummary && isDetailsExpanded && streamModel.stintInput && (
                      <StintCard {...streamModel.stintInput} />
                    )}
                  </div>
                )}

              {isTaskHostMessage && activeTask && (
                <TaskTimelineControls
                  task={activeTask}
                  hasSummaryContent={streamModel.hasSummaryContent}
                  onStopRun={onStopTask}
                  onPauseRun={() => onRunControlAction("pause")}
                  onResumeRun={() => onRunControlAction("resume")}
                  onRestartRun={() => onRunControlAction("restart")}
                  onDeployRun={onDeployRun}
                  isStopping={isStoppingTask}
                />
              )}
            </div>
          )}

          {/* Inline Completion Verification Badge */}
          {!isUser && !isTaskHostMessage && m.completionStamp === "completed-unverified" && (
            <div className="mb-2">
              <CompletionVerificationBadge stamp={m.completionStamp} gaps={m.verificationGaps} />
            </div>
          )}

          {/* Text Markdown Content (Suppress launch placeholders on task messages) */}
          {m.content &&
            (!m.taskId || !isTaskThreadPlaceholderContent(m.content)) &&
            (() => {
              const hostDisconnect = classifyHostRunnerDisconnect(m.content);
              const rawRenderedContent =
                hostDisconnect.kind !== "none" ? hostDisconnect.remainingContent : m.content;
              const renderedContent =
                m.role === "assistant" && isMarkupOnlyToolCall(rawRenderedContent)
                  ? TURN_TOOL_MARKUP_MARKER
                  : rawRenderedContent;
              return (
                <>
                  {hostDisconnect.kind !== "none" && (
                    <div
                      data-testid="host-runner-disconnect-status"
                      className={`mb-2 inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium ${
                        hostDisconnect.kind === "recovered"
                          ? "border-emerald-500/40 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                          : "border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-black text-zinc-700 dark:text-zinc-400"
                      }`}
                    >
                      <span
                        className={`h-2 w-2 rounded-full ${
                          hostDisconnect.kind === "recovered"
                            ? "bg-emerald-500"
                            : "bg-zinc-500 dark:bg-zinc-400"
                        }`}
                      />
                      <span>{hostDisconnect.summary}</span>
                    </div>
                  )}
                  {renderedContent ? (
                    <div
                      data-testid="assistant-summary-content"
                      className="w-full min-w-0 text-[15px] leading-[1.6] max-w-[72ch] text-[#1d1b20] dark:text-[#e6e0e9] font-sans"
                    >
                      <ReactMarkdown
                        remarkPlugins={[remarkGfm]}
                        urlTransform={sanitizeMarkdownUrl}
                        components={{
                          pre: ({ children }) => <>{children}</>,
                          a: ({ href, children }) => {
                            const safeHref = sanitizeMarkdownUrl(href ?? "");
                            if (!safeHref) {
                              return <span>{children}</span>;
                            }
                            const external = isExternalHttpUrl(safeHref);
                            return (
                              <a
                                href={safeHref}
                                {...(external
                                  ? { target: "_blank", rel: "noopener noreferrer" }
                                  : {})}
                                className="inline text-emerald-700 dark:text-emerald-400 underline underline-offset-2 decoration-emerald-500/50 hover:text-emerald-800 dark:hover:text-emerald-300 hover:decoration-emerald-400 transition-colors break-words [overflow-wrap:anywhere]"
                              >
                                {children}
                              </a>
                            );
                          },
                          img: ({ src, alt }) => {
                            const safeSrc = sanitizeMarkdownUrl(typeof src === "string" ? src : "");
                            if (!safeSrc) return null;
                            return (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={safeSrc}
                                alt={alt || ""}
                                loading="lazy"
                                className="max-w-full h-auto rounded-xl border border-slate-200 dark:border-zinc-800 my-2"
                              />
                            );
                          },
                          code: ({
                            className,
                            children,
                            ...props
                          }: React.ComponentPropsWithoutRef<"code">) => {
                            const lang = extractLanguageFromClassName(className);
                            const rawText = extractNodeText(children);
                            const codeString = rawText.replace(/\n$/, "");
                            const isSvg = isSvgCode(codeString, lang);
                            const isBlock = Boolean(lang || rawText.includes("\n") || isSvg);
                            if (isBlock) {
                              return (
                                <CodeBlock
                                  language={lang ?? (isSvg ? "svg" : undefined)}
                                  code={codeString}
                                />
                              );
                            }
                            if (isSvgFilePath(codeString)) {
                              return (
                                <SvgFileLink href={resolveSvgUrl(codeString)} rawHref={codeString}>
                                  {children}
                                </SvgFileLink>
                              );
                            }
                            return (
                              <code
                                className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-zinc-900 text-emerald-700 dark:text-emerald-300 font-mono text-xs border border-slate-200 dark:border-zinc-700 break-words [overflow-wrap:anywhere] max-w-full"
                                {...props}
                              >
                                {children}
                              </code>
                            );
                          },
                          p: ({ children }) => (
                            <p className="mb-3 last:mb-0 leading-[1.6] text-slate-900 dark:text-zinc-100">
                              {children}
                            </p>
                          ),
                          ul: ({ children }) => (
                            <ul className="list-disc pl-5 my-3 space-y-1.5 leading-[1.6] text-slate-900 dark:text-zinc-100">
                              {children}
                            </ul>
                          ),
                          ol: ({ children, start }) => (
                            <ol
                              start={start}
                              className="list-decimal pl-5 my-3 space-y-1.5 leading-[1.6] text-slate-900 dark:text-zinc-100"
                            >
                              {children}
                            </ol>
                          ),
                          li: ({ children, className }) => {
                            const isTaskItem =
                              typeof className === "string" && className.includes("task-list-item");
                            return (
                              <li
                                className={
                                  isTaskItem
                                    ? "leading-[1.6] list-none -ml-5 flex items-start gap-2"
                                    : "leading-[1.6]"
                                }
                              >
                                {children}
                              </li>
                            );
                          },
                          input: ({ type, checked }) => {
                            if (type !== "checkbox") return null;
                            return (
                              <input
                                type="checkbox"
                                checked={Boolean(checked)}
                                readOnly
                                disabled
                                className="mt-1 h-4 w-4 shrink-0 rounded border-slate-300 dark:border-zinc-600 accent-emerald-600 dark:accent-emerald-400"
                              />
                            );
                          },
                          blockquote: ({ children }) => (
                            <blockquote className="border-l-4 border-emerald-500 bg-slate-50/80 dark:bg-zinc-900/70 pl-3.5 pr-3 py-2 my-3 italic text-slate-700 dark:text-zinc-300 rounded-r-xl">
                              {children}
                            </blockquote>
                          ),
                          hr: () => (
                            <hr className="my-4 border-0 border-t border-slate-200 dark:border-zinc-800" />
                          ),
                          del: ({ children }) => (
                            <del className="line-through text-slate-500 dark:text-zinc-400">
                              {children}
                            </del>
                          ),
                          strong: ({ children }) => (
                            <strong className="font-semibold text-slate-950 dark:text-white">
                              {children}
                            </strong>
                          ),
                          table: ({ children }) => (
                            <div
                              tabIndex={0}
                              role="region"
                              aria-label="Table"
                              data-testid="markdown-table-wrapper"
                              className="w-full max-w-full overflow-x-auto overscroll-x-contain my-3 rounded-xl border border-slate-200 dark:border-zinc-800 focus-visible:outline-2 focus-visible:outline-emerald-500"
                            >
                              <table className="min-w-full w-max sm:w-full border-collapse text-left text-xs">
                                {children}
                              </table>
                            </div>
                          ),
                          thead: ({ children }) => (
                            <thead className="bg-[#f4eff4] dark:bg-zinc-900 text-slate-900 dark:text-zinc-100 font-semibold border-b border-slate-200 dark:border-zinc-800">
                              {children}
                            </thead>
                          ),
                          tbody: ({ children }) => (
                            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 bg-white dark:bg-black">
                              {children}
                            </tbody>
                          ),
                          tr: ({ children }) => (
                            <tr className="hover:bg-slate-50/70 dark:hover:bg-zinc-900/50 transition-colors">
                              {children}
                            </tr>
                          ),
                          th: ({ children }) => (
                            <th className="px-3.5 py-2.5 font-semibold text-xs tracking-wide whitespace-nowrap">
                              {children}
                            </th>
                          ),
                          td: ({ children }) => (
                            <td className="px-3.5 py-2.5 text-xs leading-relaxed text-slate-800 dark:text-zinc-200 align-top min-w-[6rem]">
                              {children}
                            </td>
                          ),
                          h1: ({ children }) => (
                            <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-zinc-100 mt-4 mb-2 first:mt-0">
                              {children}
                            </h1>
                          ),
                          h2: ({ children }) => (
                            <h2 className="text-lg font-bold tracking-tight text-slate-900 dark:text-zinc-100 mt-3.5 mb-1.5 first:mt-0">
                              {children}
                            </h2>
                          ),
                          h3: ({ children }) => (
                            <h3 className="text-base font-semibold tracking-tight text-slate-900 dark:text-zinc-100 mt-3 mb-1 first:mt-0">
                              {children}
                            </h3>
                          ),
                          h4: ({ children }) => (
                            <h4 className="text-sm font-semibold tracking-tight text-slate-900 dark:text-zinc-100 mt-2.5 mb-1">
                              {children}
                            </h4>
                          ),
                          h5: ({ children }) => (
                            <h5 className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-zinc-300 mt-2.5 mb-1">
                              {children}
                            </h5>
                          ),
                          h6: ({ children }) => (
                            <h6 className="text-xs font-medium text-slate-600 dark:text-zinc-400 mt-2 mb-1">
                              {children}
                            </h6>
                          ),
                        }}
                      >
                        {wrapRawSvgInMarkdown(renderedContent)}
                      </ReactMarkdown>
                      {m.status === "streaming" && (
                        <span
                          data-testid="stream-cursor"
                          aria-hidden="true"
                          className="text-emerald-600 dark:text-emerald-400 animate-pulse font-bold"
                        >
                          ▍
                        </span>
                      )}
                    </div>
                  ) : null}

                  {/* Copy Response Action: phone-tappable button copying raw assistant markdown */}
                  <div className="flex items-center gap-2 pt-1 text-xs">
                    <button
                      type="button"
                      data-testid="copy-response-btn"
                      onClick={() => onCopyToClipboard(m.content, m.id)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-slate-500 hover:text-slate-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-slate-100 dark:hover:bg-zinc-800/60 transition-colors text-xs font-medium cursor-pointer"
                      title={isCopied ? "Copied" : "Copy response"}
                      aria-label={isCopied ? "Copied" : "Copy response"}
                    >
                      {isCopied ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                          <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                            Copied
                          </span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                  </div>
                </>
              );
            })()}

          {/* Tool Generated SVG Visual Artifacts & Code Deliverables */}
          {!isTaskHostMessage && (
            <>
              {(() => {
                if (hasCompleteInlineSvg(m.content)) return null;
                const messageSvgs = extractSvgsFromMessage(m);
                if (messageSvgs.length === 0) return null;
                return (
                  <div className="mt-4 pt-3 border-t border-slate-100 dark:border-zinc-800 space-y-4 not-prose w-full">
                    {messageSvgs.map((svg) => (
                      <div key={svg.id} className="space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] font-mono text-slate-500 dark:text-zinc-400">
                          <span className="flex items-center gap-1.5 font-medium text-emerald-600 dark:text-emerald-400">
                            <Sparkles className="h-3.5 w-3.5" />
                            <span>Rendered Vector Diagram: {svg.title}</span>
                          </span>
                        </div>
                        <SvgViewer
                          code={svg.code}
                          url={svg.url}
                          title={svg.title}
                          initialTab="preview"
                          allowFullscreen={true}
                        />
                      </div>
                    ))}
                  </div>
                );
              })()}

              {(() => {
                const codeDeliverables = extractCodeDeliverablesFromMessage(m);
                if (codeDeliverables.length === 0) return null;
                return (
                  <div className="mt-4 pt-3 border-t border-slate-100 dark:border-zinc-800 space-y-4 not-prose w-full">
                    {codeDeliverables.map((item) => (
                      <div key={item.id} className="space-y-1.5">
                        <div className="flex items-center justify-between text-[11px] font-mono text-slate-500 dark:text-zinc-400">
                          <span className="flex items-center gap-1.5 font-medium text-emerald-600 dark:text-emerald-400">
                            <FileCode className="h-3.5 w-3.5" />
                            <span>Delivered Code File: {item.title}</span>
                          </span>
                          <a
                            href={item.url}
                            target="_blank"
                            rel="noreferrer"
                            className="flex items-center gap-1 hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors"
                          >
                            <span>Open Raw</span>
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        </div>
                        <CodeBlock language={item.language} code={item.code} filename={item.path} />
                      </div>
                    ))}
                  </div>
                );
              })()}
            </>
          )}

          {/* Generated File Cards (Download / Open) */}
          {!isUser && m.attachments && m.attachments.length > 0 && (
            <div className="flex flex-col gap-2.5 pt-1 w-full max-w-lg">
              {m.attachments.map((att, aIdx) => {
                const fileRelPath = att.previewUrl || att.name;
                const isHtml = att.name.toLowerCase().endsWith(".html") || att.type === "text/html";
                const isSvg =
                  att.name.toLowerCase().endsWith(".svg") || att.type === "image/svg+xml";
                const canOpenInTab = isHtml || isSvg;
                const downloadUrl = `/api/files?path=${encodeURIComponent(fileRelPath)}&download=1`;
                const openUrl = `/api/files?path=${encodeURIComponent(fileRelPath)}`;

                return (
                  <div
                    key={aIdx}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-2xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 shadow-xs"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="p-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 text-emerald-600 dark:text-emerald-400 shrink-0">
                        <FileCode className="h-5 w-5" />
                      </div>
                      <div className="flex flex-col min-w-0">
                        <span
                          className="font-semibold text-sm text-slate-900 dark:text-zinc-100 truncate"
                          title={att.name}
                        >
                          {att.name}
                        </span>
                        <span className="text-xs text-slate-500 dark:text-zinc-400">
                          {formatFileSize(att.size)}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {canOpenInTab && <CanvasFileOpenButton name={att.name} url={openUrl} />}
                      {canOpenInTab && (
                        <a
                          href={openUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="min-h-[44px] min-w-[44px] px-3.5 py-2 rounded-xl border border-slate-200 dark:border-zinc-700 hover:bg-slate-100 dark:hover:bg-zinc-800 text-slate-700 dark:text-zinc-200 text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors"
                          title="Open in new tab"
                        >
                          <ExternalLink className="h-4 w-4" />
                          <span>Open</span>
                        </a>
                      )}
                      <a
                        href={downloadUrl}
                        download={att.name}
                        className="min-h-[44px] min-w-[44px] px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center justify-center gap-1.5 shadow-xs transition-colors"
                        title="Download file"
                      >
                        <Download className="h-4 w-4" />
                        <span>Download</span>
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Chat Diff Cards for File Writes & Patches (single coalesced diff pipeline).
              Suppressed only when the turn carries BOTH persisted diffs and
              trace write diffs: then the timeline already renders the
              persisted diff and the card would duplicate it (uiClosures).
              Either source alone keeps the card: trace-only turns
              (Phase Omega) and persisted-only turns (Free Run) both
              require it. */}
          {fileDiffCards.length > 0 &&
            !(
              Array.isArray(m.diffs) &&
              m.diffs.length > 0 &&
              streamModel.traces.some((t) => Boolean(extractWriteDiffFromTrace(t)))
            ) && (
              <div className="flex flex-col gap-2 pt-1 w-full max-w-xl">
                <CanvasDiffCard diffs={fileDiffCards} />
              </div>
            )}

          {/* Diff Cards stay visible when expanded or standalone */}

          {/* Partial output stopped indicator */}
          {m.isStopped && (
            <div className="inline-block px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-zinc-850 text-slate-600 dark:text-zinc-400 text-xs font-mono border border-slate-200 dark:border-zinc-800">
              • Stopped
            </div>
          )}

          {/* Detached turn resolved notification */}
          {hasResolvedDetachedTurn && idx === lastAssistantIndex && (
            <div
              data-testid="turn-resolved-detached"
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800/60 text-xs font-medium"
            >
              <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>Turn completed server-side and reconciled</span>
            </div>
          )}

          {/* Per-message served model indicator: only display when served model differs from selected */}
          {(() => {
            if (m.id === "initial-welcome") return null;
            const note = getServedByNote(m.modelUsed, m.selectedModel ?? activeModel);
            if (!note) return null;
            return (
              <div
                data-testid="served-by-note"
                className="flex items-center gap-1.5 text-[10px] text-slate-600 dark:text-zinc-400 pt-0.5"
              >
                <Sparkles className="h-2.5 w-2.5 text-emerald-500/70" />
                <span>{note}</span>
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
});
