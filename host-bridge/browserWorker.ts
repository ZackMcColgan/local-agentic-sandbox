/**
 * Supervised Chromium Worker (Rung 1-3 — Dedicated Profile + Headed Takeover)
 *
 * Spawned as a child process by host-bridge/browserManager.ts over stdio JSON-RPC.
 * - Supports isolated dedicated automation profile
 *   (%LOCALAPPDATA%\local-agentic-sandbox\browser-profiles\default) and ephemeral per-session
 *   temporary profiles (deleted cleanly on close). NEVER touches daily Chrome profile.
 * - Forces hardened Chromium Preferences on every launch (credentials_enable_service=false,
 *   profile.password_manager_enabled=false, autofill off, extensions disabled).
 * - Supports headed window mode with bringToFront() for owner Take Over / Resume handoffs.
 * - Enforces SSRF guard on both pre-navigation and Playwright context.route().
 * - Emits compact accessibility-tree snapshots with @eN refs wrapped in
 *   <untrusted_web_content> and strictly bounded by maxChars.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import {
  isBlockedDownloadFilename,
  isCredentialFieldMetadata,
  isDomainAllowed,
  isSensitiveUploadPath,
  normalizeDomainHost,
  type BrowserElementMetadata,
  type BrowserFormFieldSummary,
} from "./browserClassifier";
import {
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_READ_BYTES,
  parseImageDimensions,
} from "./imageRead";
import {
  BLOCKED_SSRF_CODE,
  isLocalHostAllowed,
  isPrivateOrLoopbackHost,
  parseAllowedLoopbackPorts,
  validateUrlForSsrf,
  withDefaultLocalHostAllowlist,
} from "./ssrfGuard";

export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
export const DEFAULT_ACTION_TIMEOUT_MS = 10_000;
export const ACTION_SETTLE_MS = 250;
export const MIN_SCROLL_AMOUNT = 100;
export const MAX_SCROLL_AMOUNT = 3_000;
export const DEFAULT_SCROLL_AMOUNT = 700;

export const DEFAULT_SNAPSHOT_MAX_CHARS = 12_000;
export const MIN_SNAPSHOT_MAX_CHARS = 1_000;
export const MAX_SNAPSHOT_MAX_CHARS = 16_000;
export const MAX_OPEN_TABS = 8;
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 20_000;
export const NAVIGATION_SETTLE_MS = 400;
export const MIN_WAIT_MS = 250;
export const MAX_WAIT_MS = 15_000;
export const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;

export const DEFAULT_SCREENCAST_FPS = 8;
export const MIN_SCREENCAST_FPS = 1;
export const MAX_SCREENCAST_FPS = 10;
export const DEFAULT_SCREENCAST_QUALITY = 65;
export const MIN_SCREENCAST_QUALITY = 20;
export const MAX_SCREENCAST_QUALITY = 85;
export const DEFAULT_SCREENCAST_MAX_WIDTH = 1024;
export const DEFAULT_SCREENCAST_MAX_HEIGHT = 640;
export const MIN_SCREENCAST_WIDTH = 320;
export const MIN_SCREENCAST_HEIGHT = 240;
export const MAX_SCREENCAST_WIDTH = 1280;
export const MAX_SCREENCAST_HEIGHT = 800;
export const MAX_SCREENCAST_FRAME_BYTES = 256 * 1024; // 256 KB JPEG frame budget
export const MAX_WORKER_STDOUT_BACKPRESSURE_BYTES = 512 * 1024; // drop frames if stdout backs up

export interface ScreencastOptions {
  fps?: number;
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
}

export interface LiveInputEvent {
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
  button?: "none" | "left" | "middle" | "right" | "back" | "forward";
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

export function clampScreencastOptions(raw?: ScreencastOptions): Required<ScreencastOptions> {
  const fps =
    typeof raw?.fps === "number" && Number.isFinite(raw.fps)
      ? Math.max(MIN_SCREENCAST_FPS, Math.min(MAX_SCREENCAST_FPS, Math.round(raw.fps)))
      : DEFAULT_SCREENCAST_FPS;
  const quality =
    typeof raw?.quality === "number" && Number.isFinite(raw.quality)
      ? Math.max(MIN_SCREENCAST_QUALITY, Math.min(MAX_SCREENCAST_QUALITY, Math.round(raw.quality)))
      : DEFAULT_SCREENCAST_QUALITY;
  const maxWidth =
    typeof raw?.maxWidth === "number" && Number.isFinite(raw.maxWidth)
      ? Math.max(MIN_SCREENCAST_WIDTH, Math.min(MAX_SCREENCAST_WIDTH, Math.round(raw.maxWidth)))
      : DEFAULT_SCREENCAST_MAX_WIDTH;
  const maxHeight =
    typeof raw?.maxHeight === "number" && Number.isFinite(raw.maxHeight)
      ? Math.max(MIN_SCREENCAST_HEIGHT, Math.min(MAX_SCREENCAST_HEIGHT, Math.round(raw.maxHeight)))
      : DEFAULT_SCREENCAST_MAX_HEIGHT;
  return { fps, quality, maxWidth, maxHeight };
}

const CREDENTIAL_PRIVACY_CODE_SET: ReadonlySet<string> = new Set([
  "CREDENTIAL_FIELD_BLOCKED",
  "LOGIN_REQUIRED",
]);

const CREDENTIAL_PRIVACY_REASON_PATTERN =
  /\b(?:password|credential|login|sign[\s-]?in|2fa|mfa|otp|passcode|passkey|credit\s*card|card\s*number|cvv|cvc|ssn|secret|pin\s*code|auth(?:entication)?\s*code)\b/i;

export function isCredentialPrivacyHandoff(code?: string, reason?: string): boolean {
  if (code && CREDENTIAL_PRIVACY_CODE_SET.has(code.trim().toUpperCase())) {
    return true;
  }
  if (reason && CREDENTIAL_PRIVACY_REASON_PATTERN.test(reason)) {
    return true;
  }
  return false;
}

export type BrowserProfileMode = "ephemeral" | "dedicated";

export const HARDENED_CHROMIUM_PREFERENCES = {
  credentials_enable_service: false,
  credentials_enable_autosignin: false,
  profile: {
    name: "Sandbox Automation",
    password_manager_enabled: false,
    password_manager_leak_detection: false,
  },
  autofill: {
    enabled: false,
    profile_enabled: false,
    credit_card_enabled: false,
  },
} as const;

export const HARDENED_CHROMIUM_LAUNCH_ARGS: readonly string[] = [
  "--disable-extensions",
  "--disable-save-password-bubble",
  "--disable-features=AutofillServerCommunication,PasswordManagerOnboarding",
  "--no-first-run",
  "--no-default-browser-check",
];

/**
 * Resolves the isolated dedicated automation profile path:
 * Windows: %LOCALAPPDATA%\local-agentic-sandbox\browser-profiles\default
 * Non-Windows: ~/.local-agentic-sandbox/browser-profiles/default
 * Optional override via HOST_BROWSER_PROFILE_DIR (e.g. test fixtures).
 * NEVER resolves to Chrome or Edge User Data.
 */
export function resolveDefaultDedicatedProfileDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim()) {
    return path.resolve(explicitDir.trim());
  }
  if (process.env.HOST_BROWSER_PROFILE_DIR?.trim()) {
    return path.resolve(process.env.HOST_BROWSER_PROFILE_DIR.trim());
  }
  if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "local-agentic-sandbox", "browser-profiles", "default");
  }
  return path.join(os.homedir(), ".local-agentic-sandbox", "browser-profiles", "default");
}

/**
 * Writes/merges hardened Chromium profile preferences before launching Chromium so
 * password saving and autofill are strictly disabled while preserving other session prefs.
 */
export function ensureHardenedChromiumPreferences(userDataDir: string): string {
  const defaultProfileSubdir = path.join(userDataDir, "Default");
  fs.mkdirSync(defaultProfileSubdir, { recursive: true });
  const prefsPath = path.join(defaultProfileSubdir, "Preferences");

  let existing: Record<string, unknown> = {};
  if (fs.existsSync(prefsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(prefsPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }

  const existingProfile =
    existing.profile && typeof existing.profile === "object" && !Array.isArray(existing.profile)
      ? (existing.profile as Record<string, unknown>)
      : {};
  const existingAutofill =
    existing.autofill && typeof existing.autofill === "object" && !Array.isArray(existing.autofill)
      ? (existing.autofill as Record<string, unknown>)
      : {};

  const merged: Record<string, unknown> = {
    ...existing,
    credentials_enable_service: HARDENED_CHROMIUM_PREFERENCES.credentials_enable_service,
    credentials_enable_autosignin: HARDENED_CHROMIUM_PREFERENCES.credentials_enable_autosignin,
    profile: {
      ...existingProfile,
      ...HARDENED_CHROMIUM_PREFERENCES.profile,
    },
    autofill: {
      ...existingAutofill,
      ...HARDENED_CHROMIUM_PREFERENCES.autofill,
    },
  };

  fs.writeFileSync(prefsPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  return prefsPath;
}

export const INTERACTIVE_ARIA_ROLES: ReadonlySet<string> = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
]);

const STRUCTURAL_ARIA_ROLES: ReadonlySet<string> = new Set([
  "heading",
  "banner",
  "navigation",
  "main",
  "complementary",
  "contentinfo",
  "form",
  "region",
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "table",
  "row",
  "columnheader",
  "rowheader",
  "cell",
  "list",
  "listitem",
  "article",
  "section",
  "paragraph",
  "img",
  "figure",
  "caption",
  "label",
  "definition",
  "term",
  "blockquote",
  "code",
]);

export interface SnapshotElementRef {
  ref: string;
  role: string;
  name: string;
  nth: number;
}

export interface FormattedAriaSnapshot {
  snapshotId: string;
  snapshot: string;
  truncated: boolean;
  refs: SnapshotElementRef[];
}

export function escapeUntrustedWebText(text: string): string {
  if (!text) return "";
  return text.replace(/<\s*\/\s*untrusted_web_content\s*>/gi, "&lt;/untrusted_web_content&gt;");
}

function escapeHeaderAttr(value: string): string {
  return escapeUntrustedWebText(value)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/"/g, "&quot;")
    .trim();
}

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname || "unknown";
  } catch {
    return "unknown";
  }
}

export function clampSnapshotMaxChars(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(MIN_SNAPSHOT_MAX_CHARS, Math.min(MAX_SNAPSHOT_MAX_CHARS, Math.floor(raw)));
  }
  return DEFAULT_SNAPSHOT_MAX_CHARS;
}

interface ParsedAriaLine {
  indent: string;
  role: string;
  name: string;
  attrs: string;
  inlineValue: string;
  rawBody: string;
}

