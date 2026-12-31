import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import {
  ThreadStore,
  isTemporaryThreadId,
  purgeLocalBrowserOpsLog,
  getActiveTurn,
} from "../lib/threads/threadStore";
import {
  TelemetryTracer,
  getTraceSession,
  getAllTraceSessions,
  getTraceStoreSize,
  deleteTraceSessionsForThread,
} from "../lib/telemetry";
import {
  createPendingApproval,
  getPendingApprovals,
  consumePendingApproval,
  clearThreadHostState,
  seedThreadBrowserDomains,
  getThreadBrowserDomains,
  createPendingBrowserHandoff,
  getPendingBrowserHandoffs,
} from "../lib/hostMode";
import { loadUserProfile } from "../lib/memory/profile";
import { setHostSettings } from "../lib/hostSettings";
import { runChatTurn, type RunChatTurnDeps, type RunChatTurnState } from "../lib/chat/roundLoop";
import { ThrottledStreamSnapshot } from "../lib/streamSnapshot";
import type { SseEventWriter } from "../lib/chat/turnEngine";
import type { QueuedJob } from "../lib/jobQueue";
import { createHostServer } from "../../host-bridge/server";
import { BrowserManager } from "../../host-bridge/browserManager";
import { DELETE as deleteThreadRoute } from "../app/api/threads/[id]/route";

