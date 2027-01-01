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
import { copyText } from "../../lib/clipboard";
import { ExecutionTraceItem } from "../ExecutionTrace";
import { CompletionVerificationBadge } from "../CompletionVerificationBadge";
import { SvgViewer } from "../SvgViewer";
import { TaskTimelineControls } from "../TaskTimelineControls";
import { CodeBlock } from "../ArtifactRenderers";
import {
  extractSvgsFromMessage,
  hasCompleteInlineSvg,
  extractCodeDeliverablesFromMessage,
  wrapRawSvgInMarkdown,
} from "../../lib/svgUtils";
import { isMarkupOnlyToolCall, TURN_TOOL_MARKUP_MARKER } from "../../lib/toolCallIntegrity";
import {
  getServedByNote,
  extractFileWriteDiffsFromTraces,
  formatMessageTimestamp,
  coalesceTurnDiffs,
} from "../../lib/chatUtils";
import {
  EXCLUSIVE_STATUS_BADGE_CLASSES,
  EXCLUSIVE_STATUS_DOT_CLASSES,
  resolveExclusiveStatusTone,
} from "../../lib/chatStatus";
import { CanvasDiffCard, CanvasFileOpenButton } from "../ArtifactCanvas";
import { TaskManifest } from "../../lib/subagents/types";
import type { BuilderActivityHeartbeat } from "../../lib/subagents/builderActivity";
import { isTaskThreadPlaceholderContent } from "../../lib/taskTimelineProjection";
import { buildUnifiedTurnStreamModel } from "../../lib/unifiedStream";
import { formatFileSize } from "../../lib/chat/attachments";
import { CompactionPill } from "./compactionPill";
import { StreamingMarkdownLeaf } from "./StreamingMarkdownLeaf";
import {
  ThinkingPreviewBlock,
  ActivityTimeline,
  PHASED_VIEW_MIN_TRACES,
} from "../ActivityTimeline";
import { StintCard } from "../StintCard";
import {
  extractTraceError,
  extractTraceOutput,
  extractWriteDiffFromTrace,
  traceToTimelineRow,
  type TimelineWriteDiff,
} from "../../lib/activityTimeline";
import {
  deriveStintMetrics,
  formatCompactTurnSummary,
  formatStintDuration,
} from "../../lib/stintDerivation";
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

