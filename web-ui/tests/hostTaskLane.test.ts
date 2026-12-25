import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { POST } from "../app/api/threads/route";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import type { TaskManifest } from "../lib/subagents/types";
import { ThreadStore } from "../lib/threads/threadStore";
import { resetHostSettingsCache, setHostSettings } from "../lib/hostSettings";

describe("Host task lane — POST /api/threads launchTask", () => {
  let tmpDir: string;
  let tmpThreadsDir: string;
  let tmpSettingsDir: string;
  let origThreadsDir: string | undefined;
  let origSettingsDir: string | undefined;
  let origExecute: typeof OvernightSupervisor.prototype.executeTaskWithRecovery;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "host-task-lane-"));
    tmpThreadsDir = path.join(tmpDir, "threads");
    tmpSettingsDir = path.join(tmpDir, "settings");
    fs.mkdirSync(tmpThreadsDir, { recursive: true });
    fs.mkdirSync(tmpSettingsDir, { recursive: true });

    origThreadsDir = process.env.THREADS_DIR;
    origSettingsDir = process.env.SETTINGS_DIR;
    process.env.THREADS_DIR = tmpThreadsDir;
    process.env.SETTINGS_DIR = tmpSettingsDir;
    resetHostSettingsCache();

    origExecute = OvernightSupervisor.prototype.executeTaskWithRecovery;
    OvernightSupervisor.prototype.executeTaskWithRecovery = async function (task: TaskManifest) {
      return task;
    };
  });

  afterEach(() => {
    OvernightSupervisor.prototype.executeTaskWithRecovery = origExecute;
    resetHostSettingsCache();
    if (origThreadsDir === undefined) delete process.env.THREADS_DIR;
    else process.env.THREADS_DIR = origThreadsDir;
    if (origSettingsDir === undefined) delete process.env.SETTINGS_DIR;
    else process.env.SETTINGS_DIR = origSettingsDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defaults hostAccess to false and scope to PROJECT when hostAccess is omitted", async () => {
    setHostSettings({ hostAccessEnabled: true });

    const req = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "launchTask",
        goal: "Default sandboxed task",
      }),
    });

    const res = await POST(req);
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.thread?.hostAccess, false);
    assert.equal(data.thread?.scope, "PROJECT");
    assert.equal(data.task?.hostAccess, false);
    assert.equal(data.task?.scope, "PROJECT");

    const store = new ThreadStore(tmpThreadsDir);
    const persisted = await store.getThread(data.thread.id);
    assert.equal(persisted?.hostAccess, false);
    assert.equal(persisted?.scope, "PROJECT");
  });

  it("allows explicit hostAccess:true with HOST scope when host settings are enabled", async () => {
    setHostSettings({ hostAccessEnabled: true });

    const req = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "launchTask",
        goal: "Owner-launched host work",
        hostAccess: true,
      }),
    });

    const res = await POST(req);
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.thread?.hostAccess, true);
    assert.equal(data.thread?.scope, "HOST");
    assert.equal(data.task?.hostAccess, true);
    assert.equal(data.task?.scope, "HOST");

    const store = new ThreadStore(tmpThreadsDir);
    const persisted = await store.getThread(data.thread.id);
    assert.equal(persisted?.hostAccess, true);
    assert.equal(persisted?.scope, "HOST");
  });

  it("denies hostAccess:true when host settings are disabled", async () => {
    setHostSettings({ hostAccessEnabled: false });

    const req = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "launchTask",
        goal: "Attempt host task with settings off",
        hostAccess: true,
      }),
    });

    const res = await POST(req);
    assert.equal(res.status, 403);
    const data = await res.json();
    assert.match(String(data.error || ""), /disabled/i);
  });

  it("denies hostAccess:true for scheduled and subagent threads regardless of settings", async () => {
    setHostSettings({ hostAccessEnabled: true });

    const scheduledReq = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "launchTask",
        goal: "Scheduled task attempting host access",
        hostAccess: true,
        isScheduled: true,
      }),
    });
    const scheduledRes = await POST(scheduledReq);
    assert.equal(scheduledRes.status, 403);

    const subagentReq = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "launchTask",
        goal: "Subagent task attempting host access",
        hostAccess: true,
        isSubagent: true,
      }),
    });
    const subagentRes = await POST(subagentReq);
    assert.equal(subagentRes.status, 403);

    // Existing scheduled/subagent thread attached via threadId must also be denied
    const store = new ThreadStore(tmpThreadsDir);
    const existingSubagent = store.createThread({
      title: "Subagent thread",
      isSubagent: true,
      hostAccess: true,
    });
    assert.equal(
      existingSubagent.hostAccess,
      false,
      "ThreadStore.createThread must force hostAccess:false for subagent threads"
    );

    const attachReq = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "launchTask",
        goal: "Attach host task to existing subagent thread",
        threadId: existingSubagent.id,
        hostAccess: true,
      }),
    });
    const attachRes = await POST(attachReq);
    assert.equal(attachRes.status, 403);
  });
});
