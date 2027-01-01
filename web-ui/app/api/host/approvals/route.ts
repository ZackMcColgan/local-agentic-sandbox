import { NextResponse } from "next/server";
import {
  getPendingApprovals,
  consumePendingApproval,
  consumePendingBrowserHandoff,
  dismissCoalescedDomainApprovals,
  recordContinuationEntry,
  recordTurnTaintGrant,
  executeHostTool,
  grantThreadBrowserDomain,
  getThreadBrowserDomains,
  BROWSER_TOOL_NAMES,
  notifyBrowserLiveState,
} from "@/lib/hostMode";
import { getHostSettings, setHostSettings } from "@/lib/hostSettings";
import { verifyOperatorAuth } from "@/lib/operatorAuth";
import { ThreadStore, isTemporaryThreadId } from "@/lib/threads/threadStore";

export async function GET(req: Request) {
  const auth = verifyOperatorAuth(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status });
  }
  try {
    const { searchParams } = new URL(req.url);
    const threadId = searchParams.get("threadId") || undefined;
    const approvals = getPendingApprovals(threadId);
    return NextResponse.json({ approvals });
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
    const body = await req.json();
    const approvalId = body.approvalId;
    const action = body.action || body.decision;
    const allowDomainForSession = body.allowDomainForSession === true;

    // Rung 3: support handoff resume directly via /api/host/approvals (DESIGN.md architecture)
    if (action === "resume" || action === "resume_handoff") {
      const handoffId =
        typeof body.handoffId === "string" && body.handoffId.trim()
          ? body.handoffId.trim()
          : typeof approvalId === "string" && approvalId.trim()
            ? approvalId.trim()
            : "";
      if (!handoffId) {
        return NextResponse.json({ error: "handoffId is required for resume" }, { status: 400 });
      }
      const consumed = consumePendingBrowserHandoff(handoffId);
      if (consumed.status === "not_found") {
        return NextResponse.json({ error: "Browser handoff not found" }, { status: 404 });
      }
      if (consumed.status === "conflict") {
        return NextResponse.json({ error: "Browser handoff already resumed" }, { status: 409 });
      }
      if (consumed.status === "expired") {
        return NextResponse.json(
          { error: "Browser handoff expired", status: "expired" },
          { status: 410 }
        );
      }
      const handoff = consumed.handoff;
      const settings = getHostSettings();
      const isTempHandoff = isTemporaryThreadId(handoff.threadId);
      const result = await executeHostTool(
        "browser_session",
        { op: "resume" },
        undefined,
        undefined,
        undefined,
        {
          ownerKey: handoff.ownerKey || handoff.threadId,
          browserPolicy: {
            allowedDomains: getThreadBrowserDomains(handoff.threadId),
            enforceAllowlist: true,
            threadId: handoff.threadId,
            profileMode: isTempHandoff
              ? "ephemeral"
              : handoff.profileMode || settings.browserProfileMode,
            headed:
              typeof handoff.headed === "boolean" ? handoff.headed : settings.browserHeadedDefault,
            ...(isTempHandoff ? { skipAuditLog: true, temporary: true } : {}),
          },
        }
      );
      recordContinuationEntry({
        approvalId: handoff.id,
        threadId: handoff.threadId,
        tool: "browser_session",
        args: { op: "resume" },
        status: result.success === false ? "error" : "executed",
        result,
        ...(result.success === false && typeof result.error === "string"
          ? { error: result.error }
          : {}),
        webContentTainted: true,
      });
      return NextResponse.json({
        success: result.success !== false,
        status: "resumed",
        continuationId: handoff.id,
        approvalId: handoff.id,
        result,
      });
    }

    if (!approvalId || (action !== "approved" && action !== "rejected")) {
      return NextResponse.json({ error: "Invalid approval action" }, { status: 400 });
    }

    const consumption = consumePendingApproval(approvalId, action);

    if (consumption.status === "not_found") {
      return NextResponse.json({ error: "Approval request not found" }, { status: 404 });
    }

    if (consumption.status === "conflict") {
      return NextResponse.json({ error: "Approval request already consumed" }, { status: 409 });
    }

    if (consumption.status === "expired") {
      const approval = consumption.approval;
      recordContinuationEntry({
        approvalId: approval.id,
        threadId: approval.threadId,
        tool: approval.tool,
        args: approval.args,
        status: "expired",
        webContentTainted: approval.webContentTainted,
        targetDomain: approval.targetDomain,
      });
      return NextResponse.json(
        { error: "Approval request expired", status: "expired" },
        { status: 410 }
      );
    }

    const approval = consumption.approval;

    if (action === "rejected") {
      if (BROWSER_TOOL_NAMES.has(approval.tool)) {
        void notifyBrowserLiveState(approval.ownerKey || approval.threadId, {
          action: "approval_state",
          waitingApproval: getPendingApprovals(approval.threadId).length > 0,
        });
      }
      recordContinuationEntry({
        approvalId: approval.id,
        threadId: approval.threadId,
        tool: approval.tool,
        args: approval.args,
        status: "rejected",
        webContentTainted: approval.webContentTainted,
        targetDomain: approval.targetDomain,
        ...(approval.coalescedCount && approval.coalescedCount > 1
          ? { coalescedCount: approval.coalescedCount }
          : {}),
      });
      return NextResponse.json({
        success: true,
        status: "rejected",
        approvalId: approval.id,
        ...(approval.coalescedCount && approval.coalescedCount > 1
          ? { coalescedCount: approval.coalescedCount }
          : {}),
      });
    }

    // action === "approved"
    // Capture pre-grant domains so host-bridge still verifies & consumes X-Host-Approval-Id
    // and audits gated=true, decision="approved" before granting the domain on the bridge.
    const preGrantDomains = new Set<string>(getThreadBrowserDomains(approval.threadId));
    if (Array.isArray(approval.browserPolicy?.allowedDomains)) {
      for (const d of approval.browserPolicy.allowedDomains) {
        preGrantDomains.add(d);
      }
    }

    const isTemporaryApproval =
      isTemporaryThreadId(approval.threadId) || approval.browserPolicy?.temporary === true;

    if (allowDomainForSession && approval.targetDomain) {
      grantThreadBrowserDomain(approval.threadId, approval.targetDomain);
      dismissCoalescedDomainApprovals(approval.threadId, approval.targetDomain);
      if (!isTemporaryApproval) {
        try {
          new ThreadStore().saveBrowserAllowedDomains(
            approval.threadId,
            getThreadBrowserDomains(approval.threadId)
          );
        } catch {}
      }
    }

    // Owner-approved local host allowlist entry: approval of a gated local navigation
    // records the HOST in host-settings.json (approval is host-level: every port on an
    // approved host passes). Revocable via Settings. Web-tainted turns may approve the
    // one-time navigation, but may NOT persist the allowlist entry.
    if (
      approval.category === "local_host" &&
      typeof approval.targetUrl === "string" &&
      approval.targetUrl.trim() &&
      !approval.webContentTainted
    ) {
      try {
        const target = new URL(approval.targetUrl);
        const host = target.hostname.toLowerCase();
        if (host) {
          const entry = host.replace(/^\[|\]$/g, "");
          const current = getHostSettings().localHostAllowlist;
          if (!current.some((e) => e.toLowerCase().split(":")[0] === entry)) {
            setHostSettings({ localHostAllowlist: [...current, entry] });
          }
        }
      } catch {}
    }

    const isBrowser = BROWSER_TOOL_NAMES.has(approval.tool);
    if (isBrowser) {
      void notifyBrowserLiveState(approval.ownerKey || approval.threadId, {
        action: "approval_state",
        waitingApproval: getPendingApprovals(approval.threadId).length > 0,
      });
    }
    const postGrantDomains = new Set<string>(preGrantDomains);
    for (const d of getThreadBrowserDomains(approval.threadId)) {
      postGrantDomains.add(d);
    }
    const settings = getHostSettings();
    const browserPolicy = isBrowser
      ? {
          allowedDomains: Array.from(preGrantDomains),
          enforceAllowlist: true,
          allowDomainForSession,
          threadId: approval.threadId,
          profileMode: isTemporaryApproval
            ? "ephemeral"
            : approval.browserPolicy?.profileMode || settings.browserProfileMode,
          headed:
            typeof approval.browserPolicy?.headed === "boolean"
              ? approval.browserPolicy.headed
              : settings.browserHeadedDefault,
          ...(isTemporaryApproval ? { skipAuditLog: true, temporary: true } : {}),
        }
      : undefined;
    const coalescedBrowserPolicy = isBrowser
      ? {
          ...browserPolicy!,
          allowedDomains: Array.from(postGrantDomains),
        }
      : undefined;

    try {
      const result = await executeHostTool(
        approval.tool,
        approval.args,
        approval.id,
        undefined,
        undefined,
        {
          ownerKey: approval.ownerKey || approval.threadId,
          ...(browserPolicy ? { browserPolicy } : {}),
          ...(approval.webContentTainted ? { taintedByWebContent: true } : {}),
        }
      );

      if (result && result.success === false) {
        recordContinuationEntry({
          approvalId: approval.id,
          threadId: approval.threadId,
          tool: approval.tool,
          args: approval.args,
          status: "error",
          error: result.error || "Host tool execution reported failure",
          result,
          webContentTainted: approval.webContentTainted,
          allowDomainForSession,
          targetDomain: approval.targetDomain,
          ...(approval.coalescedCount && approval.coalescedCount > 1
            ? { coalescedCount: approval.coalescedCount }
            : {}),
        });
        return NextResponse.json({
          success: false,
          status: "error",
          approvalId: approval.id,
          result,
          ...(approval.coalescedCount && approval.coalescedCount > 1
            ? { coalescedCount: approval.coalescedCount }
            : {}),
        });
      }

      // If multiple distinct gated actions were coalesced into this card (e.g. multiple URLs on
      // the same domain), approving resumes all of them cleanly in order.
      const extraActions =
        Array.isArray(approval.coalescedActions) && approval.coalescedActions.length > 1
          ? approval.coalescedActions.slice(1)
          : [];
      const coalescedResults: Array<{
        tool: string;
        args: Record<string, unknown>;
        status: "executed" | "error";
        result?: unknown;
        error?: string;
      }> = [];
      for (const extra of extraActions) {
        const extraIsBrowser = BROWSER_TOOL_NAMES.has(extra.tool);
        try {
          const extraRes = await executeHostTool(
            extra.tool,
            extra.args,
            approval.id,
            undefined,
            undefined,
            {
              ownerKey: approval.ownerKey || approval.threadId,
              ...(extraIsBrowser && coalescedBrowserPolicy
                ? { browserPolicy: coalescedBrowserPolicy }
                : {}),
              ...(approval.webContentTainted ? { taintedByWebContent: true } : {}),
            }
          );
          if (extraRes && extraRes.success === false) {
            coalescedResults.push({
              tool: extra.tool,
              args: extra.args,
              status: "error",
              result: extraRes,
              error: extraRes.error || "Host tool execution reported failure",
            });
          } else {
            coalescedResults.push({
              tool: extra.tool,
              args: extra.args,
              status: "executed",
              result: extraRes,
            });
          }
        } catch (extraErr: unknown) {
          coalescedResults.push({
            tool: extra.tool,
            args: extra.args,
            status: "error",
            error: extraErr instanceof Error ? extraErr.message : String(extraErr),
          });
        }
      }

      // Remember safe same-class taint approval for the remainder of this turn (never for
      // destructive, egress, obfuscated, system_mutation, or unclassifiable commands).
      if (
        approval.category === "cross_lane_taint" &&
        approval.taintRememberable === true &&
        approval.taintClass
      ) {
        recordTurnTaintGrant(approval.threadId, approval.taintClass, approval.id);
      }

      recordContinuationEntry({
        approvalId: approval.id,
        threadId: approval.threadId,
        tool: approval.tool,
        args: approval.args,
        status: "executed",
        result,
        webContentTainted: approval.webContentTainted,
        ...(approval.taintClass ? { taintClass: approval.taintClass } : {}),
        ...(approval.taintRememberable !== undefined
          ? { taintRememberable: approval.taintRememberable }
          : {}),
        allowDomainForSession,
        targetDomain: approval.targetDomain,
        ...(approval.coalescedCount && approval.coalescedCount > 1
          ? { coalescedCount: approval.coalescedCount }
          : {}),
        ...(coalescedResults.length > 0 ? { coalescedResults } : {}),
      });
      return NextResponse.json({
        success: true,
        status: "executed",
        approvalId: approval.id,
        result,
        ...(approval.coalescedCount && approval.coalescedCount > 1
          ? { coalescedCount: approval.coalescedCount }
          : {}),
        ...(coalescedResults.length > 0 ? { coalescedResults } : {}),
      });
    } catch (execErr: unknown) {
      const execMsg = execErr instanceof Error ? execErr.message : undefined;
      recordContinuationEntry({
        approvalId: approval.id,
        threadId: approval.threadId,
        tool: approval.tool,
        args: approval.args,
        status: "error",
        error: execMsg || "Host tool execution threw an exception",
        webContentTainted: approval.webContentTainted,
        allowDomainForSession,
        targetDomain: approval.targetDomain,
      });
      return NextResponse.json(
        { success: false, error: execMsg || "Execution error" },
        { status: 500 }
      );
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : undefined;
    return NextResponse.json({ error: message || "Internal server error" }, { status: 500 });
  }
}
