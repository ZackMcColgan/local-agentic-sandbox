/**
 * Pure UI rendering bindings for the server-computed stall-state and
 * builder-activity contract.
 *
 * API-boundary split (2026-12-06): the backend owns stall detection and emits
 * canonical server state (`stall_state` when available, or server-computed
 * `thread.liveness` + `builderActivity`). This module performs ZERO UI-side
 * stall threshold math (no client timers or timeout comparisons).
 */

import type { BuilderActivityHeartbeat } from "./subagents/builderActivity";
import type { ThreadLiveness } from "./threads/types";

export type StallState = "active_thinking" | "active_tool" | "no_edit_warning" | "stalled_dead";

const VALID_STALL_STATES: ReadonlySet<string> = new Set([
  "active_thinking",
  "active_tool",
  "no_edit_warning",
  "stalled_dead",
]);

export function normalizeStallState(raw: unknown): StallState | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return VALID_STALL_STATES.has(trimmed) ? (trimmed as StallState) : null;
}

export interface ServerStallInput {
  isRunning: boolean;
  stallState?: StallState | null;
  liveness?: ThreadLiveness | null;
  builderActivity?: BuilderActivityHeartbeat | null;
}

export interface ServerStallPresentation {
  /** True only when the server explicitly reports a dead/stalled run. */
  isStalled: boolean;
  /** Rose stall badge label when server reports stalled; null otherwise. */
  stallLabel: string | null;
  /** Non-fatal server warning label (e.g. no_edit_warning); null otherwise. */
  warningLabel: string | null;
  /** Human-readable current builder action from the server heartbeat, if any. */
  activityLabel: string | null;
}

function basename(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || filePath;
}

function clampLabel(text: string, maxLen = 72): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

/**
 * Formats a server-emitted BuilderActivityHeartbeat into a concise verb-first
 * action label for the header now-line and active milestone row.
 */
export function formatBuilderActivityAction(hb?: BuilderActivityHeartbeat | null): string | null {
  if (!hb) return null;
  const rawActivity = typeof hb.activity === "string" ? hb.activity.trim() : "";
  const target = hb.targetFile ? basename(hb.targetFile) : "";

  if (hb.phase === "thinking") {
    if (rawActivity && !/^analyzing:?\s*$/i.test(rawActivity)) {
      return clampLabel(rawActivity.endsWith("…") ? rawActivity : `${rawActivity}…`);
    }
    return "Thinking…";
  }

  if (rawActivity) {
    return clampLabel(rawActivity.endsWith("…") ? rawActivity : `${rawActivity}…`);
  }

  switch (hb.phase) {
    case "planning":
      return "Planning milestones…";
    case "editing":
      return target ? `Editing ${target}…` : "Editing file…";
    case "patching":
      return target ? `Patching ${target}…` : "Patching file…";
    case "banking":
      return target ? `Banking ${target}…` : "Banking commit…";
    case "testing":
      return "Running tests…";
    case "reviewing":
      return "Reviewing milestone…";
    case "blocked":
      return "Blocked";
    default:
      return null;
  }
}

/**
 * Pure server-state presentation binding with zero UI-side stall math.
 *
 * Precedence:
 * 1. Non-running turns never display live stall or warning states.
 * 2. Explicit canonical server `stallState` (`stall_state`) wins when present.
 * 3. Otherwise binds directly to server-computed `liveness` (`alive` / `stalled` / `settled`)
 *    and `builderActivity`. A run with `liveness === "alive"` or active `stallState`
 *    never renders Stalled.
 */
export function resolveServerStallPresentation(input: ServerStallInput): ServerStallPresentation {
  if (!input.isRunning) {
    return {
      isStalled: false,
      stallLabel: null,
      warningLabel: null,
      activityLabel: null,
    };
  }

  const activityLabel = formatBuilderActivityAction(input.builderActivity);

  if (input.stallState) {
    switch (input.stallState) {
      case "stalled_dead":
        return {
          isStalled: true,
          stallLabel: "Stalled · no heartbeat",
          warningLabel: null,
          activityLabel: null,
        };
      case "no_edit_warning":
        return {
          isStalled: false,
          stallLabel: null,
          warningLabel: "No edits yet",
          activityLabel: activityLabel || "Working…",
        };
      case "active_thinking":
        return {
          isStalled: false,
          stallLabel: null,
          warningLabel: null,
          activityLabel: activityLabel || "Thinking…",
        };
      case "active_tool":
        return {
          isStalled: false,
          stallLabel: null,
          warningLabel: null,
          activityLabel: activityLabel || "Running tool…",
        };
    }
  }

  if (input.liveness === "stalled") {
    return {
      isStalled: true,
      stallLabel: "Stalled · no heartbeat",
      warningLabel: null,
      activityLabel: null,
    };
  }

  return {
    isStalled: false,
    stallLabel: null,
    warningLabel: null,
    activityLabel,
  };
}
