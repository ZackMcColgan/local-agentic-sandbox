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

export type BrowserSurfaceVisualState =
  | "idle"
  | "acting"
  | "waiting_approval"
  | "owner_takeover"
  | "handoff"
  | "error";

export interface BrowserSurfaceHeaderModel {
  visualState: BrowserSurfaceVisualState;
  dotTone: "emerald" | "amber" | "rose" | "neutral";
  dotPulse: boolean;
  title: string;
  subtitle: string;
  frameBadge: {
    label: "LIVE" | "PAUSED" | "ERROR";
    tone: "emerald" | "amber" | "rose";
    pulse: boolean;
  } | null;
}

export function formatCompactUrl(url: string | null | undefined): {
  display: string;
  host: string;
  isHttps: boolean;
} {
  const raw = typeof url === "string" ? url.trim() : "";
  if (!raw) {
    return { display: "", host: "", isHttps: false };
  }
  try {
    const parsed = new URL(raw);
    const isHttps = parsed.protocol === "https:";
    const host = parsed.hostname.replace(/^www\./i, "");
    const pathAndQuery = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}`;
    const display = `${host}${pathAndQuery}`;
    return { display, host, isHttps };
  } catch {
    const cleaned = raw.replace(/^https?:\/\//i, "").replace(/^www\./i, "");
    const slashIdx = cleaned.indexOf("/");
    const host = slashIdx >= 0 ? cleaned.slice(0, slashIdx) : cleaned;
    return { display: cleaned, host, isHttps: /^https:\/\//i.test(raw) };
  }
}

export function formatElapsedCompact(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function deriveBrowserSurfaceHeader(opts: {
  sessionState: LiveSessionState;
  hasPendingApproval: boolean;
  hasHandoff: boolean;
  privacyBlurred: boolean;
  hasError?: boolean;
  errorSummary?: string | null;
  profileMode: "ephemeral" | "dedicated";
  url?: string | null;
}): BrowserSurfaceHeaderModel {
  const profileLabel = opts.profileMode === "dedicated" ? "Dedicated profile" : "Ephemeral profile";
  const { host } = formatCompactUrl(opts.url);

  if (opts.sessionState === "owner_takeover") {
    return {
      visualState: "owner_takeover",
      dotTone: "emerald",
      dotPulse: false,
      title: "You're in control",
      subtitle: host ? `${profileLabel} · ${host}` : `${profileLabel} · live control`,
      frameBadge: { label: "LIVE", tone: "emerald", pulse: false },
    };
  }

  if (opts.sessionState === "handoff" || opts.hasHandoff) {
    return {
      visualState: "handoff",
      dotTone: "amber",
      dotPulse: false,
      title: opts.privacyBlurred ? "Private entry" : "Paused for you",
      subtitle: opts.privacyBlurred
        ? "Paused · screen hidden for privacy"
        : "Paused · finish step then resume",
      frameBadge: { label: "PAUSED", tone: "amber", pulse: false },
    };
  }

  if (opts.hasPendingApproval || opts.sessionState === "waiting_approval") {
    return {
      visualState: "waiting_approval",
      dotTone: "amber",
      dotPulse: false,
      title: "Needs your call",
      subtitle: "Paused · nothing sent yet",
      frameBadge: { label: "PAUSED", tone: "amber", pulse: false },
    };
  }

  if (opts.hasError) {
    return {
      visualState: "error",
      dotTone: "rose",
      dotPulse: false,
      title: "Browser issue",
      subtitle: opts.errorSummary?.trim() || "Connection interrupted · retry or take over",
      frameBadge: { label: "ERROR", tone: "rose", pulse: false },
    };
  }

  if (opts.sessionState === "agent_acting") {
    return {
      visualState: "acting",
      dotTone: "emerald",
      dotPulse: true,
      title: "Browsing",
      subtitle: host ? `${profileLabel} · ${host}` : `${profileLabel} · starting…`,
      frameBadge: { label: "LIVE", tone: "emerald", pulse: true },
    };
  }

  return {
    visualState: "idle",
    dotTone: "neutral",
    dotPulse: false,
    title: "Browser ready",
    subtitle: `${profileLabel} · no active page`,
    frameBadge: null,
  };
}

export interface QuietActionLine {
  text: string;
  isError: boolean;
  refLabel?: string;
}

export function formatQuietActionLine(item: LiveAuditActionItem): QuietActionLine {
  const isError = item.outcome === "error" || item.outcome === "blocked";
  const cleanHost = item.domain?.replace(/^www\./i, "") || formatCompactUrl(item.url).host;

  if (item.tool === "browser_live") {
    if (item.action === "takeover_start") {
      return { text: "Took over browser", isError: false };
    }
    if (item.action === "takeover_end") {
      return { text: "Resumed agent", isError: false };
    }
  }

  if (item.tool === "browser_navigate") {
    const dest = cleanHost || formatCompactUrl(item.url).display || "page";
    return {
      text: isError ? `Could not open ${dest}` : `Opened ${dest}`,
      isError,
    };
  }

  if (item.tool === "browser_snapshot") {
    return {
      text: isError ? "Could not read page" : "Read page content",
      isError,
    };
  }

  if (item.tool === "browser_screenshot") {
    return {
      text: isError ? "Could not capture view" : "Captured page view",
      isError,
    };
  }

  if (item.tool === "browser_act") {
    const name = item.elementName?.trim();
    const act = (item.action || "act").toLowerCase();
    let label: string;
    if (act === "click") {
      label = name ? `Clicked ${name}` : "Clicked element";
    } else if (act === "type") {
      label = name ? `Filled ${name}` : "Filled field";
    } else if (act === "press") {
      label = name ? `Submitted ${name}` : "Pressed key";
    } else if (act === "scroll") {
      label = "Scrolled page";
    } else if (act === "select") {
      label = name ? `Selected ${name}` : "Selected option";
    } else if (act === "hover") {
      label = name ? `Hovered ${name}` : "Hovered element";
    } else if (act === "upload") {
      label = "Uploaded file";
    } else {
      label = name ? `${act} ${name}` : `Performed ${act}`;
    }
    return {
      text: isError ? `Blocked: ${label}` : label,
      isError,
      ...(item.elementRef ? { refLabel: item.elementRef } : {}),
    };
  }

  const fallback = formatLiveActionSummary(item);
  const combined = fallback.target ? `${fallback.verb} ${fallback.target}` : fallback.verb;
  return {
    text: isError ? `Failed: ${combined}` : combined,
    isError,
    ...(fallback.refLabel ? { refLabel: fallback.refLabel } : {}),
  };
}

export function deriveBrowserStatusLine(opts: {
  visualState: BrowserSurfaceVisualState;
  recentActions: LiveAuditActionItem[];
  pageTitle?: string | null;
  url?: string | null;
  elapsedSeconds?: number;
}): { primary: string; meta: string } | null {
  if (opts.visualState !== "acting") return null;
  const stepNum = Math.max(1, opts.recentActions.length);
  const latest = opts.recentActions[opts.recentActions.length - 1];
  const { host } = formatCompactUrl(opts.url);

  let primary = "Browsing page";
  if (latest) {
    if (latest.tool === "browser_navigate") {
      primary = host ? `Reading ${host}` : "Loading page";
    } else if (latest.tool === "browser_snapshot") {
      primary = opts.pageTitle ? `Reading ${opts.pageTitle}` : "Reading page content";
    } else if (latest.tool === "browser_act") {
      const name = latest.elementName?.trim();
      const act = (latest.action || "").toLowerCase();
      if (act === "click") primary = name ? `Opening ${name}` : "Interacting with page";
      else if (act === "type") primary = name ? `Filling ${name}` : "Entering details";
      else if (act === "scroll") primary = "Scanning further down";
      else primary = formatQuietActionLine(latest).text;
    } else {
      primary = formatQuietActionLine(latest).text;
    }
  } else if (opts.pageTitle) {
    primary = `Reading ${opts.pageTitle}`;
  } else if (host) {
    primary = `Opening ${host}`;
  }

  const elapsed =
    typeof opts.elapsedSeconds === "number" && opts.elapsedSeconds > 0
      ? ` · ${formatElapsedCompact(opts.elapsedSeconds)}`
      : "";

  return {
    primary,
    meta: `step ${stepNum}${elapsed}`,
  };
}

export interface ApprovalPresentationInput {
  tool: string;
  category?: string;
  riskReason: string;
  targetDomain?: string;
  targetUrl?: string;
  elementName?: string;
  args?: Record<string, unknown>;
}

export interface ApprovalPresentation {
  title: string;
  body: string;
  reassurance: string;
  primaryLabel: string;
  secondaryLabel: string;
  allowSessionLabel?: string;
  isDestructive: boolean;
  isBrowserTool: boolean;
  detailsText?: string;
}

const ORDER_INTENT_RE = /\b(place\s+order|order|checkout|pay|buy|purchase|charge|book|reserve)\b/i;
const SEND_INTENT_RE = /\b(send|post|publish|reply|email|submit\s+message|tweet)\b/i;
const DELETE_INTENT_RE = /\b(delete|remove|cancel|unsubscribe|revoke|erase|destroy)\b/i;

export function formatApprovalPresentation(
  approval: ApprovalPresentationInput
): ApprovalPresentation {
  const isBrowserTool = String(approval.tool || "").startsWith("browser_");
  const domain = approval.targetDomain?.replace(/^www\./i, "") || "";
  const signalText = `${approval.elementName || ""} ${approval.riskReason || ""} ${approval.targetUrl || ""}`;
  const isOrder = ORDER_INTENT_RE.test(signalText);
  const isSend = !isOrder && SEND_INTENT_RE.test(signalText);
  const isDelete = DELETE_INTENT_RE.test(signalText) || Boolean(approval.args?.recursive);

  const rawDetail =
    approval.args?.command ||
    approval.args?.path ||
    approval.targetUrl ||
    approval.args?.url ||
    approval.args?.filePath;
  const detailsText = rawDetail ? String(rawDetail) : undefined;

  if (approval.category === "cross_domain_navigation") {
    return {
      title: domain ? `Open ${domain}?` : "Open external site?",
      body: approval.riskReason || "This page wants to open a site outside your current session.",
      reassurance: "Nothing loaded from this site yet.",
      primaryLabel: "Allow once",
      secondaryLabel: "Not now",
      ...(domain ? { allowSessionLabel: `Allow ${domain} for session` } : {}),
      isDestructive: false,
      isBrowserTool,
      detailsText,
    };
  }

  if (approval.category === "file_upload") {
    return {
      title: domain ? `Upload file to ${domain}?` : "Upload this file?",
      body: approval.riskReason || "This step shares a local file with the website.",
      reassurance: "Nothing sent yet — files are only uploaded with your approval.",
      primaryLabel: "Upload file",
      secondaryLabel: "Not now",
      isDestructive: false,
      isBrowserTool,
      detailsText,
    };
  }

  if (approval.category === "cross_lane_taint") {
    return {
      title: "Run host action after web read?",
      body:
        approval.riskReason ||
        "This step runs on your computer after reading an external web page.",
      reassurance: "Nothing has run yet — review before approving.",
      primaryLabel: "Approve",
      secondaryLabel: "Not now",
      isDestructive: isDelete,
      isBrowserTool,
      detailsText,
    };
  }

  if (approval.category === "form_submit" || isBrowserTool) {
    if (isOrder) {
      return {
        title: "Place this order?",
        body:
          approval.riskReason ||
          "This is the only kind of step that stops for you: spending, sending, or deleting.",
        reassurance: "Nothing sent yet — this step pauses before spending, sending, or deleting.",
        primaryLabel: "Place order",
        secondaryLabel: "Not now",
        isDestructive: false,
        isBrowserTool,
        detailsText,
      };
    }
    if (isDelete) {
      return {
        title: domain ? `Confirm removal on ${domain}?` : "Confirm this removal?",
        body: approval.riskReason || "This step deletes or cancels something on the page.",
        reassurance: "Nothing sent yet — this step pauses before spending, sending, or deleting.",
        primaryLabel: "Confirm",
        secondaryLabel: "Not now",
        isDestructive: true,
        isBrowserTool,
        detailsText,
      };
    }
    if (isSend) {
      return {
        title: domain ? `Send on ${domain}?` : "Send this now?",
        body: approval.riskReason || "This step sends or publishes information on the page.",
        reassurance: "Nothing sent yet — this step pauses before spending, sending, or deleting.",
        primaryLabel: "Send",
        secondaryLabel: "Not now",
        isDestructive: false,
        isBrowserTool,
        detailsText,
      };
    }
    return {
      title: domain ? `Submit on ${domain}?` : "Submit this action?",
      body: approval.riskReason || "This step submits a form or changes state on the page.",
      reassurance: "Nothing sent yet — review before continuing.",
      primaryLabel: "Continue",
      secondaryLabel: "Not now",
      isDestructive: false,
      isBrowserTool,
      detailsText,
    };
  }

  return {
    title: "Security Approval Required",
    body: approval.riskReason || "This action requires your approval before running.",
    reassurance: "Nothing has run yet.",
    primaryLabel: "Approve",
    secondaryLabel: "Not now",
    isDestructive: isDelete,
    isBrowserTool,
    detailsText,
  };
}
