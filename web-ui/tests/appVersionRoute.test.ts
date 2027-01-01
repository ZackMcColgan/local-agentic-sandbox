import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { GET } from "../app/api/app-version/route";

describe("App Version Route (/api/app-version)", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.APP_VERSION_CODE;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("defaults to versionCode 2 and the apk path when APP_VERSION_CODE is unset", async () => {
    const res = await GET();
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.versionCode, 2);
    assert.equal(json.apkUrl, "/api/app-version/apk");
  });

  it("publishes the configured APP_VERSION_CODE verbatim", async () => {
    process.env.APP_VERSION_CODE = "7";
    const json = await (await GET()).json();
    assert.equal(json.versionCode, 7);
    assert.equal(json.apkUrl, "/api/app-version/apk");
  });

  it("falls back to the default for a non-numeric or non-positive value", async () => {
    process.env.APP_VERSION_CODE = "not-a-number";
    assert.equal((await (await GET()).json()).versionCode, 2);

    process.env.APP_VERSION_CODE = "0";
    assert.equal((await (await GET()).json()).versionCode, 2);
  });
});
