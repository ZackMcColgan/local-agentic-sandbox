import { NextResponse } from "next/server";
import {
  buildLocalUiSessionCookieHeader,
  isAllowedLocalUiOrigin,
  issueLocalUiSessionToken,
  verifyLocalUiSessionRequest,
} from "@/lib/localUiAuth";
import { getHostSettings } from "@/lib/hostSettings";

export async function GET(req: Request) {
  const auth = verifyLocalUiSessionRequest(req);
  if (!auth.ok) {
    return NextResponse.json({ authenticated: false, error: auth.error }, { status: auth.status });
  }
  return NextResponse.json(
    { authenticated: true, sessionId: auth.sessionId },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(req: Request) {
  const originCheck = isAllowedLocalUiOrigin(req);
  if (!originCheck.ok) {
    return NextResponse.json({ authenticated: false, error: originCheck.reason }, { status: 403 });
  }
  const settings = getHostSettings();
  if (settings.browserEnabled === false) {
    return NextResponse.json(
      { authenticated: false, error: "Browser lane is disabled in Host Settings." },
      { status: 403 }
    );
  }

  const existing = verifyLocalUiSessionRequest(req);
  if (existing.ok) {
    return NextResponse.json(
      { authenticated: true, sessionId: existing.sessionId },
      { headers: { "Cache-Control": "no-store" } }
    );
  }

  const issued = issueLocalUiSessionToken();
  const res = NextResponse.json(
    {
      authenticated: true,
      sessionId: issued.sessionId,
      expiresAt: issued.expiresAt,
      sessionToken: issued.token,
    },
    {
      headers: {
        "Cache-Control": "no-store",
        "Set-Cookie": buildLocalUiSessionCookieHeader(issued.token),
      },
    }
  );
  return res;
}
