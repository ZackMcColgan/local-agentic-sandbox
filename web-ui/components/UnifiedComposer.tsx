"use client";

import React from "react";
import NextImage from "next/image";
import { FileText, Globe, Paperclip, Send, Square, X } from "lucide-react";
import type { QueueItem } from "@/lib/chatQueue";
import type { AttachedFileItem } from "@/lib/chat/attachments";
import { formatFileSize } from "@/lib/chat/attachments";
import { BrowserDockPill, shouldShowBrowserStrip } from "./browser/BrowserDockPill";
import type { UiBrowserHandoff } from "./ChatStream";

export interface UnifiedComposerProps {
  input: string;
  onInputChange: (value: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onSubmit: () => void;
  onStop: () => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  placeholder?: string;

  isGeneratingOrRunning: boolean;
  isSubmittingSteer: boolean;
  midTurnAction: "queue" | "steer";
  onSelectMidTurnAction: (action: "queue" | "steer") => void;

  composerMode: string;
  autoDeployOnGreen: boolean;
  onAutoDeployChange: (checked: boolean) => void;

  pendingSteers: string[];
  onRemovePendingSteer: (index: number) => void;
  onClearPendingSteers: () => void;

  queueItems: QueueItem[];
  onRemoveQueueItem: (id: string) => void;
  onClearQueue: () => void;

  attachedFiles: AttachedFileItem[];
  onRemoveAttachment: (id: string) => void;

  compactCommandNotice: string | null;

  // Browser dock integration (single unified component)
  browserAvailable: boolean;
  browserPanelOpen: boolean;
  browserIsActing: boolean;
  browserIsTainted?: boolean;
  browserPendingApprovalCount: number;
  browserHandoff: UiBrowserHandoff | null;
  browserActiveUrl?: string | null;
  browserProfileMode: "ephemeral" | "dedicated";
  onOpenBrowser: () => void;
}

/**
 * PR1 Unified Composer (single component):
 * - Queue, Steer, and Send controls are ALWAYS visible (idle and active).
 * - Browser dock collapses to a compact globe icon when idle.
 * - Browser strip mounts ONLY when live (acting), tainted, takeover, or awaiting approval/handoff.
 * - Flat OLED styling: #000 dock canvas, #111 composer card, #262626 hairline border (no boxitis).
 */
export function UnifiedComposer({
  input,
  onInputChange,
  onKeyDown,
  onSubmit,
  onStop,
  textareaRef,
  fileInputRef,
  placeholder,
  isGeneratingOrRunning,
  isSubmittingSteer,
  midTurnAction,
  onSelectMidTurnAction,
  composerMode,
  autoDeployOnGreen,
  onAutoDeployChange,
  pendingSteers,
  onRemovePendingSteer,
  onClearPendingSteers,
  queueItems,
  onRemoveQueueItem,
  onClearQueue,
  attachedFiles,
  onRemoveAttachment,
  compactCommandNotice,
  browserAvailable,
  browserPanelOpen,
  browserIsActing,
  browserIsTainted = false,
  browserPendingApprovalCount,
  browserHandoff,
  browserActiveUrl,
  browserProfileMode,
  onOpenBrowser,
}: UnifiedComposerProps) {
  const showStrip = shouldShowBrowserStrip({
    visible: browserAvailable,
    isOpen: browserPanelOpen,
    isActing: browserIsActing,
    isTainted: browserIsTainted,
    pendingApprovalCount: browserPendingApprovalCount,
    handoff: browserHandoff,
  });

  const showGlobeIcon = browserAvailable && !showStrip && !browserPanelOpen;
  const canSend =
    !isSubmittingSteer &&
    (input.trim().length > 0 || (!isGeneratingOrRunning && attachedFiles.length > 0));

  return (
    <div
      data-testid="unified-composer"
      className="sticky bottom-0 z-20 px-3 pt-2 sm:px-4 pb-[calc(0.625rem+env(safe-area-inset-bottom,0px))] bg-white/95 dark:bg-black/95 border-t border-stone-200/80 dark:border-[#262626] backdrop-blur-md"
    >
      {/* Browser Dock Strip — ONLY live / tainted / takeover / pending approval */}
      <BrowserDockPill
        visible={browserAvailable}
        isOpen={browserPanelOpen}
        isActing={browserIsActing}
        isTainted={browserIsTainted}
        pendingApprovalCount={browserPendingApprovalCount}
        handoff={browserHandoff}
        activeUrl={browserActiveUrl}
        profileMode={browserProfileMode}
        onOpen={onOpenBrowser}
      />

      {/* Pending Steer deck */}
      {pendingSteers.length > 0 && (
        <div
          data-testid="chat-steer-pending-deck"
          className="flex items-center gap-2 pb-2 mb-2 border-b border-stone-200 dark:border-[#262626] max-w-[840px] mx-auto"
        >
          <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 shrink-0 uppercase tracking-wider flex items-center gap-1">
            <span>Steer pending ({pendingSteers.length}):</span>
          </span>
          <div className="flex items-center gap-1.5 flex-1 min-w-0 overflow-x-auto no-scrollbar">
            {pendingSteers.map((st, idx) => (
              <div
                key={idx}
                data-testid="chat-steer-pending-chip"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 text-[11px] font-medium text-emerald-950 dark:text-emerald-200 shrink-0 max-w-[280px]"
              >
                <span className="truncate" title={st}>
                  {st}
                </span>
                <span className="text-[9px] text-emerald-700 dark:text-emerald-300 italic shrink-0">
                  (lands at next step)
                </span>
                <button
                  type="button"
                  aria-label={`Remove steer item ${idx + 1}`}
                  onClick={() => onRemovePendingSteer(idx)}
                  className="p-0.5 rounded-full hover:bg-emerald-200 dark:hover:bg-emerald-800 text-emerald-600 dark:text-emerald-400 hover:text-emerald-950 transition-colors"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            data-testid="chat-steer-clear-all"
            onClick={onClearPendingSteers}
            className="text-[11px] text-stone-600 hover:text-rose-600 dark:text-[#9ca3af] dark:hover:text-[#f87171] underline shrink-0 px-1"
          >
            Clear all
          </button>
        </div>
      )}

      {/* Queue deck */}
      {queueItems.length > 0 && (
        <div
          data-testid="chat-queue-deck"
          className="flex items-center gap-2 pb-2 mb-2 border-b border-stone-200 dark:border-[#262626] max-w-[840px] mx-auto"
        >
          <span className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 shrink-0 uppercase tracking-wider flex items-center gap-1">
            <span>Queue ({queueItems.length}):</span>
          </span>
          <div className="flex items-center gap-1.5 flex-1 min-w-0 overflow-x-auto no-scrollbar">
            {queueItems.map((item, idx) => (
              <div
                key={item.id}
                data-testid="chat-queue-chip"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-[11px] font-medium text-emerald-950 dark:text-emerald-200 shrink-0 max-w-[220px]"
              >
                <span className="truncate" title={item.text}>
                  {idx + 1}. {item.text}
                </span>
                <button
                  type="button"
                  aria-label={`Remove queued item ${idx + 1}`}
                  onClick={() => onRemoveQueueItem(item.id)}
                  className="p-0.5 rounded-full hover:bg-emerald-200 dark:hover:bg-emerald-800 text-emerald-600 dark:text-emerald-400 hover:text-emerald-950 transition-colors"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            data-testid="chat-queue-clear-all"
            onClick={onClearQueue}
            className="text-[11px] text-stone-600 hover:text-rose-600 dark:text-[#9ca3af] dark:hover:text-[#f87171] underline shrink-0 px-1"
          >
            Clear all
          </button>
        </div>
      )}

      {/* Attachment chips */}
      {attachedFiles.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pb-2 mb-2 border-b border-stone-200 dark:border-[#262626] max-w-[840px] mx-auto">
          {attachedFiles.map((att) => (
            <div
              key={att.id}
              className="group relative flex items-center gap-1.5 p-1.5 pr-2.5 rounded-xl bg-stone-100 dark:bg-[#181818] border border-stone-200 dark:border-[#262626] text-xs"
            >
              {att.isImage && att.previewUrl ? (
                <NextImage
                  src={att.previewUrl}
                  alt={att.name}
                  width={24}
                  height={24}
                  unoptimized
                  className="h-6 w-6 rounded-lg object-cover border border-stone-200 dark:border-[#262626]"
                />
              ) : (
                <FileText className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              )}
              <div className="flex flex-col">
                <span className="max-w-[130px] truncate font-medium text-[11px] text-stone-800 dark:text-[#e5e7eb]">
                  {att.name}
                </span>
                <span className="text-[9px] text-stone-600 dark:text-[#9ca3af] font-mono">
                  {formatFileSize(att.size)}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onRemoveAttachment(att.id)}
                className="p-1 rounded-md hover:bg-stone-200 dark:hover:bg-[#222222] text-stone-600 dark:text-[#9ca3af] hover:text-rose-600 dark:hover:text-[#f87171] transition-colors ml-1"
                title="Remove file"
                aria-label={`Remove ${att.name}`}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* In-place /compact notice */}
      {compactCommandNotice && (
        <div
          data-testid="compact-command-notice"
          className="mb-2 max-w-[840px] mx-auto flex items-center gap-2 px-3 py-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 text-emerald-800 dark:text-emerald-200 text-xs font-medium"
        >
          <span>{compactCommandNotice}</span>
        </div>
      )}

      {/* Single flat composer card (#111 dark, #262626 hairline, no nested boxes) */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
        className="max-w-[840px] mx-auto rounded-2xl bg-white dark:bg-[#111111] border border-stone-200 dark:border-[#262626] px-2.5 pt-2 pb-2 transition-colors focus-within:border-emerald-500"
      >
        <textarea
          ref={textareaRef}
          value={input}
          onChange={(e) => {
            onInputChange(e.target.value);
            if (e.target.style) {
              e.target.style.height = "auto";
              e.target.style.height = `${Math.min(e.target.scrollHeight, 140)}px`;
            }
          }}
          onKeyDown={onKeyDown}
          rows={1}
          placeholder={placeholder || "Describe the engineering task…"}
          className="w-full bg-transparent border-0 focus:outline-none focus:ring-0 text-[15px] sm:text-sm text-stone-900 dark:text-[#e5e7eb] placeholder:text-stone-500 dark:placeholder:text-[#9ca3af] resize-none px-1.5 py-1 leading-relaxed min-h-[40px] sm:min-h-[56px] max-h-[140px]"
        />

        {/* Controls row: Paperclip + Idle Browser Globe on left | Queue/Steer/Send ALWAYS visible on right */}
        <div className="flex items-center justify-between gap-2 pt-1.5 mt-0.5 border-t border-stone-200/70 dark:border-[#262626]/80">
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="h-10 w-10 rounded-xl text-stone-600 hover:text-emerald-700 dark:text-[#9ca3af] dark:hover:text-emerald-400 hover:bg-stone-100 dark:hover:bg-[#181818] transition-colors shrink-0 flex items-center justify-center"
              title="Attach files (image/*,.pdf,.md,.txt,.drawio,.xml,.json,.csv)"
              aria-label="Attach files"
            >
              <Paperclip className="h-[18px] w-[18px] rotate-45" />
            </button>

            {showGlobeIcon && (
              <button
                type="button"
                data-testid="browser-dock-globe-btn"
                onClick={onOpenBrowser}
                className="h-10 w-10 rounded-xl text-stone-600 hover:text-emerald-700 dark:text-[#9ca3af] dark:hover:text-emerald-400 hover:bg-stone-100 dark:hover:bg-[#181818] transition-colors shrink-0 flex items-center justify-center"
                title={`Open browser view (${browserProfileMode === "dedicated" ? "Dedicated" : "Ephemeral"} profile)`}
                aria-label="Open browser view"
              >
                <Globe className="h-[18px] w-[18px]" aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            {/* Queue / Steer selector — ALWAYS visible (idle and active) */}
            <div
              role="radiogroup"
              aria-label="Mid-Turn Action Selector"
              data-testid="composer-mode-group"
              className="inline-flex items-center rounded-xl p-0.5 bg-stone-100 dark:bg-[#181818] text-[12px] font-medium select-none shrink-0"
            >
              <button
                type="button"
                role="radio"
                data-testid="composer-queue-btn"
                aria-checked={midTurnAction === "queue"}
                onClick={() => onSelectMidTurnAction("queue")}
                className={`min-h-[36px] px-2.5 rounded-[10px] transition-colors whitespace-nowrap ${
                  midTurnAction === "queue"
                    ? "bg-white dark:bg-[#111111] text-emerald-700 dark:text-emerald-400 font-semibold"
                    : "text-stone-600 dark:text-[#9ca3af] hover:text-stone-900 dark:hover:text-[#e5e7eb]"
                }`}
                title="Queue next message for when the current turn finishes"
              >
                Queue
              </button>
              <button
                type="button"
                role="radio"
                data-testid="composer-steer-btn"
                aria-checked={midTurnAction === "steer"}
                onClick={() => onSelectMidTurnAction("steer")}
                className={`min-h-[36px] px-2.5 rounded-[10px] transition-colors whitespace-nowrap ${
                  midTurnAction === "steer"
                    ? "bg-white dark:bg-[#111111] text-emerald-700 dark:text-emerald-400 font-semibold"
                    : "text-stone-600 dark:text-[#9ca3af] hover:text-stone-900 dark:hover:text-[#e5e7eb]"
                }`}
                title="Steer the active turn mid-flight"
              >
                Steer
              </button>
            </div>

            {(composerMode === "build" || input.trim().toLowerCase().startsWith("/build ")) && (
              <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-stone-600 dark:text-[#9ca3af] cursor-pointer select-none px-1 shrink-0">
                <input
                  type="checkbox"
                  checked={autoDeployOnGreen}
                  onChange={(e) => onAutoDeployChange(e.target.checked)}
                  className="rounded border-stone-300 dark:border-[#262626] text-emerald-600 focus:ring-emerald-500 h-3.5 w-3.5"
                />
                <span className="hidden sm:inline">Auto-Deploy on Green Gate</span>
                <span className="sm:hidden">Auto</span>
              </label>
            )}

            {isGeneratingOrRunning && (
              <button
                type="button"
                onClick={onStop}
                data-testid="stop-button"
                className="h-10 w-10 rounded-xl bg-stone-900 dark:bg-[#e5e7eb] hover:bg-black dark:hover:bg-white text-white dark:text-black flex items-center justify-center active:scale-95 transition-all shrink-0"
                title="Stop generation / halt workers"
                aria-label="Stop generation"
              >
                <Square className="h-3.5 w-3.5 fill-current stroke-none" />
              </button>
            )}

            {/* Send button — ALWAYS visible (idle and active) */}
            <button
              type="submit"
              disabled={!canSend}
              data-testid="send-button"
              className={`h-10 w-10 rounded-xl flex items-center justify-center active:scale-95 disabled:opacity-40 disabled:pointer-events-none transition-all shrink-0 ${
                isGeneratingOrRunning && midTurnAction === "steer"
                  ? "bg-emerald-600 hover:bg-emerald-500 text-white dark:bg-emerald-400 dark:hover:bg-emerald-300 dark:text-black"
                  : "bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-400 text-white dark:text-black"
              }`}
              title={
                isGeneratingOrRunning
                  ? midTurnAction === "steer"
                    ? "Submit steer to current turn"
                    : "Enqueue message for after turn"
                  : "Send message"
              }
              aria-label={
                isGeneratingOrRunning
                  ? midTurnAction === "steer"
                    ? "Submit steer"
                    : "Enqueue message"
                  : "Send message"
              }
            >
              <Send className="h-4 w-4 fill-current ml-0.5" />
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
