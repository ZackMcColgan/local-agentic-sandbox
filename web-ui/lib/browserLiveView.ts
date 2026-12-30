/**
 * Pure helpers for Browser Live View UI (coordinate mapping, keyboard mapping,
 * session state derivation, and browser-ops audit feed formatting).
 */

export type LiveSessionState =
  "idle" | "agent_acting" | "waiting_approval" | "handoff" | "owner_takeover";

export interface LiveAuditActionItem {
  ts: string;
  tool: string;
  action?: string;
  domain?: string;
  url?: string;
  elementRef?: string;
  elementName?: string;
  gated?: boolean;
  decision?: "auto_allowed" | "approved" | "denied" | "blocked";
  outcome?: "ok" | "error" | "blocked";
  error?: string;
}

export interface LiveFrameData {
  seq: number;
  ts: number;
  mimeType: "image/jpeg";
  data: string;
  bytes: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  url: string;
  title: string;
  tabId: string;
  privacyBlurred: boolean;
  droppedFrames?: number;
}

export interface ViewportRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CdpLiveInputPayload {
  kind: "mouse" | "wheel" | "key" | "text";
  type?:
    | "mousePressed"
    | "mouseReleased"
    | "mouseMoved"
    | "mouseWheel"
    | "keyDown"
    | "keyUp"
    | "rawKeyDown"
    | "char";
  x?: number;
  y?: number;
  button?: "none" | "left" | "middle" | "right";
  buttons?: number;
  clickCount?: number;
  modifiers?: number;
  deltaX?: number;
  deltaY?: number;
  key?: string;
  code?: string;
  text?: string;
  unmodifiedText?: string;
  windowsVirtualKeyCode?: number;
  nativeVirtualKeyCode?: number;
}

/**
 * Translates a browser pointer client position relative to the rendered live frame
 * bounding box into exact Chromium viewport coordinates (e.g. 1280x800).
 */
export function mapClientPointToViewport(
  clientX: number,
  clientY: number,
  rect: ViewportRectLike,
  viewportWidth = 1280,
  viewportHeight = 800
): { x: number; y: number } {
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return { x: 0, y: 0 };
  }
  const relX = (clientX - rect.left) / rect.width;
  const relY = (clientY - rect.top) / rect.height;
  const clampedX = Math.max(0, Math.min(1, relX));
  const clampedY = Math.max(0, Math.min(1, relY));
  return {
    x: Math.round(clampedX * viewportWidth),
    y: Math.round(clampedY * viewportHeight),
  };
}

/**
 * Computes CDP modifier bitmask (Alt=1, Ctrl=2, Meta=4, Shift=8).
 */
export function computeCdpModifiers(e: {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): number {
  let mask = 0;
  if (e.altKey) mask |= 1;
  if (e.ctrlKey) mask |= 2;
  if (e.metaKey) mask |= 4;
  if (e.shiftKey) mask |= 8;
  return mask;
}

export function mapMouseButtonToCdp(button: number): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

const SPECIAL_KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

/**
 * Translates a DOM KeyboardEvent-like object into a CDP Input.dispatchKeyEvent payload.
 * Never logs or persists keystrokes.
 */
export function buildCdpKeyPayload(
  phase: "keyDown" | "keyUp",
  e: {
    key: string;
    code?: string;
    keyCode?: number;
    altKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
  }
): CdpLiveInputPayload {
  const modifiers = computeCdpModifiers(e);
  const isPrintable =
    phase === "keyDown" && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
  const vk =
    SPECIAL_KEY_CODES[e.key] ??
    (typeof e.keyCode === "number" && e.keyCode > 0 ? e.keyCode : undefined);

  return {
    kind: "key",
    type: phase,
    key: e.key,
    ...(e.code ? { code: e.code } : {}),
    ...(isPrintable ? { text: e.key, unmodifiedText: e.key } : {}),
    ...(vk !== undefined ? { windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } : {}),
    modifiers,
  };
}

export interface LiveStateBadgeDescriptor {
  state: LiveSessionState;
  label: string;
  description: string;
  pulse: boolean;
}

export function describeLiveSessionState(opts: {
  sessionState: LiveSessionState;
  hasPendingApproval: boolean;
  hasHandoff: boolean;
  privacyBlurred: boolean;
}): LiveStateBadgeDescriptor {
  if (opts.sessionState === "owner_takeover") {
    return {
      state: "owner_takeover",
      label: "Owner takeover",
      description: "Agent paused — your mouse and keyboard control the browser directly.",
      pulse: false,
    };
  }
  if (opts.sessionState === "handoff" || opts.hasHandoff) {
    return {
      state: "handoff",
      label: opts.privacyBlurred ? "Credential handoff" : "Handoff paused",
      description: opts.privacyBlurred
        ? "Frame paused and blurred for credential entry."
        : "Agent paused awaiting owner action.",
      pulse: false,
    };
  }
  if (opts.hasPendingApproval || opts.sessionState === "waiting_approval") {
    return {
      state: "waiting_approval",
      label: "Waiting approval",
      description: "Action gated — review and approve or deny below.",
      pulse: false,
    };
  }
  if (opts.sessionState === "agent_acting") {
    return {
      state: "agent_acting",
      label: "Agent acting",
      description: "Watching live Chromium session.",
      pulse: true,
    };
  }
  return {
    state: "idle",
    label: "Idle",
    description: "No active browser session for this thread.",
    pulse: false,
  };
}

export function formatLiveActionSummary(item: LiveAuditActionItem): {
  verb: string;
  target: string;
  refLabel?: string;
} {
  if (item.tool === "browser_live") {
    if (item.action === "takeover_start") {
      return { verb: "Takeover started", target: item.domain || item.url || "live session" };
    }
    if (item.action === "takeover_end") {
      return { verb: "Takeover resumed", target: item.domain || item.url || "live session" };
    }
  }
  if (item.tool === "browser_navigate") {
    return { verb: "navigate", target: item.url || item.domain || "(page)" };
  }
  if (item.tool === "browser_act") {
    const verb = item.action || "act";
    const target = item.elementName ? `"${item.elementName}"` : item.domain || "";
    return {
      verb,
      target,
      ...(item.elementRef ? { refLabel: item.elementRef } : {}),
    };
  }
  if (item.tool === "browser_session") {
    return { verb: `session:${item.action || "op"}`, target: item.domain || "" };
  }
  if (item.tool === "browser_tabs") {
    return { verb: `tabs:${item.action || "op"}`, target: item.url || item.domain || "" };
  }
  return {
    verb: item.tool.replace(/^browser_/, ""),
    target: item.elementName || item.url || item.domain || "",
    ...(item.elementRef ? { refLabel: item.elementRef } : {}),
  };
}
