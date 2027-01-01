import crypto from "crypto";
import { verifyLocalUiSessionRequest } from "@/lib/localUiAuth";

export const OPERATOR_TOKEN_HEADER = "x-operator-token";

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractRequestToken(req: Request): string | null {
  const direct = req.headers.get(OPERATOR_TOKEN_HEADER)?.trim();
  if (direct) return direct;
  const auth = req.headers.get("authorization")?.trim();
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const bearer = auth.slice(7).trim();
    if (bearer) return bearer;
  }
  return null;
}

/**
 * Verifies token authentication for sensitive host routes (/api/host/approvals,
 * mutating /api/host/browser, /api/settings/host).
 *
 * When OPERATOR_API_TOKEN is configured, requests must supply a matching
 * X-Operator-Token / Authorization: Bearer token OR carry a valid signed
 * Local UI session cookie/header. Fails closed with HTTP 401 otherwise.
 */
export function verifyOperatorAuth(
  req: Request
): { ok: true } | { ok: false; status: number; error: string } {
  const configured = process.env.OPERATOR_API_TOKEN?.trim();
  if (!configured) {
    return { ok: true };
  }

  const provided = extractRequestToken(req);
  if (provided && timingSafeStringEqual(provided, configured)) {
    return { ok: true };
  }

  const session = verifyLocalUiSessionRequest(req);
  if (session.ok) {
    return { ok: true };
  }

  return {
    ok: false,
    status: 401,
    error: "Unauthorized: valid X-Operator-Token or local UI session required.",
  };
}
