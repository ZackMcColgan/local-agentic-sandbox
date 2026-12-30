import crypto from "crypto";
import { NextResponse } from "next/server";
import { verifyLocalUiSessionRequest } from "@/lib/localUiAuth";
import {
  clearPendingBrowserHandoffsForThread,
  consumePendingBrowserHandoff,
  createPendingBrowserHandoff,
  getHostRunnerBaseUrl,
  recordContinuationEntry,
} from "@/lib/hostMode";
import { getHostSettings } from "@/lib/hostSettings";
import { parseJsonBody } from "@/lib/apiJson";

export async function GET(req: Request) {
  const auth = verifyLocalUiSessionRequest(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  const url = new URL(req.url);
  const threadId = (url.searchParams.get("threadId") || "general").trim() || "general";
  const secret = process.env.HOST_RUNNER_SHARED_SECRET || "";

  try {
    const res = await fetch(
      `${getHostRunnerBaseUrl()}/browser/live/status?ownerKey=${encodeURIComponent(threadId)}`,
      {
        method: "GET",
        headers: { "X-Host-Runner-Secret": secret },
        signal: AbortSignal.timeout(5_000),
        cache: "no-store",
      }
    );
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 503 }
    );
  }
}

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
  const action = typeof body.action === "string" ? body.action.trim() : "";
  const threadId =
    typeof body.threadId === "string" && body.threadId.trim() ? body.threadId.trim() : "general";
  const secret = process.env.HOST_RUNNER_SHARED_SECRET || "";

  try {
    if (action === "start_takeover") {
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : "Owner took over the browser session in Live View. Click Resume to hand back to the agent.";
      const credentialPrivacy = body.credentialPrivacy === true;
      const res = await fetch(`${getHostRunnerBaseUrl()}/browser/live/takeover`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Host-Runner-Secret": secret,
        },
        body: JSON.stringify({
          ownerKey: threadId,
          action: "start",
          reason,
          credentialPrivacy,
          threadId,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        return NextResponse.json(data, { status: res.status });
      }
      const handoff = createPendingBrowserHandoff(threadId, {
        ownerKey: threadId,
        code: credentialPrivacy ? "CREDENTIAL_HANDOFF" : "OWNER_TAKEOVER",
        reason,
        url: typeof data.url === "string" ? data.url : undefined,
        title: typeof data.title === "string" ? data.title : undefined,
        headed: settings.browserHeadedDefault,
        profileMode: settings.browserProfileMode,
      });
      return NextResponse.json({
        ...data,
        success: true,
        handoff,
      });
    }

    if (action === "end_takeover") {
      const handoffId =
        typeof body.handoffId === "string" && body.handoffId.trim()
          ? body.handoffId.trim()
          : undefined;
      if (handoffId) {
        const consumed = consumePendingBrowserHandoff(handoffId);
        if (consumed.status === "conflict") {
          return NextResponse.json({ error: "Browser handoff already resumed" }, { status: 409 });
        }
      } else {
        clearPendingBrowserHandoffsForThread(threadId);
      }

      const res = await fetch(`${getHostRunnerBaseUrl()}/browser/live/takeover`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Host-Runner-Secret": secret,
        },
        body: JSON.stringify({
          ownerKey: threadId,
          action: "end",
          threadId,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        return NextResponse.json(data, { status: res.status });
      }

      const continuationId = handoffId || `live-resume-${crypto.randomUUID()}`;
      if (body.recordContinuation !== false) {
        recordContinuationEntry({
          approvalId: continuationId,
          threadId,
          tool: "browser_session",
          args: { op: "resume" },
          status: data.success === false ? "error" : "executed",
          result: data.result ?? data,
          webContentTainted: true,
        });
      }
      return NextResponse.json({
        ...data,
        success: data.success !== false,
        status: "resumed",
        continuationId,
      });
    }

    if (action === "privacy") {
      const res = await fetch(`${getHostRunnerBaseUrl()}/browser/live/takeover`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Host-Runner-Secret": secret,
        },
        body: JSON.stringify({
          ownerKey: threadId,
          action: "privacy",
          paused: body.paused === true,
          reason: typeof body.reason === "string" ? body.reason : undefined,
        }),
        signal: AbortSignal.timeout(5_000),
      });
      const data = await res.json().catch(() => ({}));
      return NextResponse.json(data, { status: res.status });
    }

    return NextResponse.json(
      { error: 'Invalid control action (expected "start_takeover", "end_takeover", or "privacy")' },
      { status: 400 }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 503 }
    );
  }
}