function parseAriaLine(line: string): ParsedAriaLine | null {
  const m = /^(\s*)-\s+(.*)$/.exec(line);
  if (!m) return null;
  const indent = m[1];
  const rawBody = m[2].trim();
  if (!rawBody) return null;

  // Metadata lines like `/url: /specs/5090` or `text: ...`
  if (rawBody.startsWith("/")) {
    return { indent, role: "__meta__", name: "", attrs: "", inlineValue: rawBody, rawBody };
  }

  // Match: role ["name"] [[attr=...]] [: inlineValue]
  const nodeMatch = /^([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/.exec(rawBody);
  if (!nodeMatch) {
    return { indent, role: "text", name: "", attrs: "", inlineValue: rawBody, rawBody };
  }

  const role = nodeMatch[1].toLowerCase();
  const name = nodeMatch[2] ? nodeMatch[2].replace(/\\"/g, '"').replace(/\\\\/g, "\\") : "";
  const rest = (nodeMatch[3] || "").trim();

  let attrs = "";
  let inlineValue = "";
  if (rest) {
    const colonIdx = rest.indexOf(":");
    if (colonIdx !== -1) {
      attrs = rest.slice(0, colonIdx).trim();
      inlineValue = rest.slice(colonIdx + 1).trim();
    } else {
      attrs = rest;
    }
  }

  return { indent, role, name, attrs, inlineValue, rawBody };
}

/**
 * Transforms Playwright's raw ariaSnapshot YAML into a compact, token-bounded
 * accessibility tree with @e1..@eN refs wrapped in <untrusted_web_content>.
 */
export function formatAriaSnapshotWithRefs(
  rawAriaYaml: string,
  opts: {
    snapshotId: string;
    tabId: string;
    url: string;
    title: string;
    mode?: "interactive" | "full";
    maxChars?: number;
  }
): FormattedAriaSnapshot {
  const mode = opts.mode === "full" ? "full" : "interactive";
  const maxChars = clampSnapshotMaxChars(opts.maxChars);
  const domain = extractDomain(opts.url);
  const openTag = `<untrusted_web_content snapshotId="${escapeHeaderAttr(opts.snapshotId)}" tab="${escapeHeaderAttr(opts.tabId)}" domain="${escapeHeaderAttr(domain)}" url="${escapeHeaderAttr(opts.url)}" title="${escapeHeaderAttr(opts.title)}">`;
  const closeTag = "</untrusted_web_content>";

  const rawLines = (rawAriaYaml || "").split(/\r?\n/);
  const refs: SnapshotElementRef[] = [];
  const roleNameCounts = new Map<string, number>();
  const formattedLines: string[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (!line.trim()) continue;
    const parsed = parseAriaLine(line);
    if (!parsed) continue;

    // Attach `/url: ...` metadata directly to the preceding link line if present
    if (parsed.role === "__meta__") {
      if (parsed.rawBody.startsWith("/url:") && formattedLines.length > 0) {
        const href = escapeUntrustedWebText(parsed.rawBody.slice("/url:".length).trim());
        const prev = formattedLines[formattedLines.length - 1];
        if (prev.endsWith("]") && !prev.includes(" href=")) {
          formattedLines[formattedLines.length - 1] = `${prev.slice(0, -1)} href="${href}"]`;
        }
      } else if (mode === "full") {
        formattedLines.push(`${parsed.indent}${escapeUntrustedWebText(parsed.rawBody)}`);
      }
      continue;
    }

    const isInteractive = INTERACTIVE_ARIA_ROLES.has(parsed.role);
    const isStructural = STRUCTURAL_ARIA_ROLES.has(parsed.role);

    if (isInteractive) {
      const key = `${parsed.role}\u0000${parsed.name}`;
      const nth = roleNameCounts.get(key) ?? 0;
      roleNameCounts.set(key, nth + 1);
      const ref = `@e${refs.length + 1}`;
      refs.push({ ref, role: parsed.role, name: parsed.name, nth });

      const parts = [ref, parsed.role];
      if (parsed.name) parts.push(`"${escapeUntrustedWebText(parsed.name)}"`);
      if (parsed.attrs) parts.push(escapeUntrustedWebText(parsed.attrs));
      if (parsed.inlineValue) {
        parts.push(`value="${escapeUntrustedWebText(parsed.inlineValue)}"`);
      }
      formattedLines.push(`${parsed.indent}[${parts.join(" ")}]`);
      continue;
    }

    if (parsed.role === "text") {
      const textVal = escapeUntrustedWebText(parsed.inlineValue || parsed.rawBody).trim();
      if (!textVal) continue;
      if (mode === "full") {
        formattedLines.push(`${parsed.indent}${textVal}`);
      } else if (textVal.length <= 240) {
        formattedLines.push(`${parsed.indent}${textVal}`);
      } else {
        formattedLines.push(`${parsed.indent}${textVal.slice(0, 237)}...`);
      }
      continue;
    }

    if (isStructural) {
      const parts = [parsed.role];
      if (parsed.name) parts.push(`"${escapeUntrustedWebText(parsed.name)}"`);
      if (parsed.attrs) parts.push(escapeUntrustedWebText(parsed.attrs));
      if (parsed.inlineValue) parts.push(escapeUntrustedWebText(parsed.inlineValue));
      // Skip bare anonymous containers in interactive mode (e.g. plain `[list]` or `[paragraph]` with no label/value)
      if (mode === "interactive" && !parsed.name && !parsed.inlineValue) {
        continue;
      }
      formattedLines.push(`${parsed.indent}[${parts.join(" ")}]`);
      continue;
    }

    if (mode === "full") {
      formattedLines.push(`${parsed.indent}${escapeUntrustedWebText(parsed.rawBody)}`);
    }
  }

  const bodyLines = formattedLines.length > 0 ? formattedLines : ["(empty page)"];
  const truncNotice = `... (truncated at ${maxChars} chars; call browser_snapshot(mode="full") or scroll for more)`;

  // Assemble within strict maxChars cap (including wrapper tags)
  const overhead = openTag.length + 1 + 1 + closeTag.length;
  const fullBody = bodyLines.join("\n");
  if (overhead + fullBody.length <= maxChars) {
    return {
      snapshotId: opts.snapshotId,
      snapshot: `${openTag}\n${fullBody}\n${closeTag}`,
      truncated: false,
      refs,
    };
  }

  const budgetForBody = Math.max(0, maxChars - overhead - truncNotice.length - 1);
  const kept: string[] = [];
  let used = 0;
  for (const line of bodyLines) {
    const addition = kept.length === 0 ? line.length : line.length + 1;
    if (used + addition > budgetForBody) {
      if (kept.length === 0 && budgetForBody > 0) {
        kept.push(line.slice(0, budgetForBody));
      }
      break;
    }
    kept.push(line);
    used += addition;
  }

  const truncatedBody = kept.length > 0 ? `${kept.join("\n")}\n${truncNotice}` : truncNotice;
  return {
    snapshotId: opts.snapshotId,
    snapshot: `${openTag}\n${truncatedBody}\n${closeTag}`,
    truncated: true,
    refs,
  };
}

// ---------------------------------------------------------------------------
// Playwright dynamic loader (never bundled into Node SEA)
// ---------------------------------------------------------------------------

interface PlaywrightLocatorLike {
  ariaSnapshot(options?: { timeout?: number }): Promise<string>;
  screenshot(options?: {
    type?: "jpeg" | "png";
    quality?: number;
    timeout?: number;
  }): Promise<Buffer>;
  first(): PlaywrightLocatorLike;
  nth(index: number): PlaywrightLocatorLike;
  count(): Promise<number>;
  waitFor(options?: { state?: "visible" | "attached"; timeout?: number }): Promise<void>;
  click(options?: { timeout?: number }): Promise<void>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  type(text: string, options?: { timeout?: number }): Promise<void>;
  selectOption(
    values: string | { label?: string; value?: string },
    options?: { timeout?: number }
  ): Promise<string[]>;
  press(key: string, options?: { timeout?: number }): Promise<void>;
  hover(options?: { timeout?: number }): Promise<void>;
  check(options?: { timeout?: number }): Promise<void>;
  setInputFiles(files: string | string[], options?: { timeout?: number }): Promise<void>;
  scrollIntoViewIfNeeded(options?: { timeout?: number }): Promise<void>;
  evaluate<R, Arg = unknown>(
    pageFunction: (el: unknown, arg: Arg) => R,
    arg?: Arg,
    options?: { timeout?: number }
  ): Promise<R>;
}

interface PlaywrightRequestLike {
  url(): string;
  resourceType(): string;
  isNavigationRequest(): boolean;
  frame?: () => { parentFrame(): unknown | null } | null;
}

interface PlaywrightApiResponseLike {
  status(): number;
  headers(): Record<string, string>;
}

interface PlaywrightRouteLike {
  request(): PlaywrightRequestLike;
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fetch(options?: { maxRedirects?: number }): Promise<PlaywrightApiResponseLike>;
  fulfill(options: { response?: PlaywrightApiResponseLike }): Promise<void>;
}

interface PlaywrightDialogLike {
  type(): string;
  message(): string;
  dismiss(): Promise<void>;
}

interface PlaywrightDownloadLike {
  suggestedFilename(): string;
  createReadStream(): Promise<NodeJS.ReadableStream | null>;
  cancel(): Promise<void>;
}

interface PlaywrightFileChooserLike {
  isMultiple(): boolean;
  setFiles(files: string | string[]): Promise<void>;
}

interface PlaywrightPageLike {
  goto(
    url: string,
    options?: { waitUntil?: "domcontentloaded" | "load"; timeout?: number }
  ): Promise<{ status?: () => number } | null>;
  url(): string;
  title(): Promise<string>;
  isClosed(): boolean;
  close(): Promise<void>;
  bringToFront?(): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  locator(selector: string): PlaywrightLocatorLike;
  getByRole(role: string, options?: { name?: string; exact?: boolean }): PlaywrightLocatorLike;
  getByText(text: string): PlaywrightLocatorLike;
  keyboard: {
    press(key: string): Promise<void>;
  };
  evaluate<R, Arg = unknown>(pageFunction: (arg: Arg) => R, arg?: Arg): Promise<R>;
  mainFrame(): unknown;
  frames(): Array<{ url(): string }>;
  screenshot(options?: {
    type?: "jpeg" | "png";
    quality?: number;
    fullPage?: boolean;
    timeout?: number;
  }): Promise<Buffer>;
  on(event: "dialog", listener: (dialog: PlaywrightDialogLike) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "download", listener: (download: PlaywrightDownloadLike) => void): void;
  on(event: "filechooser", listener: (chooser: PlaywrightFileChooserLike) => void): void;
  on(event: "framenavigated", listener: (frame: unknown) => void): void;
}

interface PlaywrightCookieLike {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

interface PlaywrightCDPSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  on(event: string, listener: (params: Record<string, unknown>) => void): void;
  off?(event: string, listener: (params: Record<string, unknown>) => void): void;
  detach(): Promise<void>;
}

interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  pages?(): PlaywrightPageLike[];
  browser?(): PlaywrightBrowserLike | null;
  cookies?(): Promise<PlaywrightCookieLike[]>;
  addCookies?(cookies: PlaywrightCookieLike[]): Promise<void>;
  newCDPSession?(page: PlaywrightPageLike): Promise<PlaywrightCDPSessionLike>;
  route(url: string, handler: (route: PlaywrightRouteLike) => Promise<void> | void): Promise<void>;
  on(event: "page", listener: (page: PlaywrightPageLike) => void): void;
  close(): Promise<void>;
}

interface PlaywrightBrowserLike {
  newContext(options?: {
    viewport?: { width: number; height: number };
    acceptDownloads?: boolean;
  }): Promise<PlaywrightContextLike>;
  isConnected(): boolean;
  close(): Promise<void>;
}

interface PlaywrightCoreLike {
  chromium: {
    launch(options?: { headless?: boolean; args?: string[] }): Promise<PlaywrightBrowserLike>;
    launchPersistentContext(
      userDataDir: string,
      options?: {
        headless?: boolean;
        viewport?: { width: number; height: number };
        acceptDownloads?: boolean;
        args?: string[];
      }
    ): Promise<PlaywrightContextLike>;
  };
}

export function resolvePlaywrightModulePath(explicitPath?: string): string {
  const candidates: string[] = [];
  if (explicitPath && explicitPath.trim()) {
    candidates.push(explicitPath.trim());
  }
  if (process.env.HOST_PLAYWRIGHT_PATH && process.env.HOST_PLAYWRIGHT_PATH.trim()) {
    candidates.push(process.env.HOST_PLAYWRIGHT_PATH.trim());
  }
  candidates.push(
    path.resolve(__dirname, "..", "node_modules", "playwright-core"),
    path.resolve(__dirname, "..", "web-ui", "node_modules", "playwright-core"),
    path.join(
      os.homedir(),
      "Desktop",
      "repos",
      "local-agentic-sandbox",
      "node_modules",
      "playwright-core"
    )
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "playwright-core";
}

function loadPlaywrightCore(explicitPath?: string): PlaywrightCoreLike {
  const modPath = resolvePlaywrightModulePath(explicitPath);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(modPath) as PlaywrightCoreLike;
}

// ---------------------------------------------------------------------------
// Worker Session Runtime
// ---------------------------------------------------------------------------

interface TabRecord {
  tabId: string;
  page: PlaywrightPageLike;
  refs: Map<string, SnapshotElementRef>;
  refMeta: Map<string, BrowserElementMetadata>;
  lastSnapshotId?: string;
  lastSnapshotUrl?: string;
  navSeq: number;
  lastSnapshotNavSeq: number;
  activeElementInForm: boolean;
  activeElementInSearchForm: boolean;
  pendingFileChooser: PlaywrightFileChooserLike | null;
}

export interface QuarantinedDownloadRecord {
  filename: string;
  saved: boolean;
  blocked: boolean;
  code?: string;
  reason?: string;
  quarantinePath?: string;
  bytes?: number;
}

export interface WorkerPolicyOverride {
  sessionId?: string;
  downloadDir?: string;
  allowedDomains?: string[];
  enforceAllowlist?: boolean;
  oneTimeApprovedUrl?: string;
  profileMode?: BrowserProfileMode;
  headed?: boolean;
  dedicatedProfileDir?: string;
  /**
   * Owner-approved local host allowlist entries ("host" or "host:port").
   * Populated by the manager from host-settings.json ONLY — never from model args.
   */
  localHostAllowlist?: readonly string[];
}

export interface BrowserWorkerConfig {
  allowLoopbackPorts?: number[];
  /** Owner-approved local host allowlist from host-settings.json (never model args). */
  localHostAllowlist?: readonly string[];
  playwrightPath?: string;
  downloadBaseDir?: string;
  sessionId?: string;
  profileMode?: BrowserProfileMode;
  headed?: boolean;
  dedicatedProfileDir?: string;
  onEvent?: (event: Record<string, unknown>) => void;
}

export function sanitizeDownloadFilename(rawName: string): string {
  const base = path.basename(rawName || "").replace(/[\x00-\x1f<>:"/\\|?*]/g, "_");
  const stripped = base.replace(/^\.+/, "").trim().slice(0, 120);
  return stripped || `download-${crypto.randomUUID().slice(0, 8)}.bin`;
}

function defaultDownloadBaseDir(): string {
  if (process.env.HOST_BROWSER_DOWNLOAD_DIR?.trim()) {
    return process.env.HOST_BROWSER_DOWNLOAD_DIR.trim();
  }
  return path.join(os.homedir(), ".local-agentic-sandbox", "browser-downloads");
}

const LOGIN_WALL_HOST_PATTERNS: readonly RegExp[] = [
  /^accounts\.google\.com$/i,
  /^login\.microsoftonline\.com$/i,
  /^login\.live\.com$/i,
  /^appleid\.apple\.com$/i,
  /^auth0\.com$/i,
];

const LOGIN_WALL_PATH_PATTERN = /(?:^|\/)(?:login|signin|sign-in|log-in|oauth|authorize)(?:\/|$)/i;

class BrowserWorkerRuntime {
  private readonly allowLoopbackPorts: number[];
  private localHostAllowlist: readonly string[] = [];
  private readonly playwrightPath?: string;
  private downloadBaseDir: string;
  private sessionId: string;
  private profileMode: BrowserProfileMode;
  private headed: boolean;
  private dedicatedProfileDir?: string;
  private ephemeralProfileDir: string | null = null;
  private activeDedicatedDir: string | null = null;
  private handoffActive = false;
  private browser: PlaywrightBrowserLike | null = null;
  private context: PlaywrightContextLike | null = null;
  private tabs = new Map<string, TabRecord>();
  private pageToTabId = new WeakMap<PlaywrightPageLike, string>();
  private creatingOwnPage = false;
  private activeTabId: string | null = null;
  private nextTabNum = 1;
  private nextSnapshotNum = 1;
  private lastBlockedSsrf: { url: string; reason: string } | null = null;
  private lastBlockedCrossDomain: { url: string; domain: string; reason: string } | null = null;
  private lastDialogDismissed: { type: string; message: string } | null = null;
  private lastFileChooserOpened: { isMultiple: boolean } | null = null;
  private recentlyOpenedTabs: string[] = [];
  private recentDownloads: QuarantinedDownloadRecord[] = [];
  private pendingDownloadPromises: Set<Promise<void>> = new Set();
  private allowedDomains = new Set<string>();
  private enforceAllowlist = false;
  private oneTimeApprovedUrl: string | null = null;
  private readonly onEvent?: (event: Record<string, unknown>) => void;
  private screencastRequested = false;
  private screencastOptions: Required<ScreencastOptions> = clampScreencastOptions();
  private cdpSession: PlaywrightCDPSessionLike | null = null;
  private cdpTabId: string | null = null;
  private cdpScreencastRunning = false;
  private cdpFrameListener: ((params: Record<string, unknown>) => void) | null = null;
  private screencastPrivacyPaused = false;
  private screencastPrivacyReason: string | null = null;
  private screencastSeq = 0;
  private screencastLastEmitAt = 0;
  private screencastDroppedFrames = 0;
  private screencastSentFrames = 0;
  private screencastLastFallbackAt = 0;
  private lastKnownTitle = "";

  constructor(config: BrowserWorkerConfig = {}) {
    this.allowLoopbackPorts = parseAllowedLoopbackPorts(config.allowLoopbackPorts);
    if (Array.isArray(config.localHostAllowlist)) {
      // Host-level approval: normalize configured entries and keep seeded local hosts.
      this.localHostAllowlist = withDefaultLocalHostAllowlist(config.localHostAllowlist);
    } else {
      this.localHostAllowlist = withDefaultLocalHostAllowlist([]);
    }
    this.playwrightPath = config.playwrightPath;
    this.downloadBaseDir = config.downloadBaseDir || defaultDownloadBaseDir();
    this.sessionId = config.sessionId || `session-${crypto.randomUUID().slice(0, 8)}`;
    this.profileMode = config.profileMode === "dedicated" ? "dedicated" : "ephemeral";
    this.headed = config.headed === true;
    this.dedicatedProfileDir = config.dedicatedProfileDir?.trim() || undefined;
    this.onEvent = config.onEvent;
  }

  private emitLiveEvent(payload: Record<string, unknown>): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(payload);
    } catch {}
  }

  private async detachCdpSession(): Promise<void> {
    const cdp = this.cdpSession;
    const listener = this.cdpFrameListener;
    this.cdpScreencastRunning = false;
    this.cdpSession = null;
    this.cdpTabId = null;
    this.cdpFrameListener = null;
    if (!cdp) return;
    if (listener && typeof cdp.off === "function") {
      try {
        cdp.off("Page.screencastFrame", listener);
      } catch {}
    }
    try {
      await cdp.send("Page.stopScreencast");
    } catch {}
    try {
      await cdp.detach();
    } catch {}
  }

  private async ensureCdpSessionForTab(tab: TabRecord): Promise<PlaywrightCDPSessionLike | null> {
    if (!this.context || typeof this.context.newCDPSession !== "function") {
      return null;
    }
    if (tab.page.isClosed()) {
      return null;
    }
    if (this.cdpSession && this.cdpTabId === tab.tabId) {
      return this.cdpSession;
    }
    await this.detachCdpSession();
    try {
      const cdp = await this.context.newCDPSession(tab.page);
      this.cdpSession = cdp;
      this.cdpTabId = tab.tabId;
      return cdp;
    } catch {
      return null;
    }
  }

  private async captureJpegWithinBudget(
    cdp: PlaywrightCDPSessionLike
  ): Promise<{ data: string; bytes: number; width: number; height: number } | null> {
    const vpW = DEFAULT_VIEWPORT.width;
    const vpH = DEFAULT_VIEWPORT.height;
    const baseScale = Math.min(1, this.screencastOptions.maxWidth / vpW);
    const attempts: Array<{ quality: number; scale: number }> = [
      { quality: this.screencastOptions.quality, scale: baseScale },
      { quality: Math.min(this.screencastOptions.quality, 45), scale: Math.min(baseScale, 0.75) },
      { quality: 32, scale: Math.min(baseScale, 0.6) },
      { quality: 20, scale: Math.min(baseScale, 0.5) },
    ];
    for (const attempt of attempts) {
      const scaledW = Math.max(320, Math.round(vpW * attempt.scale));
      const scaledH = Math.max(200, Math.round(vpH * attempt.scale));
      let shot: Record<string, unknown>;
      try {
        shot = await cdp.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: attempt.quality,
          clip: {
            x: 0,
            y: 0,
            width: vpW,
            height: vpH,
            scale: attempt.scale,
          },
        });
      } catch {
        shot = await cdp.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: attempt.quality,
        });
      }
      const data = typeof shot.data === "string" ? shot.data : "";
      if (!data) continue;
      const approxBytes = Math.floor((data.length * 3) / 4);
      if (approxBytes <= MAX_SCREENCAST_FRAME_BYTES) {
        return { data, bytes: approxBytes, width: scaledW, height: scaledH };
      }
    }
    return null;
  }

  private async emitImmediateScreencastSnapshot(
    cdp: PlaywrightCDPSessionLike,
    tab: TabRecord
  ): Promise<void> {
    if (!this.screencastRequested || this.screencastPrivacyPaused || tab.page.isClosed()) return;
    try {
      const captured = await this.captureJpegWithinBudget(cdp);
      if (!captured) {
        this.screencastDroppedFrames += 1;
        return;
      }
      if (process.stdout.writableLength > MAX_WORKER_STDOUT_BACKPRESSURE_BYTES) {
        this.screencastDroppedFrames += 1;
        return;
      }
      let title = this.lastKnownTitle;
      try {
        title = await tab.page.title();
        this.lastKnownTitle = title;
      } catch {}
      const now = Date.now();
      this.screencastSeq += 1;
      this.screencastSentFrames += 1;
      this.screencastLastEmitAt = now;
      this.emitLiveEvent({
        type: "screencast_frame",
        seq: this.screencastSeq,
        ts: now,
        mimeType: "image/jpeg",
        data: captured.data,
        bytes: captured.bytes,
        width: captured.width,
        height: captured.height,
        viewportWidth: DEFAULT_VIEWPORT.width,
        viewportHeight: DEFAULT_VIEWPORT.height,
        url: tab.page.url(),
        title,
        tabId: tab.tabId,
        privacyBlurred: false,
        droppedFrames: this.screencastDroppedFrames,
      });
    } catch {}
  }

  private async syncScreencast(sendInitialFrame = false): Promise<void> {
    const activeTab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    const hasOpenTab = Boolean(activeTab && !activeTab.page.isClosed());

    if (!this.screencastRequested) {
      if (this.cdpScreencastRunning && this.cdpSession) {
        this.cdpScreencastRunning = false;
        await this.cdpSession.send("Page.stopScreencast").catch(() => {});
      }
      // Detach CDP session when no viewer is open so zero screencast overhead remains
      if (this.cdpSession && !this.handoffActive) {
        await this.detachCdpSession();
      }
      return;
    }

    if (this.screencastPrivacyPaused) {
      if (this.cdpScreencastRunning && this.cdpSession) {
        this.cdpScreencastRunning = false;
        await this.cdpSession.send("Page.stopScreencast").catch(() => {});
      }
      this.emitLiveEvent({
        type: "screencast_status",
        active: false,
        privacyBlurred: true,
        privacyReason:
          this.screencastPrivacyReason ||
          "Screencast paused and blurred during credential entry handoff.",
        url: hasOpenTab && activeTab ? activeTab.page.url() : null,
        title: this.lastKnownTitle,
        tabId: this.activeTabId,
      });
      return;
    }

    if (!hasOpenTab || !activeTab) {
      if (this.cdpScreencastRunning && this.cdpSession) {
        this.cdpScreencastRunning = false;
        await this.cdpSession.send("Page.stopScreencast").catch(() => {});
      }
      return;
    }

    const switchingTab = this.cdpTabId !== activeTab.tabId;
    const cdp = await this.ensureCdpSessionForTab(activeTab);
    if (!cdp) return;

    if (!this.cdpFrameListener || switchingTab) {
      const listener = (params: Record<string, unknown>) => {
        const ackSessionId = params.sessionId;
        // Always ack immediately so Chromium never stalls frame production
        if (typeof ackSessionId === "number") {
          void cdp.send("Page.screencastFrameAck", { sessionId: ackSessionId }).catch(() => {});
        }
        if (
          !this.screencastRequested ||
          this.screencastPrivacyPaused ||
          !this.cdpScreencastRunning
        ) {
          return;
        }
        const now = Date.now();
        const minIntervalMs = Math.max(100, Math.floor(1000 / this.screencastOptions.fps));
        if (now - this.screencastLastEmitAt < minIntervalMs) {
          this.screencastDroppedFrames += 1;
          return;
        }
        if (process.stdout.writableLength > MAX_WORKER_STDOUT_BACKPRESSURE_BYTES) {
          this.screencastDroppedFrames += 1;
          return;
        }
        const data = typeof params.data === "string" ? params.data : "";
        const approxBytes = Math.floor((data.length * 3) / 4);
        if (!data || approxBytes > MAX_SCREENCAST_FRAME_BYTES) {
          this.screencastDroppedFrames += 1;
          // If an oversized compositor frame arrives (e.g. heavy page like Amazon),
          // fall back to a downscaled/lower-quality captureScreenshot so the viewer never stalls.
          if (
            approxBytes > MAX_SCREENCAST_FRAME_BYTES &&
            now - this.screencastLastFallbackAt > 400
          ) {
            this.screencastLastFallbackAt = now;
            const currentTab = this.activeTabId ? this.tabs.get(this.activeTabId) : activeTab;
            if (currentTab && !currentTab.page.isClosed()) {
              void this.emitImmediateScreencastSnapshot(cdp, currentTab);
            }
          }
          return;
        }
        const meta =
          params.metadata && typeof params.metadata === "object"
            ? (params.metadata as Record<string, unknown>)
            : {};
        const deviceWidth =
          typeof meta.deviceWidth === "number" && meta.deviceWidth > 0
            ? Math.round(meta.deviceWidth)
            : DEFAULT_VIEWPORT.width;
        const deviceHeight =
          typeof meta.deviceHeight === "number" && meta.deviceHeight > 0
            ? Math.round(meta.deviceHeight)
            : DEFAULT_VIEWPORT.height;
        const currentTab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
        const pageUrl =
          currentTab && !currentTab.page.isClosed() ? currentTab.page.url() : activeTab.page.url();

        this.screencastLastEmitAt = now;
        this.screencastSeq += 1;
        this.screencastSentFrames += 1;
        this.emitLiveEvent({
          type: "screencast_frame",
          seq: this.screencastSeq,
          ts: now,
          mimeType: "image/jpeg",
          data,
          bytes: approxBytes,
          width: deviceWidth,
          height: deviceHeight,
          viewportWidth: DEFAULT_VIEWPORT.width,
          viewportHeight: DEFAULT_VIEWPORT.height,
          url: pageUrl,
          title: this.lastKnownTitle,
          tabId: this.activeTabId || activeTab.tabId,
          privacyBlurred: false,
          droppedFrames: this.screencastDroppedFrames,
        });
      };
      this.cdpFrameListener = listener;
      cdp.on("Page.screencastFrame", listener);
    }

    if (!this.cdpScreencastRunning) {
      try {
        await cdp.send("Page.startScreencast", {
          format: "jpeg",
          quality: this.screencastOptions.quality,
          maxWidth: this.screencastOptions.maxWidth,
          maxHeight: this.screencastOptions.maxHeight,
          everyNthFrame: 1,
        });
        this.cdpScreencastRunning = true;
      } catch {
        this.cdpScreencastRunning = false;
        return;
      }
    }

    if (sendInitialFrame) {
      await this.emitImmediateScreencastSnapshot(cdp, activeTab);
    }
  }

  private async isFocusedElementCredential(tab: TabRecord): Promise<boolean> {
    if (tab.page.isClosed()) return false;
    try {
      const meta = await tab.page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el) return null;
        const tag = (el.tagName || "").toLowerCase();
        const inputType = (el.getAttribute("type") || "").toLowerCase();
        const autocomplete = (el.getAttribute("autocomplete") || "").toLowerCase();
        const nameAttr = (el.getAttribute("name") || "").toLowerCase();
        const idAttr = (el.getAttribute("id") || "").toLowerCase();
        const ariaLabel = (el.getAttribute("aria-label") || "").toLowerCase();
        return { tag, inputType, autocomplete, nameAttr, idAttr, ariaLabel };
      });
      if (!meta) return false;
      return isCredentialFieldMetadata({
        tagName: meta.tag,
        inputType: meta.inputType,
        autocomplete: meta.autocomplete,
        name: meta.nameAttr,
        id: meta.idAttr,
        ariaLabel: meta.ariaLabel,
      });
    } catch {
      return false;
    }
  }

  public async handleScreencastControl(
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const action = typeof args.action === "string" ? args.action.trim() : "";

    if (action === "start") {
      this.screencastOptions = clampScreencastOptions({
        fps: typeof args.fps === "number" ? args.fps : undefined,
        quality: typeof args.quality === "number" ? args.quality : undefined,
        maxWidth: typeof args.maxWidth === "number" ? args.maxWidth : undefined,
        maxHeight: typeof args.maxHeight === "number" ? args.maxHeight : undefined,
      });
      this.screencastRequested = true;
      await this.syncScreencast(true);
      return {
        success: true,
        screencastRequested: this.screencastRequested,
        screencastActive: this.cdpScreencastRunning,
        privacyBlurred: this.screencastPrivacyPaused,
        privacyReason: this.screencastPrivacyReason,
        options: this.screencastOptions,
        sentFrames: this.screencastSentFrames,
        droppedFrames: this.screencastDroppedFrames,
      };
    }

    if (action === "stop") {
      this.screencastRequested = false;
      await this.syncScreencast(false);
      return {
        success: true,
        screencastRequested: false,
        screencastActive: false,
        sentFrames: this.screencastSentFrames,
        droppedFrames: this.screencastDroppedFrames,
      };
    }

    if (action === "privacy") {
      const paused = args.paused === true;
      this.screencastPrivacyPaused = paused;
      this.screencastPrivacyReason = paused
        ? typeof args.reason === "string" && args.reason.trim()
          ? args.reason.trim()
          : "Screencast paused and blurred during credential entry handoff."
        : null;
      await this.syncScreencast(!paused);
      return {
        success: true,
        screencastActive: this.cdpScreencastRunning,
        privacyBlurred: this.screencastPrivacyPaused,
        privacyReason: this.screencastPrivacyReason,
      };
    }

    if (action === "status") {
      return {
        success: true,
        screencastRequested: this.screencastRequested,
        screencastActive: this.cdpScreencastRunning,
        privacyBlurred: this.screencastPrivacyPaused,
        privacyReason: this.screencastPrivacyReason,
        options: this.screencastOptions,
        sentFrames: this.screencastSentFrames,
        droppedFrames: this.screencastDroppedFrames,
      };
    }

    return {
      success: false,
      error: `Invalid screencast action '${action}'. Allowed: start, stop, privacy, status.`,
    };
  }

  public async handleLiveInput(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawEvent =
      args.event && typeof args.event === "object"
        ? (args.event as LiveInputEvent)
        : (args as unknown as LiveInputEvent);
    const tab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
    if (!tab || tab.page.isClosed()) {
      return { success: false, error: "No active browser page for live input." };
    }
    const cdp = await this.ensureCdpSessionForTab(tab);
    if (!cdp) {
      return { success: false, error: "CDP session unavailable for live input." };
    }

    const clampCoord = (v: unknown, max: number): number => {
      if (typeof v !== "number" || !Number.isFinite(v)) return 0;
      return Math.max(0, Math.min(max, Math.round(v)));
    };
    const modifiers =
      typeof rawEvent.modifiers === "number" && Number.isFinite(rawEvent.modifiers)
        ? Math.max(0, Math.min(15, Math.floor(rawEvent.modifiers)))
        : 0;

    try {
      if (rawEvent.kind === "mouse") {
        const type =
          rawEvent.type === "mousePressed" ||
          rawEvent.type === "mouseReleased" ||
          rawEvent.type === "mouseMoved"
            ? rawEvent.type
            : "mouseMoved";
        const x = clampCoord(rawEvent.x, DEFAULT_VIEWPORT.width);
        const y = clampCoord(rawEvent.y, DEFAULT_VIEWPORT.height);
        const button =
          rawEvent.button === "left" ||
          rawEvent.button === "middle" ||
          rawEvent.button === "right" ||
          rawEvent.button === "back" ||
          rawEvent.button === "forward" ||
          rawEvent.button === "none"
            ? rawEvent.button
            : type === "mouseMoved"
              ? "none"
              : "left";
        const clickCount =
          typeof rawEvent.clickCount === "number" && Number.isFinite(rawEvent.clickCount)
            ? Math.max(0, Math.min(3, Math.floor(rawEvent.clickCount)))
            : type === "mouseMoved"
              ? 0
              : 1;
        await cdp.send("Input.dispatchMouseEvent", {
          type,
          x,
          y,
          button,
          ...(typeof rawEvent.buttons === "number" ? { buttons: rawEvent.buttons } : {}),
          clickCount,
          modifiers,
        });
        if (type === "mouseReleased") {
          const focusedCred = await this.isFocusedElementCredential(tab);
          if (focusedCred && !this.screencastPrivacyPaused) {
            this.screencastPrivacyPaused = true;
            this.screencastPrivacyReason =
              "Credential field focused — live frame paused and blurred for privacy.";
            await this.syncScreencast(false);
          }
          // Force a quick updated frame when screencast is active and not blurred
          if (this.screencastRequested && !this.screencastPrivacyPaused) {
            setTimeout(() => {
              if (this.cdpSession && this.screencastRequested && !this.screencastPrivacyPaused) {
                void this.emitImmediateScreencastSnapshot(this.cdpSession, tab);
              }
            }, 60);
          }
        }
        return {
          success: true,
          kind: "mouse",
          privacyBlurred: this.screencastPrivacyPaused,
        };
      }

      if (rawEvent.kind === "wheel") {
        const x = clampCoord(rawEvent.x, DEFAULT_VIEWPORT.width);
        const y = clampCoord(rawEvent.y, DEFAULT_VIEWPORT.height);
        const deltaX =
          typeof rawEvent.deltaX === "number" && Number.isFinite(rawEvent.deltaX)
            ? Math.max(-2000, Math.min(2000, rawEvent.deltaX))
            : 0;
        const deltaY =
          typeof rawEvent.deltaY === "number" && Number.isFinite(rawEvent.deltaY)
            ? Math.max(-2000, Math.min(2000, rawEvent.deltaY))
            : 0;
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX,
          deltaY,
          modifiers,
        });
        return { success: true, kind: "wheel" };
      }

      if (rawEvent.kind === "key") {
        const type =
          rawEvent.type === "keyDown" ||
          rawEvent.type === "keyUp" ||
          rawEvent.type === "rawKeyDown" ||
          rawEvent.type === "char"
            ? rawEvent.type
            : "keyDown";
        const key = typeof rawEvent.key === "string" ? rawEvent.key.slice(0, 32) : "";
        const code = typeof rawEvent.code === "string" ? rawEvent.code.slice(0, 32) : "";
        const text = typeof rawEvent.text === "string" ? rawEvent.text.slice(0, 16) : undefined;
        const unmodifiedText =
          typeof rawEvent.unmodifiedText === "string" ? rawEvent.unmodifiedText.slice(0, 16) : text;
        await cdp.send("Input.dispatchKeyEvent", {
          type,
          ...(key ? { key } : {}),
          ...(code ? { code } : {}),
          ...(text ? { text } : {}),
          ...(unmodifiedText ? { unmodifiedText } : {}),
          ...(typeof rawEvent.windowsVirtualKeyCode === "number"
            ? { windowsVirtualKeyCode: rawEvent.windowsVirtualKeyCode }
            : {}),
          ...(typeof rawEvent.nativeVirtualKeyCode === "number"
            ? { nativeVirtualKeyCode: rawEvent.nativeVirtualKeyCode }
            : {}),
          modifiers,
        });
        return { success: true, kind: "key" };
      }

      if (rawEvent.kind === "text") {
        const text = typeof rawEvent.text === "string" ? rawEvent.text.slice(0, 512) : "";
        if (text) {
          await cdp.send("Input.insertText", { text });
        }
        return { success: true, kind: "text" };
      }

      return { success: false, error: `Unsupported live input kind: ${String(rawEvent.kind)}` };
    } catch (err: unknown) {
      return {
        success: false,
        error: `Live input dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private applyPolicy(policy?: WorkerPolicyOverride): void {
    if (!policy) return;
    if (typeof policy.sessionId === "string" && policy.sessionId.trim()) {
      this.sessionId = policy.sessionId.trim();
    }
    if (typeof policy.downloadDir === "string" && policy.downloadDir.trim()) {
      this.downloadBaseDir = policy.downloadDir.trim();
    }
    if (Array.isArray(policy.localHostAllowlist)) {
      // Host-level approval: server-owned entries only (never model args).
      this.localHostAllowlist = withDefaultLocalHostAllowlist(policy.localHostAllowlist);
    }
    if (!this.context) {
      if (policy.profileMode === "dedicated" || policy.profileMode === "ephemeral") {
        this.profileMode = policy.profileMode;
      }
      if (typeof policy.headed === "boolean") {
        this.headed = policy.headed;
      }
      if (typeof policy.dedicatedProfileDir === "string" && policy.dedicatedProfileDir.trim()) {
        this.dedicatedProfileDir = policy.dedicatedProfileDir.trim();
      }
    }
    if (typeof policy.enforceAllowlist === "boolean") {
      this.enforceAllowlist = policy.enforceAllowlist;
    }
    if (Array.isArray(policy.allowedDomains)) {
      this.allowedDomains = new Set(
        policy.allowedDomains
          .map((d) => normalizeDomainHost(String(d)))
          .filter((d): d is string => Boolean(d))
      );
    }
    this.oneTimeApprovedUrl =
      typeof policy.oneTimeApprovedUrl === "string" && policy.oneTimeApprovedUrl.trim()
        ? policy.oneTimeApprovedUrl.trim()
        : null;
  }

  private isNavigationDomainAllowed(targetUrl: string): boolean {
    // Private/local hosts (loopback/RFC1918) are NOT granted by the domain
    // allowlist — they require an explicit owner-approved allowlist entry.
    const host = normalizeDomainHost(targetUrl);
    if (host && isPrivateOrLoopbackHost(host)) {
      let parsed: URL | null = null;
      try {
        parsed = new URL(targetUrl);
      } catch {
        return false;
      }
      const allowedByEntry = isLocalHostAllowed(parsed, this.localHostAllowlist);
      const numericPort = parsed.port
        ? Number.parseInt(parsed.port, 10)
        : parsed.protocol === "https:"
          ? 443
          : 80;
      const allowedByFixturePort =
        Number.isInteger(numericPort) && this.allowLoopbackPorts.includes(numericPort);
      if (!allowedByEntry && !allowedByFixturePort) return false;
    }
    if (!this.enforceAllowlist && this.allowedDomains.size === 0) {
      return true;
    }
    if (this.oneTimeApprovedUrl) {
      if (targetUrl === this.oneTimeApprovedUrl) return true;
      if (isDomainAllowed(targetUrl, [this.oneTimeApprovedUrl])) return true;
    }
    return isDomainAllowed(targetUrl, this.allowedDomains);
  }

  private async ensureContext(): Promise<PlaywrightContextLike> {
    if (this.context && (!this.browser || this.browser.isConnected())) {
      return this.context;
    }

    const pw = loadPlaywrightCore(this.playwrightPath);
    let userDataDir: string;
    if (this.profileMode === "dedicated") {
      userDataDir = resolveDefaultDedicatedProfileDir(this.dedicatedProfileDir);
      fs.mkdirSync(userDataDir, { recursive: true });
      this.activeDedicatedDir = userDataDir;
    } else {
      userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-browser-ephemeral-"));
      this.ephemeralProfileDir = userDataDir;
      this.activeDedicatedDir = null;
    }

    // Enforce hardened Chromium preferences on every launch (password manager + autofill off).
    ensureHardenedChromiumPreferences(userDataDir);

    const launchArgs = [...HARDENED_CHROMIUM_LAUNCH_ARGS];
    if (this.headed) {
      launchArgs.push(
        `--window-size=${DEFAULT_VIEWPORT.width},${DEFAULT_VIEWPORT.height}`,
        "--window-position=80,60"
      );
    }

    // Isolated profile via launchPersistentContext (dedicated or ephemeral temp dir):
    // NEVER touches daily Chrome profile, extensions, or browser password manager.
    this.context = await pw.chromium.launchPersistentContext(userDataDir, {
      headless: !this.headed,
      viewport: { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height },
      acceptDownloads: true,
      args: launchArgs,
    });
    this.browser = typeof this.context.browser === "function" ? this.context.browser() : null;

    // Dedicated-profile cookie durability fallback: in Windows sessions where Chromium's
    // DPAPI os_crypt returns Access Denied (0x5), Chromium cannot flush its SQLite cookie DB.
    // Re-hydrate non-expired persistent cookies stored strictly inside the denylisted
    // dedicated profile directory (never exposed to the model or any RPC output).
    if (this.profileMode === "dedicated" && this.activeDedicatedDir) {
      await this.restoreDedicatedPersistentCookies(this.activeDedicatedDir, this.context);
    }

    await this.context.route("**/*", async (route) => {
      const req = route.request();
      const reqUrl = req.url();
      const isNav = req.isNavigationRequest();
      let isMainFrameNav = false;
      if (isNav) {
        if (typeof req.frame === "function") {
          try {
            const frame = req.frame();
            isMainFrameNav = !frame || frame.parentFrame() === null;
          } catch {
            isMainFrameNav = false;
          }
        } else {
          isMainFrameNav = true;
        }
      }

      // Allow inline data:/blob: subresources (e.g. inline SVG/PNG icons), but
      // never allow non-http(s) top-level or frame navigations.
      if (!isNav && (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:"))) {
        await route.continue();
        return;
      }

      const verdict = await validateUrlForSsrf(reqUrl, {
        allowLoopbackPorts: this.allowLoopbackPorts,
        localHostAllowlist: this.localHostAllowlist,
      });
      if (!verdict.allowed) {
        if (isMainFrameNav) {
          this.lastBlockedSsrf = {
            url: reqUrl,
            reason: verdict.reason || "Blocked by SSRF policy",
          };
        }
        await route.abort("blockedbyclient");
        return;
      }

      // Per-session domain allowlist enforcement applies strictly to top-level (main-frame)
      // navigations so third-party ad/widget iframes never abort or gate an approved page.
      if (isMainFrameNav && !this.isNavigationDomainAllowed(reqUrl)) {
        const domain = normalizeDomainHost(reqUrl) || "unknown";
        this.lastBlockedCrossDomain = {
          url: reqUrl,
          domain,
          reason: `Cross-domain navigation to '${domain}' is outside session allowlist.`,
        };
        await route.abort("blockedbyclient");
        return;
      }

      // Inspect navigation responses without auto-following redirects so 301/302/303/307/308
      // redirect hops targeting localhost/private/file or unapproved domains cannot bypass route guards.
      if (isNav) {
        try {
          const response = await route.fetch({ maxRedirects: 0 });
          const status = response.status();
          const headers = response.headers();
          if (
            status === 301 ||
            status === 302 ||
            status === 303 ||
            status === 307 ||
            status === 308
          ) {
            const location = headers["location"] || headers["Location"];
            if (location) {
              let redirectTarget = "";
              try {
                redirectTarget = new URL(location, reqUrl).toString();
              } catch {
                if (isMainFrameNav) {
                  this.lastBlockedSsrf = {
                    url: location,
                    reason: "Malformed redirect Location header",
                  };
                }
                await route.abort("blockedbyclient");
                return;
              }
              const redirectVerdict = await validateUrlForSsrf(redirectTarget, {
                allowLoopbackPorts: this.allowLoopbackPorts,
                localHostAllowlist: this.localHostAllowlist,
              });
              if (!redirectVerdict.allowed) {
                if (isMainFrameNav) {
                  this.lastBlockedSsrf = {
                    url: redirectTarget,
                    reason: redirectVerdict.reason || "Redirect target blocked by SSRF policy",
                  };
                }
                await route.abort("blockedbyclient");
                return;
              }
              if (isMainFrameNav && !this.isNavigationDomainAllowed(redirectTarget)) {
                const domain = normalizeDomainHost(redirectTarget) || "unknown";
                this.lastBlockedCrossDomain = {
                  url: redirectTarget,
                  domain,
                  reason: `Redirect to '${domain}' is outside session allowlist.`,
                };
                await route.abort("blockedbyclient");
                return;
              }
            }
          }

          // Let attachment downloads flow natively through Chromium so page.on("download") fires cleanly.
          const disposition = (
            headers["content-disposition"] ||
            headers["Content-Disposition"] ||
            ""
          ).toLowerCase();
          if (disposition.includes("attachment")) {
            await route.continue();
            return;
          }

          await route.fulfill({ response });
          return;
        } catch {
          await route.abort("failed").catch(() => {});
          return;
        }
      }

      await route.continue();
    });

    this.context.on("page", (newPage) => {
      if (this.creatingOwnPage || this.pageToTabId.has(newPage)) {
        return;
      }
      if (this.tabs.size >= MAX_OPEN_TABS) {
        newPage.close().catch(() => {});
        return;
      }
      const tabId = this.registerPage(newPage);
      this.recentlyOpenedTabs.push(tabId);
    });

    // Register any initial blank page opened by launchPersistentContext so we reuse it cleanly.
    const initialPages = typeof this.context.pages === "function" ? this.context.pages() : [];
    for (const p of initialPages) {
      if (!p.isClosed() && !this.pageToTabId.has(p)) {
        const tabId = this.registerPage(p);
        if (!this.activeTabId) {
          this.activeTabId = tabId;
        }
      }
    }

    return this.context;
  }

  private getDedicatedCookieBackupPath(profileDir: string): string {
    return path.join(profileDir, ".sandbox-persistent-cookies.json");
  }

  private async restoreDedicatedPersistentCookies(
    profileDir: string,
    context: PlaywrightContextLike
  ): Promise<void> {
    if (typeof context.addCookies !== "function") return;
    const backupPath = this.getDedicatedCookieBackupPath(profileDir);
    if (!fs.existsSync(backupPath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(backupPath, "utf8"));
      if (!Array.isArray(raw)) return;
      const nowSec = Date.now() / 1000;
      const valid = raw.filter(
        (c): c is PlaywrightCookieLike =>
          Boolean(c) &&
          typeof c === "object" &&
          typeof c.name === "string" &&
          typeof c.value === "string" &&
          typeof c.domain === "string" &&
          typeof c.path === "string" &&
          typeof c.expires === "number" &&
          c.expires > nowSec
      );
      if (valid.length > 0) {
        await context.addCookies(valid);
      }
    } catch {}
  }

  private async persistDedicatedCookiesIfNeeded(): Promise<void> {
    if (
      this.profileMode !== "dedicated" ||
      !this.activeDedicatedDir ||
      !this.context ||
      typeof this.context.cookies !== "function"
    ) {
      return;
    }
    try {
      const all = await this.context.cookies();
      const nowSec = Date.now() / 1000;
      const persistent = all.filter(
        (c) => typeof c.expires === "number" && Number.isFinite(c.expires) && c.expires > nowSec
      );
      const backupPath = this.getDedicatedCookieBackupPath(this.activeDedicatedDir);
      if (fs.existsSync(this.activeDedicatedDir)) {
        fs.writeFileSync(backupPath, JSON.stringify(persistent), "utf8");
      }
    } catch {}
  }

  private handleDownloadEvent(download: PlaywrightDownloadLike): void {
    const p = (async () => {
      const safeName = sanitizeDownloadFilename(download.suggestedFilename());
      if (isBlockedDownloadFilename(safeName)) {
        await download.cancel().catch(() => {});
        this.recentDownloads.push({
          filename: safeName,
          saved: false,
          blocked: true,
          code: "DOWNLOAD_EXECUTABLE_BLOCKED",
          reason: `Executable download '${safeName}' blocked by security policy.`,
        });
        return;
      }

      const sessionDir = path.join(this.downloadBaseDir, this.sessionId);
      fs.mkdirSync(sessionDir, { recursive: true });

      let destPath = path.join(sessionDir, safeName);
      if (fs.existsSync(destPath)) {
        const ext = path.extname(safeName);
        const stem = ext ? safeName.slice(0, -ext.length) : safeName;
        destPath = path.join(sessionDir, `${stem}-${crypto.randomUUID().slice(0, 6)}${ext}`);
      }

      const stream = await download.createReadStream();
      if (!stream) {
        this.recentDownloads.push({
          filename: safeName,
          saved: false,
          blocked: true,
          code: "DOWNLOAD_STREAM_UNAVAILABLE",
          reason: `Could not open download stream for '${safeName}'.`,
        });
        return;
      }

      const out = fs.createWriteStream(destPath);
      let totalBytes = 0;
      let exceeded = false;

      await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_DOWNLOAD_BYTES && !exceeded) {
            exceeded = true;
            out.destroy();
            void download.cancel().catch(() => {});
            resolve();
            return;
          }
          if (!exceeded) {
            out.write(chunk);
          }
        });
        stream.on("end", () => {
          if (exceeded) return;
          out.end(() => resolve());
        });
        stream.on("error", (err) => {
          out.destroy();
          reject(err);
        });
      }).catch(() => {});

      if (exceeded) {
        try {
          if (fs.existsSync(destPath)) fs.rmSync(destPath, { force: true });
        } catch {}
        this.recentDownloads.push({
          filename: safeName,
          saved: false,
          blocked: true,
          code: "DOWNLOAD_SIZE_EXCEEDED",
          reason: `Download '${safeName}' exceeded 50 MB quarantine limit.`,
        });
        return;
      }

      this.recentDownloads.push({
        filename: safeName,
        saved: true,
        blocked: false,
        quarantinePath: destPath,
        bytes: totalBytes,
      });
    })();

    this.pendingDownloadPromises.add(p);
    void p.finally(() => {
      this.pendingDownloadPromises.delete(p);
    });
  }

  private async settleDownloads(): Promise<void> {
    if (this.pendingDownloadPromises.size === 0) return;
    await Promise.race([
      Promise.allSettled(Array.from(this.pendingDownloadPromises)),
      new Promise<void>((r) => setTimeout(r, 5_000)),
    ]);
  }

  private registerPage(page: PlaywrightPageLike): string {
    const existing = this.pageToTabId.get(page);
    if (existing && this.tabs.has(existing)) {
      return existing;
    }
    const tabId = `t${this.nextTabNum++}`;
    const record: TabRecord = {
      tabId,
      page,
      refs: new Map<string, SnapshotElementRef>(),
      refMeta: new Map<string, BrowserElementMetadata>(),
      navSeq: 0,
      lastSnapshotNavSeq: 0,
      activeElementInForm: false,
      activeElementInSearchForm: false,
      pendingFileChooser: null,
    };
    this.tabs.set(tabId, record);
    this.pageToTabId.set(page, tabId);

    page.on("dialog", (dialog) => {
      this.lastDialogDismissed = {
        type: dialog.type(),
        message: dialog.message(),
      };
      dialog.dismiss().catch(() => {});
    });

    page.on("download", (download) => {
      this.handleDownloadEvent(download);
    });

    page.on("filechooser", (chooser) => {
      record.pendingFileChooser = chooser;
      this.lastFileChooserOpened = { isMultiple: chooser.isMultiple() };
    });

    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) {
        record.navSeq += 1;
        record.pendingFileChooser = null;
      }
    });

    page.on("close", () => {
      this.tabs.delete(tabId);
      this.pageToTabId.delete(page);
      if (this.activeTabId === tabId) {
        const remaining = Array.from(this.tabs.keys());
        this.activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
        void this.syncScreencast(true);
      }
    });

    return tabId;
  }

  private async createManagedPage(): Promise<TabRecord> {
    const ctx = await this.ensureContext();
    this.creatingOwnPage = true;
    let page: PlaywrightPageLike;
    try {
      page = await ctx.newPage();
    } finally {
      this.creatingOwnPage = false;
    }
    const tabId = this.registerPage(page);
    this.activeTabId = tabId;
    if (this.screencastRequested) {
      await this.syncScreencast(false);
    }
    return this.tabs.get(tabId)!;
  }

  private async ensureActiveTab(): Promise<TabRecord> {
    await this.ensureContext();
    if (this.activeTabId) {
      const existing = this.tabs.get(this.activeTabId);
      if (existing && !existing.page.isClosed()) {
        return existing;
      }
    }
    return await this.createManagedPage();
  }

  private async listTabSummaries(): Promise<
    Array<{ tabId: string; url: string; title: string; active: boolean }>
  > {
    const summaries: Array<{ tabId: string; url: string; title: string; active: boolean }> = [];
    for (const [tabId, rec] of this.tabs.entries()) {
      if (rec.page.isClosed()) {
        this.tabs.delete(tabId);
        continue;
      }
      let title = "";
      try {
        title = await rec.page.title();
      } catch {}
      summaries.push({
        tabId,
        url: rec.page.url(),
        title,
        active: tabId === this.activeTabId,
      });
    }
    return summaries;
  }

  private resolveLocatorForRef(tab: TabRecord, entry: SnapshotElementRef): PlaywrightLocatorLike {
    const snapId = tab.lastSnapshotId;
    if (snapId) {
      const escapedRef = entry.ref.replace(/"/g, '\\"');
      const escapedSnap = snapId.replace(/"/g, '\\"');
      return tab.page.locator(
        `[data-sandbox-ref="${escapedRef}"][data-sandbox-snap="${escapedSnap}"]`
      );
    }
    return entry.name
      ? tab.page.getByRole(entry.role, { name: entry.name, exact: true }).nth(entry.nth)
      : tab.page.getByRole(entry.role).nth(entry.nth);
  }

  private async resolveLiveLocator(
    tab: TabRecord,
    entry: SnapshotElementRef
  ): Promise<PlaywrightLocatorLike | null> {
    if (tab.lastSnapshotId) {
      const stamped = this.resolveLocatorForRef(tab, entry);
      try {
        if ((await stamped.count()) === 1) {
          return stamped.first();
        }
      } catch {}
    }
    const roleLoc = entry.name
      ? tab.page.getByRole(entry.role, { name: entry.name, exact: true }).nth(entry.nth)
      : tab.page.getByRole(entry.role).nth(entry.nth);
    try {
      if ((await roleLoc.count()) > 0) {
        return roleLoc;
      }
    } catch {}
    return null;
  }

  private async inspectElementDomMetadata(
    locator: PlaywrightLocatorLike,
    entry: SnapshotElementRef,
    snapshotId?: string
  ): Promise<BrowserElementMetadata> {
    try {
      const dom = await locator.evaluate(
        (rawEl, stamp: { ref: string; snapId: string; role: string; name: string }) => {
          const el = rawEl as {
            tagName?: string;
            getAttribute?: (k: string) => string | null;
            setAttribute?: (k: string, v: string) => void;
            closest?: (sel: string) => unknown;
            type?: string;
            name?: string;
            id?: string;
            placeholder?: string;
            href?: string;
          };
          if (stamp.snapId && typeof el.setAttribute === "function") {
            try {
              el.setAttribute("data-sandbox-ref", stamp.ref);
              el.setAttribute("data-sandbox-snap", stamp.snapId);
            } catch {}
          }
          const tagName = (el.tagName || "").toLowerCase();
          const inputType = (
            el.getAttribute?.("type") ||
            (typeof el.type === "string" ? el.type : "") ||
            ""
          ).toLowerCase();
          const autocomplete = (el.getAttribute?.("autocomplete") || "").toLowerCase();
          const nameAttr = el.getAttribute?.("name") || el.name || "";
          const idAttr = el.getAttribute?.("id") || el.id || "";
          const ariaLabel = el.getAttribute?.("aria-label") || "";
          const placeholder = el.getAttribute?.("placeholder") || el.placeholder || "";
          const href = tagName === "a" ? el.getAttribute?.("href") || el.href || "" : "";

          const form = el.closest?.("form") as {
            getAttribute?: (k: string) => string | null;
            method?: string;
            querySelector?: (sel: string) => unknown;
            querySelectorAll?: (sel: string) => Iterable<unknown>;
          } | null;
          const insideForm = Boolean(form);
          const formMethod = (form?.getAttribute?.("method") || form?.method || "").toLowerCase();
          const insidePostForm = Boolean(form && formMethod === "post");
          const formRole = (form?.getAttribute?.("role") || "").toLowerCase();
          const inSearchRole = formRole === "search" || Boolean(el.closest?.('[role="search"]'));
          const formHasSearchInput = Boolean(
            form?.querySelector?.('input[type="search"], [role="searchbox"]')
          );
          const formHasSensitiveControl = Boolean(
            form?.querySelector?.('input[type="password"], input[type="file"]')
          );
          const searchHint = [nameAttr, idAttr, ariaLabel, placeholder, stamp.role, stamp.name]
            .filter(Boolean)
            .join(" ");
          const isSearchForm = Boolean(
            insideForm &&
            !insidePostForm &&
            !formHasSensitiveControl &&
            (inputType === "search" ||
              stamp.role === "searchbox" ||
              inSearchRole ||
              formHasSearchInput ||
              /\bsearch\b/i.test(searchHint))
          );
          const isSubmit =
            (tagName === "input" && (inputType === "submit" || inputType === "image")) ||
            (tagName === "button" &&
              (inputType === "submit" ||
                (insideForm && inputType !== "button" && inputType !== "reset")));
          const isFileInput = tagName === "input" && inputType === "file";

          const formSummary: Array<{ label: string; filled: boolean }> = [];
          if (form && isSubmit && typeof form.querySelectorAll === "function") {
            const fields = Array.from(form.querySelectorAll("input, textarea, select"));
            for (const fRaw of fields) {
              const f = fRaw as {
                tagName?: string;
                getAttribute?: (k: string) => string | null;
                value?: string;
                checked?: boolean;
              };
              const ft = (f.getAttribute?.("type") || "").toLowerCase();
              if (ft === "hidden" || ft === "submit" || ft === "button" || ft === "reset") continue;
              const label =
                f.getAttribute?.("aria-label") ||
                f.getAttribute?.("name") ||
                f.getAttribute?.("placeholder") ||
                f.getAttribute?.("id") ||
                (f.tagName || "field").toLowerCase();
              const filled =
                ft === "checkbox" || ft === "radio"
                  ? Boolean(f.checked)
                  : typeof f.value === "string" && f.value.trim().length > 0;
              formSummary.push({ label: String(label).slice(0, 60), filled });
              if (formSummary.length >= 12) break;
            }
          }

          return {
            tagName,
            inputType,
            autocomplete,
            nameAttr,
            idAttr,
            ariaLabel,
            placeholder,
            href,
            insideForm,
            insidePostForm,
            formMethod,
            isSearchForm,
            isSubmit,
            isFileInput,
            formSummary,
          };
        },
        { ref: entry.ref, snapId: snapshotId || "", role: entry.role, name: entry.name },
        { timeout: 1_500 }
      );

      const isCredential = isCredentialFieldMetadata({
        tagName: dom.tagName,
        inputType: dom.inputType,
        autocomplete: dom.autocomplete,
        name: dom.nameAttr,
        id: dom.idAttr,
        ariaLabel: dom.ariaLabel || entry.name,
        placeholder: dom.placeholder,
      });

      return {
        ref: entry.ref,
        role: entry.role,
        name: entry.name,
        tagName: dom.tagName,
        inputType: dom.inputType || undefined,
        autocomplete: dom.autocomplete || undefined,
        isSubmit: dom.isSubmit,
        insideForm: dom.insideForm,
        insidePostForm: dom.insidePostForm,
        ...(dom.formMethod ? { formMethod: dom.formMethod } : {}),
        ...(dom.isSearchForm ? { isSearchForm: true } : {}),
        isCredential,
        isFileInput: dom.isFileInput,
        ...(dom.href ? { href: dom.href } : {}),
        ...(dom.formSummary.length > 0
          ? { formSummary: dom.formSummary as BrowserFormFieldSummary[] }
          : {}),
      };
    } catch {
      return {
        ref: entry.ref,
        role: entry.role,
        name: entry.name,
        isCredential: isCredentialFieldMetadata({ ariaLabel: entry.name }),
      };
    }
  }

  private async detectChallengeOrLoginWall(
    page: PlaywrightPageLike,
    httpStatus?: number
  ): Promise<
    | { kind: "none" }
    | { kind: "captcha"; provider: string; reason: string }
    | { kind: "login"; reason: string }
  > {
    if (page.isClosed()) return { kind: "none" };
    const currentUrl = page.url();
    const frameUrls: string[] = [];
    try {
      for (const f of page.frames()) {
        const fu = f.url();
        if (fu) frameUrls.push(fu);
      }
    } catch {}

    try {
      const probe = await page.evaluate(
        ({ urls, status }: { urls: string[]; status?: number }) => {
          type DomElem = {
            getAttribute?: (k: string) => string | null;
            getBoundingClientRect?: () => { width: number; height: number };
            closest?: (sel: string) => unknown;
          };
          const g = globalThis as unknown as {
            getComputedStyle?: (el: unknown) => {
              display?: string;
              visibility?: string;
              opacity?: string;
            };
            document?: {
              title?: string;
              body?: { innerText?: string };
              querySelector?: (sel: string) => DomElem | null;
              querySelectorAll?: (sel: string) => Iterable<DomElem>;
            };
          };
          const doc = g.document;
          if (!doc) {
            return {
              captchaProvider: "",
              hasPasswordInput: false,
              title: "",
              bodySnippet: "",
            };
          }
          const title = (doc.title || "").slice(0, 200);
          const fullBodyText = (doc.body?.innerText || "").trim();
          const bodySnippet = fullBodyText.slice(0, 1500);
          const bodyLen = fullBodyText.length;

          // NOTE: Do NOT declare named nested functions inside page.evaluate callbacks
          // because tsx/esbuild injects __name(...) helpers that do not exist in browser pages.
          const challengeInterstitialCopy =
            /just a moment|verify you are human|attention required!\s*\|\s*cloudflare|are you a robot|checking your browser|please complete the security check|unusual traffic from your computer/i.test(
              `${title}\n${bodySnippet}`
            );
          const isChallengeHttpStatus = status === 403 || status === 429 || status === 503;
          const isInterstitialPage =
            (challengeInterstitialCopy && bodyLen < 2500) ||
            (isChallengeHttpStatus && (challengeInterstitialCopy || bodyLen < 800));

          const visibleIframeSrcs: string[] = [];
          const allIframeSrcs: string[] = [];
          const iframes = doc.querySelectorAll?.("iframe[src]") || [];
          for (const el of iframes) {
            const src = (el.getAttribute?.("src") || "").toLowerCase();
            if (!src) continue;
            allIframeSrcs.push(src);
            try {
              const style = g.getComputedStyle?.(el);
              const hiddenStyle =
                style &&
                (style.display === "none" ||
                  style.visibility === "hidden" ||
                  (style.opacity !== undefined && parseFloat(style.opacity) === 0));
              const rect = el.getBoundingClientRect?.();
              if (!hiddenStyle && rect && rect.width >= 16 && rect.height >= 16) {
                visibleIframeSrcs.push(src);
              }
            } catch {}
          }
          const lowerFrameUrls = urls.map((u) => u.toLowerCase());

          let captchaProvider = "";

          // 1. Cloudflare Turnstile / Cloudflare challenge interstitial
          let hasVisibleTurnstile = false;
          let hasAnyTurnstile = false;
          for (const el of doc.querySelectorAll?.(
            '.cf-turnstile, input[name="cf-turnstile-response"], #challenge-running, #challenge-stage'
          ) || []) {
            hasAnyTurnstile = true;
            try {
              const style = g.getComputedStyle?.(el);
              const hiddenStyle =
                style &&
                (style.display === "none" ||
                  style.visibility === "hidden" ||
                  (style.opacity !== undefined && parseFloat(style.opacity) === 0));
              const rect = el.getBoundingClientRect?.();
              if (!hiddenStyle && rect && rect.width >= 16 && rect.height >= 16) {
                hasVisibleTurnstile = true;
                break;
              }
            } catch {}
          }
          const hasTurnstileIframe =
            visibleIframeSrcs.some((u) => u.includes("challenges.cloudflare.com")) ||
            (isInterstitialPage &&
              (lowerFrameUrls.some((u) => u.includes("challenges.cloudflare.com")) ||
                allIframeSrcs.some((u) => u.includes("challenges.cloudflare.com"))));
          if (
            hasTurnstileIframe ||
            hasVisibleTurnstile ||
            (isInterstitialPage && hasAnyTurnstile)
          ) {
            captchaProvider = "Cloudflare Turnstile";
          }

          // 2. Google reCAPTCHA (strictly visible interactive widget/challenge iframe or interstitial;
          //    never passive/invisible reCAPTCHA v3 <script src> tags or .grecaptcha-badge)
          if (!captchaProvider) {
            let hasVisibleRecaptcha = false;
            let hasAnyNonInvisibleRecaptcha = false;
            for (const el of doc.querySelectorAll?.(".g-recaptcha") || []) {
              const sizeAttr = (el.getAttribute?.("data-size") || "").toLowerCase();
              if (sizeAttr === "invisible" || el.closest?.(".grecaptcha-badge")) continue;
              hasAnyNonInvisibleRecaptcha = true;
              try {
                const style = g.getComputedStyle?.(el);
                const hiddenStyle =
                  style &&
                  (style.display === "none" ||
                    style.visibility === "hidden" ||
                    (style.opacity !== undefined && parseFloat(style.opacity) === 0));
                const rect = el.getBoundingClientRect?.();
                if (!hiddenStyle && rect && rect.width >= 16 && rect.height >= 16) {
                  hasVisibleRecaptcha = true;
                  break;
                }
              } catch {}
            }
            const hasRecaptchaChallengeIframe =
              visibleIframeSrcs.some(
                (u) =>
                  (u.includes("google.com/recaptcha") || u.includes("recaptcha.net")) &&
                  !u.includes("size=invisible") &&
                  !u.includes("badge=") &&
                  (u.includes("/bframe") || u.includes("/anchor"))
              ) ||
              (isInterstitialPage &&
                lowerFrameUrls.some(
                  (u) =>
                    (u.includes("google.com/recaptcha") || u.includes("recaptcha.net")) &&
                    !u.includes("size=invisible") &&
                    !u.includes("badge=") &&
                    (u.includes("/bframe") || u.includes("/anchor"))
                ));
            if (
              hasRecaptchaChallengeIframe ||
              hasVisibleRecaptcha ||
              (isInterstitialPage && hasAnyNonInvisibleRecaptcha)
            ) {
              captchaProvider = "Google reCAPTCHA";
            }
          }

          // 3. hCaptcha
          if (!captchaProvider) {
            let hasVisibleHcaptcha = false;
            let hasAnyNonInvisibleHcaptcha = false;
            for (const el of doc.querySelectorAll?.(".h-captcha") || []) {
              const sizeAttr = (el.getAttribute?.("data-size") || "").toLowerCase();
              if (sizeAttr === "invisible") continue;
              hasAnyNonInvisibleHcaptcha = true;
              try {
                const style = g.getComputedStyle?.(el);
                const hiddenStyle =
                  style &&
                  (style.display === "none" ||
                    style.visibility === "hidden" ||
                    (style.opacity !== undefined && parseFloat(style.opacity) === 0));
                const rect = el.getBoundingClientRect?.();
                if (!hiddenStyle && rect && rect.width >= 16 && rect.height >= 16) {
                  hasVisibleHcaptcha = true;
                  break;
                }
              } catch {}
            }
            const hasHcaptchaIframe =
              visibleIframeSrcs.some((u) => u.includes("hcaptcha.com")) ||
              (isInterstitialPage && lowerFrameUrls.some((u) => u.includes("hcaptcha.com")));
            if (
              hasHcaptchaIframe ||
              hasVisibleHcaptcha ||
              (isInterstitialPage && hasAnyNonInvisibleHcaptcha)
            ) {
              captchaProvider = "hCaptcha";
            }
          }

          // 4. Arkose / FunCaptcha
          if (!captchaProvider) {
            if (
              visibleIframeSrcs.some(
                (u) => u.includes("arkoselabs.com") || u.includes("funcaptcha.com")
              ) ||
              (isInterstitialPage &&
                lowerFrameUrls.some(
                  (u) => u.includes("arkoselabs.com") || u.includes("funcaptcha.com")
                ))
            ) {
              captchaProvider = "Arkose/FunCaptcha";
            }
          }

          // 5. Generic bot-challenge interstitial page
          if (!captchaProvider && isInterstitialPage && challengeInterstitialCopy) {
            captchaProvider = "Bot Challenge Interstitial";
          }

          const hasPasswordInput = Boolean(doc.querySelector?.('input[type="password"]'));
          return { captchaProvider, hasPasswordInput, title, bodySnippet };
        },
        { urls: frameUrls, status: httpStatus }
      );

      if (probe.captchaProvider) {
        return {
          kind: "captcha",
          provider: probe.captchaProvider,
          reason: `${probe.captchaProvider} challenge detected on ${currentUrl}`,
        };
      }

      if (httpStatus === 401 || httpStatus === 403) {
        if (
          /just a moment|captcha|verify you are human|cloudflare|robot/i.test(
            `${probe.title}\n${probe.bodySnippet}`
          )
        ) {
          return {
            kind: "captcha",
            provider: `HTTP ${httpStatus} Challenge`,
            reason: `HTTP ${httpStatus} bot challenge detected on ${currentUrl}`,
          };
        }
        return {
          kind: "login",
          reason: `HTTP ${httpStatus} authentication wall detected on ${currentUrl}`,
        };
      }

      let host = "";
      let pathname = "";
      try {
        const parsed = new URL(currentUrl);
        host = parsed.hostname.toLowerCase();
        pathname = parsed.pathname;
      } catch {}

      if (LOGIN_WALL_HOST_PATTERNS.some((re) => re.test(host))) {
        return {
          kind: "login",
          reason: `OAuth/login redirect detected (${host})`,
        };
      }
      if (probe.hasPasswordInput && LOGIN_WALL_PATH_PATTERN.test(pathname)) {
        return {
          kind: "login",
          reason: `Login page with password field detected (${currentUrl})`,
        };
      }
    } catch {}

    return { kind: "none" };
  }

  private async captureSnapshotForTab(
    tab: TabRecord,
    mode: "interactive" | "full" = "interactive",
    maxChars: number = DEFAULT_SNAPSHOT_MAX_CHARS
  ): Promise<{
    tabId: string;
    url: string;
    title: string;
    snapshotId: string;
    snapshot: string;
    truncated: boolean;
    _refMeta: BrowserElementMetadata[];
    _activeElementInForm: boolean;
    _activeElementInSearchForm: boolean;
  }> {
    const url = tab.page.url();
    let title = "";
    try {
      title = await tab.page.title();
      this.lastKnownTitle = title;
    } catch {}

    let rawAria = "";
    try {
      rawAria = await tab.page.locator(":root").ariaSnapshot({ timeout: 10_000 });
    } catch {
      rawAria = "";
    }

    const snapshotId = `snap-${this.nextSnapshotNum++}`;
    const formatted = formatAriaSnapshotWithRefs(rawAria, {
      snapshotId,
      tabId: tab.tabId,
      url,
      title,
      mode,
      maxChars,
    });

    tab.refs.clear();
    tab.refMeta.clear();
    for (const entry of formatted.refs) {
      tab.refs.set(entry.ref, entry);
    }
    tab.lastSnapshotId = snapshotId;
    tab.lastSnapshotUrl = url;
    tab.lastSnapshotNavSeq = tab.navSeq;

    // Inspect interactive DOM elements (bounded to first 80 refs) to populate server-side
    // approval classification & credential metadata and stamp ephemeral data-sandbox-ref attrs.
    const toInspect = formatted.refs.slice(0, 80);
    for (const entry of toInspect) {
      const roleLoc = entry.name
        ? tab.page.getByRole(entry.role, { name: entry.name, exact: true }).nth(entry.nth)
        : tab.page.getByRole(entry.role).nth(entry.nth);
      const meta = await this.inspectElementDomMetadata(roleLoc, entry, snapshotId);
      tab.refMeta.set(entry.ref, meta);
    }

    // Install/reset DOM mutation observer AFTER stamping refs so stamping itself never triggers stale.
    let activeElementInForm = false;
    let activeElementInSearchForm = false;
    try {
      const activeFormState = await tab.page.evaluate((snapId: string) => {
        const g = globalThis as unknown as {
          __sandboxSnapshotId?: string;
          __sandboxDomMutated?: boolean;
          __sandboxObserver?: { disconnect?: () => void };
          document?: {
            documentElement?: unknown;
            activeElement?: {
              getAttribute?: (k: string) => string | null;
              closest?: (sel: string) => {
                getAttribute?: (k: string) => string | null;
                method?: string;
                querySelector?: (sel: string) => unknown;
              } | null;
            } | null;
          };
          MutationObserver?: new (
            cb: (
              records: Array<{
                type: string;
                attributeName?: string | null;
                addedNodes?: ArrayLike<{ nodeType?: number }>;
                removedNodes?: ArrayLike<{ nodeType?: number }>;
              }>
            ) => void
          ) => {
            observe: (target: unknown, opts: Record<string, unknown>) => void;
            disconnect: () => void;
          };
        };
        g.__sandboxSnapshotId = snapId;
        g.__sandboxDomMutated = false;
        if (g.__sandboxObserver?.disconnect) {
          try {
            g.__sandboxObserver.disconnect();
          } catch {}
        }
        if (g.MutationObserver && g.document?.documentElement) {
          const obs = new g.MutationObserver((records) => {
            for (const rec of records) {
              if (rec.type === "attributes") {
                if (
                  rec.attributeName === "data-sandbox-ref" ||
                  rec.attributeName === "data-sandbox-snap"
                ) {
                  continue;
                }
                g.__sandboxDomMutated = true;
                return;
              }
              if (rec.type === "childList") {
                const added = rec.addedNodes ? Array.from(rec.addedNodes) : [];
                const removed = rec.removedNodes ? Array.from(rec.removedNodes) : [];
                if (
                  added.some((n) => n?.nodeType === 1) ||
                  removed.some((n) => n?.nodeType === 1)
                ) {
                  g.__sandboxDomMutated = true;
                  return;
                }
              }
            }
          });
          obs.observe(g.document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: [
              "disabled",
              "hidden",
              "type",
              "name",
              "href",
              "action",
              "aria-hidden",
            ],
          });
          g.__sandboxObserver = obs;
        }
        const activeEl = g.document?.activeElement;
        const form = activeEl?.closest?.("form") ?? null;
        if (!form) {
          return { inForm: false, inSearchForm: false };
        }
        const method = (form.getAttribute?.("method") || form.method || "").toLowerCase();
        const isPost = method === "post";
        const formRole = (form.getAttribute?.("role") || "").toLowerCase();
        const activeType = (activeEl?.getAttribute?.("type") || "").toLowerCase();
        const activeRole = (activeEl?.getAttribute?.("role") || "").toLowerCase();
        const activeHint = [
          activeEl?.getAttribute?.("name"),
          activeEl?.getAttribute?.("id"),
          activeEl?.getAttribute?.("aria-label"),
          activeEl?.getAttribute?.("placeholder"),
        ]
          .filter(Boolean)
          .join(" ");
        const hasSensitive = Boolean(
          form.querySelector?.('input[type="password"], input[type="file"]')
        );
        const hasSearchInput = Boolean(
          form.querySelector?.('input[type="search"], [role="searchbox"]')
        );
        const inSearchForm =
          !isPost &&
          !hasSensitive &&
          (formRole === "search" ||
            Boolean(activeEl?.closest?.('[role="search"]')) ||
            activeType === "search" ||
            activeRole === "searchbox" ||
            hasSearchInput ||
            /\bsearch\b/i.test(activeHint));
        return { inForm: true, inSearchForm };
      }, snapshotId);
      activeElementInForm = activeFormState.inForm;
      activeElementInSearchForm = activeFormState.inSearchForm;
    } catch {}
    tab.activeElementInForm = activeElementInForm;
    tab.activeElementInSearchForm = activeElementInSearchForm;

    return {
      tabId: tab.tabId,
      url,
      title,
      snapshotId,
      snapshot: formatted.snapshot,
      truncated: formatted.truncated,
      _refMeta: Array.from(tab.refMeta.values()),
      _activeElementInForm: activeElementInForm,
      _activeElementInSearchForm: activeElementInSearchForm,
    };
  }

  private drainEventExtras(): Record<string, unknown> {
    const extras: Record<string, unknown> = {};
    if (this.lastDialogDismissed) {
      extras.dialogDismissed = this.lastDialogDismissed;
      this.lastDialogDismissed = null;
    }
    if (this.recentlyOpenedTabs.length > 0) {
      extras.openedTabs = [...this.recentlyOpenedTabs];
      this.recentlyOpenedTabs = [];
    }
    if (this.recentDownloads.length > 0) {
      extras.downloads = [...this.recentDownloads];
      this.recentDownloads = [];
    }
    return extras;
  }

  public async handleTool(
    tool: string,
    rawArgs: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const policy =
      rawArgs._policy && typeof rawArgs._policy === "object"
        ? (rawArgs._policy as WorkerPolicyOverride)
        : undefined;
    this.applyPolicy(policy);

    const args: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawArgs || {})) {
      if (k === "_policy") continue;
      args[k] = v;
    }

    try {
      let res: Record<string, unknown>;
      if (tool === "browser_navigate") {
        res = await this.handleNavigate(args);
      } else if (tool === "browser_snapshot") {
        res = await this.handleSnapshot(args);
      } else if (tool === "browser_act") {
        res = await this.handleAct(args);
      } else if (tool === "browser_screenshot") {
        res = await this.handleScreenshot(args);
      } else if (tool === "browser_tabs") {
        res = await this.handleTabs(args);
      } else if (tool === "browser_session") {
        res = await this.handleSession(args);
      } else {
        return {
          success: false,
          error: `Unsupported browser tool: ${tool}`,
        };
      }
      if (
        tool === "browser_navigate" ||
        tool === "browser_act" ||
        (tool === "browser_session" && args.op === "resume")
      ) {
        await this.persistDedicatedCookiesIfNeeded();
      }
      return res;
    } finally {
      // Clear single-use one-time approved URL after the call completes
      this.oneTimeApprovedUrl = null;
    }
  }

  private async handleNavigate(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
    if (!rawUrl) {
      return { success: false, error: "url is required for browser_navigate." };
    }

    const ssrf = await validateUrlForSsrf(rawUrl, {
      allowLoopbackPorts: this.allowLoopbackPorts,
      localHostAllowlist: this.localHostAllowlist,
    });
    if (!ssrf.allowed) {
      return {
        success: false,
        code: BLOCKED_SSRF_CODE,
        error: `${BLOCKED_SSRF_CODE}: ${ssrf.reason || "Blocked by SSRF policy"}`,
      };
    }

    if (!this.isNavigationDomainAllowed(rawUrl)) {
      const domain = normalizeDomainHost(rawUrl) || "unknown";
      return {
        success: false,
        ok: false,
        code: "CROSS_DOMAIN_APPROVAL_REQUIRED",
        approvalRequired: true,
        targetUrl: rawUrl,
        targetDomain: domain,
        error: `CROSS_DOMAIN_APPROVAL_REQUIRED: Navigation to '${domain}' is outside session allowlist and requires owner approval.`,
      };
    }

    const newTab = args.newTab === true;
    const waitUntil: "domcontentloaded" | "load" =
      args.waitUntil === "load" ? "load" : "domcontentloaded";

    let tab: TabRecord;
    if (newTab) {
      if (this.tabs.size >= MAX_OPEN_TABS) {
        return {
          success: false,
          error: `Maximum open tab limit (${MAX_OPEN_TABS}) reached. Close a tab via browser_tabs(op="close") first.`,
        };
      }
      tab = await this.createManagedPage();
    } else {
      tab = await this.ensureActiveTab();
    }

    this.lastBlockedSsrf = null;
    this.lastBlockedCrossDomain = null;
    let responseStatus: number | undefined;
    try {
      const navResp = await tab.page.goto(rawUrl, {
        waitUntil,
        timeout: DEFAULT_NAVIGATION_TIMEOUT_MS,
      });
      if (navResp && typeof navResp.status === "function") {
        responseStatus = navResp.status();
      }
    } catch (err: unknown) {
      const blockedSsrf = this.lastBlockedSsrf as { url: string; reason: string } | null;
      if (blockedSsrf) {
        this.lastBlockedSsrf = null;
        return {
          success: false,
          code: BLOCKED_SSRF_CODE,
          error: `${BLOCKED_SSRF_CODE}: ${blockedSsrf.reason} (${blockedSsrf.url})`,
        };
      }
      const blockedDomain = this.lastBlockedCrossDomain as {
        url: string;
        domain: string;
        reason: string;
      } | null;
      if (blockedDomain) {
        this.lastBlockedCrossDomain = null;
        return {
          success: false,
          ok: false,
          code: "CROSS_DOMAIN_APPROVAL_REQUIRED",
          approvalRequired: true,
          targetUrl: blockedDomain.url,
          targetDomain: blockedDomain.domain,
          error: `CROSS_DOMAIN_APPROVAL_REQUIRED: ${blockedDomain.reason}`,
        };
      }
      await this.settleDownloads();
      if (this.recentDownloads.length > 0) {
        const tabs = await this.listTabSummaries();
        return {
          success: true,
          tabId: tab.tabId,
          url: tab.page.url(),
          tabs,
          ...this.drainEventExtras(),
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Navigation failed: ${message}` };
    }

    if (this.lastBlockedSsrf) {
      const blocked = this.lastBlockedSsrf as { url: string; reason: string };
      this.lastBlockedSsrf = null;
      return {
        success: false,
        code: BLOCKED_SSRF_CODE,
        error: `${BLOCKED_SSRF_CODE}: ${blocked.reason} (${blocked.url})`,
      };
    }

    if (this.lastBlockedCrossDomain) {
      const blocked = this.lastBlockedCrossDomain as {
        url: string;
        domain: string;
        reason: string;
      };
      this.lastBlockedCrossDomain = null;
      return {
        success: false,
        ok: false,
        code: "CROSS_DOMAIN_APPROVAL_REQUIRED",
        approvalRequired: true,
        targetUrl: blocked.url,
        targetDomain: blocked.domain,
        error: `CROSS_DOMAIN_APPROVAL_REQUIRED: ${blocked.reason}`,
      };
    }

    if (!tab.page.isClosed()) {
      await tab.page.waitForTimeout(NAVIGATION_SETTLE_MS).catch(() => {});
      await this.settleDownloads();
      const finalUrl = tab.page.url();
      const finalVerdict = await validateUrlForSsrf(finalUrl, {
        allowLoopbackPorts: this.allowLoopbackPorts,
        localHostAllowlist: this.localHostAllowlist,
      });
      if (!finalVerdict.allowed) {
        return {
          success: false,
          code: BLOCKED_SSRF_CODE,
          error: `${BLOCKED_SSRF_CODE}: ${finalVerdict.reason || "Final navigation URL blocked by SSRF policy"} (${finalUrl})`,
        };
      }
    }

    const snap = await this.captureSnapshotForTab(tab, "interactive", DEFAULT_SNAPSHOT_MAX_CHARS);
    const tabs = await this.listTabSummaries();
    const challenge = await this.detectChallengeOrLoginWall(tab.page, responseStatus);

    if (challenge.kind === "captcha") {
      return {
        success: false,
        ok: false,
        code: "CAPTCHA_DETECTED",
        handoffRequired: true,
        provider: challenge.provider,
        error: `CAPTCHA_DETECTED: ${challenge.reason}. Do NOT attempt to solve or bypass it. Call browser_session(op="handoff") so the owner can take over.`,
        ...snap,
        tabs,
        ...this.drainEventExtras(),
      };
    }

    if (challenge.kind === "login") {
      this.screencastPrivacyPaused = true;
      this.screencastPrivacyReason =
        "Login wall detected — live frame paused and blurred for credential safety.";
      await this.syncScreencast(false);
      return {
        success: false,
        ok: false,
        code: "LOGIN_REQUIRED",
        handoffRequired: true,
        privacyBlurred: true,
        error: `LOGIN_REQUIRED: ${challenge.reason}. Call browser_session(op="handoff") so the owner can sign in directly.`,
        ...snap,
        tabs,
        ...this.drainEventExtras(),
      };
    }

    if (this.screencastRequested && !this.screencastPrivacyPaused) {
      await this.syncScreencast(true);
    }

    return {
      success: true,
      ...snap,
      tabs,
      ...this.drainEventExtras(),
    };
  }

  private async handleAct(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
      return {
        success: false,
        ok: false,
        error: "No active browser page. Call browser_navigate first.",
      };
    }
    const tab = this.tabs.get(this.activeTabId)!;
    if (tab.page.isClosed()) {
      return {
        success: false,
        ok: false,
        error: "Active browser tab was closed. Call browser_navigate or browser_tabs(op='switch').",
      };
    }

    const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
    const allowedActions = new Set([
      "click",
      "type",
      "select",
      "press",
      "scroll",
      "hover",
      "check",
      "upload",
    ]);
    if (!allowedActions.has(action)) {
      return {
        success: false,
        ok: false,
        error: `Invalid browser_act action '${action}'. Allowed: click, type, select, press, scroll, hover, check, upload.`,
      };
    }

    const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
    const requestedSnapshotId =
      typeof args.snapshotId === "string" && args.snapshotId.trim()
        ? args.snapshotId.trim()
        : undefined;

    const makeStaleResponse = async (reason: string): Promise<Record<string, unknown>> => {
      const freshSnap = await this.captureSnapshotForTab(
        tab,
        "interactive",
        DEFAULT_SNAPSHOT_MAX_CHARS
      );
      return {
        success: false,
        ok: false,
        code: "STALE_SNAPSHOT",
        error: `STALE_SNAPSHOT: ${reason}. Retry using the refreshed snapshotId and @eN refs below.`,
        ...freshSnap,
        ...this.drainEventExtras(),
      };
    };

    // 1. Validate snapshotId & navigation epoch before acting
    if (requestedSnapshotId && requestedSnapshotId !== tab.lastSnapshotId) {
      return await makeStaleResponse(
        `snapshotId '${requestedSnapshotId}' is stale (current is '${tab.lastSnapshotId || "none"}')`
      );
    }

    const currentUrl = tab.page.url();
    if (
      tab.lastSnapshotId &&
      (tab.navSeq !== tab.lastSnapshotNavSeq ||
        (tab.lastSnapshotUrl && currentUrl !== tab.lastSnapshotUrl))
    ) {
      return await makeStaleResponse("Page navigated since the last snapshot");
    }

    // 2. Check DOM mutation observer epoch for ref-targeted actions or snapshot-pinned actions
    if (tab.lastSnapshotId && (ref || requestedSnapshotId)) {
      try {
        const domState = await tab.page.evaluate(() => {
          const g = globalThis as unknown as {
            __sandboxSnapshotId?: string;
            __sandboxDomMutated?: boolean;
          };
          return {
            snapId: g.__sandboxSnapshotId || "",
            mutated: Boolean(g.__sandboxDomMutated),
          };
        });
        if (domState.mutated || (domState.snapId && domState.snapId !== tab.lastSnapshotId)) {
          return await makeStaleResponse("DOM mutated since the last snapshot");
        }
      } catch {
        return await makeStaleResponse("Page context changed since the last snapshot");
      }
    }

    // 3. Resolve element ref when required or supplied
    const requiresRef =
      action === "click" ||
      action === "type" ||
      action === "select" ||
      action === "hover" ||
      action === "check";
    if (requiresRef && !ref) {
      return {
        success: false,
        ok: false,
        error: `Element ref (e.g. '@e1') is required for browser_act action '${action}'.`,
      };
    }

    let locator: PlaywrightLocatorLike | null = null;
    let entry: SnapshotElementRef | undefined;
    if (ref) {
      entry = tab.refs.get(ref);
      if (!entry) {
        return await makeStaleResponse(`Element ref '${ref}' does not exist in current snapshot`);
      }
      locator = await this.resolveLiveLocator(tab, entry);
      if (!locator) {
        return await makeStaleResponse(`Element ref '${ref}' is detached or no longer present`);
      }
    }

    // 4. Hard-block typing into password / OTP / payment credential fields (NEVER log value)
    if (action === "type" && locator && entry) {
      const cachedMeta = tab.refMeta.get(entry.ref);
      const liveMeta = await this.inspectElementDomMetadata(locator, entry, tab.lastSnapshotId);
      if (cachedMeta?.isCredential || liveMeta.isCredential) {
        this.screencastPrivacyPaused = true;
        this.screencastPrivacyReason =
          "Credential field blocked — live frame paused and blurred for privacy.";
        await this.syncScreencast(false);
        return {
          success: false,
          ok: false,
          code: "CREDENTIAL_FIELD_BLOCKED",
          handoffRequired: true,
          privacyBlurred: true,
          elementRef: entry.ref,
          elementName: entry.name,
          error:
            "CREDENTIAL_FIELD_BLOCKED: Refusing to type into password, OTP, or payment field. Call browser_session(op='handoff') so the owner can enter credentials directly.",
        };
      }
    }

    // 5. Handle file upload explicitly (requires prior approval at server/roundLoop layer)
    if (action === "upload") {
      const rawPath =
        typeof args.filePath === "string"
          ? args.filePath.trim()
          : typeof args.uploadFilePath === "string"
            ? args.uploadFilePath.trim()
            : "";
      if (!rawPath) {
        return {
          success: false,
          ok: false,
          error: "filePath is required for browser_act action 'upload'.",
        };
      }
      if (isSensitiveUploadPath(rawPath)) {
        return {
          success: false,
          ok: false,
          code: "SENSITIVE_PATH_BLOCKED",
          error: `SENSITIVE_PATH_BLOCKED: Refusing to upload sensitive host path '${rawPath}'.`,
        };
      }
      if (!fs.existsSync(rawPath) || !fs.statSync(rawPath).isFile()) {
        return {
          success: false,
          ok: false,
          error: `Upload file not found: ${rawPath}`,
        };
      }
      try {
        if (tab.pendingFileChooser) {
          const chooser = tab.pendingFileChooser;
          tab.pendingFileChooser = null;
          await chooser.setFiles(rawPath);
        } else if (locator) {
          await locator.setInputFiles(rawPath, { timeout: DEFAULT_ACTION_TIMEOUT_MS });
        } else {
          return {
            success: false,
            ok: false,
            error: "No pending file chooser and no file input ref specified for upload.",
          };
        }
      } catch (err: unknown) {
        return {
          success: false,
          ok: false,
          error: `File upload failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      await tab.page.waitForTimeout(ACTION_SETTLE_MS).catch(() => {});
      const snap = await this.captureSnapshotForTab(tab, "interactive", DEFAULT_SNAPSHOT_MAX_CHARS);
      return {
        success: true,
        action: "upload",
        ...(ref ? { ref } : {}),
        uploadedFile: path.basename(rawPath),
        ...snap,
        ...this.drainEventExtras(),
      };
    }

    // 6. Execute interactive action
    this.lastBlockedSsrf = null;
    this.lastBlockedCrossDomain = null;
    this.lastFileChooserOpened = null;

    try {
      if (action === "click" && locator) {
        await locator.click({ timeout: DEFAULT_ACTION_TIMEOUT_MS });
      } else if (action === "type" && locator) {
        const text = typeof args.text === "string" ? args.text : "";
        const clearFirst = args.clearFirst !== false;
        if (clearFirst) {
          await locator.fill(text, { timeout: DEFAULT_ACTION_TIMEOUT_MS });
        } else {
          await locator.click({ timeout: DEFAULT_ACTION_TIMEOUT_MS });
          await locator.type(text, { timeout: DEFAULT_ACTION_TIMEOUT_MS });
        }
      } else if (action === "select" && locator) {
        const valueOrLabel = typeof args.text === "string" ? args.text : "";
        if (!valueOrLabel) {
          return {
            success: false,
            ok: false,
            error: "text (option label or value) is required for browser_act action 'select'.",
          };
        }
        try {
          await locator.selectOption(
            { label: valueOrLabel },
            { timeout: DEFAULT_ACTION_TIMEOUT_MS }
          );
        } catch {
          await locator.selectOption(valueOrLabel, { timeout: DEFAULT_ACTION_TIMEOUT_MS });
        }
      } else if (action === "press") {
        const key = typeof args.key === "string" ? args.key.trim() : "";
        if (!key) {
          return {
            success: false,
            ok: false,
            error:
              "key is required for browser_act action 'press' (e.g. 'Enter', 'Escape', 'Tab').",
          };
        }
        if (locator) {
          await locator.press(key, { timeout: DEFAULT_ACTION_TIMEOUT_MS });
        } else {
          await tab.page.keyboard.press(key);
        }
      } else if (action === "scroll") {
        if (locator) {
          await locator.scrollIntoViewIfNeeded({ timeout: DEFAULT_ACTION_TIMEOUT_MS });
        } else {
          const direction = args.direction === "up" ? "up" : "down";
          const rawAmount =
            typeof args.amount === "number" && Number.isFinite(args.amount)
              ? Math.floor(args.amount)
              : DEFAULT_SCROLL_AMOUNT;
          const amount = Math.max(MIN_SCROLL_AMOUNT, Math.min(MAX_SCROLL_AMOUNT, rawAmount));
          await tab.page.evaluate(
            ({ dir, amt }: { dir: string; amt: number }) => {
              const g = globalThis as unknown as { scrollBy?: (x: number, y: number) => void };
              g.scrollBy?.(0, dir === "up" ? -amt : amt);
            },
            { dir: direction, amt: amount }
          );
        }
      } else if (action === "hover" && locator) {
        await locator.hover({ timeout: DEFAULT_ACTION_TIMEOUT_MS });
      } else if (action === "check" && locator) {
        await locator.check({ timeout: DEFAULT_ACTION_TIMEOUT_MS });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/detached|not attached|no element|strict mode/i.test(msg)) {
        return await makeStaleResponse(`Target element became unavailable (${msg})`);
      }
      return {
        success: false,
        ok: false,
        error: `browser_act(${action}) failed: ${msg}`,
      };
    }

    if (!tab.page.isClosed()) {
      await tab.page.waitForTimeout(ACTION_SETTLE_MS).catch(() => {});
      await this.settleDownloads();
    }

    if (this.lastBlockedSsrf) {
      const blocked = this.lastBlockedSsrf as { url: string; reason: string };
      this.lastBlockedSsrf = null;
      const snap = await this.captureSnapshotForTab(tab, "interactive", DEFAULT_SNAPSHOT_MAX_CHARS);
      return {
        success: false,
        ok: false,
        code: BLOCKED_SSRF_CODE,
        error: `${BLOCKED_SSRF_CODE}: ${blocked.reason} (${blocked.url})`,
        ...snap,
        ...this.drainEventExtras(),
      };
    }

    if (this.lastBlockedCrossDomain) {
      const blocked = this.lastBlockedCrossDomain as {
        url: string;
        domain: string;
        reason: string;
      };
      this.lastBlockedCrossDomain = null;
      const snap = await this.captureSnapshotForTab(tab, "interactive", DEFAULT_SNAPSHOT_MAX_CHARS);
      return {
        success: false,
        ok: false,
        code: "CROSS_DOMAIN_APPROVAL_REQUIRED",
        approvalRequired: true,
        targetUrl: blocked.url,
        targetDomain: blocked.domain,
        error: `CROSS_DOMAIN_APPROVAL_REQUIRED: ${blocked.reason}`,
        ...snap,
        ...this.drainEventExtras(),
      };
    }

    if (this.lastFileChooserOpened) {
      const fc = this.lastFileChooserOpened as { isMultiple: boolean };
      this.lastFileChooserOpened = null;
      const snap = await this.captureSnapshotForTab(tab, "interactive", DEFAULT_SNAPSHOT_MAX_CHARS);
      return {
        success: false,
        ok: false,
        code: "FILE_CHOOSER_OPEN",
        approvalRequired: true,
        isMultiple: fc.isMultiple,
        error:
          "FILE_CHOOSER_OPEN: Page opened a file chooser dialog. Explicit owner approval naming the exact host file path is required before calling browser_act(action='upload', filePath=...).",
        ...snap,
        ...this.drainEventExtras(),
      };
    }

    const snap = await this.captureSnapshotForTab(tab, "interactive", DEFAULT_SNAPSHOT_MAX_CHARS);
    const challenge = await this.detectChallengeOrLoginWall(tab.page);
    if (challenge.kind === "captcha") {
      return {
        success: false,
        ok: false,
        code: "CAPTCHA_DETECTED",
        handoffRequired: true,
        provider: challenge.provider,
        error: `CAPTCHA_DETECTED: ${challenge.reason}. Do NOT attempt to solve or bypass it. Call browser_session(op="handoff") so the owner can take over.`,
        ...snap,
        ...this.drainEventExtras(),
      };
    }
    if (challenge.kind === "login") {
      this.screencastPrivacyPaused = true;
      this.screencastPrivacyReason =
        "Login wall detected — live frame paused and blurred for credential safety.";
      await this.syncScreencast(false);
      return {
        success: false,
        ok: false,
        code: "LOGIN_REQUIRED",
        handoffRequired: true,
        privacyBlurred: true,
        error: `LOGIN_REQUIRED: ${challenge.reason}. Call browser_session(op="handoff") so the owner can sign in directly.`,
        ...snap,
        ...this.drainEventExtras(),
      };
    }

    if (this.screencastRequested && !this.screencastPrivacyPaused && this.cdpSession) {
      await this.emitImmediateScreencastSnapshot(this.cdpSession, tab);
    }

    return {
      success: true,
      action,
      ...(ref ? { ref } : {}),
      ...snap,
      ...this.drainEventExtras(),
    };
  }

  private async handleSnapshot(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
      return {
        success: false,
        error: "No active browser page. Call browser_navigate first.",
      };
    }
    const tab = this.tabs.get(this.activeTabId)!;
    if (tab.page.isClosed()) {
      return {
        success: false,
        error: "Active browser tab was closed. Call browser_navigate or browser_tabs(op='switch').",
      };
    }

    const mode = args.mode === "full" ? "full" : "interactive";
    const maxChars = clampSnapshotMaxChars(args.maxChars);
    const snap = await this.captureSnapshotForTab(tab, mode, maxChars);
    return {
      success: true,
      ...snap,
      ...this.drainEventExtras(),
    };
  }

  private async handleScreenshot(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.activeTabId || !this.tabs.has(this.activeTabId)) {
      return {
        success: false,
        error: "No active browser page. Call browser_navigate first.",
      };
    }
    const tab = this.tabs.get(this.activeTabId)!;
    if (tab.page.isClosed()) {
      return {
        success: false,
        error: "Active browser tab was closed. Call browser_navigate first.",
      };
    }

    const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
    const fullPage = args.fullPage === true;
    const mimeType = "image/jpeg" as const;

    let buf: Buffer;
    try {
      if (ref) {
        const entry = tab.refs.get(ref);
        if (!entry) {
          return {
            success: false,
            code: "STALE_SNAPSHOT",
            error: `Unknown or stale element ref '${ref}'. Call browser_snapshot to refresh refs.`,
          };
        }
        const locator = entry.name
          ? tab.page.getByRole(entry.role, { name: entry.name, exact: true }).nth(entry.nth)
          : tab.page.getByRole(entry.role).nth(entry.nth);
        buf = await locator.screenshot({ type: "jpeg", quality: 85, timeout: 10_000 });
      } else {
        buf = await tab.page.screenshot({
          type: "jpeg",
          quality: 85,
          fullPage,
          timeout: 15_000,
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, error: `Screenshot failed: ${msg}` };
    }

    if (buf.length > MAX_IMAGE_READ_BYTES) {
      return {
        success: false,
        error: `Screenshot exceeds ${MAX_IMAGE_READ_BYTES} byte limit (${buf.length} bytes). Use fullPage: false (viewport) or crop to an element ref.`,
      };
    }

    const dims = parseImageDimensions(buf, mimeType);
    if (!dims) {
      return { success: false, error: "Captured screenshot could not be parsed as valid JPEG." };
    }

    const pixels = dims.width * dims.height;
    if (
      dims.width > MAX_IMAGE_DIMENSION ||
      dims.height > MAX_IMAGE_DIMENSION ||
      pixels > MAX_IMAGE_PIXELS
    ) {
      return {
        success: false,
        error: `Screenshot exceeds dimension limit (${dims.width}x${dims.height}, ${pixels} px; max <=${MAX_IMAGE_DIMENSION}px per side and <=${MAX_IMAGE_PIXELS} px). Call browser_screenshot with fullPage: false (viewport) or target an element ref.`,
      };
    }

    let title = "";
    try {
      title = await tab.page.title();
    } catch {}

    return {
      success: true,
      tabId: tab.tabId,
      url: tab.page.url(),
      title,
      mimeType,
      bytes: buf.length,
      width: dims.width,
      height: dims.height,
      base64: buf.toString("base64"),
      ...this.drainEventExtras(),
    };
  }

  private async handleTabs(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const op = typeof args.op === "string" ? args.op.trim() : "";

    if (op === "list") {
      const tabs = await this.listTabSummaries();
      return {
        success: true,
        activeTabId: this.activeTabId,
        tabs,
        ...this.drainEventExtras(),
      };
    }

    if (op === "switch") {
      const tabId = typeof args.tabId === "string" ? args.tabId.trim() : "";
      const target = tabId ? this.tabs.get(tabId) : undefined;
      if (!target || target.page.isClosed()) {
        return { success: false, error: `Tab not found: ${tabId || "(empty)"}` };
      }
      this.activeTabId = tabId;
      if (this.screencastRequested) {
        await this.syncScreencast(true);
      }
      const snap = await this.captureSnapshotForTab(
        target,
        "interactive",
        DEFAULT_SNAPSHOT_MAX_CHARS
      );
      const tabs = await this.listTabSummaries();
      return {
        success: true,
        activeTabId: this.activeTabId,
        tabs,
        ...snap,
        ...this.drainEventExtras(),
      };
    }

    if (op === "close") {
      const tabId =
        typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : this.activeTabId;
      if (!tabId || !this.tabs.has(tabId)) {
        return { success: false, error: `Tab not found: ${tabId || "(none active)"}` };
      }
      const target = this.tabs.get(tabId)!;
      this.tabs.delete(tabId);
      if (!target.page.isClosed()) {
        await target.page.close().catch(() => {});
      }
      if (this.activeTabId === tabId) {
        const remaining = Array.from(this.tabs.keys());
        this.activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
      }
      const tabs = await this.listTabSummaries();
      return {
        success: true,
        activeTabId: this.activeTabId,
        tabs,
        ...this.drainEventExtras(),
      };
    }

    if (op === "new") {
      const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
      if (rawUrl) {
        return await this.handleNavigate({ url: rawUrl, newTab: true });
      }
      if (this.tabs.size >= MAX_OPEN_TABS) {
        return {
          success: false,
          error: `Maximum open tab limit (${MAX_OPEN_TABS}) reached.`,
        };
      }
      await this.createManagedPage();
      const tabs = await this.listTabSummaries();
      return {
        success: true,
        activeTabId: this.activeTabId,
        tabs,
        ...this.drainEventExtras(),
      };
    }

    return {
      success: false,
      error: `Invalid browser_tabs op '${op}'. Allowed: list, switch, close, new.`,
    };
  }

  private async handleSession(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const op = typeof args.op === "string" ? args.op.trim() : "";

    if (op === "status") {
      const tabs = await this.listTabSummaries();
      const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
      let title = "";
      if (active && !active.page.isClosed()) {
        try {
          title = await active.page.title();
        } catch {}
      }
      const isRunning = Boolean(this.context && (!this.browser || this.browser.isConnected()));
      return {
        success: true,
        status: this.handoffActive ? "handoff" : isRunning ? "active" : "idle",
        activeTabId: this.activeTabId,
        url: active && !active.page.isClosed() ? active.page.url() : null,
        title,
        tabCount: tabs.length,
        tabs,
        headed: this.headed,
        profileMode: this.profileMode,
        handoffActive: this.handoffActive,
        ...this.drainEventExtras(),
      };
    }

    if (op === "wait") {
      const rawMs =
        typeof args.waitMs === "number" && Number.isFinite(args.waitMs)
          ? Math.floor(args.waitMs)
          : typeof args.waitForText === "string" && args.waitForText.trim()
            ? 5_000
            : 1_000;
      const clampedMs = Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS, rawMs));
      const waitForText =
        typeof args.waitForText === "string" && args.waitForText.trim()
          ? args.waitForText.trim()
          : undefined;

      const tab = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
      if (!tab || tab.page.isClosed()) {
        return {
          success: false,
          error: "No active browser page to wait on. Call browser_navigate first.",
        };
      }

      const start = Date.now();
      if (waitForText) {
        try {
          await tab.page.getByText(waitForText).first().waitFor({
            state: "visible",
            timeout: clampedMs,
          });
        } catch {
          const snap = await this.captureSnapshotForTab(
            tab,
            "interactive",
            DEFAULT_SNAPSHOT_MAX_CHARS
          );
          return {
            success: false,
            error: `Timed out after ${clampedMs}ms waiting for text "${waitForText}".`,
            waitedMs: Date.now() - start,
            ...snap,
          };
        }
      } else {
        await tab.page.waitForTimeout(clampedMs);
      }

      const snap = await this.captureSnapshotForTab(tab, "interactive", DEFAULT_SNAPSHOT_MAX_CHARS);
      return {
        success: true,
        status: "active",
        waitedMs: Date.now() - start,
        ...snap,
        ...this.drainEventExtras(),
      };
    }

    if (op === "handoff") {
      const reason =
        typeof args.reason === "string" && args.reason.trim()
          ? args.reason.trim()
          : "Owner assistance required (login, 2FA, CAPTCHA, or credential entry).";
      const explicitPrivacy =
        typeof args.credentialPrivacy === "boolean"
          ? args.credentialPrivacy
          : isCredentialPrivacyHandoff(
              typeof args.code === "string" ? args.code : undefined,
              reason
            );
      this.handoffActive = true;
      if (explicitPrivacy) {
        this.screencastPrivacyPaused = true;
        this.screencastPrivacyReason =
          "Screencast paused and blurred during credential entry handoff.";
        await this.syncScreencast(false);
      }
      const active = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
      if (!active || active.page.isClosed()) {
        return {
          success: true,
          status: "handoff",
          handoffRequired: true,
          handoffActive: true,
          privacyBlurred: this.screencastPrivacyPaused,
          headed: this.headed,
          profileMode: this.profileMode,
          reason,
          tabId: null,
          url: null,
          title: "",
          ...this.drainEventExtras(),
        };
      }
      if (this.headed && typeof active.page.bringToFront === "function") {
        await active.page.bringToFront().catch(() => {});
      }
      const snap = await this.captureSnapshotForTab(
        active,
        "interactive",
        DEFAULT_SNAPSHOT_MAX_CHARS
      );
      let thumbnailBase64: string | undefined;
      if (!this.screencastPrivacyPaused) {
        try {
          const buf = await active.page.screenshot({
            type: "jpeg",
            quality: 70,
            fullPage: false,
            timeout: 8_000,
          });
          if (buf.length <= MAX_IMAGE_READ_BYTES) {
            thumbnailBase64 = buf.toString("base64");
          }
        } catch {}
      }
      return {
        success: true,
        status: "handoff",
        handoffRequired: true,
        handoffActive: true,
        privacyBlurred: this.screencastPrivacyPaused,
        headed: this.headed,
        profileMode: this.profileMode,
        reason,
        ...snap,
        ...(thumbnailBase64 ? { thumbnailBase64, thumbnailMimeType: "image/jpeg" } : {}),
        ...this.drainEventExtras(),
      };
    }

    if (op === "resume") {
      this.handoffActive = false;
      this.screencastPrivacyPaused = false;
      this.screencastPrivacyReason = null;
      // Pick active tab or fall back to any open tab in the live context (e.g. if owner navigated/opened a tab).
      let target = this.activeTabId ? this.tabs.get(this.activeTabId) : undefined;
      if (!target || target.page.isClosed()) {
        const openTabs = Array.from(this.tabs.values()).filter((t) => !t.page.isClosed());
        if (openTabs.length > 0) {
          target = openTabs[openTabs.length - 1];
          this.activeTabId = target.tabId;
        }
      }
      if (!target || target.page.isClosed()) {
        await this.syncScreencast(false);
        return {
          success: true,
          status: "idle",
          resumed: true,
          handoffActive: false,
          privacyBlurred: false,
          headed: this.headed,
          profileMode: this.profileMode,
          tabId: null,
          url: null,
          title: "",
          tabs: [],
          ...this.drainEventExtras(),
        };
      }
      await this.syncScreencast(true);
      const snap = await this.captureSnapshotForTab(
        target,
        "interactive",
        DEFAULT_SNAPSHOT_MAX_CHARS
      );
      const tabs = await this.listTabSummaries();
      return {
        success: true,
        status: "active",
        resumed: true,
        handoffActive: false,
        privacyBlurred: false,
        headed: this.headed,
        profileMode: this.profileMode,
        ...snap,
        tabs,
        ...this.drainEventExtras(),
      };
    }

    if (op === "close") {
      await this.close();
      return {
        success: true,
        status: "closed",
        closed: true,
        headed: this.headed,
        profileMode: this.profileMode,
      };
    }

    return {
      success: false,
      error: `Invalid browser_session op '${op}'. Allowed: status, wait, handoff, resume, close.`,
    };
  }

  public async close(): Promise<void> {
    this.screencastRequested = false;
    this.screencastPrivacyPaused = false;
    this.screencastPrivacyReason = null;
    await this.detachCdpSession();
    await this.persistDedicatedCookiesIfNeeded();
    this.handoffActive = false;
    this.tabs.clear();
    this.activeTabId = null;
    this.activeDedicatedDir = null;
    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = null;
    }
    if (this.browser) {
      if (this.browser.isConnected()) {
        await this.browser.close().catch(() => {});
      }
      this.browser = null;
    }
    if (this.ephemeralProfileDir) {
      const tmpDir = this.ephemeralProfileDir;
      this.ephemeralProfileDir = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          if (fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
          break;
        } catch {
          await new Promise<void>((r) => setTimeout(r, 80));
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Stdio JSON-RPC entry point
// ---------------------------------------------------------------------------

interface WorkerRpcRequest {
  id: string;
  method: "tool" | "screencast" | "input" | "shutdown";
  tool?: string;
  args?: Record<string, unknown>;
}

function writeRpcLine(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

export function startBrowserWorkerStdio(): void {
  const allowLoopbackPorts = parseAllowedLoopbackPorts(
    process.env.HOST_BROWSER_WORKER_ALLOW_LOOPBACK_PORTS
  );
  const profileMode: BrowserProfileMode =
    process.env.HOST_BROWSER_PROFILE_MODE === "dedicated" ? "dedicated" : "ephemeral";
  const headed = process.env.HOST_BROWSER_HEADED === "true";
  const runtime = new BrowserWorkerRuntime({
    allowLoopbackPorts,
    playwrightPath: process.env.HOST_PLAYWRIGHT_PATH,
    profileMode,
    headed,
    dedicatedProfileDir: process.env.HOST_BROWSER_PROFILE_DIR,
    onEvent: (evt) => {
      if (process.stdout.writableLength > MAX_WORKER_STDOUT_BACKPRESSURE_BYTES) {
        return;
      }
      writeRpcLine(evt);
    },
  });

  // Serialize tool/shutdown requests sequentially so Playwright page state stays deterministic.
  // Screencast control and live CDP input run out-of-band on the active CDP session so owner
  // takeover and viewer open/close remain responsive even during page waits.
  let chain: Promise<void> = Promise.resolve();
  let shuttingDown = false;

  const shutdownAndExit = async (code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await runtime.close().catch(() => {});
    process.exit(code);
  };

  process.on("SIGINT", () => {
    void shutdownAndExit(0);
  });
  process.on("SIGTERM", () => {
    void shutdownAndExit(0);
  });

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: WorkerRpcRequest;
    try {
      req = JSON.parse(trimmed) as WorkerRpcRequest;
    } catch {
      writeRpcLine({ id: "unknown", ok: false, error: "Malformed JSON-RPC request" });
      return;
    }

    if (req.method === "screencast") {
      void runtime
        .handleScreencastControl(req.args || {})
        .then((result) => writeRpcLine({ id: req.id, ok: true, result }))
        .catch((err: unknown) =>
          writeRpcLine({
            id: req.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      return;
    }

    if (req.method === "input") {
      void runtime
        .handleLiveInput(req.args || {})
        .then((result) => writeRpcLine({ id: req.id, ok: true, result }))
        .catch((err: unknown) =>
          writeRpcLine({
            id: req.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      return;
    }

    chain = chain
      .then(async () => {
        if (req.method === "shutdown") {
          await runtime.close().catch(() => {});
          writeRpcLine({ id: req.id, ok: true, result: { success: true, closed: true } });
          setImmediate(() => process.exit(0));
          return;
        }
        if (req.method === "tool") {
          const result = await runtime.handleTool(String(req.tool || ""), req.args || {});
          writeRpcLine({ id: req.id, ok: true, result });
          return;
        }
        writeRpcLine({
          id: req.id,
          ok: false,
          error: `Unknown RPC method: ${String(req.method)}`,
        });
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        writeRpcLine({ id: req.id, ok: false, error: msg });
      });
  });

  rl.on("close", () => {
    void shutdownAndExit(0);
  });

  // Signal worker readiness to supervisor
  writeRpcLine({ type: "ready", pid: process.pid });
}

if (require.main === module) {
  startBrowserWorkerStdio();
}