// User-bubble fenced code block with a one-tap copy control. Compact by
// design: the assistant path mounts the full CodeBlock card, but a user
// pasting a long brief should not get card chrome inside their own bubble.
function UserCodeBlock({ language, code }: { language?: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const body = code.replace(/\n$/, "");

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyText(body);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    setCopied(ok);
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 2000);
  };

  return (
    <div
      data-testid="user-code-block"
      className="group relative my-2 rounded-lg bg-emerald-100/70 dark:bg-black/60 border border-emerald-200/60 dark:border-zinc-800 overflow-hidden"
    >
      {language && (
        <div className="px-2.5 pt-1.5 text-[10px] font-mono uppercase tracking-wide text-emerald-700 dark:text-emerald-400/80">
          {language}
        </div>
      )}
      <pre className="overflow-x-auto px-2.5 pb-2.5 text-xs font-mono text-emerald-950 dark:text-emerald-100">
        <code>{body}</code>
      </pre>
      <button
        type="button"
        data-testid="user-code-copy-btn"
        onClick={handleCopy}
        aria-label={language ? `Copy ${language} code` : "Copy code"}
        title={copied ? "Copied" : "Copy code"}
        className="absolute top-1.5 right-1.5 p-1.5 rounded-md bg-white/70 dark:bg-zinc-900/80 border border-emerald-200/70 dark:border-zinc-700 text-emerald-700 dark:text-emerald-300 hover:text-emerald-900 dark:hover:text-emerald-200 transition-colors cursor-pointer opacity-70 group-hover:opacity-100"
      >
        {copied ? (
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </div>
  );
}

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
            return <UserCodeBlock language={lang} code={rawText} />;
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
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-emerald-50 dark:from-[#101f17] to-transparent" />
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

  // Long-press-to-copy for user bubble (mobile friendly; cancels on scroll move)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const [longPressCopied, setLongPressCopied] = useState(false);
  const longPressFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      if (longPressFeedbackTimerRef.current) clearTimeout(longPressFeedbackTimerRef.current);
    };
  }, []);

  const cancelLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressOriginRef.current = null;
  };

  const handleUserBubblePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isUser || (e.pointerType === "mouse" && e.button !== 0)) return;
    cancelLongPress();
    longPressOriginRef.current = { x: e.clientX, y: e.clientY };
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      longPressOriginRef.current = null;
      onCopyToClipboard(m.content, m.id);
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        navigator.vibrate(15);
      }
      setLongPressCopied(true);
      if (longPressFeedbackTimerRef.current) clearTimeout(longPressFeedbackTimerRef.current);
      longPressFeedbackTimerRef.current = setTimeout(() => {
        setLongPressCopied(false);
        longPressFeedbackTimerRef.current = null;
      }, 1800);
    }, 450);
  };

  const handleUserBubblePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const origin = longPressOriginRef.current;
    if (!origin) return;
    const dx = Math.abs(e.clientX - origin.x);
    const dy = Math.abs(e.clientY - origin.y);
    if (dx > 10 || dy > 10) {
      cancelLongPress();
    }
  };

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

  const pauseStopInActivePhase = Boolean(
    isTaskHostMessage &&
    activeTask &&
    streamModel.isStreaming &&
    streamModel.traces.length >= PHASED_VIEW_MIN_TRACES
  );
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
    (turnSummary.isExpandable ||
      streamModel.showStream ||
      streamModel.traces.length > 0 ||
      hasThoughtContent)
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

      {/* User Bubble: #101f17 dark surface with long-press copy */}
      {isUser ? (
        <div className="flex flex-col items-end max-w-[88%] sm:max-w-lg min-w-0">
          <div
            data-testid="user-message-bubble"
            onPointerDown={handleUserBubblePointerDown}
            onPointerMove={handleUserBubblePointerMove}
            onPointerUp={cancelLongPress}
            onPointerCancel={cancelLongPress}
            onPointerLeave={cancelLongPress}
            className="bg-emerald-50/90 border border-emerald-200 text-emerald-950 dark:bg-[#101f17] dark:border-[#1f3b2c] dark:text-[#e5e7eb] rounded-2xl px-4 py-3.5 shadow-xs text-sm font-normal leading-relaxed min-w-0 select-text"
          >
            <div className="prose dark:prose-invert max-w-none break-words text-sm text-emerald-950 dark:text-[#e5e7eb]">
              <UserMessageContent content={m.content} />
            </div>
          </div>
          <div className="flex items-center gap-2 mt-1 mr-1 text-[11px] text-stone-600 dark:text-zinc-400">
            <button
              type="button"
              data-testid="copy-user-message-btn"
              onClick={() => onCopyToClipboard(m.content, m.id)}
              className="min-h-[28px] sm:min-h-[22px] inline-flex items-center gap-1 hover:text-stone-900 dark:hover:text-zinc-200 transition-colors cursor-pointer"
              title={isCopied || longPressCopied ? "Copied" : "Copy prompt (or long-press bubble)"}
              aria-label={isCopied || longPressCopied ? "Copied" : "Copy prompt"}
            >
              {isCopied || longPressCopied ? (
                <>
                  <Check
                    className="h-3 w-3 text-emerald-600 dark:text-emerald-400"
                    aria-hidden="true"
                  />
                  <span
                    data-testid={longPressCopied ? "user-bubble-copied-indicator" : undefined}
                    className="text-emerald-600 dark:text-emerald-400 font-medium"
                  >
                    Copied
                  </span>
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" aria-hidden="true" />
                  <span>Copy</span>
                </>
              )}
            </button>
            <span role="status" aria-live="polite" className="sr-only">
              {isCopied || longPressCopied ? "Copied" : ""}
            </span>
            {m.timestamp && (
              <span className="tabular-nums">{formatMessageTimestamp(m.timestamp)}</span>
            )}
          </div>
        </div>
      ) : (
        /* Assistant Message View — 3 slots: collapsed trace row, rich body, quiet footer */
        <div className="w-full max-w-[840px] min-w-0 space-y-2.5">
          {((!isUser &&
            m.compactedThisTurn &&
            m.tokensBeforeCompaction !== undefined &&
            m.tokensAfterCompaction !== undefined) ||
            m.status === "incomplete" ||
            m.status === "error" ||
            m.status === "streaming") &&
            (() => {
              const statusTone = resolveExclusiveStatusTone({
                isError: m.status === "error",
                isStreaming: m.status === "streaming",
              });
              const badgeCls = EXCLUSIVE_STATUS_BADGE_CLASSES[statusTone];
              const dotCls = EXCLUSIVE_STATUS_DOT_CLASSES[statusTone];
              return (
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
                      data-status-tone={statusTone}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[11px] font-mono font-medium w-fit ${badgeCls}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full animate-pulse ${dotCls}`} />
                      <span>Streaming</span>
                    </div>
                  )}
                  {m.status === "incomplete" && (
                    <div
                      data-testid="message-status-badge"
                      data-status-tone={statusTone}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[11px] font-mono font-medium w-fit ${badgeCls}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                      <span>Incomplete</span>
                    </div>
                  )}
                  {/* UI-007: recoverable-status affordance. */}
                  {m.status === "incomplete" && !isLoading && (
                    <button
                      type="button"
                      data-testid="incomplete-retry"
                      onClick={onRetry}
                      className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-900/60 border border-zinc-400 dark:border-zinc-700 text-[11px] font-mono font-medium text-zinc-900 dark:text-zinc-200 hover:bg-zinc-200 dark:hover:bg-zinc-800/60 transition-colors cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>Retry turn</span>
                    </button>
                  )}
                  {m.status === "error" && (
                    <div
                      data-testid="message-status-badge"
                      data-status-tone={statusTone}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border text-[11px] font-mono font-medium w-fit ${badgeCls}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${dotCls}`} />
                      <span>Error</span>
                    </div>
                  )}
                </div>
              );
            })()}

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
                        prUrl={isTaskHostMessage ? activeTask?.prUrl : undefined}
                        testSummary={
                          isTaskHostMessage
                            ? (activeTask?.testSummary ?? streamModel.stintInput?.testSummary)
                            : streamModel.stintInput?.testSummary
                        }
                        onPauseRun={
                          pauseStopInActivePhase ? () => onRunControlAction("pause") : undefined
                        }
                        onStopRun={pauseStopInActivePhase ? onStopTask : undefined}
                        isStopping={isStoppingTask}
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
                  hidePauseStop={pauseStopInActivePhase}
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
                    <StreamingMarkdownLeaf
                      content={wrapRawSvgInMarkdown(renderedContent)}
                      isStreaming={Boolean(m.status === "streaming" || isStreamingThis)}
                      coalesceRaf={false}
                    />
                  ) : null}

                  {/* Slot 3: Quiet footer — stats + copy + time */}
                  <div
                    data-testid="assistant-footer"
                    className="flex flex-wrap items-center gap-x-2.5 gap-y-1 pt-1 text-[11px] text-stone-600 dark:text-zinc-400"
                  >
                    <button
                      type="button"
                      data-testid="copy-response-btn"
                      onClick={() => onCopyToClipboard(m.content, m.id)}
                      className="min-h-[32px] sm:min-h-[26px] inline-flex items-center gap-1.5 px-2 -ml-2 rounded-lg text-stone-600 hover:text-stone-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-stone-100 dark:hover:bg-[#181818] transition-colors text-[11px] font-medium cursor-pointer"
                      title={isCopied ? "Copied" : "Copy response"}
                      aria-label={isCopied ? "Copied" : "Copy response"}
                    >
                      {isCopied ? (
                        <>
                          <Check
                            className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400"
                            aria-hidden="true"
                          />
                          <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                            Copied
                          </span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                    <span role="status" aria-live="polite" className="sr-only">
                      {isCopied ? "Copied" : ""}
                    </span>
                    {!isWelcome &&
                      (() => {
                        const footerStats: string[] = [];
                        const dur = stintMetrics?.durationMs ?? m.durationMs;
                        if (typeof dur === "number" && dur > 0) {
                          footerStats.push(formatStintDuration(dur));
                        }
                        const outTok = stintMetrics?.outputTokens ?? m.outputTokens;
                        if (typeof outTok === "number" && outTok > 0) {
                          footerStats.push(
                            outTok >= 1000 ? `${(outTok / 1000).toFixed(1)}k tok` : `${outTok} tok`
                          );
                        }
                        const tps = stintMetrics?.avgTokPerSec;
                        if (typeof tps === "number" && tps > 0) {
                          footerStats.push(`${Math.round(tps)} tok/s`);
                        }
                        if (footerStats.length === 0) return null;
                        return (
                          <span
                            data-testid="assistant-footer-stats"
                            className="font-mono tabular-nums"
                          >
                            {footerStats.join(" · ")}
                          </span>
                        );
                      })()}
                    {m.timestamp && (
                      <span
                        data-testid="assistant-footer-time"
                        className="font-mono tabular-nums ml-auto"
                      >
                        {formatMessageTimestamp(m.timestamp)}
                      </span>
                    )}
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
