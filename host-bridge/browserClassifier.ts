/**
 * Shared Browser Action Risk Classifier, Domain Allowlist, & Taint Policy
 *
 * Single source of truth imported by both host-bridge (server.ts, browserManager.ts,
 * browserWorker.ts) and web-ui (chat/roundLoop.ts, hostMode.ts).
 *
 * Enforces DESIGN.md Sections 2, 3, and 4:
 * - State-mutating web actions (submit/send/purchase/delete/upload/cross-domain) require
 *   explicit owner approval (dual-layer enforced in web-ui AND host-bridge).
 * - Credential/OTP/payment fields are hard-blocked (CREDENTIAL_FIELD_BLOCKED -> handoff).
 * - Cross-lane taint escalates mutating host actions (host_write_file, host_replace_string,
 *   host_delete_path, and non-read-only/egress/obfuscated/unclassified host_run_powershell)
 *   to owner approval for the remainder of any turn after web content ingestion.
 *   Read-only host actions (host_read_file, host_list_dir, host_read_image, and PowerShell
 *   classified read-only by classifier.ts) auto-allow under taint.
 */

import {
  isPrivateOrLoopbackHost,
  isLocalHostAllowed,
  withDefaultLocalHostAllowlist,
} from "./ssrfGuard";

function extractExplicitPort(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.port) return parsed.port;
    if (parsed.protocol === "http:") return "80";
    if (parsed.protocol === "https:") return "443";
  } catch {}
  const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*:(\d+)/.exec(rawUrl);
  return match ? match[1] : "";
}

function isLocalHostAllowedEntries(entry: string, allowlist: readonly string[]): boolean {
  try {
    return isLocalHostAllowed(new URL(`http://${entry}`), allowlist);
  } catch {
    return false;
  }
}

export const BROWSER_MUTATING_LABEL_PATTERN =
  /\b(?:submit|send|post|publish|reply|confirm|save|apply|book|reserve|order|checkout|pay|buy|purchase|transfer|delete|remove|cancel|unsubscribe|revoke|upload)\b/i;

export const CREDENTIAL_AUTOCOMPLETE_TOKENS: ReadonlySet<string> = new Set([
  "current-password",
  "new-password",
  "one-time-code",
  "cc-number",
  "cc-csc",
  "cc-exp",
  "cc-exp-month",
  "cc-exp-year",
]);

export const CREDENTIAL_FIELD_HINT_PATTERN =
  /\b(?:password|passwd|passcode|otp|one[-_ ]?time[-_ ]?code|2fa|mfa|cvv|cvc|csc|card[-_ ]?number|credit[-_ ]?card|ssn|social[-_ ]?security)\b/i;

export const TAINT_ESCALATED_HOST_TOOLS: ReadonlySet<string> = new Set([
  "host_run_powershell",
  "host_write_file",
  "host_replace_string",
  "host_delete_path",
]);

export const EXECUTABLE_DOWNLOAD_EXTENSIONS: ReadonlySet<string> = new Set([
  ".exe",
  ".msi",
  ".bat",
  ".ps1",
  ".vbs",
  ".scr",
  ".cmd",
  ".com",
  ".pif",
  ".hta",
  ".jar",
  ".jse",
  ".wsf",
  ".wsh",
  ".reg",
  ".cpl",
  ".msc",
  ".dll",
]);

const SENSITIVE_UPLOAD_PATH_PATTERNS: readonly RegExp[] = [
  /[\\/]google[\\/]chrome[\\/]user data(?:[\\/]|$)/i,
  /[\\/]microsoft[\\/]edge[\\/]user data(?:[\\/]|$)/i,
  /[\\/]local-agentic-sandbox[\\/]browser-profiles(?:[\\/]|$)/i,
  /[\\/](?:cookies|login data|web data|local state)$/i,
  /[\\/]\.(?:ssh|aws|gnupg|kube)(?:[\\/]|$)/i,
  /[\\/](?:id_rsa|id_ed25519|id_ecdsa|credentials\.json|\.env(?:\.[^\\/]+)?)$/i,
  /\.(?:pem|key|pfx|p12)$/i,
];

