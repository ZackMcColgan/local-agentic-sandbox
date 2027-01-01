import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";

/**
 * In-app update metadata for the Android client (GET /api/app-version).
 * The mobile app compares `versionCode` against BuildConfig.VERSION_CODE and,
 * when the server is newer, offers the APK at `apkUrl`.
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

async function resolveVersionCode(): Promise<number> {
  const envParsed = Number.parseInt(process.env.APP_VERSION_CODE?.trim() ?? "", 10);
  if (Number.isFinite(envParsed) && envParsed > 0) {
    return envParsed;
  }
  const apkPath = process.env.APP_APK_PATH?.trim() || DEFAULT_APP_APK_PATH;
  const manifestPath = path.join(path.dirname(apkPath), "version.json");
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

export async function GET() {
  return NextResponse.json({
    versionCode: await resolveVersionCode(),
    apkUrl: APK_PATH,
  });
}
