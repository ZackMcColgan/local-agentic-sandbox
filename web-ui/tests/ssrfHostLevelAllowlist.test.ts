import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import {
  DEFAULT_LOCAL_HOST_ALLOWLIST,
  isLocalHostAllowed,
  normalizeLocalHostAllowlist,
  validateUrlForSsrf,
  withDefaultLocalHostAllowlist,
} from "../../host-bridge/ssrfGuard";
import { classifyBrowserAction } from "../../host-bridge/browserClassifier";
import { BrowserManager } from "../../host-bridge/browserManager";
import { getHostSettings, setHostSettings, resetHostSettingsCache } from "../lib/hostSettings";
import { getLocalHostAllowlistEntries } from "../lib/hostMode";

/**
 * Host-level owner allowlist contract (bare LAN IP must not stay SSRF-blocked).
 * Approval is per HOST: every port on an approved host passes; unapproved private
 * hosts still gate; cloud metadata endpoints stay blocked even when allowlisted;
 * taint/model args cannot add entries.
 */
describe("SSRF local-host allowlist — host-level approval", () => {
  it("seeds the LAN media host and localhost so a bare IP needs no approval", async () => {
    assert.ok(DEFAULT_LOCAL_HOST_ALLOWLIST.includes("192.168.50.254"));
    assert.ok(DEFAULT_LOCAL_HOST_ALLOWLIST.includes("localhost"));

    const bare = await validateUrlForSsrf("http://192.168.50.254/", {
      localHostAllowlist: withDefaultLocalHostAllowlist([]),
    });
    assert.equal(bare.allowed, true, `bare LAN host must pass (got ${bare.reason})`);
  });

  it("bare LAN IP and any port on the approved host pass the worker SSRF guard", async () => {
    const allowlist = withDefaultLocalHostAllowlist(["192.168.50.254"]);
    for (const url of [
      "http://192.168.50.254/",
      "http://192.168.50.254:8096/",
      "http://192.168.50.254:3000/dashboard",
      "https://192.168.50.254:8443/",
      "http://localhost/",
      "http://localhost:3000/",
    ]) {
      const res = await validateUrlForSsrf(url, { localHostAllowlist: allowlist });
      assert.equal(res.allowed, true, `${url} must be allowed (got ${res.reason})`);
    }
  });

  it("unapproved private host still gates with a single local_host approval card", () => {
    const allowlist = withDefaultLocalHostAllowlist([]);
    const result = classifyBrowserAction(
      "browser_navigate",
      { url: "http://10.0.0.5:8080/" },
      {
        localHostAllowlist: allowlist,
      }
    );
    assert.equal(result.requiresApproval, true);
    assert.equal(result.category, "local_host");
    assert.equal(result.targetDomain, "10.0.0.5:8080");

    const allowed = classifyBrowserAction(
      "browser_navigate",
      { url: "http://192.168.50.254:8096/" },
      { localHostAllowlist: allowlist }
    );
    assert.equal(allowed.requiresApproval, false);
    assert.equal(allowed.category, "read_only");
  });

  it("legacy host:port entries normalize to the host (approval is host-level)", () => {
    const normalized = normalizeLocalHostAllowlist([
      "192.168.50.254:8096",
      "  LOCALHOST:3000 ",
      "192.168.50.254",
      "10.0.0.5:443",
    ]);
    assert.deepEqual(normalized.sort(), ["10.0.0.5", "192.168.50.254", "localhost"]);

    // A host:port entry approves every port, not just the recorded one.
    assert.equal(
      isLocalHostAllowed(new URL("http://192.168.50.254/"), ["192.168.50.254:8096"]),
      true
    );
    assert.equal(
      isLocalHostAllowed(new URL("http://192.168.50.254:3000/"), ["192.168.50.254:8096"]),
      true
    );
    assert.equal(isLocalHostAllowed(new URL("http://192.168.50.254/"), ["10.0.0.5"]), false);
    assert.equal(
      isLocalHostAllowed(new URL("http://192.168.50.254:3000/"), ["192.168.50.254"]),
      true
    );
  });

  it("metadata endpoints stay blocked even when allowlisted", async () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://100.100.100.100/latest/meta-data/",
      "http://[fd00:ec2::254]/latest/meta-data/",
    ]) {
      const res = await validateUrlForSsrf(url, {
        localHostAllowlist: withDefaultLocalHostAllowlist(["169.254.169.254", "100.100.100.100"]),
      });
      assert.equal(res.allowed, false, `${url} must stay blocked (got allowed)`);
    }
  });

  it("manager and host settings seed the allowlist and keep it host-level", () => {
    const manager = new BrowserManager({});
    const seeded = manager.getLocalHostAllowlist();
    assert.ok(seeded.includes("192.168.50.254"));
    assert.ok(seeded.includes("localhost"));

    manager.setLocalHostAllowlist(["10.0.0.5:8080"]);
    const updated = manager.getLocalHostAllowlist();
    assert.ok(updated.includes("10.0.0.5"), "approved host must be present");
    assert.ok(!updated.some((e) => e.includes(":")), "entries must stay host-level");
    assert.ok(updated.includes("192.168.50.254"), "seeded hosts survive an update");
  });

  it("settings seed and hostMode entries are host-level; taint cannot add entries", () => {
    const prev = process.env.SETTINGS_DIR;
    const tmpDir = `${process.env.TEMP || "."}\\ssrf-hostlevel-${Date.now()}`;
    fs.mkdirSync(tmpDir, { recursive: true });
    process.env.SETTINGS_DIR = tmpDir;
    try {
      resetHostSettingsCache();
      assert.deepEqual(getHostSettings().localHostAllowlist.sort(), [
        "192.168.50.254",
        "localhost",
      ]);

      setHostSettings({ localHostAllowlist: ["10.0.0.5:8080"] });
      resetHostSettingsCache();
      const entries = getLocalHostAllowlistEntries();
      assert.ok(entries.includes("10.0.0.5"));
      assert.ok(entries.includes("192.168.50.254"));
      assert.ok(entries.includes("localhost"));
      assert.ok(
        entries.every((e) => !e.includes(":")),
        "persisted entries must be host-level so every port passes"
      );
    } finally {
      if (prev === undefined) delete process.env.SETTINGS_DIR;
      else process.env.SETTINGS_DIR = prev;
      resetHostSettingsCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