const NON_DOMAIN_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonl",
  "md",
  "txt",
  "html",
  "htm",
  "css",
  "scss",
  "py",
  "rs",
  "go",
  "java",
  "rb",
  "php",
  "c",
  "cpp",
  "h",
  "hpp",
  "cs",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "xml",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "ico",
  "pdf",
  "zip",
  "tar",
  "gz",
  "exe",
  "msi",
  "bat",
  "ps1",
  "sh",
  "log",
  "env",
  "lock",
  "map",
  "sql",
  "db",
  "sqlite",
  "csv",
  "tsv",
]);

export interface BrowserFormFieldSummary {
  label: string;
  filled: boolean;
}

export interface BrowserElementMetadata {
  ref: string;
  role: string;
  name: string;
  tagName?: string;
  inputType?: string;
  autocomplete?: string;
  isSubmit?: boolean;
  insidePostForm?: boolean;
  insideForm?: boolean;
  formMethod?: string;
  isSearchForm?: boolean;
  isCredential?: boolean;
  isFileInput?: boolean;
  href?: string;
  formSummary?: BrowserFormFieldSummary[];
}

export interface BrowserClassificationContext {
  /** Allowed hostnames/domains for the current session. */
  allowedDomains?: ReadonlySet<string> | readonly string[];
  /** When true, any domain not in allowedDomains requires approval; when explicitly false, top-level read nav is auto-allowed. */
  enforceAllowlist?: boolean;
  /**
   * Owner-approved local host allowlist entries ("host" or "host:port"). Populated by the
   * caller from host-settings.json; never from model args. Navigation to a loopback/RFC1918
   * host not in this list returns a "local_host" approval request.
   */
  localHostAllowlist?: readonly string[];
  /**
   * Explicit loopback port allowlist (fixture/dev config) that pre-approves loopback
   * host:port targets without an owner card. Never populated from model args.
   */
  preApprovedLocalHostPorts?: readonly number[];
  /** Latest snapshot element metadata indexed by @eN ref. */
  refs?: ReadonlyMap<string, BrowserElementMetadata>;
  /** Current page URL (if a page is open). */
  currentUrl?: string;
  /** Current page normalized hostname (if a page is open). */
  currentDomain?: string;
  /** True when the currently focused element on the page is inside a <form>. */
  activeElementInForm?: boolean;
  /** True when the currently focused element is inside a read-only GET search form. */
  activeElementInSearchForm?: boolean;
}

export type BrowserActionRiskCategory =
  | "read_only"
  | "low_risk_nav"
  | "low_risk_input"
  | "form_submit"
  | "file_upload"
  | "cross_domain_navigation"
  | "local_host"
  | "credential_field";

export interface BrowserClassificationResult {
  requiresApproval: boolean;
  hardBlocked?: boolean;
  code?: string;
  category: BrowserActionRiskCategory;
  reason?: string;
  targetDomain?: string;
  targetUrl?: string;
  elementRef?: string;
  elementName?: string;
  formSummary?: BrowserFormFieldSummary[];
}

export function isTaintEscalatedHostTool(tool: string): boolean {
  return TAINT_ESCALATED_HOST_TOOLS.has(tool);
}

export function isBlockedDownloadFilename(filename: string): boolean {
  const lower = (filename || "").trim().toLowerCase();
  if (!lower) return false;
  const lastDot = lower.lastIndexOf(".");
  if (lastDot === -1) return false;
  const ext = lower.slice(lastDot);
  return EXECUTABLE_DOWNLOAD_EXTENSIONS.has(ext);
}

