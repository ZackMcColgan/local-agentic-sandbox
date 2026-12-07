"use client";

import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  Check,
  ExternalLink,
  FileCode,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Square,
} from "lucide-react";
import type { TaskManifest } from "../lib/subagents/types";
import { CompletionVerificationBadge } from "./CompletionVerificationBadge";
import { SvgViewer } from "./SvgViewer";
import { CodeBlock } from "./ArtifactRenderers";
import {
  buildDeliverableFileUrl,
  deriveRunCardStatus,
  resolveCodePreviewContent,
  resolveDeliverableFile,
} from "./LiveRunBlock";

export interface TaskTimelineControlsProps {
  task: TaskManifest;
  /** True when the assistant message already renders markdown containing the deliverable. */
  hasSummaryContent?: boolean;
  onStopRun?: () => void;
  onPauseRun?: () => void;
  onResumeRun?: () => void;
  onRestartRun?: () => void;
  onDeployRun?: (taskId: string) => Promise<void> | void;
  selfDeployEnabled?: boolean;
  isStopping?: boolean;
}

/**
 * Compact inline run controls, status banners, CI/deployment links, and
 * deliverable previews rendered directly beneath ActivityTimeline in task
 * threads — replacing the legacy LiveRunBlock card surface.
 */
export function TaskTimelineControls({
  task,
  hasSummaryContent = false,
  onStopRun,
  onPauseRun,
  onResumeRun,
  onRestartRun,
  onDeployRun,
  selfDeployEnabled,
  isStopping = false,
}: TaskTimelineControlsProps) {
  const [fetchedSelfDeployEnabled, setFetchedSelfDeployEnabled] = useState<boolean>(false);
  const [deliverableCode, setDeliverableCode] = useState<string | null>(null);
  const isSelfDeployEnabled = selfDeployEnabled ?? fetchedSelfDeployEnabled;

  const statusInfo = deriveRunCardStatus(task);
  const { isRunning, isParked, isPaused, isCrashed, isCompleted, isFailed } = statusInfo;

  useEffect(() => {
    if (selfDeployEnabled !== undefined || !isCompleted || !onDeployRun) return;
    let cancelled = false;
    fetch("/api/deploy")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data && typeof data.selfDeployEnabled === "boolean") {
          setFetchedSelfDeployEnabled(data.selfDeployEnabled);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [selfDeployEnabled, isCompleted, onDeployRun]);

  const deliverableFile =
    isCompleted && !hasSummaryContent ? resolveDeliverableFile(task) : undefined;
  const isDeliverableSvg = deliverableFile ? deliverableFile.toLowerCase().endsWith(".svg") : false;
  const isDeliverableHtml = deliverableFile
    ? deliverableFile.toLowerCase().endsWith(".html") ||
      deliverableFile.toLowerCase().endsWith(".htm")
    : false;

  useEffect(() => {
    if (!deliverableFile || isDeliverableSvg || isDeliverableHtml) {
      setDeliverableCode(null);
      return;
    }
    let cancelled = false;
    fetch(buildDeliverableFileUrl(deliverableFile))
      .then((res) => (res.ok ? res.text() : null))
      .then((text) => {
        if (!cancelled) setDeliverableCode(text);
      })
      .catch(() => {
        if (!cancelled) setDeliverableCode(null);
      });
    return () => {
      cancelled = true;
    };
  }, [deliverableFile, isDeliverableSvg, isDeliverableHtml]);

  const hasAnyBanner = Boolean(
    (isParked && task.parkedReason) ||
    isFailed ||
    isCrashed ||
    task.ciStatus ||
    task.deploymentUrl ||
    (isCompleted && task.completionStamp) ||
    deliverableFile ||
    (isRunning && (onPauseRun || onStopRun)) ||
    ((isPaused || isParked) && (onResumeRun || onRestartRun)) ||
    (isCompleted && onDeployRun)
  );

  if (!hasAnyBanner) return null;

  return (
    <div data-testid="task-timeline-controls" className="w-full space-y-2.5 pt-1">
      {isCompleted && task.completionStamp && (
        <div>
          <CompletionVerificationBadge stamp={task.completionStamp} gaps={task.verificationGaps} />
        </div>
      )}

      {isParked && task.parkedReason && (
        <div
          role="status"
          className="p-3 rounded-xl border border-zinc-300 dark:border-zinc-800 bg-zinc-50 dark:bg-black flex items-start gap-2.5"
        >
          <AlertCircle
            className="h-4 w-4 text-zinc-600 dark:text-zinc-400 shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <p className="text-xs font-semibold text-zinc-800 dark:text-zinc-200 min-w-0 break-words">
            Run parked: {task.parkedReason}
          </p>
        </div>
      )}

      {isFailed && (
        <div
          role="alert"
          className="p-3 rounded-xl border border-rose-300 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/30 flex items-start gap-2.5"
        >
          <AlertCircle
            className="h-4 w-4 text-rose-700 dark:text-rose-400 shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <p className="text-xs font-semibold text-rose-800 dark:text-rose-300 min-w-0 break-words">
            Task failed: {task.parkedReason || task.errorSummary || "Planning or execution failure"}
          </p>
        </div>
      )}

      {isCrashed && (
        <div
          role="alert"
          className="p-3 rounded-xl border border-rose-300 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle
              className="h-4 w-4 text-rose-700 dark:text-rose-400 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <div>
              <p className="text-xs font-semibold text-rose-900 dark:text-rose-200">
                Run interrupted unexpectedly — Resume?
              </p>
              <p className="text-[11px] text-rose-700 dark:text-rose-400 mt-0.5">
                Completed milestones are checkpointed and will not be re-executed.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {onResumeRun && (
              <button
                type="button"
                onClick={onResumeRun}
                className="min-h-[44px] px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Resume?</span>
              </button>
            )}
            {onRestartRun && (
              <button
                type="button"
                onClick={onRestartRun}
                className="min-h-[44px] px-3 py-1.5 rounded-xl border border-rose-300 dark:border-rose-800 bg-white dark:bg-black text-rose-800 dark:text-rose-300 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Restart</span>
              </button>
            )}
          </div>
        </div>
      )}

      {task.deploymentUrl && (
        <div className="p-3 rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-black flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <ExternalLink
              className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0"
              aria-hidden="true"
            />
            <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
              Deployed Build {task.deploymentNamespace ? `(${task.deploymentNamespace})` : ""}
            </span>
          </div>
          <a
            href={task.deploymentUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="min-h-[44px] px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 transition-colors"
          >
            <span>Open Live Preview</span>
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </a>
        </div>
      )}

      {task.ciStatus && (
        <div
          className={`p-3 rounded-xl border flex items-center justify-between gap-2 ${
            task.ciStatus.state === "failed"
              ? "border-rose-300 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/30"
              : "border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-black"
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {task.ciStatus.state === "passed" ? (
              <Check
                className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0 stroke-[3]"
                aria-hidden="true"
              />
            ) : task.ciStatus.state === "failed" ? (
              <AlertCircle
                className="h-4 w-4 text-rose-700 dark:text-rose-400 shrink-0"
                aria-hidden="true"
              />
            ) : (
              <Loader2
                className="h-4 w-4 text-emerald-700 dark:text-emerald-400 animate-spin shrink-0"
                aria-hidden="true"
              />
            )}
            <div className="min-w-0">
              <span
                className={`text-xs font-semibold block truncate ${
                  task.ciStatus.state === "failed"
                    ? "text-rose-900 dark:text-rose-200"
                    : "text-emerald-900 dark:text-emerald-300"
                }`}
              >
                CI Check:{" "}
                {task.ciStatus.state === "passed"
                  ? "Passed"
                  : task.ciStatus.state === "failed"
                    ? "Failed"
                    : "Running"}
              </span>
              {task.ciStatus.failingStep && (
                <span className="text-[11px] text-rose-700 dark:text-rose-400 font-mono block truncate">
                  Failing: {task.ciStatus.failingStep}
                </span>
              )}
            </div>
          </div>
          {task.ciStatus.actionsUrl && (
            <a
              href={task.ciStatus.actionsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="min-h-[44px] px-2.5 py-1.5 rounded-lg bg-white dark:bg-black border border-zinc-300 dark:border-zinc-700 text-xs font-semibold text-zinc-800 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-900 inline-flex items-center gap-1 shrink-0 transition-colors"
            >
              <span>GitHub Actions</span>
              <ExternalLink className="h-3 w-3" aria-hidden="true" />
            </a>
          )}
        </div>
      )}

      {deliverableFile &&
        (() => {
          const deliverableUrl = buildDeliverableFileUrl(deliverableFile);
          return (
            <div className="space-y-2.5">
              <div className="p-3 rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/60 dark:bg-black flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <FileCode
                    className="h-4 w-4 text-emerald-700 dark:text-emerald-400 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="text-xs font-semibold text-emerald-900 dark:text-emerald-300 truncate">
                    Deliverable Generated: {deliverableFile}
                  </span>
                </div>
                <span className="text-[11px] font-mono text-emerald-700 dark:text-emerald-400 bg-white dark:bg-black px-2 py-0.5 rounded-md border border-emerald-200 dark:border-emerald-800 shrink-0">
                  Committed
                </span>
              </div>

              {isDeliverableSvg ? (
                <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
                  <SvgViewer url={deliverableUrl} title={deliverableFile} initialTab="preview" />
                </div>
              ) : isDeliverableHtml ? (
                <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 overflow-hidden bg-white dark:bg-black">
                  <div className="flex items-center justify-between px-3 py-2 bg-zinc-50 dark:bg-black border-b border-zinc-200 dark:border-zinc-800 text-[11px] font-mono text-zinc-600 dark:text-zinc-400">
                    <span className="text-emerald-700 dark:text-emerald-400 font-semibold truncate">
                      {deliverableFile}
                    </span>
                    <a
                      href={deliverableUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-1 hover:text-zinc-900 dark:hover:text-white transition-colors text-[11px] shrink-0"
                    >
                      <span>Open</span>
                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                    </a>
                  </div>
                  <div className="p-2 bg-white dark:bg-black min-h-[220px]">
                    <iframe
                      src={deliverableUrl}
                      sandbox="allow-scripts"
                      className="w-full h-64 border-0 rounded-lg bg-white"
                      title={deliverableFile}
                    />
                  </div>
                </div>
              ) : (
                (() => {
                  const codeSnippet = resolveCodePreviewContent(deliverableFile, deliverableCode);
                  const ext = deliverableFile.split(".").pop() || "typescript";
                  return (
                    <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 overflow-hidden">
                      <CodeBlock language={ext} code={codeSnippet} filename={deliverableFile} />
                    </div>
                  );
                })()
              )}
            </div>
          );
        })()}

      {isRunning && (onPauseRun || onStopRun) && (
        <div className="flex items-center gap-2">
          {onPauseRun && (
            <button
              type="button"
              onClick={onPauseRun}
              disabled={isStopping}
              className="min-h-[44px] flex-1 py-2 px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white hover:bg-zinc-50 dark:bg-black dark:hover:bg-zinc-900 text-zinc-800 dark:text-zinc-200 font-semibold text-xs flex items-center justify-center gap-2 transition-colors disabled:opacity-50 cursor-pointer"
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
              className="min-h-[44px] flex-1 py-2 px-3.5 rounded-xl bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/50 dark:hover:bg-rose-900/70 text-rose-700 dark:text-rose-400 font-semibold text-xs flex items-center justify-center gap-2 transition-colors disabled:opacity-50 border border-rose-300 dark:border-rose-800 cursor-pointer"
            >
              <Square className="h-3.5 w-3.5 stroke-[2.5] fill-none" aria-hidden="true" />
              <span>{isStopping ? "Stopping run..." : "Stop run"}</span>
            </button>
          )}
        </div>
      )}

      {(isPaused || isParked) && (onResumeRun || onRestartRun) && (
        <div className="flex items-center gap-2">
          {onResumeRun && (
            <button
              type="button"
              onClick={onResumeRun}
              className="min-h-[44px] flex-1 py-2 px-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Resume run</span>
            </button>
          )}
          {onRestartRun && (
            <button
              type="button"
              onClick={onRestartRun}
              className="min-h-[44px] py-2 px-3.5 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white hover:bg-zinc-50 dark:bg-black dark:hover:bg-zinc-900 text-zinc-800 dark:text-zinc-200 font-semibold text-xs flex items-center justify-center gap-2 transition-colors cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Restart</span>
            </button>
          )}
        </div>
      )}

      {isCompleted && onDeployRun && (
        <button
          type="button"
          data-testid="merge-rollout-btn"
          disabled={!isSelfDeployEnabled}
          onClick={() => onDeployRun(task.taskId)}
          className="min-h-[44px] w-full py-2 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold text-xs flex items-center justify-center gap-2 transition-colors cursor-pointer"
          title={
            isSelfDeployEnabled
              ? "Merge verified branch to develop and roll out"
              : "Enable Self-Deploy in Settings to unlock rollout"
          }
        >
          <span>Merge to develop &amp; Rollout</span>
        </button>
      )}
    </div>
  );
}
