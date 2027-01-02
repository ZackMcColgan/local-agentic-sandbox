import { NextResponse } from "next/server";
import { parseJsonBody } from "@/lib/apiJson";
import { verifyOperatorAuth } from "@/lib/operatorAuth";
import {
  isNtfyConfigured,
  listPushSubscriptions,
  redactSubscription,
  registerPushEndpoint,
  unregisterPushEndpoint,
} from "@/lib/pushNotifications";

export async function GET() {
  try {
    const subscriptions = listPushSubscriptions().map(redactSubscription);
    return NextResponse.json({
      count: subscriptions.length,
      ntfyConfigured: isNtfyConfigured(),
      subscriptions,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const auth = verifyOperatorAuth(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  const parsed = await parseJsonBody(req);
  if (!parsed.ok) return parsed.response;

  const endpoint = typeof parsed.body.endpoint === "string" ? parsed.body.endpoint : "";
  const token = typeof parsed.body.token === "string" ? parsed.body.token : "";
  const label = typeof parsed.body.label === "string" ? parsed.body.label : undefined;

  try {
    const saved = registerPushEndpoint({ endpoint, token, label });
    return NextResponse.json({
      ok: true,
      subscription: redactSubscription(saved),
      count: listPushSubscriptions().length,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 }
    );
  }
}

export async function DELETE(req: Request) {
  const auth = verifyOperatorAuth(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }

  let key = "";
  try {
    const parsed = await parseJsonBody(req);
    if (parsed.ok) {
      if (typeof parsed.body.token === "string" && parsed.body.token.trim()) {
        key = parsed.body.token.trim();
      } else if (typeof parsed.body.endpoint === "string" && parsed.body.endpoint.trim()) {
        key = parsed.body.endpoint.trim();
      }
    }
  } catch {
    // Allow query-param fallback below
  }

  if (!key) {
    const url = new URL(req.url);
    key = (url.searchParams.get("token") || url.searchParams.get("endpoint") || "").trim();
  }

  if (!key) {
    return NextResponse.json({ error: "token or endpoint is required" }, { status: 400 });
  }

  const removed = unregisterPushEndpoint(key);
  return NextResponse.json({
    ok: true,
    removed,
    count: listPushSubscriptions().length,
  });
}
