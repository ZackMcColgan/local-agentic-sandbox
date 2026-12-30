import { NextResponse } from "next/server";
import { verifyLocalUiSessionRequest } from "@/lib/localUiAuth";
import { getHostRunnerBaseUrl } from "@/lib/hostMode";
import { getHostSettings } from "@/lib/hostSettings";
import { parseJsonBody } from "@/lib/apiJson";

const ALLOWED_INPUT_KINDS = new Set(["mouse", "wheel", "key", "text"]);

export async function POST(req: Request) {
  const auth = verifyLocalUiSessionRequest(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  const settings = getHostSettings();
  if (settings.browserEnabled === false) {
    return NextResponse.json(
      { error: "Browser lane is disabled in Host Settings." },
      { status: 403 }
    );
  }

  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;
  const body = parsed.body;
  const threadId =
    typeof body.threadId === "string" && body.threadId.trim() ? body.threadId.trim() : "general";
  const event = body.event as Record<string, unknown> | undefined;
  if (
    !event ||
    typeof event !== "object" ||
    typeof event.kind !== "string" ||
    !ALLOWED_INPUT_KINDS.has(event.kind)
  ) {
    return NextResponse.json(
      { error: 'Valid event object with kind ("mouse" | "wheel" | "key" | "text") is required.' },
      { status: 400 }
    );
  }

  const secret = process.env.HOST_RUNNER_SHARED_SECRET || "";
  try {
    // NEVER log keystrokes or event text payloads.
    const res = await fetch(`${getHostRunnerBaseUrl()}/browser/live/input`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Host-Runner-Secret": secret,
      },
      body: JSON.stringify({ ownerKey: threadId, event }),
      signal: AbortSignal.timeout(5_000),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  } catch (err: unknown) {
    return NextResponse.json(
      {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      },
      { status: 503 }
    );
  }
}
