import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  listPushSubscriptions,
  publishPushEvent,
  redactPushEndpoint,
  registerPushEndpoint,
  unregisterPushEndpoint,
  validatePushEndpointUrl,
} from "../lib/pushNotifications";
import {
  GET as getRegister,
  POST as postRegister,
  DELETE as deleteRegister,
} from "../app/api/push/register/route";
import { POST as postTest } from "../app/api/push/test/route";

describe("Local-First Push Notifications (UnifiedPush / ntfy)", () => {
  const originalEnv = { ...process.env };
  let tmpDir: string;
  let storePath: string;

  beforeEach(() => {
    process.env = { ...originalEnv };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "push-test-"));
    storePath = path.join(tmpDir, "push-subscriptions.json");
    process.env.PUSH_SUBSCRIPTIONS_PATH = storePath;
    delete process.env.NTFY_BASE_URL;
    delete process.env.NTFY_TOPIC;
    delete process.env.OPERATOR_API_TOKEN;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("validates allowed http/https endpoints and blocks metadata IPs", () => {
    assert.equal(validatePushEndpointUrl("http://ntfy:80/up-abc123").ok, true);
    assert.equal(validatePushEndpointUrl("http://192.168.50.254:8090/up-xyz").ok, true);
    assert.equal(validatePushEndpointUrl("https://ntfy.sh/up-secret-topic").ok, true);

    assert.equal(validatePushEndpointUrl("ftp://ntfy.sh/topic").ok, false);
    assert.equal(validatePushEndpointUrl("javascript:alert(1)").ok, false);
    assert.equal(validatePushEndpointUrl("http://169.254.169.254/latest/meta-data/").ok, false);
    assert.equal(validatePushEndpointUrl("http://169.254.170.2/v2/credentials").ok, false);
    assert.equal(
      validatePushEndpointUrl("http://metadata.google.internal/computeMetadata/v1/").ok,
      false
    );
    assert.equal(validatePushEndpointUrl("http://[fd00:ec2::254]/latest/").ok, false);
    assert.equal(validatePushEndpointUrl("not-a-url").ok, false);
  });

  it("registers, upserts, lists, and unregisters subscriptions atomically", () => {
    const first = registerPushEndpoint({
      endpoint: "http://ntfy:80/up-token-1",
      token: "tok-device-1",
      label: "Pixel 9",
    });
    assert.equal(first.token, "tok-device-1");
    assert.equal(first.label, "Pixel 9");
    assert.equal(listPushSubscriptions().length, 1);

    // Upsert same token with new endpoint
    const updated = registerPushEndpoint({
      endpoint: "http://ntfy:80/up-token-2",
      token: "tok-device-1",
      label: "Pixel 9 Pro",
    });
    assert.equal(updated.endpoint, "http://ntfy/up-token-2");
    assert.equal(listPushSubscriptions().length, 1);

    // Add second device
    registerPushEndpoint({
      endpoint: "http://192.168.50.254:8090/up-other",
      token: "tok-device-2",
    });
    assert.equal(listPushSubscriptions().length, 2);

    // Unregister by token and by endpoint
    assert.equal(unregisterPushEndpoint("tok-device-1"), true);
    assert.equal(listPushSubscriptions().length, 1);
    assert.equal(unregisterPushEndpoint("http://192.168.50.254:8090/up-other"), true);
    assert.equal(listPushSubscriptions().length, 0);
    assert.equal(unregisterPushEndpoint("nonexistent"), false);
  });

  it("redacts endpoint path tokens", () => {
    const redacted = redactPushEndpoint("http://ntfy:80/up-supersecrettoken99");
    assert.equal(redacted, "http://ntfy/up-s…99");
  });

  it("publishes JSON events to all endpoints and optional NTFY_BASE_URL/NTFY_TOPIC without throwing", async () => {
    registerPushEndpoint({
      endpoint: "http://ntfy:80/up-ok",
      token: "tok-ok",
    });
    registerPushEndpoint({
      endpoint: "http://ntfy:80/up-fail",
      token: "tok-fail",
    });
    process.env.NTFY_BASE_URL = "http://ntfy:80";
    process.env.NTFY_TOPIC = "push-broadcast";

    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const parsed = JSON.parse(String(init?.body || "{}"));
      calls.push({ url, body: parsed });
      if (url.includes("up-fail")) {
        throw new Error("ECONNREFUSED");
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const result = await publishPushEvent(
      {
        type: "approval",
        threadId: "thread-42",
        approvalId: "appr-1",
        title: "Approval: host_exec",
        body: "Run git status",
        status: "pending",
      },
      mockFetch
    );

    assert.equal(result.attempted, 3);
    assert.equal(result.delivered, 2);
    assert.equal(result.failed, 1);
    assert.equal(calls.length, 3);
    assert.equal(calls[0].body.type, "approval");
    assert.equal(calls[0].body.threadId, "thread-42");
    assert.equal(calls[0].body.approvalId, "appr-1");
    assert.ok(typeof calls[0].body.timestamp === "string");
  });

  it("handles /api/push/register GET, POST, DELETE and /api/push/test POST", async () => {
    process.env.NTFY_BASE_URL = "http://ntfy:80";

    const postRes = await postRegister(
      new Request("http://localhost:3000/api/push/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: "http://ntfy:80/up-route-secret",
          token: "tok-route-123456",
          label: "Android",
        }),
      })
    );
    assert.equal(postRes.status, 200);
    const postJson = await postRes.json();
    assert.equal(postJson.ok, true);
    assert.equal(postJson.count, 1);
    assert.ok(!postJson.subscription.endpointPreview.includes("up-route-secret"));

    const getRes = await getRegister();
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.count, 1);
    assert.equal(getJson.ntfyConfigured, true);
    assert.equal(getJson.subscriptions.length, 1);

    // Reject metadata SSRF attempt
    const badRes = await postRegister(
      new Request("http://localhost:3000/api/push/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: "http://169.254.169.254/latest/meta-data",
          token: "tok-bad",
        }),
      })
    );
    assert.equal(badRes.status, 400);

    // Delete subscription
    const delRes = await deleteRegister(
      new Request("http://localhost:3000/api/push/register", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "tok-route-123456" }),
      })
    );
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.removed, true);
    assert.equal(delJson.count, 0);

    // Test endpoint with 0 subscriptions succeeds cleanly
    const testRes = await postTest(
      new Request("http://localhost:3000/api/push/test", { method: "POST" })
    );
    assert.equal(testRes.status, 200);
    const testJson = await testRes.json();
    assert.equal(testJson.ok, true);
    assert.equal(testJson.attempted, 0);
  });
});
