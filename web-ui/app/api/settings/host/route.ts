import { NextResponse } from "next/server";
import {
  getHostSettings,
  setHostSettings,
  fetchRecentGitActivity,
  type BrowserProfileMode,
} from "@/lib/hostSettings";
import { determineHostRunnerState } from "@/lib/hostMode";
import { parseJsonBody } from "@/lib/apiJson";
import { verifyOperatorAuth } from "@/lib/operatorAuth";

export async function GET() {
  try {
    const settings = getHostSettings();
    const runnerStatus = await determineHostRunnerState(true);
    const recentActivity = await fetchRecentGitActivity(20);

    return NextResponse.json({
      hostAccessEnabled: settings.hostAccessEnabled,
      allowUnattendedHostGit: settings.allowUnattendedHostGit,
      jobChunkingEnabled: settings.jobChunkingEnabled,
      fileRestrictionEnabled: settings.fileRestrictionEnabled,
      allowedHostPaths: settings.allowedHostPaths,
      browserEnabled: settings.browserEnabled,
      browserHeadedDefault: settings.browserHeadedDefault,
      browserProfileMode: settings.browserProfileMode,
      localHostAllowlist: settings.localHostAllowlist,
      runnerAvailable: runnerStatus.runnerAvailable,
      runnerState: runnerStatus.runnerState,
      runnerReason: runnerStatus.reason,
      recentActivity,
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
    const updates: {
      hostAccessEnabled?: boolean;
      allowUnattendedHostGit?: boolean;
      jobChunkingEnabled?: boolean;
      fileRestrictionEnabled?: boolean;
      allowedHostPaths?: string[];
      browserEnabled?: boolean;
      browserHeadedDefault?: boolean;
      browserProfileMode?: BrowserProfileMode;
      localHostAllowlist?: string[];
    } = {};

    if (typeof body.hostAccessEnabled === "boolean") {
      updates.hostAccessEnabled = body.hostAccessEnabled;
    }
    if (typeof body.allowUnattendedHostGit === "boolean") {
      updates.allowUnattendedHostGit = body.allowUnattendedHostGit;
    }
    if (typeof body.jobChunkingEnabled === "boolean") {
      updates.jobChunkingEnabled = body.jobChunkingEnabled;
    }
    if (typeof body.fileRestrictionEnabled === "boolean") {
      updates.fileRestrictionEnabled = body.fileRestrictionEnabled;
    }
    if (Array.isArray(body.allowedHostPaths)) {
      updates.allowedHostPaths = body.allowedHostPaths.filter(
        (p: unknown): p is string => typeof p === "string"
      );
    }
    if (typeof body.browserEnabled === "boolean") {
      updates.browserEnabled = body.browserEnabled;
    }
    if (typeof body.browserHeadedDefault === "boolean") {
      updates.browserHeadedDefault = body.browserHeadedDefault;
    }
    if (body.browserProfileMode === "ephemeral" || body.browserProfileMode === "dedicated") {
      updates.browserProfileMode = body.browserProfileMode;
    }
    if (Array.isArray(body.localHostAllowlist)) {
      updates.localHostAllowlist = body.localHostAllowlist.filter(
        (p: unknown): p is string => typeof p === "string"
      );
    }

    if (Object.keys(updates).length > 0) {
      const next = setHostSettings(updates);
      return NextResponse.json({
        success: true,
        hostAccessEnabled: next.hostAccessEnabled,
        allowUnattendedHostGit: next.allowUnattendedHostGit,
        jobChunkingEnabled: next.jobChunkingEnabled,
        fileRestrictionEnabled: next.fileRestrictionEnabled,
        allowedHostPaths: next.allowedHostPaths,
        browserEnabled: next.browserEnabled,
        browserHeadedDefault: next.browserHeadedDefault,
        browserProfileMode: next.browserProfileMode,
        localHostAllowlist: next.localHostAllowlist,
      });
    }

    return NextResponse.json(
      {
        error:
          "Invalid payload: expected a host or browser setting field (hostAccessEnabled, allowUnattendedHostGit, jobChunkingEnabled, fileRestrictionEnabled, allowedHostPaths, browserEnabled, browserHeadedDefault, browserProfileMode, or localHostAllowlist)",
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
