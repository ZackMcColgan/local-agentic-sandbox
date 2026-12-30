"use client";

import React, { useRef, useState } from "react";
import { ChevronDown, GitBranch, Globe, RotateCcw, Terminal } from "lucide-react";
import type { HostCardPresentation, HostCardRunnerState } from "./hostCard";

export interface HostGitActivityItem {
  timestamp: string;
  verb: string;
  repo: string;
  branch: string;
  result: string;
  error?: string;
  prNumber?: number;
  prUrl?: string;
  mergeSha?: string;
}

export interface HostSettingsData {
  hostAccessEnabled: boolean;
  allowUnattendedHostGit: boolean;
  jobChunkingEnabled: boolean;
  /** Board #132 opt-in host file-folder restriction. Default OFF. */
  fileRestrictionEnabled?: boolean;
  /** Owner-entered allowed folders (one per line in the editor). */
  allowedHostPaths?: string[];
  /** Rung 3: Master switch for the host-resident Chromium browser lane. Default ON. */
  browserEnabled?: boolean;
  /** Rung 3: Default to headed Chromium window for interactive chat. Default ON. */
  browserHeadedDefault?: boolean;
  /** Rung 3: Browser profile persistence mode ("dedicated" | "ephemeral"). Default "dedicated". */
  browserProfileMode?: "ephemeral" | "dedicated";
  runnerAvailable: boolean;
  runnerState?: HostCardRunnerState;
  runnerReason?: string;
  recentActivity: HostGitActivityItem[];
}

export interface HostZoneProps {
  hostSettings: HostSettingsData;
  hostPresentation: HostCardPresentation;
  gitActivityExpanded: boolean;
  onToggleHostAccess: () => void;
  onToggleJobChunking: () => void;
  onToggleUnattendedGit: () => void;
  onToggleFileRestriction: () => void;
  onAllowedPathsChange: (rawText: string) => void;
  onToggleGitActivityExpanded: () => void;
  onToggleBrowserEnabled?: () => void;
  onToggleBrowserHeadedDefault?: () => void;
  onBrowserProfileModeChange?: (mode: "ephemeral" | "dedicated") => void;
  onResetBrowserProfile?: () => Promise<{ ok: boolean; message: string }>;
}

