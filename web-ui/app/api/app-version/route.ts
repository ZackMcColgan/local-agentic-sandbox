import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";

/**
 * In-app update metadata for the Android client (GET /api/app-version).
 * The mobile app compares `versionCode` against BuildConfig.VERSION_CODE and,
 * when the server is newer, downloads `apkUrl` and verifies `sha256` before install.
 *
 * Resolution order for versionCode:
 * 1. APP_VERSION_CODE env var (when positive integer)
 * 2. version.json beside APP_APK_PATH (e.g. /workspace/releases/version.json)
 * 3. DEFAULT_APP_VERSION_CODE
 */
export const dynamic = "force-dynamic";

const DEFAULT_APP_VERSION_CODE = 2;
const DEFAULT_APP_APK_PATH = "/workspace/releases/operator-android.apk";
const APK_PATH = "/api/app-version/apk";

function resolveApkPath(): string {
  const configured = process.env.APP_APK_PATH?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_APP_APK_PATH;
}

async function resolveVersionCode(): Promise<number> {
  const envParsed = Number.parseInt(process.env.APP_VERSION_CODE?.trim() ?? "", 10);
  if (Number.isFinite(envParsed) && envParsed > 0) {
    return envParsed;
  }
  const manifestPath = path.join(path.dirname(resolveApkPath()), "version.json");
  try {
    const raw = await readFile(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as { versionCode?: unknown };
    if (
      typeof parsed.versionCode === "number" &&
      Number.isFinite(parsed.versionCode) &&
      parsed.versionCode > 0
    ) {
      return Math.floor(parsed.versionCode);
    }
  } catch {
    // No version.json manifest; fall through to default.
  }
  return DEFAULT_APP_VERSION_CODE;
}

async function resolveApkSha256(): Promise<string | null> {
  const envHash = process.env.APP_APK_SHA256?.trim().toLowerCase();
  if (envHash && /^[a-f0-9]{64}$/.test(envHash)) {
    return envHash;
  }
  try {
    const buf = await readFile(resolveApkPath());
    return crypto.createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  }
}

export async function GET() {
  const [versionCode, sha256] = await Promise.all([resolveVersionCode(), resolveApkSha256()]);
  return NextResponse.json({
    versionCode,
    apkUrl: APK_PATH,
    ...(sha256 ? { sha256 } : {}),
  });
}
