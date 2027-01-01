import { NextResponse } from "next/server";

/**
 * In-app update metadata for the Android client (GET /api/app-version).
 * The mobile app compares `versionCode` against BuildConfig.VERSION_CODE and,
 * when the server is newer, offers the APK at `apkUrl`.
 */
export const dynamic = "force-dynamic";

const DEFAULT_APP_VERSION_CODE = 2;
const APK_PATH = "/api/app-version/apk";

function resolveVersionCode(): number {
  const parsed = Number.parseInt(process.env.APP_VERSION_CODE?.trim() ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_APP_VERSION_CODE;
}

export async function GET() {
  return NextResponse.json({ versionCode: resolveVersionCode(), apkUrl: APK_PATH });
}
