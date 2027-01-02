import { readFile } from "node:fs/promises";
import { NextResponse } from "next/server";

/**
 * In-app update APK download (GET /api/app-version/apk).
 *
 * Serves the APK file referenced by the parent /api/app-version route. The file
 * location comes from APP_APK_PATH and defaults to /workspace/releases/operator-android.apk;
 * a missing file yields a 404 JSON error so the Android client can surface it.
 */
export const dynamic = "force-dynamic";

const DEFAULT_APP_APK_PATH = "/workspace/releases/operator-android.apk";
const APK_MIME = "application/vnd.android.package-archive";

function resolveApkPath(): string {
  const configured = process.env.APP_APK_PATH?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_APP_APK_PATH;
}

export async function GET() {
  const apkPath = resolveApkPath();
  let apk: Uint8Array;
  try {
    apk = await readFile(apkPath);
  } catch {
    return NextResponse.json({ error: `APK not found at ${apkPath}` }, { status: 404 });
  }
  return new NextResponse(Buffer.from(apk), {
    headers: {
      "Content-Type": APK_MIME,
      "Content-Length": String(apk.byteLength),
      "Content-Disposition": 'attachment; filename="operator-android.apk"',
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}