export function isSensitiveUploadPath(filePath: string): boolean {
  const normalized = (filePath || "").trim().replace(/\//g, "\\");
  if (!normalized) return false;
  return SENSITIVE_UPLOAD_PATH_PATTERNS.some((re) => re.test(normalized));
}

export function isCredentialFieldMetadata(meta: {
  tagName?: string;
  inputType?: string;
  autocomplete?: string;
  name?: string;
  id?: string;
  ariaLabel?: string;
  placeholder?: string;
}): boolean {
  const inputType = (meta.inputType || "").trim().toLowerCase();
  if (inputType === "password") {
    return true;
  }

  const autocompleteRaw = (meta.autocomplete || "").trim().toLowerCase();
  if (autocompleteRaw) {
    for (const token of autocompleteRaw.split(/\s+/)) {
      if (CREDENTIAL_AUTOCOMPLETE_TOKENS.has(token)) {
        return true;
      }
    }
  }

  const tag = (meta.tagName || "").trim().toLowerCase();
  const isTextLikeControl =
    !tag ||
    tag === "input" ||
    tag === "textarea" ||
    inputType === "text" ||
    inputType === "tel" ||
    inputType === "number";

  if (isTextLikeControl) {
    const hints = [meta.name, meta.id, meta.ariaLabel, meta.placeholder]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .join(" ");
    if (hints && CREDENTIAL_FIELD_HINT_PATTERN.test(hints)) {
      return true;
    }
  }

  return false;
}

export function normalizeDomainHost(urlOrHost: string): string | null {
  const trimmed = (urlOrHost || "").trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      candidate = parsed.hostname;
    } catch {
      return null;
    }
  } else {
    // Strip path/query/port if bare host:port/path was passed
    candidate = candidate.split(/[/?#]/, 1)[0] || "";
    if (!candidate.startsWith("[")) {
      candidate = candidate.split(":", 1)[0] || "";
    }
  }

  const cleaned = candidate
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase()
    .trim();
  if (!cleaned) return null;
  return cleaned;
}

function isIpLiteral(host: string): boolean {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":");
}

const MULTI_PART_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "com.au",
  "net.au",
  "org.au",
  "gov.au",
  "edu.au",
  "co.nz",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.br",
  "com.mx",
  "co.in",
  "com.cn",
  "co.za",
  "com.sg",
  "com.hk",
  "co.kr",
  "com.tw",
  "com.tr",
  "com.ar",
  "com.co",
  // Shared hosting suffixes where tenant subdomains are distinct security origins
  "github.io",
  "gitlab.io",
  "pages.dev",
  "netlify.app",
  "vercel.app",
  "herokuapp.com",
  "appspot.com",
  "cloudfront.net",
  "s3.amazonaws.com",
]);

/**
 * Normalizes a URL or hostname to its registrable domain (eTLD+1) so apex and
 * sibling subdomains (e.g. weather.com, www.weather.com, m.weather.com) map to
 * one domain scope while IP literals, localhost, and shared-hosting tenants stay isolated.
 */
export function getRegistrableDomain(urlOrHost: string): string | null {
  const host = normalizeDomainHost(urlOrHost);
  if (!host) return null;
  if (host === "localhost" || isIpLiteral(host)) return host;
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join(".");
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  const lastThree = parts.slice(-3).join(".");
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastThree) && parts.length >= 4) {
    return parts.slice(-4).join(".");
  }
  return lastTwo;
}

export function isDomainAllowed(urlOrHost: string, allowedDomains: Iterable<string>): boolean {
  const target = normalizeDomainHost(urlOrHost);
  if (!target) return false;
  const targetRegistrable = getRegistrableDomain(target);

  for (const rawAllowed of allowedDomains) {
    const allowed = normalizeDomainHost(rawAllowed);
    if (!allowed) continue;
    if (target === allowed) return true;
    if (isIpLiteral(allowed) || allowed === "localhost") continue;
    if (target.endsWith(`.${allowed}`)) return true;
    const allowedRegistrable = getRegistrableDomain(allowed);
    if (
      targetRegistrable &&
      allowedRegistrable &&
      !isIpLiteral(target) &&
      target !== "localhost" &&
      targetRegistrable === allowedRegistrable
    ) {
      return true;
    }
  }
  return false;
}

const AUTOCORRECT_DOMAIN_STOPWORDS: ReadonlySet<string> = new Set([
  "to",
  "the",
  "a",
  "an",
  "this",
  "that",
  "it",
  "is",
  "be",
  "do",
  "go",
  "no",
  "so",
  "or",
  "and",
  "for",
  "not",
  "but",
  "in",
  "on",
  "of",
  "at",
  "by",
  "as",
  "if",
  "we",
  "he",
  "me",
  "my",
  "up",
  "us",
  "ok",
]);

/**
 * Extracts explicit web domains named in a user's prompt to seed the per-session
 * browser domain allowlist (DESIGN.md Section 4 & Owner Decision #3).
 */
