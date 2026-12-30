import { NextResponse } from "next/server";
import {
  getPendingApprovals,
  consumePendingApproval,
  recordContinuationEntry,
  executeHostTool,
  grantThreadBrowserDomain,
  getThreadBrowserDomains,
  BROWSER_TOOL_NAMES,
} from "@/lib/hostMode";

export async function GET(req: Request) {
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
  try {
    const body = await req.json();
    const approvalId = body.approvalId;
    const action = body.action || body.decision;
    const allowDomainForSession = body.allowDomainForSession === true;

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
      recordContinuationEntry({
        approvalId: approval.id,
        threadId: approval.threadId,
        tool: approval.tool,
        args: approval.args,
        status: "rejected",
        webContentTainted: approval.webContentTainted,
        targetDomain: approval.targetDomain,
      });
      return NextResponse.json({ success: true, status: "rejected", approvalId: approval.id });
    }

    // action === "approved"
    if (allowDomainForSession && approval.targetDomain) {
      grantThreadBrowserDomain(approval.threadId, approval.targetDomain);
    }

    const isBrowser = BROWSER_TOOL_NAMES.has(approval.tool);
    const mergedDomains = new Set<string>(getThreadBrowserDomains(approval.threadId));
    if (Array.isArray(approval.browserPolicy?.allowedDomains)) {
      for (const d of approval.browserPolicy.allowedDomains) {
        mergedDomains.add(d);
      }
    }
    const browserPolicy = isBrowser
      ? {
          allowedDomains: Array.from(mergedDomains),
          enforceAllowlist: true,
          allowDomainForSession,
          threadId: approval.threadId,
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
        });
        return NextResponse.json({
          success: false,
          status: "error",
          approvalId: approval.id,
          result,
        });
      }

      recordContinuationEntry({
        approvalId: approval.id,
        threadId: approval.threadId,
        tool: approval.tool,
        args: approval.args,
        status: "executed",
        result,
        webContentTainted: approval.webContentTainted,
        allowDomainForSession,
        targetDomain: approval.targetDomain,
      });
      return NextResponse.json({
        success: true,
        status: "executed",
        approvalId: approval.id,
        result,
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
