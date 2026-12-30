import type React from "react";

const SAFE_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/**
 * Sanitizes URLs rendered from markdown links and images.
 * Allows only http:, https:, mailto:, hash fragments, and safe single-slash
 * or relative paths. Rejects javascript:, vbscript:, data:, protocol-relative
 * //host URLs, and obfuscated control-character prefixes by returning "".
 */
export function sanitizeMarkdownUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string") return "";
  // Remove ASCII control characters and surrounding whitespace so obfuscated
  // schemes like "java\tscript:" or "  javascript:" are caught reliably.
  let cleaned = "";
  for (let i = 0; i < rawUrl.length; i += 1) {
    const code = rawUrl.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    cleaned += rawUrl[i];
  }
  const trimmed = cleaned.trim();
  if (!trimmed) return "";

  // Hash fragments are always safe in-document links.
  if (trimmed.startsWith("#")) return trimmed;

  // Reject protocol-relative URLs (e.g. //evil.example/x).
  if (trimmed.startsWith("//")) return "";

  // Allow safe relative paths (/foo, ./foo, ../foo).
  if (trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return trimmed;
  }

  // If the URL has a scheme (before any /, ?, #), verify it is on the allowlist.
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(trimmed);
  if (schemeMatch) {
    const scheme = `${schemeMatch[1].toLowerCase()}:`;
    return SAFE_SCHEMES.has(scheme) ? trimmed : "";
  }

  // Reject path segments containing a colon before the first slash if ambiguous
  // (already covered above when starting with an ASCII letter). Return relative URL.
  return trimmed;
}

/**
 * Returns true when a sanitized URL targets an external http/https resource.
 */
export function isExternalHttpUrl(safeUrl: string): boolean {
  return /^https?:\/\//i.test(safeUrl);
}

/**
 * Extracts a fenced code block language label from react-markdown's className
 * (e.g. "language-typescript", "language-c++", "language-objective-c").
 */
export function extractLanguageFromClassName(className?: string): string | undefined {
  if (!className) return undefined;
  const match = /language-([a-zA-Z0-9_+#.-]+)/.exec(className);
  return match ? match[1] : undefined;
}

/**
 * Safely converts React children to plain text for block/inline code inspection.
 */
export function extractNodeText(children: React.ReactNode): string {
  if (typeof children === "string") return children;
  if (typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(extractNodeText).join("");
  return "";
}
