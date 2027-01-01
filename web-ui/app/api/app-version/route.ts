import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { NextResponse } from "next/server";

/**
 * In-app update metadata for the Android client (GET /api/app-version).
 * The mobile app compares `versionCode` against BuildConfig.VERSION_CODE and,
 * when the server is newer, downloads `apkUrl` and verifies `sha256` before install.
 */
export const dynamic = "force-dynamic";

const DEFAULT_APP_VERSION_CODE = 2;
const DEFAULT_APP_APK_PATH = "/workspace/releases/operator-android.apk";
const APK_PATH = "/api/app-version/apk";

function resolveVersionCode(): number {
  const parsed = Number.parseInt(process.env.APP_VERSION_CODE?.trim() ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_APP_VERSION_CODE;
}

function resolveApkPath(): string {
  const configured = process.env.APP_APK_PATH?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_APP_APK_PATH;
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
  const sha256 = await resolveApkSha256();
  return NextResponse.json({
    versionCode: resolveVersionCode(),
    apkUrl: APK_PATH,
    ...(sha256 ? { sha256 } : {}),
  });
}
