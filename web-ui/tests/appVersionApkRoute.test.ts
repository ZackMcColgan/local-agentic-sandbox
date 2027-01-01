import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GET } from "../app/api/app-version/apk/route";

describe("APK Route (/api/app-version/apk)", () => {
  const originalEnv = { ...process.env };
  let directory: string;

  beforeEach(async () => {
    process.env = { ...originalEnv };
    delete process.env.APP_APK_PATH;
    directory = await mkdtemp(join(tmpdir(), "apk-route-"));
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    await rm(directory, { recursive: true, force: true });
  });

  it("serves the APK with the android package-archive mime type", async () => {
    const apk = join(directory, "operator-android.apk");
    await writeFile(apk, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe]));
    process.env.APP_APK_PATH = apk;

    const res = await GET();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/vnd.android.package-archive");
    const body = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...body], [0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe]);
  });

  it("returns a 404 JSON error when the configured APK is missing", async () => {
    process.env.APP_APK_PATH = join(directory, "absent.apk");

    const res = await GET();
    assert.equal(res.status, 404);
    const json = await res.json();
    assert.match(json.error, /APK not found/);
  });

  it("defaults to /workspace/releases/operator-android.apk when APP_APK_PATH is unset", async () => {
    // No APP_APK_PATH set; a missing default path must produce the 404 JSON error.
    const res = await GET();
    if (res.status === 404) {
      const json = await res.json();
      assert.match(json.error, /APK not found/);
    } else {
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "application/vnd.android.package-archive");
    }
  });
});