describe("Per-thread delete & temporary mode", () => {
  let tmpDir: string;
  let threadsDir: string;
  let auditLogPath: string;
  let userProfilePath: string;
  let hostSettingsPath: string;

  const origThreadsDir = process.env.THREADS_DIR;
  const origAuditLog = process.env.HOST_BROWSER_AUDIT_LOG_PATH;
  const origProfilePath = process.env.USER_PROFILE_PATH;
  const origHostSettingsPath = process.env.HOST_SETTINGS_PATH;
  const origOtel = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "temp-mode-delete-"));
    threadsDir = path.join(tmpDir, "threads");
    auditLogPath = path.join(tmpDir, "browser-ops.jsonl");
    userProfilePath = path.join(tmpDir, "user_profile.json");
    hostSettingsPath = path.join(tmpDir, "host-settings.json");

    fs.mkdirSync(threadsDir, { recursive: true });
    process.env.THREADS_DIR = threadsDir;
    process.env.HOST_BROWSER_AUDIT_LOG_PATH = auditLogPath;
    process.env.USER_PROFILE_PATH = userProfilePath;
    process.env.HOST_SETTINGS_PATH = hostSettingsPath;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  });

  afterEach(() => {
    if (origThreadsDir === undefined) delete process.env.THREADS_DIR;
    else process.env.THREADS_DIR = origThreadsDir;
    if (origAuditLog === undefined) delete process.env.HOST_BROWSER_AUDIT_LOG_PATH;
    else process.env.HOST_BROWSER_AUDIT_LOG_PATH = origAuditLog;
    if (origProfilePath === undefined) delete process.env.USER_PROFILE_PATH;
    else process.env.USER_PROFILE_PATH = origProfilePath;
    if (origHostSettingsPath === undefined) delete process.env.HOST_SETTINGS_PATH;
    else process.env.HOST_SETTINGS_PATH = origHostSettingsPath;
    if (origOtel === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = origOtel;

    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  it("1. deleteThread removes transcript, attachments, traces, browser-ops entries, and leaves sibling intact", async () => {
    const store = new ThreadStore(threadsDir);
    const targetId = "thread-del-all-1";
    const siblingId = "thread-del-keep-2";

    store.createThread({ id: targetId, title: "Target Thread" });
    store.addMessage(targetId, {
      id: "m1",
      role: "user",
      content: "Delete me completely",
      timestamp: new Date().toISOString(),
    });
    const targetFiles = path.join(threadsDir, targetId, "files");
    fs.mkdirSync(targetFiles, { recursive: true });
    fs.writeFileSync(path.join(targetFiles, "note.txt"), "attachment body", "utf8");

    store.createThread({ id: siblingId, title: "Sibling Thread" });
    const siblingFiles = path.join(threadsDir, siblingId, "files");
    fs.mkdirSync(siblingFiles, { recursive: true });
    fs.writeFileSync(path.join(siblingFiles, "keep.txt"), "keep body", "utf8");

    // In-memory traces for target and sibling
    const targetTracer = new TelemetryTracer("sess-target-1", undefined, undefined, {
      threadId: targetId,
    });
    targetTracer.startSpan("agent.turn").end("ok");
    const siblingTracer = new TelemetryTracer("sess-sibling-2", undefined, undefined, {
      threadId: siblingId,
    });
    siblingTracer.startSpan("agent.turn").end("ok");

    // browser-ops.jsonl entries for target (by threadId and by ownerKey) and sibling
    const entries = [
      {
        ts: "2026-12-30T12:00:00Z",
        threadId: targetId,
        ownerKey: targetId,
        tool: "browser_navigate",
        decision: "auto_allowed",
        outcome: "ok",
      },
      {
        ts: "2026-12-30T12:00:01Z",
        ownerKey: targetId,
        tool: "browser_snapshot",
        decision: "auto_allowed",
        outcome: "ok",
      },
      {
        ts: "2026-12-30T12:00:02Z",
        threadId: siblingId,
        ownerKey: siblingId,
        tool: "browser_navigate",
        decision: "auto_allowed",
        outcome: "ok",
      },
    ];
    fs.writeFileSync(auditLogPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

    // Host in-memory state for target and sibling
    seedThreadBrowserDomains(targetId, ["example.com"]);
    seedThreadBrowserDomains(siblingId, ["keep.example.org"]);
    createPendingApproval(
      targetId,
      "host_run_powershell",
      { command: "echo hi" },
      "test",
      Date.now()
    );
    createPendingApproval(
      siblingId,
      "host_run_powershell",
      { command: "echo stay" },
      "test",
      Date.now()
    );
    createPendingBrowserHandoff(targetId, { ownerKey: targetId, reason: "captcha" });

    clearThreadHostState(targetId);
    const ok = await store.deleteThread(targetId);
    assert.equal(ok, true);

    // Target completely removed
    assert.equal(fs.existsSync(path.join(threadsDir, `${targetId}.json`)), false);
    assert.equal(fs.existsSync(path.join(threadsDir, targetId)), false);
    assert.equal(getTraceSession("sess-target-1"), undefined);
    assert.deepEqual(getThreadBrowserDomains(targetId), []);
    assert.equal(getPendingApprovals(targetId).length, 0);
    assert.equal(getPendingBrowserHandoffs(targetId).length, 0);

    const remainingLines = fs
      .readFileSync(auditLogPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { threadId?: string; ownerKey?: string });
    assert.equal(remainingLines.length, 1);
    assert.equal(remainingLines[0].threadId, siblingId);

    // Sibling completely intact
    assert.equal(fs.existsSync(path.join(threadsDir, `${siblingId}.json`)), true);
    assert.equal(fs.existsSync(path.join(siblingFiles, "keep.txt")), true);
    assert.ok(getTraceSession("sess-sibling-2"));
    assert.deepEqual(getThreadBrowserDomains(siblingId), ["example.org"]);
    assert.equal(getPendingApprovals(siblingId).length, 1);

    // Cleanup sibling test globals
    deleteTraceSessionsForThread(siblingId);
    clearThreadHostState(siblingId);
  });

  it("2. purgeLocalBrowserOpsLog handles missing file and preserves non-matching lines", () => {
    const missing = purgeLocalBrowserOpsLog("t-none", path.join(tmpDir, "missing.jsonl"));
    assert.deepEqual(missing, { removed: 0, remaining: 0 });

    const customLog = path.join(tmpDir, "custom-ops.jsonl");
    fs.writeFileSync(
      customLog,
      [
        JSON.stringify({ threadId: "t1", ownerKey: "t1", tool: "browser_navigate" }),
        JSON.stringify({ threadId: "t10", ownerKey: "t10", tool: "browser_navigate" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const res = purgeLocalBrowserOpsLog("t1", customLog);
    assert.deepEqual(res, { removed: 1, remaining: 1 });
    const left = fs.readFileSync(customLog, "utf8").trim();
    assert.equal(JSON.parse(left).threadId, "t10");
  });

  it("3. host-bridge DELETE /browser-ops/logs purges matching thread entries and enforces auth", async () => {
    const secret = "test-secret-temp-mode-delete-0123456789abcdef";
    const manager = new BrowserManager({ auditLogPath });
    manager.appendAuditLog({
      ts: "2026-12-30T12:00:00Z",
      threadId: "thread-bridge-a",
      ownerKey: "thread-bridge-a",
      tool: "browser_navigate",
      gated: false,
      decision: "auto_allowed",
      outcome: "ok",
    });
    manager.appendAuditLog({
      ts: "2026-12-30T12:00:01Z",
      threadId: "thread-bridge-b",
      ownerKey: "thread-bridge-b",
      tool: "browser_navigate",
      gated: false,
      decision: "auto_allowed",
      outcome: "ok",
    });

    const bridge = createHostServer({
      port: 0,
      sharedSecret: secret,
      browserAuditLogPath: auditLogPath,
    });
    try {
      await bridge.start();
      const addr = bridge.server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      // Unauthorized rejected
      const unauth = await fetch(`${baseUrl}/browser-ops/logs?threadId=thread-bridge-a`, {
        method: "DELETE",
      });
      assert.equal(unauth.status, 401);

      // Temporary policy never writes to browser-ops.jsonl even on blocked/denied request
      const tempDenied = await fetch(`${baseUrl}/execute`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Host-Runner-Secret": secret,
        },
        body: JSON.stringify({
          tool: "browser_navigate",
          args: { url: "https://example.com" },
          ownerKey: "temp-bridge-123",
          browserPolicy: {
            threadId: "temp-bridge-123",
            profileMode: "dedicated",
            enforceAllowlist: true,
            allowedDomains: [],
            temporary: true,
          },
        }),
      });
      assert.equal(tempDenied.status, 403);
      const afterTemp = fs
        .readFileSync(auditLogPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { threadId?: string });
      assert.equal(afterTemp.length, 2, "Temporary request must not append to browser-ops.jsonl");

      // Purge thread-bridge-a
      const purged = await fetch(`${baseUrl}/browser-ops/logs?threadId=thread-bridge-a`, {
        method: "DELETE",
        headers: { "X-Host-Runner-Secret": secret },
      });
      assert.equal(purged.status, 200);
      const purgeJson = (await purged.json()) as { removed: number; remaining: number };
      assert.equal(purgeJson.removed, 1);
      assert.equal(purgeJson.remaining, 1);

      const finalLines = fs
        .readFileSync(auditLogPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { threadId?: string });
      assert.equal(finalLines.length, 1);
      assert.equal(finalLines[0].threadId, "thread-bridge-b");
    } finally {
      await bridge.stop();
    }
  });

  it("4. ThreadStore refuses to persist temp-* IDs and TelemetryTracer ephemeral mode stores nothing", () => {
    assert.equal(isTemporaryThreadId("temp-123-abc"), true);
    assert.equal(isTemporaryThreadId("thread-123-abc"), false);
    assert.equal(isTemporaryThreadId(null), false);

    const store = new ThreadStore(threadsDir);
    assert.throws(() => store.createThread({ id: "temp-blocked-1", title: "Should fail" }));
    store.saveThread({
      id: "temp-blocked-2",
      title: "Nope",
      status: "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      model: "test-model",
      reasoningEffort: "medium",
      messages: [],
    });
    assert.equal(
      store.addMessage("temp-blocked-2", {
        id: "m-temp",
        role: "user",
        content: "hi",
        timestamp: new Date().toISOString(),
      }),
      null
    );
    assert.deepEqual(store.saveBrowserAllowedDomains("temp-blocked-2", ["example.com"]), []);
    assert.deepEqual(fs.readdirSync(threadsDir), []);

    const beforeCount = getTraceStoreSize();
    const ephTracer = new TelemetryTracer("sess-ephemeral-1", undefined, undefined, {
      ephemeral: true,
    });
    assert.equal(ephTracer.isEphemeral(), true);
    ephTracer.startSpan("agent.turn").end("ok");
    assert.equal(getTraceSession("sess-ephemeral-1"), undefined);
    assert.equal(getTraceStoreSize(), beforeCount);
    assert.equal(
      getAllTraceSessions().some((s) => s.sessionId === "sess-ephemeral-1"),
      false
    );
  });

  it("5. DELETE /api/threads/[id] cleans temporary in-memory state gracefully", async () => {
    const tempId = "temp-route-del-1";
    createPendingApproval(
      tempId,
      "host_run_powershell",
      { command: "echo hi" },
      "test",
      Date.now()
    );
    seedThreadBrowserDomains(tempId, ["example.org"]);

    const res = await deleteThreadRoute(
      new Request(`http://localhost/api/threads/${tempId}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: tempId }) }
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { success: boolean; temporary?: boolean };
    assert.equal(body.success, true);
    assert.equal(body.temporary, true);
    assert.equal(getPendingApprovals(tempId).length, 0);
    assert.deepEqual(getThreadBrowserDomains(tempId), []);
  });

  it("6. runChatTurn with isTemporary=true leaves zero thread files, traces, ops logs, or memory writes; approvals still work; normal thread unaffected", async () => {
    // Force dedicated browser profile globally to prove temp mode overrides it to ephemeral
    setHostSettings({
      hostAccessEnabled: true,
      browserProfileMode: "dedicated",
      browserEnabled: true,
    });

    const store = new ThreadStore(threadsDir);
    const tempId = "temp-turn-verify-1";
    const tempEvents: Array<Record<string, unknown>> = [];
    const beforeTraces = getTraceStoreSize();

    const makeSse = (events: Array<Record<string, unknown>>): SseEventWriter => ({
      sendEvent: async (data) => {
        events.push(data);
      },
      cleanupClientSignal: () => {},
      startReadableDrain: () => {},
      stopHeartbeat: () => {},
      isClientDisconnected: () => false,
      closeWriterWithTimeout: async () => {},
      closeWriterPreStart: () => {},
    });

    const tempTracer = new TelemetryTracer("sess-temp-turn-1", undefined, undefined, {
      ephemeral: true,
    });
    const tempState: RunChatTurnState = {
      activeModel: "test-model",
      accumulatedStreamedTokens: "",
      assistantPersisted: false,
      lastFinishReason: undefined,
      turnOutputTokens: undefined,
      turnCreatedFiles: [],
      turnPreImages: new Map(),
      turnHostDiffs: [],
      traces: [],
      turnMicroElisions: [],
      turnReadDedups: [],
      accumulatedThoughts: [],
      inFlightThinking: "",
    };

    const tempDeps: RunChatTurnDeps = {
      reqSignal: new AbortController().signal,
      messages: [{ role: "user", content: "My name is Alex and I always prefer TypeScript." }],
      userPrompt: "My name is Alex and I always prefer TypeScript.",
      priorUserPrompt: "",
      assistantMessageId: "asst-temp-1",
      clientSessionId: "sess-temp-turn-1",
      systemPrompt: "You are a helpful assistant.",
      effortDirective: "",
      imagePayloads: [],
      docContexts: [],
      mode: "auto",
      requestedModel: "test-model",
      initialEffectiveReasoningEffort: "low",
      invalidRequestedModel: null,
      triageComplexityResult: null,
      getLlmBaseUrl: () => "http://127.0.0.1:11434",
      resolveJobRepoRoot: () => tmpDir,
      streamLlmChat: async function* () {
        yield {
          message: { role: "assistant", content: "Temporary reply." },
          finish_reason: "stop",
          promptTokens: 20,
          outputTokens: 4,
        };
      },
      resolveContextBudget: async () => ({
        contextWindowTokens: 32000,
        budgetTokens: 27200,
        compactionTriggerTokens: 27200,
        hybridEscalationTokens: 20000,
        outputReserveTokens: 4096,
        source: "fallback",
      }),
      advertisedTools: new Set(),
      activeThreadId: tempId,
      isTemporary: true,
      threadsDir,
      threadStore: store,
      initialThreadData: null,
      initialThreadHostAccess: false,
      streamSnapshot: new ThrottledStreamSnapshot(store, null, "asst-temp-1"),
      sseWriter: makeSse(tempEvents),
      turnAbortController: new AbortController(),
      persistAssistantOnAbort: () => {},
      onRunTurnStarted: () => {},
      onRunTurnFinally: () => {},
      isExplicitStopped: () => false,
      turnState: tempState,
      activeSessions: [],
      toolClientMap: new Map(),
      tracer: tempTracer,
      rootSpan: tempTracer.startSpan("agent.turn"),
    };

    const dummyJob: QueuedJob = {
      id: "job-temp-1",
      threadId: tempId,
      prompt: "test",
      position: 0,
      status: "running",
    };
    await runChatTurn(tempDeps, dummyJob, null);

    // Zero thread store persistence, zero traces, zero active turn marker, zero memory writes, zero audit log
    assert.deepEqual(fs.readdirSync(threadsDir), [], "Temp turn must create no thread files");
    assert.equal(getActiveTurn(tempId), null, "Temp turn must leave no active turn presence");
    assert.equal(getTraceStoreSize(), beforeTraces, "Temp turn must add no trace sessions");
    assert.equal(getTraceSession("sess-temp-turn-1"), undefined);
    assert.equal(fs.existsSync(auditLogPath), false, "Temp turn must not write browser-ops.jsonl");
    assert.equal(
      fs.existsSync(userProfilePath),
      false,
      "Temp turn must not write user_profile.json memory"
    );

    const tempDone = tempEvents.find((e) => e.type === "done");
    assert.ok(tempDone, "Temp turn should emit done event");
    assert.equal(tempDone.temporary, true);
    assert.equal(tempDone.trace_session, undefined);

    // Approvals still function purely in memory for temp threads
    const approval = createPendingApproval(
      tempId,
      "browser_act",
      { action: "click", ref: "@e1" },
      "Confirm click in temp chat",
      Date.now(),
      {
        browserPolicy: {
          threadId: tempId,
          profileMode: "ephemeral",
          skipAuditLog: true,
          temporary: true,
        },
      }
    );
    assert.equal(getPendingApprovals(tempId).length, 1);
    const consumed = consumePendingApproval(approval.id, "approved");
    assert.equal(consumed.status, "approved");
    assert.equal(getPendingApprovals(tempId).length, 0);

    // Normal thread remains unaffected
    const normalId = "thread-normal-unaffected-1";
    store.createThread({ id: normalId, title: "Normal Thread" });
    store.addMessage(normalId, {
      id: "u-norm-1",
      role: "user",
      content: "I always prefer TypeScript for backend services.",
      timestamp: new Date().toISOString(),
    });
    const normalEvents: Array<Record<string, unknown>> = [];
    const normalTracer = new TelemetryTracer("sess-normal-1", undefined, undefined, {
      threadId: normalId,
    });
    const normalState: RunChatTurnState = {
      activeModel: "test-model",
      accumulatedStreamedTokens: "",
      assistantPersisted: false,
      lastFinishReason: undefined,
      turnOutputTokens: undefined,
      turnCreatedFiles: [],
      turnPreImages: new Map(),
      turnHostDiffs: [],
      traces: [],
      turnMicroElisions: [],
      turnReadDedups: [],
      accumulatedThoughts: [],
      inFlightThinking: "",
    };
    const normalDeps: RunChatTurnDeps = {
      ...tempDeps,
      activeThreadId: normalId,
      isTemporary: false,
      assistantMessageId: "asst-norm-1",
      clientSessionId: "sess-normal-1",
      initialThreadData: await store.getThread(normalId),
      streamSnapshot: new ThrottledStreamSnapshot(store, normalId, "asst-norm-1"),
      sseWriter: makeSse(normalEvents),
      turnAbortController: new AbortController(),
      turnState: normalState,
      tracer: normalTracer,
      rootSpan: normalTracer.startSpan("agent.turn"),
      messages: [{ role: "user", content: "I always prefer TypeScript for backend services." }],
      userPrompt: "I always prefer TypeScript for backend services.",
    };
    await runChatTurn(normalDeps, { ...dummyJob, id: "job-norm-1", threadId: normalId }, null);

    assert.equal(fs.existsSync(path.join(threadsDir, `${normalId}.json`)), true);
    const savedNormal = await store.getThread(normalId);
    assert.ok(savedNormal && savedNormal.messages.length >= 2);
    assert.ok(getTraceSession("sess-normal-1"));
    const normalDone = normalEvents.find((e) => e.type === "done");
    assert.ok(normalDone?.trace_session);
    // Load profile just to confirm helper handles present/absent cleanly
    const profile = loadUserProfile(userProfilePath);
    assert.ok(profile && typeof profile.entries === "object");

    deleteTraceSessionsForThread(normalId);
    clearThreadHostState(tempId);
    clearThreadHostState(normalId);
  });

  it("7. UI contracts enforce swipe delete, mobile inside-thread delete, irreversible copy, temp mode badge/toggle, and OLED true black", () => {
    const readComp = (rel: string) => fs.readFileSync(path.resolve(__dirname, rel), "utf8");
    const sidebar = readComp("../components/ThreadsSidebar.tsx");
    const drawer = readComp("../components/NavigationDrawer.tsx");
    const chat = readComp("../components/ChatStream.tsx");

    for (const [name, src] of [
      ["ThreadsSidebar", sidebar],
      ["NavigationDrawer", drawer],
    ] as const) {
      assert.ok(src.includes("swipe-delete-btn-"), `${name} must render swipe-delete-btn`);
      assert.ok(src.includes("new-temp-thread-btn"), `${name} must render new-temp-thread-btn`);
      assert.ok(
        src.includes("transcript, traces, attachments, and") &&
          src.includes("browser-ops entries."),
        `${name} confirm copy must list removed artifacts`
      );
      assert.ok(!src.includes("dark:bg-zinc-950"), `${name} must preserve OLED true black`);
    }

    assert.ok(
      !chat.includes("hidden @md/chat:block relative"),
      "ChatStream header overflow menu must stay visible on phone portrait"
    );
    assert.ok(chat.includes('data-testid="temp-mode-badge"'));
    assert.ok(chat.includes('data-testid="temp-mode-toggle"'));
    assert.ok(chat.includes('data-testid="menu-temp-mode-toggle"'));
    assert.ok(chat.includes("Ephemeral (forced)"));
    assert.ok(chat.includes("...(isTemporary ? { temporary: true } : {})"));
    assert.ok(!chat.includes("dark:bg-zinc-950"), "ChatStream must preserve OLED true black");
  });
});
