/**
 * Authenticated Local UI Session Guard for Browser Live View
 *
 * Ensures screencast frames and takeover input are streamed ONLY to an
 * authenticated local UI session:
 * - Rejects cross-site / cross-origin requests (HTTP 403, zero CORS).
 * - Requires a valid HMAC-SHA256 signed `sandbox_ui_session` HttpOnly cookie
 *   (or `X-Sandbox-UI-Session` header minted by POST /api/host/browser/live/session).
 * - Fails closed (HTTP 401) when unauthenticated or expired.
 */

import crypto from "crypto";

export const LOCAL_UI_SESSION_COOKIE_NAME = "sandbox_ui_session";
export const LOCAL_UI_SESSION_HEADER_NAME = "x-sandbox-ui-session";
export const LOCAL_UI_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

// Process-scoped fallback secret when WEB_UI_SESSION_SECRET / HOST_RUNNER_SHARED_SECRET are unset.
const PROCESS_FALLBACK_SECRET = crypto.randomBytes(32).toString("hex");

function resolveSessionSigningSecret(): string {
  const configured =
    process.env.WEB_UI_SESSION_SECRET?.trim() || process.env.HOST_RUNNER_SHARED_SECRET?.trim();
  return configured && configured.length >= 16 ? configured : PROCESS_FALLBACK_SECRET;
}

function signSessionPayload(sessionId: string, issuedAt: number, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`sandbox-ui-session|${sessionId}|${issuedAt}`, "utf8")
    .digest("hex");
}

export function issueLocalUiSessionToken(now: number = Date.now()): {
  token: string;
  sessionId: string;
  issuedAt: number;
  expiresAt: number;
} {
  const sessionId = crypto.randomBytes(16).toString("hex");
  const issuedAt = Math.floor(now);
  const sig = signSessionPayload(sessionId, issuedAt, resolveSessionSigningSecret());
  return {
    token: `${sessionId}.${issuedAt}.${sig}`,
    sessionId,
    issuedAt,
    expiresAt: issuedAt + LOCAL_UI_SESSION_TTL_MS,
  };
}

export function verifyLocalUiSessionToken(
  token: string | null | undefined,
  now: number = Date.now()
):
  | { ok: true; sessionId: string; issuedAt: number }
  | { ok: false; reason: "missing" | "malformed" | "expired" | "signature" } {
  if (!token || typeof token !== "string") {
    return { ok: false, reason: "missing" };
  }
  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "malformed" };
  }
  const [sessionId, issuedAtStr, providedSig] = parts;
  if (!/^[a-f0-9]{16,64}$/i.test(sessionId) || !/^[a-f0-9]{64}$/i.test(providedSig)) {
    return { ok: false, reason: "malformed" };
  }
  const issuedAt = Number.parseInt(issuedAtStr, 10);
  if (!Number.isFinite(issuedAt) || issuedAt <= 0) {
    return { ok: false, reason: "malformed" };
  }
  if (now - issuedAt > LOCAL_UI_SESSION_TTL_MS || issuedAt > now + 60_000) {
    return { ok: false, reason: "expired" };
  }
  const expectedSig = signSessionPayload(sessionId, issuedAt, resolveSessionSigningSecret());
  const providedBuf = Buffer.from(providedSig, "hex");
  const expectedBuf = Buffer.from(expectedSig, "hex");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { ok: false, reason: "signature" };
  }
  return { ok: true, sessionId, issuedAt };
}

function isLocalOrPrivateHost(hostname: string): boolean {
  const h = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "::1" ||
    h === "host.docker.internal" ||
    h.endsWith(".local")
  ) {
    return true;
  }
  // RFC1918 / link-local LAN addresses used by the local sandbox UI & Tailscale/LAN bridge
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

export function isAllowedLocalUiOrigin(req: Request): { ok: true } | { ok: false; reason: string } {
  let reqUrl: URL;
  try {
    reqUrl = new URL(req.url);
  } catch {
    return { ok: false, reason: "Invalid request URL." };
  }

  const hostHeader = (req.headers.get("host") || reqUrl.host || "").trim().toLowerCase();
  const hostOnly = hostHeader.replace(/:\d+$/, "");
  if (!isLocalOrPrivateHost(hostOnly)) {
    return { ok: false, reason: "Browser live view is restricted to local UI sessions." };
  }

  const secFetchSite = (req.headers.get("sec-fetch-site") || "").trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return { ok: false, reason: "Cross-site live view requests are rejected." };
  }

  const originHeader = (req.headers.get("origin") || "").trim();
  if (originHeader) {
    try {
      const originUrl = new URL(originHeader);
      const isHttpOrigin = originUrl.protocol === "http:" || originUrl.protocol === "https:";
      const originHost = originUrl.host.toLowerCase();
      // Behind the LAN reverse-proxy bridge (scripts/lan-bridge.js), Host is
      // rewritten to the internal target (e.g. 127.0.0.1:3001) while Origin
      // remains the LAN address (e.g. http://192.168.50.254). Allow when both
      // Host (verified above) and Origin are local/private HTTP(S) hosts and
      // sec-fetch-site is same-origin, none, or absent.
      if (
        !isHttpOrigin ||
        (originHost !== hostHeader && !isLocalOrPrivateHost(originUrl.hostname))
      ) {
        return { ok: false, reason: "Cross-origin live view requests are rejected." };
      }
    } catch {
      return { ok: false, reason: "Malformed Origin header." };
    }
  }

  return { ok: true };
}

export function extractCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const val = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return null;
}

export function verifyLocalUiSessionRequest(
  req: Request,
  now: number = Date.now()
): { ok: true; sessionId: string } | { ok: false; status: 401 | 403; error: string } {
  const originCheck = isAllowedLocalUiOrigin(req);
  if (!originCheck.ok) {
    return { ok: false, status: 403, error: originCheck.reason };
  }

  const cookieToken = extractCookieValue(req.headers.get("cookie"), LOCAL_UI_SESSION_COOKIE_NAME);
  const headerToken = req.headers.get(LOCAL_UI_SESSION_HEADER_NAME);
  const token = cookieToken || headerToken;
  const verified = verifyLocalUiSessionToken(token, now);
  if (!verified.ok) {
    return {
      ok: false,
      status: 401,
      error: "Authentication required: active local UI session cookie or token missing or expired.",
    };
  }
  return { ok: true, sessionId: verified.sessionId };
}

export function buildLocalUiSessionCookieHeader(token: string): string {
  const maxAgeSeconds = Math.floor(LOCAL_UI_SESSION_TTL_MS / 1000);
  return `${LOCAL_UI_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}
