import { NextResponse } from "next/server";
import { verifyLocalUiSessionRequest } from "@/lib/localUiAuth";
import { getHostRunnerBaseUrl } from "@/lib/hostMode";
import { getHostSettings } from "@/lib/hostSettings";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: Request) {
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

  const url = new URL(req.url);
  const threadId = (url.searchParams.get("threadId") || "general").trim() || "general";
  const upstreamParams = new URLSearchParams({ ownerKey: threadId });
  for (const key of ["fps", "quality", "maxWidth", "maxHeight"] as const) {
    const val = url.searchParams.get(key);
    if (val) upstreamParams.set(key, val);
  }

  const secret = process.env.HOST_RUNNER_SHARED_SECRET || "";
  const upstreamAbort = new AbortController();
  const onReqAbort = () => {
    upstreamAbort.abort();
  };
  if (req.signal.aborted) {
    upstreamAbort.abort();
  } else {
    req.signal.addEventListener("abort", onReqAbort, { once: true });
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(
      `${getHostRunnerBaseUrl()}/browser/live/stream?${upstreamParams.toString()}`,
      {
        method: "GET",
        headers: {
          "X-Host-Runner-Secret": secret,
          Accept: "text/event-stream",
        },
        signal: upstreamAbort.signal,
        cache: "no-store",
      }
    );
  } catch (err: unknown) {
    req.signal.removeEventListener("abort", onReqAbort);
    return NextResponse.json(
      {
        error: `Host runner live view unavailable: ${err instanceof Error ? err.message : String(err)}`,
      },
      { status: 503 }
    );
  }

  if (!upstreamRes.ok || !upstreamRes.body) {
    req.signal.removeEventListener("abort", onReqAbort);
    const errText = await upstreamRes.text().catch(() => "");
    return NextResponse.json(
      { error: errText || `Host runner returned HTTP ${upstreamRes.status}` },
      { status: upstreamRes.status === 401 ? 502 : upstreamRes.status || 502 }
    );
  }

  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let sseBuffer = "";

  const flushCompleteEvents = (
    controller: ReadableStreamDefaultController<Uint8Array>
  ): boolean => {
    let enqueuedAny = false;
    while (true) {
      const boundaryIdx = sseBuffer.indexOf("\n\n");
      if (boundaryIdx === -1) break;
      const rawEvent = sseBuffer.slice(0, boundaryIdx + 2);
      sseBuffer = sseBuffer.slice(boundaryIdx + 2);

      // Backpressure guard: drop ONLY complete `event: frame` messages when downstream
      // is full — never split a multi-chunk SSE event and corrupt subsequent frames/state.
      if (
        controller.desiredSize !== null &&
        controller.desiredSize <= 0 &&
        rawEvent.startsWith("event: frame\n")
      ) {
        continue;
      }
      controller.enqueue(encoder.encode(rawEvent));
      enqueuedAny = true;
    }
    return enqueuedAny;
  };

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            sseBuffer += decoder.decode();
            if (sseBuffer.length > 0) {
              const tail = sseBuffer;
              sseBuffer = "";
              controller.enqueue(encoder.encode(tail));
            }
            req.signal.removeEventListener("abort", onReqAbort);
            controller.close();
            return;
          }
          if (!value || value.byteLength === 0) continue;

          sseBuffer += decoder.decode(value, { stream: true });
          if (flushCompleteEvents(controller)) {
            return;
          }
        }
      } catch {
        req.signal.removeEventListener("abort", onReqAbort);
        try {
          controller.close();
        } catch {}
      }
    },
    cancel() {
      req.signal.removeEventListener("abort", onReqAbort);
      upstreamAbort.abort();
      void reader.cancel().catch(() => {});
    },
  });

  // Zero CORS headers; pure memory pass-through (never persists frames to disk).
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
