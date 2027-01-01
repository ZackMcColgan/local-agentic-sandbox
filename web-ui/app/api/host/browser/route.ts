import crypto from "crypto";
import { NextResponse } from "next/server";
import {
  consumePendingBrowserHandoff,
  createPendingBrowserHandoff,
  executeHostTool,
  getPendingBrowserHandoffs,
  getThreadBrowserDomains,
  recordContinuationEntry,
  resetDedicatedBrowserProfile,
} from "@/lib/hostMode";
import { getHostSettings, type BrowserProfileMode } from "@/lib/hostSettings";
import { ThreadStore, resolveThreadsDir, isTemporaryThreadId } from "@/lib/threads/threadStore";
import { parseJsonBody } from "@/lib/apiJson";
import { verifyOperatorAuth } from "@/lib/operatorAuth";
import { runPiBrowserTurn, isPiRoute } from "@/lib/chat/piChatBridge";

const dispatchedBrowserContinuations = new Set<string>();

async function resolveEffectiveProfileMode(
  threadId?: string,
  explicitMode?: unknown
): Promise<BrowserProfileMode> {
  if (threadId && isTemporaryThreadId(threadId)) {
    return "ephemeral";
  }
  if (explicitMode === "ephemeral" || explicitMode === "dedicated") {
    return explicitMode;
  }
  if (threadId) {
    try {
      const store = new ThreadStore(resolveThreadsDir());
      const thread = await store.getThread(threadId);
      if (
        thread?.browserProfileMode === "ephemeral" ||
        thread?.browserProfileMode === "dedicated"
      ) {
        return thread.browserProfileMode;
      }
    } catch {}
  }
  return getHostSettings().browserProfileMode;
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const threadId = searchParams.get("threadId") || undefined;
    const settings = getHostSettings();
    const handoffs = getPendingBrowserHandoffs(threadId);
    const effectiveProfileMode = await resolveEffectiveProfileMode(threadId);
    return NextResponse.json({
      handoffs,
      browserEnabled: settings.browserEnabled,
      browserHeadedDefault: settings.browserHeadedDefault,
      browserProfileMode: settings.browserProfileMode,
      effectiveProfileMode,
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
  try {
    const parsed = await parseJsonBody(req);
    if (!parsed.ok) return parsed.response;
    const body = parsed.body;
    const action = typeof body.action === "string" ? body.action.trim() : "";

    // 1. Owner-confirmed reset of the isolated dedicated automation profile ONLY
    if (action === "reset_profile") {
      if (body.confirm !== true) {
        return NextResponse.json(
          {
            error:
              "Explicit owner confirmation (confirm: true) is required to reset the browser profile.",
          },
          { status: 400 }
        );
      }
      const res = await resetDedicatedBrowserProfile();
      if (!res.success) {
        return NextResponse.json(res, { status: 500 });
      }
      return NextResponse.json(res);
    }

    const threadId =
      typeof body.threadId === "string" && body.threadId.trim() ? body.threadId.trim() : "general";
    const settings = getHostSettings();

    if (action === "status") {
      const profileMode = await resolveEffectiveProfileMode(threadId, body.profileMode);
      const result = await executeHostTool(
        "browser_session",
        { op: "status" },
        undefined,
        undefined,
        undefined,
        {
          ownerKey: threadId,
          browserPolicy: {
            allowedDomains: getThreadBrowserDomains(threadId),
            ...(isTemporaryThreadId(threadId)
              ? { profileMode: "ephemeral" as const, skipAuditLog: true, temporary: true }
              : {}),
            enforceAllowlist: true,
            threadId,
            profileMode,
            headed: settings.browserHeadedDefault,
          },
        }
      );
      return NextResponse.json({ success: result.success !== false, result });
    }

    if (action === "takeover") {
      if (settings.browserEnabled === false) {
        return NextResponse.json(
          { error: "Browser lane is disabled in Host Settings." },
          { status: 403 }
        );
      }
      const profileMode = await resolveEffectiveProfileMode(threadId, body.profileMode);
      const headed = typeof body.headed === "boolean" ? body.headed : settings.browserHeadedDefault;
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : "Owner took over the browser session. Complete your actions in the browser window, then click Resume.";

      const result = await executeHostTool(
        "browser_session",
        { op: "handoff", reason },
        undefined,
        undefined,
        undefined,
        {
          ownerKey: threadId,
          browserPolicy: {
            allowedDomains: getThreadBrowserDomains(threadId),
            ...(isTemporaryThreadId(threadId)
              ? { profileMode: "ephemeral" as const, skipAuditLog: true, temporary: true }
              : {}),
            enforceAllowlist: true,
            threadId,
            profileMode,
            headed,
          },
        }
      );

      if (result.success === false) {
        return NextResponse.json(
          {
            success: false,
            error: result.error || "Failed to enter browser takeover mode",
            result,
          },
          { status: 500 }
        );
      }

      const handoff = createPendingBrowserHandoff(threadId, {
        ownerKey: threadId,
        code: "OWNER_TAKEOVER",
        reason,
        url: typeof result.url === "string" ? result.url : undefined,
        title: typeof result.title === "string" ? result.title : undefined,
        thumbnailBase64:
          typeof result.thumbnailBase64 === "string" ? result.thumbnailBase64 : undefined,
        headed: typeof result.headed === "boolean" ? result.headed : headed,
        profileMode:
          result.profileMode === "ephemeral" || result.profileMode === "dedicated"
            ? result.profileMode
            : profileMode,
      });

      return NextResponse.json({
        success: true,
        handoff,
        result,
      });
    }

    if (action === "resume") {
      const handoffId =
        typeof body.handoffId === "string" && body.handoffId.trim()
          ? body.handoffId.trim()
          : undefined;
      let ownerKey = threadId;
      let resolvedThreadId = threadId;

      if (handoffId) {
        const consumed = consumePendingBrowserHandoff(handoffId);
        if (consumed.status === "conflict") {
          return NextResponse.json({ error: "Browser handoff already resumed" }, { status: 409 });
        }
        if (consumed.status === "expired") {
          return NextResponse.json(
            { error: "Browser handoff expired", status: "expired" },
            { status: 410 }
          );
        }
        if (consumed.status === "resumed") {
          ownerKey = consumed.handoff.ownerKey || consumed.handoff.threadId;
          resolvedThreadId = consumed.handoff.threadId;
        }
      }

      const profileMode = await resolveEffectiveProfileMode(resolvedThreadId, body.profileMode);
      const headed = typeof body.headed === "boolean" ? body.headed : settings.browserHeadedDefault;

      const result = await executeHostTool(
        "browser_session",
        { op: "resume" },
        undefined,
        undefined,
        undefined,
        {
          ownerKey,
          browserPolicy: {
            allowedDomains: getThreadBrowserDomains(resolvedThreadId),
            enforceAllowlist: true,
            threadId: resolvedThreadId,
            profileMode,
            headed,
          },
        }
      );

      const continuationId = handoffId || `handoff-resume-${crypto.randomUUID()}`;
      recordContinuationEntry({
        approvalId: continuationId,
        threadId: resolvedThreadId,
        tool: "browser_session",
        args: { op: "resume" },
        status: result.success === false ? "error" : "executed",
        result,
        ...(result.success === false && typeof result.error === "string"
          ? { error: result.error }
          : {}),
        webContentTainted: true,
      });

      let piResult: Awaited<ReturnType<typeof runPiBrowserTurn>> | undefined;
      if (
        result.success !== false &&
        isPiRoute({ kind: "browser" }) &&
        !dispatchedBrowserContinuations.has(continuationId)
      ) {
        dispatchedBrowserContinuations.add(continuationId);
        try {
          piResult = await runPiBrowserTurn({
            runId: continuationId,
            threadId: resolvedThreadId,
            prompt: "Resume browser session",
            enableTools: true,
          });
        } catch (err) {
          dispatchedBrowserContinuations.delete(continuationId);
          throw err;
        }
      }

      return NextResponse.json({
        success: result.success !== false,
        status: "resumed",
        continuationId,
        result,
        ...(piResult ? { piStatus: piResult.status, piRunId: piResult.runId } : {}),
      });
    }

    return NextResponse.json(
      {
        error:
          'Invalid browser action (expected "takeover", "resume", "status", or "reset_profile")',
      },
      { status: 400 }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
