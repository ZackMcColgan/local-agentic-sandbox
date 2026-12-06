"use client";

import React, { useState, useEffect } from "react";
import { Bot, Cpu, Check, Zap, Brain, X, Power } from "lucide-react";
import {
  getModelProfile,
  isReasoningEffortSupported,
  type ReasoningEffort,
} from "@/config/models";

interface ModelBottomSheetProps {
  isOpen: boolean;
  onClose: () => void;
  selectedModel: string;
  onModelChange: (model: string) => void;
  reasoningEffort: ReasoningEffort;
  onReasoningChange?: (effort: ReasoningEffort) => void;
  onReasoningEffortChange?: (effort: ReasoningEffort) => void;
  installedModels?: string[];
}

export function ModelBottomSheet({
  isOpen,
  onClose,
  selectedModel,
  onModelChange,
  reasoningEffort,
  onReasoningChange,
  onReasoningEffortChange,
  installedModels = [],
}: ModelBottomSheetProps) {
  const [engineStatus, setEngineStatus] = useState<"running" | "stopped" | "starting" | "unknown">(
    "unknown"
  );
  const [engineVramMb, setEngineVramMb] = useState<number | null>(null);
  const [engineModel, setEngineModel] = useState<string | null>(null);
  const [engineName, setEngineName] = useState<string | null>(null);
  const [engineLoading, setEngineLoading] = useState(false);
  const [engineError, setEngineError] = useState<string | null>(null);

  useEffect(() => {
    setEngineError(null);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    let mounted = true;
    fetch("/api/engine", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!mounted || !d) return;
        if (d.status === "running" || d.status === "stopped" || d.status === "starting") {
          setEngineStatus(d.status);
        } else {
          setEngineStatus("unknown");
        }
        setEngineVramMb(typeof d.vram_mb === "number" ? d.vram_mb : null);
        setEngineModel(typeof d.model === "string" && d.model.trim() ? d.model : null);
        setEngineName(typeof d.engine === "string" && d.engine.trim() ? d.engine : null);
      })
      .catch(() => {
        if (mounted) setEngineStatus("unknown");
      });

    return () => {
      mounted = false;
    };
  }, [isOpen]);

  const handleToggleEngine = async () => {
    const action = engineStatus === "running" ? "stop" : "start";
    setEngineLoading(true);
    setEngineError(null);
    try {
      const res = await fetch("/api/engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) {
        setEngineError(data.error || "Engine stop not supported by current runner");
      } else if (data.status) {
        setEngineStatus(data.status);
      } else if (action === "start") {
        setEngineStatus("starting");
      }
    } catch {
      setEngineError("Engine stop not supported by current runner");
    } finally {
      setEngineLoading(false);
    }
  };

  if (!isOpen) return null;

  const handleReasoningChange = (effort: ReasoningEffort) => {
    if (onReasoningChange) onReasoningChange(effort);
    if (onReasoningEffortChange) onReasoningEffortChange(effort);
  };

  const reasoningSupported = isReasoningEffortSupported(selectedModel);

  const effortDescriptions: Record<ReasoningEffort, string> = {
    low: "Fast — minimal latency, low reasoning.",
    medium: "Balanced — moderate reasoning for legacy profiles.",
    high: "High — standing quality level and native engine default.",
    xhigh: "Deep — maximum chain-of-thought exploration.",
  };

  // The roster is whatever the configured engine reports as installed
  // (installedModels, fed by /api/sandbox-status). Preset display metadata
  // only decorates models that are actually installed; a model the engine
  // reports without any preset still appears, so a newly installed model
  // shows up without a code change — and a model the engine does not
  // report never appears as a selectable option.
  const presetDisplay: Record<string, { displayName: string; subtext: string; icon: string }> = {
    "qwen3.8-flash-next-gyro-gyro-s": {
      displayName: "Flash-Next",
      subtext: "Gyro-S · default orchestrator & workers",
      icon: "bot",
    },
    "swift-1.5-qwen3.8-27b-iq3_xs": {
      displayName: "Swift-1.5",
      subtext: "27B MTP · speculative decoding profile",
      icon: "bot",
    },
    "qwen3.8:27b-q3_k_m": {
      displayName: "qwen3.8",
      subtext: "27B · planner & critic",
      icon: "bot",
    },
    "gemma4:e4b": {
      displayName: "gemma4:e4b",
      subtext: "Builder worker",
      icon: "cpu",
    },
  };

  const modelsList: { id: string; displayName: string; subtext: string; icon: string }[] = [];
  const seenModels = new Set<string>();
  for (const raw of installedModels) {
    const m = raw.replace(/:latest$/, "");
    const key = m.toLowerCase();
    if (seenModels.has(key)) continue;
    seenModels.add(key);
    const preset = presetDisplay[key];
    if (preset) {
      modelsList.push({ id: m, ...preset });
      continue;
    }
    const profile = getModelProfile(m);
    if (profile) {
      modelsList.push({
        id: m,
        displayName: profile.name,
        subtext: profile.subtitle ?? "Installed LLM model",
        icon: profile.role === "sub-agent" ? "cpu" : "bot",
      });
    } else {
      modelsList.push({ id: m, displayName: m, subtext: "Installed LLM model", icon: "cpu" });
    }
  }

  const isModelSelected = (id: string, displayName: string) => {
    const normSelected = selectedModel.replace(/:latest$/, "");
    return (
      normSelected === id ||
      normSelected === displayName ||
      selectedModel === id ||
      selectedModel === displayName
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-sm animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Model and thinking effort"
        className="w-full sm:max-w-md bg-stone-50 dark:bg-[#0e0e12] rounded-t-3xl sm:rounded-3xl p-6 shadow-2xl border border-stone-200 dark:border-white/[0.11] animate-in slide-in-from-bottom duration-250 flex flex-col gap-4 max-h-[90vh] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Drag handle */}
        <div className="w-12 h-1.5 bg-stone-300 dark:bg-white/[0.18] rounded-full mx-auto" />

        {/* Title & Close */}
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-bold tracking-tight text-stone-900 dark:text-stone-50">
            Model &amp; thinking effort
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-full text-stone-600 dark:text-stone-400 hover:text-stone-900 dark:hover:text-stone-200 hover:bg-stone-200/70 dark:hover:bg-white/[0.08] transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Scrollable Model section */}
        <div className="flex-1 min-h-0 space-y-2">
          <span className="inline-block px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-[0.1em] bg-stone-200/80 dark:bg-[#1f1f28] text-stone-600 dark:text-stone-400">
            Model
          </span>

          <div className="max-h-[42vh] overflow-y-auto space-y-2 pr-1">
            {modelsList.length === 0 && (
              <p className="text-xs text-zinc-600 dark:text-zinc-400 px-1 py-2">
                No models reported by the engine.
              </p>
            )}
            {modelsList.map((item) => {
              const selected = isModelSelected(item.id, item.displayName);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onModelChange(item.id)}
                  className={`w-full flex items-center justify-between p-3.5 rounded-2xl transition-all text-left ${
                    selected
                      ? "bg-emerald-50 dark:bg-emerald-500/15 border-2 border-emerald-500 shadow-sm"
                      : "bg-white dark:bg-[#15151b] border border-stone-200 dark:border-white/[0.09] hover:border-stone-300 dark:hover:border-white/[0.18]"
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div
                      className={`p-2.5 rounded-full flex items-center justify-center ${
                        selected
                          ? "bg-emerald-100 dark:bg-emerald-500/20 text-emerald-800 dark:text-emerald-300"
                          : "bg-stone-100 dark:bg-[#1f1f28] text-stone-600 dark:text-stone-400"
                      }`}
                    >
                      {item.icon === "bot" ? (
                        <Bot className="h-5 w-5" />
                      ) : (
                        <Cpu className="h-5 w-5" />
                      )}
                    </div>
                    <div>
                      <div className="text-sm font-bold text-stone-900 dark:text-stone-100">
                        {item.displayName}
                      </div>
                      <div className="text-xs text-zinc-600 dark:text-zinc-400">{item.subtext}</div>
                    </div>
                  </div>

                  {selected && (
                    <div className="h-6 w-6 rounded-full bg-emerald-600 dark:bg-emerald-500 text-white dark:text-black flex items-center justify-center shadow-sm">
                      <Check className="h-4 w-4 stroke-[3]" />
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Pinned Sticky Footer: Thinking effort & Done button */}
        <div className="pt-3 border-t border-stone-200/80 dark:border-white/[0.08] space-y-3 shrink-0">
          <div className="flex items-center justify-between">
            <span className="inline-block px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-[0.1em] bg-stone-200/80 dark:bg-[#1f1f28] text-stone-600 dark:text-stone-400">
              Thinking effort
            </span>
            {!reasoningSupported && (
              <span className="text-[10px] text-emerald-700 dark:text-emerald-400 font-mono">
                Not supported by model
              </span>
            )}
          </div>

          <div
            className={`grid grid-cols-4 gap-1 p-1 rounded-2xl bg-stone-200/70 dark:bg-[#15151b] border border-stone-200 dark:border-white/[0.09] ${
              !reasoningSupported ? "opacity-50 pointer-events-none" : ""
            }`}
          >
            {/* Fast */}
            <button
              type="button"
              disabled={!reasoningSupported}
              onClick={() => handleReasoningChange("low")}
              className={`flex items-center justify-center gap-1 py-2 px-2 rounded-xl text-xs font-semibold transition-all ${
                reasoningEffort === "low"
                  ? "bg-emerald-600 dark:bg-emerald-500 text-white dark:text-black shadow-sm"
                  : "text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-stone-100"
              }`}
            >
              <Zap className="h-3.5 w-3.5 shrink-0" />
              <span>Fast</span>
            </button>

            {/* Balanced */}
            <button
              type="button"
              disabled={!reasoningSupported}
              onClick={() => handleReasoningChange("medium")}
              className={`flex items-center justify-center gap-1 py-2 px-2 rounded-xl text-xs font-semibold transition-all ${
                reasoningEffort === "medium"
                  ? "bg-emerald-600 dark:bg-emerald-500 text-white dark:text-black shadow-sm"
                  : "text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-stone-100"
              }`}
            >
              {reasoningEffort === "medium" ? (
                <Check className="h-3.5 w-3.5 stroke-[3] shrink-0" />
              ) : null}
              <span>Balanced</span>
            </button>

            {/* High */}
            <button
              type="button"
              disabled={!reasoningSupported}
              onClick={() => handleReasoningChange("high")}
              className={`flex items-center justify-center gap-1 py-2 px-2 rounded-xl text-xs font-semibold transition-all ${
                reasoningEffort === "high"
                  ? "bg-emerald-600 dark:bg-emerald-500 text-white dark:text-black shadow-sm"
                  : "text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-stone-100"
              }`}
            >
              {reasoningEffort === "high" ? (
                <Check className="h-3.5 w-3.5 stroke-[3] shrink-0" />
              ) : null}
              <span>High</span>
            </button>

            {/* Deep */}
            <button
              type="button"
              disabled={!reasoningSupported}
              onClick={() => handleReasoningChange("xhigh")}
              className={`flex items-center justify-center gap-1 py-2 px-2 rounded-xl text-xs font-semibold transition-all ${
                reasoningEffort === "xhigh"
                  ? "bg-emerald-600 dark:bg-emerald-500 text-white dark:text-black shadow-sm"
                  : "text-stone-600 dark:text-stone-300 hover:text-stone-900 dark:hover:text-stone-100"
              }`}
            >
              <Brain className="h-3.5 w-3.5 shrink-0" />
              <span>Deep</span>
            </button>
          </div>

          <p className="text-xs text-zinc-600 dark:text-zinc-400 pl-1">
            {effortDescriptions[reasoningEffort]}
          </p>

          {/* Engine Management Card */}
          <div className="p-3.5 rounded-2xl bg-white dark:bg-[#15151b] border border-stone-200 dark:border-white/[0.09] flex items-center justify-between">
            <div className="flex flex-col">
              <div className="flex items-center gap-1.5">
                <span
                  className={`h-2.5 w-2.5 rounded-full ${engineStatus === "running" ? "bg-emerald-500 animate-pulse" : "bg-zinc-400"}`}
                />
                <span className="text-xs font-bold text-stone-900 dark:text-stone-100">
                  {engineName ? `${engineName} (host GPU)` : "Engine (host GPU)"}
                </span>
              </div>
              <span className="text-[11px] text-zinc-600 dark:text-zinc-400 mt-0.5">
                {engineStatus === "running"
                  ? [
                      "Running",
                      ...(typeof engineVramMb === "number"
                        ? [
                            engineVramMb >= 1024
                              ? `${(engineVramMb / 1024).toFixed(1)} GB VRAM`
                              : `${engineVramMb} MB VRAM`,
                          ]
                        : []),
                      engineModel || selectedModel || "Unknown model",
                    ].join(" · ")
                  : engineStatus === "starting"
                    ? "Starting…"
                    : engineStatus === "stopped"
                      ? "Stopped"
                      : "Status Unknown"}
              </span>
            </div>
            {engineStatus === "stopped" && (
              <button
                type="button"
                onClick={handleToggleEngine}
                disabled={engineLoading}
                className="min-h-[44px] px-3.5 py-1.5 rounded-xl text-xs font-bold text-white dark:text-black transition-all shadow-xs flex items-center gap-1.5 cursor-pointer bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-400 active:scale-95"
              >
                <Power className="h-3.5 w-3.5" />
                <span>{engineLoading ? "Updating..." : "Start Engine"}</span>
              </button>
            )}
          </div>
          {engineError && (
            <p className="text-[11px] font-medium text-rose-600 dark:text-rose-400 px-1">
              {engineError}
            </p>
          )}

          {/* Done button */}
          <button
            type="button"
            onClick={onClose}
            className="w-full py-3.5 px-6 rounded-2xl bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-400 text-white dark:text-black font-semibold text-sm shadow-md transition-all active:scale-[0.99]"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
