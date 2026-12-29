/**
 * Supervised Ephemeral Headless Chromium Worker (Rung 1 — Read-Only Browse + Screenshot)
 *
 * Spawned as a child process by host-bridge/browserManager.ts over stdio JSON-RPC.
 * - Ephemeral in-memory Chromium context ONLY (never touches daily Chrome profile,
 *   cookies, password manager, autofill, or extensions).
 * - Enforces SSRF guard on both pre-navigation and Playwright context.route().
 * - Emits compact accessibility-tree snapshots with @eN refs wrapped in
 *   <untrusted_web_content> and strictly bounded by maxChars.
 * - Rung 1 read-only tools ONLY: browser_navigate, browser_snapshot,
 *   browser_screenshot, browser_tabs, browser_session(status/wait/close).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import {
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_READ_BYTES,
  parseImageDimensions,
} from "./imageRead";
import { BLOCKED_SSRF_CODE, parseAllowedLoopbackPorts, validateUrlForSsrf } from "./ssrfGuard";

export const DEFAULT_SNAPSHOT_MAX_CHARS = 12_000;
export const MIN_SNAPSHOT_MAX_CHARS = 1_000;
export const MAX_SNAPSHOT_MAX_CHARS = 16_000;
export const MAX_OPEN_TABS = 8;
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 20_000;
export const NAVIGATION_SETTLE_MS = 400;
export const MIN_WAIT_MS = 250;
export const MAX_WAIT_MS = 15_000;
export const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;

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
  waitFor(options?: { state?: "visible" | "attached"; timeout?: number }): Promise<void>;
}

interface PlaywrightRequestLike {
  url(): string;
  resourceType(): string;
  isNavigationRequest(): boolean;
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

interface PlaywrightPageLike {
  goto(
    url: string,
    options?: { waitUntil?: "domcontentloaded" | "load"; timeout?: number }
  ): Promise<unknown>;
  url(): string;
  title(): Promise<string>;
  isClosed(): boolean;
  close(): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  locator(selector: string): PlaywrightLocatorLike;
  getByRole(role: string, options?: { name?: string; exact?: boolean }): PlaywrightLocatorLike;
  getByText(text: string): PlaywrightLocatorLike;
  screenshot(options?: {
    type?: "jpeg" | "png";
    quality?: number;
    fullPage?: boolean;
    timeout?: number;
  }): Promise<Buffer>;
  on(event: "dialog", listener: (dialog: PlaywrightDialogLike) => void): void;
  on(event: "close", listener: () => void): void;
}

interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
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
  lastSnapshotId?: string;
}

export interface BrowserWorkerConfig {
  allowLoopbackPorts?: number[];
  playwrightPath?: string;
}

class BrowserWorkerRuntime {
  private readonly allowLoopbackPorts: number[];
  private readonly playwrightPath?: string;
  private browser: PlaywrightBrowserLike | null = null;
  private context: PlaywrightContextLike | null = null;
  private tabs = new Map<string, TabRecord>();
  private pageToTabId = new WeakMap<PlaywrightPageLike, string>();
  private creatingOwnPage = false;
  private activeTabId: string | null = null;
  private nextTabNum = 1;
  private nextSnapshotNum = 1;
  private lastBlockedSsrf: { url: string; reason: string } | null = null;
  private lastDialogDismissed: { type: string; message: string } | null = null;
  private recentlyOpenedTabs: string[] = [];

  constructor(config: BrowserWorkerConfig = {}) {
    this.allowLoopbackPorts = parseAllowedLoopbackPorts(config.allowLoopbackPorts);
    this.playwrightPath = config.playwrightPath;
  }

  private async ensureContext(): Promise<PlaywrightContextLike> {
    if (this.browser && this.browser.isConnected() && this.context) {
      return this.context;
    }

    const pw = loadPlaywrightCore(this.playwrightPath);
    // Ephemeral headless Chromium: never touches daily Chrome profile, extensions, or password manager.
    this.browser = await pw.chromium.launch({
      headless: true,
      args: [
        "--disable-extensions",
        "--disable-save-password-bubble",
        "--disable-features=AutofillServerCommunication",
        "--no-first-run",
        "--no-default-browser-check",
      ],
    });
    this.context = await this.browser.newContext({
      viewport: { width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height },
      acceptDownloads: false,
    });

    await this.context.route("**/*", async (route) => {
      const req = route.request();
      const reqUrl = req.url();
      const isNav = req.isNavigationRequest();

      // Allow inline data:/blob: subresources (e.g. inline SVG/PNG icons), but
      // never allow non-http(s) top-level or frame navigations.
      if (!isNav && (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:"))) {
        await route.continue();
        return;
      }

      const verdict = await validateUrlForSsrf(reqUrl, {
        allowLoopbackPorts: this.allowLoopbackPorts,
      });
      if (!verdict.allowed) {
        if (isNav) {
          this.lastBlockedSsrf = {
            url: reqUrl,
            reason: verdict.reason || "Blocked by SSRF policy",
          };
        }
        await route.abort("blockedbyclient");
        return;
      }

      // Inspect navigation responses without auto-following redirects so 301/302/303/307/308
      // redirect hops targeting localhost/private/file URLs cannot bypass Playwright route guards.
      if (isNav) {
        try {
          const response = await route.fetch({ maxRedirects: 0 });
          const status = response.status();
          if (
            status === 301 ||
            status === 302 ||
            status === 303 ||
            status === 307 ||
            status === 308
          ) {
            const headers = response.headers();
            const location = headers["location"] || headers["Location"];
            if (location) {
              let redirectTarget = "";
              try {
                redirectTarget = new URL(location, reqUrl).toString();
              } catch {
                this.lastBlockedSsrf = {
                  url: location,
                  reason: "Malformed redirect Location header",
                };
                await route.abort("blockedbyclient");
                return;
              }
              const redirectVerdict = await validateUrlForSsrf(redirectTarget, {
                allowLoopbackPorts: this.allowLoopbackPorts,
              });
              if (!redirectVerdict.allowed) {
                this.lastBlockedSsrf = {
                  url: redirectTarget,
                  reason: redirectVerdict.reason || "Redirect target blocked by SSRF policy",
                };
                await route.abort("blockedbyclient");
                return;
              }
            }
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

    return this.context;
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

    page.on("close", () => {
      this.tabs.delete(tabId);
      this.pageToTabId.delete(page);
      if (this.activeTabId === tabId) {
        const remaining = Array.from(this.tabs.keys());
        this.activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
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
    return this.tabs.get(tabId)!;
  }

  private async ensureActiveTab(): Promise<TabRecord> {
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
  }> {
    const url = tab.page.url();
    let title = "";
    try {
      title = await tab.page.title();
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
    for (const entry of formatted.refs) {
      tab.refs.set(entry.ref, entry);
    }
    tab.lastSnapshotId = snapshotId;

    return {
      tabId: tab.tabId,
      url,
      title,
      snapshotId,
      snapshot: formatted.snapshot,
      truncated: formatted.truncated,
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
    return extras;
  }

  public async handleTool(
    tool: string,
    args: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    if (tool === "browser_navigate") {
      return await this.handleNavigate(args);
    }
    if (tool === "browser_snapshot") {
      return await this.handleSnapshot(args);
    }
    if (tool === "browser_screenshot") {
      return await this.handleScreenshot(args);
    }
    if (tool === "browser_tabs") {
      return await this.handleTabs(args);
    }
    if (tool === "browser_session") {
      return await this.handleSession(args);
    }
    return {
      success: false,
      error: `Unsupported browser tool in Rung 1 (read-only): ${tool}`,
    };
  }

  private async handleNavigate(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
    if (!rawUrl) {
      return { success: false, error: "url is required for browser_navigate." };
    }

    const ssrf = await validateUrlForSsrf(rawUrl, {
      allowLoopbackPorts: this.allowLoopbackPorts,
    });
    if (!ssrf.allowed) {
      return {
        success: false,
        code: BLOCKED_SSRF_CODE,
        error: `${BLOCKED_SSRF_CODE}: ${ssrf.reason || "Blocked by SSRF policy"}`,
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
    try {
      await tab.page.goto(rawUrl, {
        waitUntil,
        timeout: DEFAULT_NAVIGATION_TIMEOUT_MS,
      });
    } catch (err: unknown) {
      const blocked = this.lastBlockedSsrf as { url: string; reason: string } | null;
      if (blocked) {
        this.lastBlockedSsrf = null;
        return {
          success: false,
          code: BLOCKED_SSRF_CODE,
          error: `${BLOCKED_SSRF_CODE}: ${blocked.reason} (${blocked.url})`,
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

    if (!tab.page.isClosed()) {
      await tab.page.waitForTimeout(NAVIGATION_SETTLE_MS).catch(() => {});
      const finalUrl = tab.page.url();
      const finalVerdict = await validateUrlForSsrf(finalUrl, {
        allowLoopbackPorts: this.allowLoopbackPorts,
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
    return {
      success: true,
      ...snap,
      tabs,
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
      return {
        success: true,
        status: this.browser && this.browser.isConnected() ? "active" : "idle",
        activeTabId: this.activeTabId,
        url: active && !active.page.isClosed() ? active.page.url() : null,
        title,
        tabCount: tabs.length,
        tabs,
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

    if (op === "close") {
      await this.close();
      return {
        success: true,
        status: "closed",
        closed: true,
      };
    }

    return {
      success: false,
      error: `Invalid browser_session op '${op}' in Rung 1. Allowed: status, wait, close.`,
    };
  }

  public async close(): Promise<void> {
    this.tabs.clear();
    this.activeTabId = null;
    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = null;
    }
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Stdio JSON-RPC entry point
// ---------------------------------------------------------------------------

interface WorkerRpcRequest {
  id: string;
  method: "tool" | "shutdown";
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
  const runtime = new BrowserWorkerRuntime({
    allowLoopbackPorts,
    playwrightPath: process.env.HOST_PLAYWRIGHT_PATH,
  });

  // Serialize requests sequentially so Playwright page state stays deterministic.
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