export function HostZone({
  hostSettings,
  hostPresentation,
  gitActivityExpanded,
  onToggleHostAccess,
  onToggleJobChunking,
  onToggleUnattendedGit,
  onToggleFileRestriction,
  onAllowedPathsChange,
  onToggleGitActivityExpanded,
  onToggleBrowserEnabled,
  onToggleBrowserHeadedDefault,
  onBrowserProfileModeChange,
  onResetBrowserProfile,
}: HostZoneProps) {
  const resetDialogRef = useRef<HTMLDialogElement | null>(null);
  const [resettingProfile, setResettingProfile] = useState(false);
  const [resetProfileFeedback, setResetProfileFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const browserEnabled = hostSettings.browserEnabled !== false;
  const browserHeadedDefault = hostSettings.browserHeadedDefault !== false;
  const browserProfileMode: "ephemeral" | "dedicated" =
    hostSettings.browserProfileMode === "ephemeral" ? "ephemeral" : "dedicated";

  const handleOpenResetDialog = () => {
    setResetProfileFeedback(null);
    const dlg = resetDialogRef.current;
    if (dlg && typeof dlg.showModal === "function" && !dlg.open) {
      dlg.showModal();
    }
  };

  const handleCloseResetDialog = () => {
    const dlg = resetDialogRef.current;
    if (dlg && dlg.open) {
      dlg.close("cancel");
    }
  };

  const handleConfirmResetProfile = async () => {
    if (!onResetBrowserProfile || resettingProfile) return;
    setResettingProfile(true);
    try {
      const res = await onResetBrowserProfile();
      setResetProfileFeedback(res);
    } catch (err: unknown) {
      setResetProfileFeedback({
        ok: false,
        message: err instanceof Error ? err.message : "Failed to reset browser profile.",
      });
    } finally {
      setResettingProfile(false);
      const dlg = resetDialogRef.current;
      if (dlg && dlg.open) {
        dlg.close("confirmed");
        dlg.returnValue = "";
      }
    }
  };
  const gitActivityNewestFirst = [...(hostSettings.recentActivity || [])].slice(-8).reverse();
  const visibleGitActivity = gitActivityExpanded
    ? gitActivityNewestFirst
    : gitActivityNewestFirst.slice(0, 2);

  return (
    <>
      <h2 className="text-lg font-semibold text-emerald-700 dark:text-emerald-400 mb-3 px-1">
        Host &amp; Unattended Git
      </h2>

      <div className="bg-white dark:bg-zinc-900 rounded-3xl p-5 shadow-sm border border-slate-100 dark:border-zinc-800 space-y-4">
        {/* Primary Global Host Switch */}
        <div className="flex items-center justify-between">
          <div>
            <div className="text-base font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
              <Terminal className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              <span>Host Access</span>
            </div>
            <p
              data-testid="host-access-status-reason"
              className="text-xs text-slate-500 dark:text-zinc-400 mt-1 max-w-sm"
            >
              {hostPresentation.reasonText}
            </p>
          </div>

          {/* Status Badge */}
          <div
            data-testid="host-access-status-badge"
            className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border ${hostPresentation.badgeClass}`}
          >
            <span className={`h-2 w-2 rounded-full ${hostPresentation.dotClass}`} />
            <span>{hostPresentation.badgeLabel}</span>
          </div>
        </div>

        {/* Toggle Switch */}
        <div className="flex items-center justify-between pt-2 border-t border-slate-100 dark:border-zinc-800">
          <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
            Enable Host Access
          </span>
          <button
            type="button"
            role="switch"
            data-testid="host-access-toggle-btn"
            aria-checked={hostSettings.hostAccessEnabled}
            onClick={onToggleHostAccess}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
              hostSettings.hostAccessEnabled
                ? "bg-emerald-600 dark:bg-emerald-500"
                : "bg-slate-300 dark:bg-zinc-700"
            }`}
            title="Toggle host access switch"
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                hostSettings.hostAccessEnabled ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {/* Job Chunking Toggle */}
        <div className="flex items-center justify-between gap-4 pt-3 border-t border-slate-100 dark:border-zinc-800">
          <div>
            <div className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
              Job chunking
            </div>
            <p className="text-xs text-slate-600 dark:text-zinc-400 mt-0.5">
              When off, long jobs run in a single turn without banking checkpoints.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            data-testid="job-chunking-toggle-btn"
            aria-checked={hostSettings.jobChunkingEnabled}
            onClick={onToggleJobChunking}
            className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
              hostSettings.jobChunkingEnabled
                ? "bg-emerald-600 dark:bg-emerald-500"
                : "bg-slate-300 dark:bg-zinc-700"
            }`}
            title="Toggle job chunking switch"
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                hostSettings.jobChunkingEnabled ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        <div className="pt-3 border-t border-slate-100 dark:border-zinc-800" />

        {/* Sub-item: Unattended Host Git */}
        <div className="flex items-center justify-between">
          <div>
            <div className="text-base font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
              <GitBranch className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              <span>Allow unattended host git</span>
            </div>
            <p
              data-testid="host-git-status-reason"
              className="text-xs text-slate-500 dark:text-zinc-400 mt-1 max-w-sm"
            >
              {hostSettings.allowUnattendedHostGit
                ? "Permits explicitly-granted unattended and scheduled chat jobs to perform railed Git operations in the host checkout."
                : "Unattended host Git operations are currently disabled. Default is OFF."}
            </p>
          </div>

          {/* Status Badge */}
          <div
            data-testid="host-git-status-badge"
            className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border ${
              hostSettings.allowUnattendedHostGit && hostSettings.runnerAvailable
                ? "border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400"
                : hostSettings.allowUnattendedHostGit && !hostSettings.runnerAvailable
                  ? "border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40 text-zinc-700 dark:text-zinc-400"
                  : "border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-850 text-slate-600 dark:text-zinc-400"
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                hostSettings.allowUnattendedHostGit && hostSettings.runnerAvailable
                  ? "bg-emerald-500"
                  : hostSettings.allowUnattendedHostGit && !hostSettings.runnerAvailable
                    ? "bg-zinc-500"
                    : "bg-slate-400 dark:bg-zinc-600"
              }`}
            />
            <span>
              {hostSettings.allowUnattendedHostGit
                ? hostSettings.runnerAvailable
                  ? "Active"
                  : "Runner Offline"
                : "Disabled"}
            </span>
          </div>
        </div>

        {/* Toggle Switch */}
        <div className="flex items-center justify-between pt-2 border-t border-slate-100 dark:border-zinc-800">
          <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
            Allow unattended host git
          </span>
          <button
            type="button"
            role="switch"
            data-testid="host-git-toggle-btn"
            aria-checked={hostSettings.allowUnattendedHostGit}
            onClick={onToggleUnattendedGit}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
              hostSettings.allowUnattendedHostGit
                ? "bg-emerald-600 dark:bg-emerald-500"
                : "bg-slate-300 dark:bg-zinc-700"
            }`}
            title="Toggle unattended host git switch"
          >
            <span
              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                hostSettings.allowUnattendedHostGit ? "translate-x-6" : "translate-x-1"
              }`}
            />
          </button>
        </div>

        {/* Board #132: Opt-in Host File Restriction (default OFF, owner-controlled) */}
        <div className="pt-3 border-t border-slate-100 dark:border-zinc-800 space-y-2.5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
                Host file restriction
              </div>
              <p
                data-testid="file-restriction-status-reason"
                className="text-xs text-slate-600 dark:text-zinc-400 mt-0.5 max-w-sm"
              >
                {hostSettings.fileRestrictionEnabled
                  ? "ON: host file tools may only touch the folders listed below. Turn it off at any time to bypass."
                  : "OFF: host file tools are unrestricted. Default is OFF - this is opt-in, never a mandate."}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              data-testid="file-restriction-toggle-btn"
              aria-checked={Boolean(hostSettings.fileRestrictionEnabled)}
              onClick={onToggleFileRestriction}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                hostSettings.fileRestrictionEnabled
                  ? "bg-emerald-600 dark:bg-emerald-500"
                  : "bg-slate-300 dark:bg-zinc-700"
              }`}
              title="Toggle host file restriction switch"
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  hostSettings.fileRestrictionEnabled ? "translate-x-6" : "translate-x-1"
                }`}
              />
            </button>
          </div>

          <div>
            <label
              htmlFor="host-allowed-paths-editor"
              className="text-[11px] font-semibold text-slate-600 dark:text-zinc-400"
            >
              Allowed folders (one absolute path per line)
            </label>
            <textarea
              id="host-allowed-paths-editor"
              data-testid="host-allowed-paths-editor"
              defaultValue={(hostSettings.allowedHostPaths || []).join("\n")}
              onBlur={(e) => onAllowedPathsChange(e.target.value)}
              placeholder="C:\repos\project"
              className="mt-1 w-full rounded-2xl border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-850/60 p-2.5 text-xs font-mono text-slate-800 dark:text-zinc-200 min-h-24 resize-y"
            />
            <p className="text-[11px] text-slate-600 dark:text-zinc-400 mt-1">
              Saved on blur. Only enforced while the toggle above is ON.
            </p>
          </div>
        </div>

        {/* Rung 3: Host-Resident Browser Lane Settings */}
        <div
          data-testid="host-browser-settings-section"
          className="pt-3 border-t border-slate-100 dark:border-zinc-800 space-y-3"
        >
          <div className="flex items-center justify-between">
            <div>
              <div className="text-base font-semibold text-slate-900 dark:text-zinc-100 flex items-center gap-2">
                <Globe className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                <span>Browser Lane</span>
              </div>
              <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1 max-w-sm">
                Isolated Chromium automation profile managed by host-runner. Daily Chrome profile
                and credentials are never touched.
              </p>
            </div>
            <div
              data-testid="browser-lane-status-badge"
              className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border ${
                browserEnabled && hostSettings.runnerAvailable
                  ? "border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400"
                  : "border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-850 text-slate-600 dark:text-zinc-400"
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  browserEnabled && hostSettings.runnerAvailable
                    ? "bg-emerald-500"
                    : "bg-slate-400 dark:bg-zinc-600"
                }`}
              />
              <span>
                {browserEnabled
                  ? hostSettings.runnerAvailable
                    ? browserProfileMode === "dedicated"
                      ? "Dedicated"
                      : "Ephemeral"
                    : "Runner Offline"
                  : "Disabled"}
              </span>
            </div>
          </div>

          {/* Enable Browser Lane */}
          <div className="flex items-center justify-between gap-4 pt-2 border-t border-slate-100 dark:border-zinc-800">
            <div>
              <div className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
                Enable Browser Lane
              </div>
              <p className="text-xs text-slate-600 dark:text-zinc-400 mt-0.5">
                Allow interactive chat to browse web pages via the isolated Chromium worker.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              data-testid="browser-enabled-toggle-btn"
              aria-checked={browserEnabled}
              onClick={() => onToggleBrowserEnabled?.()}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                browserEnabled
                  ? "bg-emerald-600 dark:bg-emerald-500"
                  : "bg-slate-300 dark:bg-zinc-700"
              }`}
              title="Toggle browser lane switch"
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  browserEnabled ? "translate-x-6" : "translate-x-1"
                }`}
              />
            </button>
          </div>

          {/* Headed Window Default */}
          <div className="flex items-center justify-between gap-4 pt-2 border-t border-slate-100 dark:border-zinc-800">
            <div>
              <div className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
                Headed window by default
              </div>
              <p className="text-xs text-slate-600 dark:text-zinc-400 mt-0.5">
                Open a visible Chromium window for interactive chat so you can watch and take over
                logins or CAPTCHAs without relaunching.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              data-testid="browser-headed-toggle-btn"
              aria-checked={browserHeadedDefault}
              onClick={() => onToggleBrowserHeadedDefault?.()}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                browserHeadedDefault
                  ? "bg-emerald-600 dark:bg-emerald-500"
                  : "bg-slate-300 dark:bg-zinc-700"
              }`}
              title="Toggle headed browser window default"
            >
              <span
                className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                  browserHeadedDefault ? "translate-x-6" : "translate-x-1"
                }`}
              />
            </button>
          </div>

          {/* Profile Mode (2 mutually exclusive options -> visible radio group) */}
          <fieldset className="pt-2 border-t border-slate-100 dark:border-zinc-800 space-y-2">
            <legend className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
              Default Browser Profile Mode
            </legend>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <label
                htmlFor="browser-profile-mode-dedicated"
                className={`flex items-start gap-2.5 p-3 rounded-2xl border cursor-pointer transition-colors ${
                  browserProfileMode === "dedicated"
                    ? "border-emerald-500/60 bg-emerald-50/70 dark:bg-emerald-950/30"
                    : "border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-850/40"
                }`}
              >
                <input
                  id="browser-profile-mode-dedicated"
                  data-testid="browser-profile-mode-dedicated"
                  type="radio"
                  name="browser-profile-mode"
                  value="dedicated"
                  checked={browserProfileMode === "dedicated"}
                  onChange={() => onBrowserProfileModeChange?.("dedicated")}
                  className="mt-0.5 accent-emerald-600"
                />
                <span className="text-xs">
                  <span className="block font-semibold text-slate-900 dark:text-zinc-100">
                    Dedicated profile
                  </span>
                  <span className="block text-[11px] text-slate-600 dark:text-zinc-400 mt-0.5">
                    Isolated persistent profile under
                    local-agentic-sandbox\browser-profiles\default. Preserves owner sign-ins across
                    restarts.
                  </span>
                </span>
              </label>

              <label
                htmlFor="browser-profile-mode-ephemeral"
                className={`flex items-start gap-2.5 p-3 rounded-2xl border cursor-pointer transition-colors ${
                  browserProfileMode === "ephemeral"
                    ? "border-emerald-500/60 bg-emerald-50/70 dark:bg-emerald-950/30"
                    : "border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-850/40"
                }`}
              >
                <input
                  id="browser-profile-mode-ephemeral"
                  data-testid="browser-profile-mode-ephemeral"
                  type="radio"
                  name="browser-profile-mode"
                  value="ephemeral"
                  checked={browserProfileMode === "ephemeral"}
                  onChange={() => onBrowserProfileModeChange?.("ephemeral")}
                  className="mt-0.5 accent-emerald-600"
                />
                <span className="text-xs">
                  <span className="block font-semibold text-slate-900 dark:text-zinc-100">
                    Ephemeral per-session
                  </span>
                  <span className="block text-[11px] text-slate-600 dark:text-zinc-400 mt-0.5">
                    Fresh temporary profile deleted on close. Zero cookie persistence between runs.
                  </span>
                </span>
              </label>
            </div>
          </fieldset>

          {/* Reset Browser Profile (Owner-confirmed native modal <dialog>) */}
          <div className="pt-2 border-t border-slate-100 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
                Reset Browser Profile
              </div>
              <p className="text-[11px] text-slate-600 dark:text-zinc-400 mt-0.5 max-w-sm">
                Deletes only the isolated dedicated automation profile. Daily Chrome and all other
                files remain untouched.
              </p>
            </div>
            <button
              type="button"
              data-testid="reset-browser-profile-btn"
              disabled={resettingProfile || !onResetBrowserProfile}
              onClick={handleOpenResetDialog}
              className="inline-flex items-center gap-1.5 min-h-[36px] px-3 py-1.5 rounded-xl border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-xs font-semibold text-zinc-800 dark:text-zinc-200 transition-colors disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{resettingProfile ? "Resetting..." : "Reset Browser Profile"}</span>
            </button>
          </div>

          {resetProfileFeedback && (
            <div
              role="status"
              aria-live="polite"
              data-testid="reset-browser-profile-feedback"
              className={`text-xs px-3 py-2 rounded-xl border ${
                resetProfileFeedback.ok
                  ? "border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-800 dark:text-emerald-300"
                  : "border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300"
              }`}
            >
              {resetProfileFeedback.message}
            </div>
          )}

          {/* Native modal confirmation <dialog> (Modern Web Guidance: no role/aria-modal, autofocus safe Cancel) */}
          <dialog
            ref={resetDialogRef}
            data-testid="reset-browser-profile-dialog"
            aria-labelledby="reset-browser-profile-dialog-title"
            onClose={() => {
              if (resetDialogRef.current) {
                resetDialogRef.current.returnValue = "";
              }
            }}
            className="rounded-3xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 max-w-md w-[calc(100%-2rem)] shadow-2xl text-slate-900 dark:text-zinc-100 backdrop:bg-black/60 overscroll-contain"
          >
            <h1
              id="reset-browser-profile-dialog-title"
              className="text-base font-bold text-slate-900 dark:text-zinc-100"
            >
              Reset dedicated browser profile?
            </h1>
            <p className="text-xs text-slate-600 dark:text-zinc-400 mt-2 leading-relaxed">
              This closes any active dedicated browser session and deletes only{" "}
              <code className="font-mono text-[11px] bg-slate-100 dark:bg-zinc-800 px-1 py-0.5 rounded">
                %LOCALAPPDATA%\local-agentic-sandbox\browser-profiles\default
              </code>
              . Saved automation cookies and sign-ins will be cleared. Your daily Chrome profile and
              all other host files are never touched.
            </p>
            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                autoFocus
                data-testid="reset-browser-profile-cancel-btn"
                onClick={handleCloseResetDialog}
                className="min-h-[38px] px-4 py-1.5 rounded-xl border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 hover:bg-slate-50 dark:hover:bg-zinc-700 text-xs font-semibold text-slate-700 dark:text-zinc-200 transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="reset-browser-profile-confirm-btn"
                disabled={resettingProfile}
                onClick={handleConfirmResetProfile}
                className="min-h-[38px] px-4 py-1.5 rounded-xl border border-rose-600 bg-rose-600 hover:bg-rose-700 text-xs font-semibold text-white transition-colors disabled:opacity-50"
              >
                {resettingProfile ? "Resetting..." : "Reset Profile"}
              </button>
            </div>
          </dialog>
        </div>

        {/* Recent Unattended Git Activity (Audit Source: bridge git-ops log) */}
        <div className="pt-3 border-t border-slate-100 dark:border-zinc-800 space-y-2.5">
          <div className="text-xs font-semibold text-slate-700 dark:text-zinc-300 flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <Terminal className="h-3.5 w-3.5 text-slate-600 dark:text-zinc-400" />
              <span>Recent Unattended Git Activity</span>
            </div>
            <span className="text-[11px] text-slate-600 dark:text-zinc-400 font-normal">
              {hostSettings.runnerAvailable
                ? "Audit log"
                : "Historical log (runner currently offline)"}
            </span>
          </div>

          {hostSettings.recentActivity && hostSettings.recentActivity.length > 0 ? (
            <div
              data-testid="host-git-activity-list"
              className="space-y-2 max-h-60 overflow-y-auto pr-1"
            >
              {visibleGitActivity.map((item, idx) => (
                <div
                  key={idx}
                  className="p-2.5 rounded-2xl border border-slate-100 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-850/60 text-xs space-y-1"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-semibold text-slate-900 dark:text-zinc-100">
                      {item.verb}
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        item.result === "success"
                          ? "bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300"
                          : "bg-rose-100 dark:bg-rose-950 text-rose-800 dark:text-rose-300"
                      }`}
                    >
                      {item.result.toUpperCase()}
                    </span>
                  </div>

                  <div className="text-[11px] text-slate-500 dark:text-zinc-400 flex items-center gap-2">
                    <span>{item.repo || "local-agentic-sandbox"}</span>
                    <span>·</span>
                    <span className="font-mono text-[10px]">{item.branch}</span>
                    {item.timestamp && (
                      <>
                        <span>·</span>
                        <span>
                          {new Date(item.timestamp).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </span>
                      </>
                    )}
                  </div>

                  {item.prUrl && (
                    <div className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium">
                      PR #{item.prNumber}: {item.prUrl}
                    </div>
                  )}
                  {item.mergeSha && (
                    <div className="text-[10px] font-mono text-slate-600 dark:text-zinc-400">
                      Merge commit: {item.mergeSha.slice(0, 7)}
                    </div>
                  )}
                  {item.error && (
                    <div className="text-[11px] text-rose-600 dark:text-rose-400 font-medium">
                      {item.error}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div
              data-testid="host-git-empty-activity"
              className="text-xs text-slate-600 dark:text-zinc-400 italic p-3 text-center bg-slate-50 dark:bg-zinc-850/40 rounded-2xl border border-dashed border-slate-200 dark:border-zinc-800"
            >
              No unattended git operations recorded yet.
            </div>
          )}
          {gitActivityNewestFirst.length > 2 && (
            <button
              type="button"
              data-testid="host-git-activity-expand-btn"
              onClick={onToggleGitActivityExpanded}
              className="flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:text-emerald-600 dark:hover:text-emerald-300 transition-colors"
            >
              <span>
                {gitActivityExpanded ? "Show less" : `Show all ${gitActivityNewestFirst.length}`}
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 transition-transform ${gitActivityExpanded ? "rotate-180" : ""}`}
              />
            </button>
          )}
        </div>
      </div>
    </>
  );
}