export function extractDomainsFromPrompt(prompt: string): string[] {
  if (!prompt || typeof prompt !== "string") return [];
  const domains = new Set<string>();

  // 1. Explicit http:// or https:// URLs
  const urlRe = /\bhttps?:\/\/[^\s"'<>()[\]{}]+/gi;
  for (const match of prompt.matchAll(urlRe)) {
    const host = normalizeDomainHost(match[0]);
    if (host) domains.add(host);
  }

  // 2. Bare domain mentions like docs.python.org or example.com (excluding code/doc filenames)
  const bareDomainRe =
    /(?:^|[\s([{"'`])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})(?=$|[\s)\]}"'`,;:/?#])/gi;
  for (const match of prompt.matchAll(bareDomainRe)) {
    const candidate = (match[1] || "").toLowerCase().trim();
    if (!candidate) continue;
    const parts = candidate.split(".");
    const tld = parts[parts.length - 1] || "";
    if (NON_DOMAIN_FILE_EXTENSIONS.has(tld)) continue;
    // Skip relative paths like "foo.bar" that look like dotted identifiers (e.g. req.body, page.goto)
    // unless TLD is a real common/standard TLD or has >= 2 labels with known web TLD.
    if (
      parts.length === 2 &&
      ![
        "com",
        "org",
        "net",
        "io",
        "dev",
        "ai",
        "gov",
        "edu",
        "co",
        "app",
        "me",
        "info",
        "biz",
        "uk",
        "us",
        "ca",
        "de",
        "fr",
        "jp",
        "au",
        "xyz",
        "cloud",
        "site",
        "tech",
        "news",
        "shop",
        "store",
        "example",
        "test",
      ].includes(tld)
    ) {
      continue;
    }
    domains.add(candidate);
  }

  // 3. Mobile autocorrect spaced domains like "Amazon. Com" or "weather . com"
  const autocorrectDomainRe =
    /(?:^|[\s([{"'`])([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\s*\.\s*(com|org|gov|edu|io|dev)\b/gi;
  for (const match of prompt.matchAll(autocorrectDomainRe)) {
    const label = (match[1] || "").toLowerCase().trim();
    const tld = (match[2] || "").toLowerCase().trim();
    if (!label || !tld || label.length < 2) continue;
    if (AUTOCORRECT_DOMAIN_STOPWORDS.has(label)) continue;
    domains.add(`${label}.${tld}`);
  }

  return Array.from(domains);
}

function toAllowedSet(
  allowed?: ReadonlySet<string> | readonly string[]
): ReadonlySet<string> | null {
  if (!allowed) return null;
  if (allowed instanceof Set) return allowed;
  return new Set(allowed);
}

/**
 * Classifies a browser_* tool call against Rung 2 approval & security rules.
 * Runs identically in both web-ui (roundLoop.ts) and host-bridge (server.ts) for
 * dual-layer enforcement.
 */
export function classifyBrowserAction(
  tool: string,
  args: Record<string, unknown> = {},
  ctx?: BrowserClassificationContext
): BrowserClassificationResult {
  if (tool === "browser_snapshot" || tool === "browser_screenshot" || tool === "browser_session") {
    return { requiresApproval: false, category: "read_only" };
  }

  if (tool === "browser_navigate" || (tool === "browser_tabs" && args.op === "new" && args.url)) {
    const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
    const targetDomain = normalizeDomainHost(rawUrl);
    const allowedSet = toAllowedSet(ctx?.allowedDomains);
    const shouldCheckAllowlist =
      typeof ctx?.enforceAllowlist === "boolean"
        ? ctx.enforceAllowlist
        : allowedSet !== null && allowedSet.size > 0;

    // Owner-LAN hosts (loopback/RFC1918) are gated separately: the first visit to a new
    // private host raises ONE approval card naming host:port, and approval persists a
    // revocable HOST-level entry in host-settings.json (all ports on that host pass after).
    // Seeded local hosts (192.168.50.254, localhost) need no card. Model args cannot add
    // entries (sanitized upstream).
    if (targetDomain && isPrivateOrLoopbackHost(targetDomain)) {
      const port = extractExplicitPort(rawUrl) || "";
      const allowlist = Array.isArray(ctx?.localHostAllowlist)
        ? withDefaultLocalHostAllowlist(ctx?.localHostAllowlist ?? [])
        : withDefaultLocalHostAllowlist([]);
      if (isLocalHostAllowedEntries(`${targetDomain}${port ? `:${port}` : ""}`, allowlist)) {
        return {
          requiresApproval: false,
          category: "read_only",
          targetDomain,
          targetUrl: rawUrl,
        };
      }
      const preApprovedPorts = Array.isArray(ctx?.preApprovedLocalHostPorts)
        ? (ctx?.preApprovedLocalHostPorts ?? [])
        : [];
      const isStrictLoopback =
        targetDomain === "127.0.0.1" || targetDomain === "localhost" || targetDomain === "::1";
      const numericPort = port ? Number.parseInt(port, 10) : NaN;
      if (
        isStrictLoopback &&
        Number.isInteger(numericPort) &&
        preApprovedPorts.includes(numericPort)
      ) {
        return {
          requiresApproval: false,
          category: "read_only",
          targetDomain,
          targetUrl: rawUrl,
        };
      }
      const displayHost = port ? `${targetDomain}:${port}` : targetDomain;
      return {
        requiresApproval: true,
        category: "local_host",
        targetDomain: displayHost,
        targetUrl: rawUrl,
        reason: `Open ${displayHost}? This host is on your local network — approve to allow it.`,
      };
    }

    if (shouldCheckAllowlist && targetDomain) {
      const allowed = allowedSet ? isDomainAllowed(targetDomain, allowedSet) : false;
      if (!allowed) {
        const displayDomain = getRegistrableDomain(targetDomain) || targetDomain;
        return {
          requiresApproval: true,
          category: "cross_domain_navigation",
          targetDomain: displayDomain,
          targetUrl: rawUrl,
          reason: `Open ${displayDomain}? This site is outside your allowed sites for this chat.`,
        };
      }
    }

    return {
      requiresApproval: false,
      category: "read_only",
      ...(targetDomain ? { targetDomain } : {}),
      ...(rawUrl ? { targetUrl: rawUrl } : {}),
    };
  }

  if (tool === "browser_tabs") {
    return { requiresApproval: false, category: "read_only" };
  }

  if (tool === "browser_act") {
    const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
    const ref = typeof args.ref === "string" ? args.ref.trim() : undefined;
    const refMeta = ref && ctx?.refs ? ctx.refs.get(ref) : undefined;
    const uploadPath =
      typeof args.filePath === "string"
        ? args.filePath.trim()
        : typeof args.uploadFilePath === "string"
          ? args.uploadFilePath.trim()
          : "";

    if (action === "upload" || uploadPath.length > 0) {
      if (uploadPath && isSensitiveUploadPath(uploadPath)) {
        return {
          requiresApproval: true,
          hardBlocked: true,
          code: "SENSITIVE_PATH_BLOCKED",
          category: "file_upload",
          targetDomain: ctx?.currentDomain,
          targetUrl: ctx?.currentUrl,
          elementRef: ref,
          elementName: refMeta?.name,
          reason: `File upload of sensitive host path '${uploadPath}' is hard-blocked by security policy.`,
        };
      }
      return {
        requiresApproval: true,
        category: "file_upload",
        targetDomain: ctx?.currentDomain,
        targetUrl: ctx?.currentUrl,
        elementRef: ref,
        elementName: refMeta?.name,
        reason: `Uploading host file '${uploadPath || "(selected file)"}' to '${ctx?.currentDomain || "current page"}' requires explicit owner approval.`,
      };
    }

    if (action === "scroll" || action === "hover") {
      return {
        requiresApproval: false,
        category: "read_only",
        targetDomain: ctx?.currentDomain,
        targetUrl: ctx?.currentUrl,
        elementRef: ref,
      };
    }

    if (action === "type" && refMeta?.isCredential) {
      return {
        requiresApproval: false,
        hardBlocked: true,
        code: "CREDENTIAL_FIELD_BLOCKED",
        category: "credential_field",
        targetDomain: ctx?.currentDomain,
        targetUrl: ctx?.currentUrl,
        elementRef: ref,
        elementName: refMeta.name,
        reason:
          "CREDENTIAL_FIELD_BLOCKED: Refusing to type into password/OTP/payment field. Use browser_session(op='handoff') so the owner can enter credentials directly.",
      };
    }

    if (action === "click") {
      if (refMeta?.isFileInput) {
        return {
          requiresApproval: true,
          category: "file_upload",
          targetDomain: ctx?.currentDomain,
          targetUrl: ctx?.currentUrl,
          elementRef: ref,
          elementName: refMeta.name,
          reason: `Activating file upload input '${refMeta.name || ref}' at '${ctx?.currentDomain || "current page"}' requires owner approval.`,
        };
      }

      // Check cross-domain anchor href before clicking
      if (refMeta?.href && ctx?.currentUrl) {
        let resolvedHref = "";
        try {
          resolvedHref = new URL(refMeta.href, ctx.currentUrl).toString();
        } catch {}
        const linkDomain = normalizeDomainHost(resolvedHref);
        const allowedSet = toAllowedSet(ctx?.allowedDomains);
        const shouldCheckAllowlist =
          typeof ctx?.enforceAllowlist === "boolean"
            ? ctx.enforceAllowlist
            : allowedSet !== null && allowedSet.size > 0;
        if (
          shouldCheckAllowlist &&
          linkDomain &&
          allowedSet &&
          !isDomainAllowed(linkDomain, allowedSet)
        ) {
          const displayDomain = getRegistrableDomain(linkDomain) || linkDomain;
          return {
            requiresApproval: true,
            category: "cross_domain_navigation",
            targetDomain: displayDomain,
            targetUrl: resolvedHref,
            elementRef: ref,
            elementName: refMeta.name,
            reason: `Open ${displayDomain}? Clicking "${refMeta.name || ref}" leaves your allowed sites for this chat.`,
          };
        }
      }

      const labelMutating = Boolean(
        refMeta?.name && BROWSER_MUTATING_LABEL_PATTERN.test(refMeta.name)
      );
      if (refMeta?.isSearchForm && !refMeta?.insidePostForm && !labelMutating) {
        return {
          requiresApproval: false,
          category: "low_risk_nav",
          targetDomain: ctx?.currentDomain,
          targetUrl: ctx?.currentUrl,
          elementRef: ref,
          elementName: refMeta?.name,
        };
      }
      if (refMeta?.isSubmit || refMeta?.insidePostForm || labelMutating) {
        return {
          requiresApproval: true,
          category: "form_submit",
          targetDomain: ctx?.currentDomain,
          targetUrl: ctx?.currentUrl,
          elementRef: ref,
          elementName: refMeta?.name,
          formSummary: refMeta?.formSummary,
          reason: `Clicking "${refMeta?.name || ref || "target"}" on ${ctx?.currentDomain || "this page"} submits or changes external state.`,
        };
      }

      return {
        requiresApproval: false,
        category: "low_risk_nav",
        targetDomain: ctx?.currentDomain,
        targetUrl: ctx?.currentUrl,
        elementRef: ref,
        elementName: refMeta?.name,
      };
    }

    if (action === "press") {
      const key = typeof args.key === "string" ? args.key.trim().toLowerCase() : "";
      if (key === "enter") {
        const labelMutating = Boolean(
          refMeta?.name && BROWSER_MUTATING_LABEL_PATTERN.test(refMeta.name)
        );
        const isReadOnlySearchEnter =
          (refMeta?.isSearchForm === true || ctx?.activeElementInSearchForm === true) &&
          !refMeta?.insidePostForm &&
          !labelMutating;
        if (
          !isReadOnlySearchEnter &&
          (refMeta?.isSubmit ||
            refMeta?.insidePostForm ||
            refMeta?.insideForm ||
            labelMutating ||
            ctx?.activeElementInForm)
        ) {
          return {
            requiresApproval: true,
            category: "form_submit",
            targetDomain: ctx?.currentDomain,
            targetUrl: ctx?.currentUrl,
            elementRef: ref,
            elementName: refMeta?.name,
            formSummary: refMeta?.formSummary,
            reason: `Pressing Enter in this form on ${ctx?.currentDomain || "this page"} may submit external state.`,
          };
        }
      }
      return {
        requiresApproval: false,
        category: "low_risk_input",
        targetDomain: ctx?.currentDomain,
        targetUrl: ctx?.currentUrl,
        elementRef: ref,
      };
    }

    if (action === "type" || action === "select" || action === "check") {
      return {
        requiresApproval: false,
        category: "low_risk_input",
        targetDomain: ctx?.currentDomain,
        targetUrl: ctx?.currentUrl,
        elementRef: ref,
        elementName: refMeta?.name,
      };
    }
  }

  return { requiresApproval: false, category: "read_only" };
}
