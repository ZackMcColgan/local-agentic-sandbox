import crypto from "crypto";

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
 * Verifies token authentication for sensitive host and upload routes
 * (/api/host/approvals, mutating /api/host/browser, /api/settings/host,
 * POST /api/files).
 *
 * When OPERATOR_API_TOKEN is configured, requests MUST supply a matching
 * X-Operator-Token or Authorization: Bearer token. Fails closed with HTTP 401
 * otherwise (no session-cookie bypass).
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

  return {
    ok: false,
    status: 401,
    error: "Unauthorized: valid X-Operator-Token required.",
  };
}
