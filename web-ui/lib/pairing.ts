/**
 * QR Pairing Tokens for Device Pairing Flows
 *
 * Short-lived, HMAC-SHA256-signed tokens encoded into QR codes so a phone or
 * secondary device can prove a pairing challenge was issued by this server
 * without server-side session storage:
 * - `createPairingToken()` mints `payload.issuedAt.signature` where the
 *   signature is an HMAC-SHA256 over `sandbox-pairing|payload|issuedAt`.
 * - `verifyPairingToken()` validates the signature in constant time and
 *   enforces the TTL (plus a small clock-skew allowance). Fails closed.
 * - `buildPairingQrValue()` produces the exact string a QR encoder should
 *   render: `pairing:<token>` — self-contained and verifiable anywhere.
 * - `derivePairingSecret()` deterministically derives a signing secret from a
 *   configured master secret so QRs minted by multiple processes agree.
 */

import crypto from "crypto";

export const PAIRING_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const PAIRING_CLOCK_SKEW_MS = 30_000; // tolerate small clock drift
const PAIRING_SIGNATURE_HEX_LENGTH = 32; // 16 bytes of HMAC-SHA256

const PROCESS_FALLBACK_SECRET = crypto.randomBytes(32);

function resolvePairingSecret(): Buffer {
  const configured =
    process.env.WEB_UI_PAIRING_SECRET?.trim() || process.env.WEB_UI_SESSION_SECRET?.trim();
  return configured ? Buffer.from(configured, "utf8") : PROCESS_FALLBACK_SECRET;
}

/** Deterministically derives a pairing signing secret (consistent across processes). */
export function derivePairingSecret(master: string): Buffer {
  return crypto.createHash("sha256").update(`sandbox-pairing-secret|${master}`, "utf8").digest();
}

function signPairingPayload(payload: string, issuedAt: number, secret: Buffer): Buffer {
  return crypto
    .createHmac("sha256", secret)
    .update(`sandbox-pairing|${payload}|${issuedAt}`, "utf8")
    .digest()
    .subarray(0, PAIRING_SIGNATURE_HEX_LENGTH / 2);
}

/**
 * Mints an HMAC-signed pairing token. `token` is the value to encode into a
 * QR code (via `buildPairingQrValue`); `expiresAt` is advisory metadata.
 */
export function createPairingToken(
  payload: string = crypto.randomBytes(12).toString("hex"),
  now: number = Date.now(),
  secret: Buffer = resolvePairingSecret()
): { token: string; payload: string; issuedAt: number; expiresAt: number } {
  const issuedAt = Math.floor(now);
  const signature = signPairingPayload(payload, issuedAt, secret).toString("hex");
  return {
    token: `${payload}.${issuedAt}.${signature}`,
    payload,
    issuedAt,
    expiresAt: issuedAt + PAIRING_TOKEN_TTL_MS,
  };
}

export type PairingVerification =
  | { ok: true; payload: string; issuedAt: number; expiresAt: number }
  | { ok: false; reason: "missing" | "malformed" | "expired" | "signature" };

/**
 * Verifies a pairing token (as scanned from a QR). Fails closed on missing
 * input, malformed shape, expired TTL, or signature mismatch.
 */
export function verifyPairingToken(
  token: string | null | undefined,
  now: number = Date.now(),
  secret: Buffer = resolvePairingSecret()
): PairingVerification {
  if (!token || typeof token !== "string") {
    return { ok: false, reason: "missing" };
  }
  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "malformed" };
  }
  const [payload, issuedAtStr, providedHex] = parts;
  if (!payload || !/^[a-f0-9]{32}$/i.test(providedHex)) {
    return { ok: false, reason: "malformed" };
  }
  const issuedAt = Number.parseInt(issuedAtStr, 10);
  if (!/^\d+$/.test(issuedAtStr) || !Number.isFinite(issuedAt) || issuedAt <= 0) {
    return { ok: false, reason: "malformed" };
  }
  if (now - issuedAt > PAIRING_TOKEN_TTL_MS || issuedAt > now + PAIRING_CLOCK_SKEW_MS) {
    return { ok: false, reason: "expired" };
  }

  const expected = signPairingPayload(payload, issuedAt, secret);
  const provided = Buffer.from(providedHex, "hex");
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return { ok: false, reason: "signature" };
  }
  return { ok: true, payload, issuedAt, expiresAt: issuedAt + PAIRING_TOKEN_TTL_MS };
}

/** Builds the exact string a QR encoder should render for a pairing token. */
export function buildPairingQrValue(token: string): string {
  return `pairing:${token}`;
}
