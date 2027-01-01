import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach } from "node:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST as chatPOST } from "../app/api/chat/route";
import { POST as threadsPOST } from "../app/api/threads/route";
import { ThreadStore } from "../lib/threads/threadStore";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import type { TaskManifest } from "../lib/subagents/types";
import {
  collectGitStatusEvidence,
  evaluateEvidenceCompletion,
  hasFinalCompletionClaim,
  isScreenshotPath,
  MAX_AUTO_EVIDENCE_ENTRIES,
  parseGitStatusPaths,
  resolveAutoEvidence,
} from "../lib/evidenceCompletion";

interface SseEvent {
  type?: string;
  [key: string]: unknown;
}

async function readSseEvents(response: Response): Promise<SseEvent[]> {
  const text = await response.text();
  const events: SseEvent[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      events.push(JSON.parse(raw) as SseEvent);
    } catch {}
  }
  return events;
}

function startMockLlmServer(replyText: string): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(
        `${JSON.stringify({
          message: { role: "assistant", content: replyText },
          done: false,
        })}\n`
      );
      res.write(
        `${JSON.stringify({
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 42,
          eval_count: 12,
        })}\n`
      );
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("Evidence completion gate — unit checks", () => {
  it("defaults to backward-compatible off when evidenceRequired is omitted or false", () => {
    const resDefault = evaluateEvidenceCompletion({ changedFiles: [] });
    assert.equal(resDefault.required, false);
    assert.equal(resDefault.satisfied, true);
    assert.equal(resDefault.status, "completed");

    const resFalse = evaluateEvidenceCompletion({ evidenceRequired: false, changedFiles: [] });
    assert.equal(resFalse.required, false);
    assert.equal(resFalse.satisfied, true);
    assert.equal(resFalse.status, "completed");
  });

  it("returns needs-evidence when evidenceRequired is true and no evidence is provided", () => {
    const res = evaluateEvidenceCompletion({
      evidenceRequired: true,
      claimText: "FINAL: fix applied.",
      changedFiles: [],
      screenshots: [],
    });
    assert.equal(res.required, true);
    assert.equal(res.satisfied, false);
    assert.equal(res.status, "needs-evidence");
    assert.equal(res.evidenceCount, 0);
  });

  it("returns completed when evidenceRequired is true and file-change, screenshot, or artifact evidence is provided", () => {
    const withFiles = evaluateEvidenceCompletion({
      evidenceRequired: true,
      changedFiles: ["src/app.ts"],
    });
    assert.equal(withFiles.satisfied, true);
    assert.equal(withFiles.status, "completed");

    const withScreenshots = evaluateEvidenceCompletion({
      evidenceRequired: true,
      evidenceArtifacts: { screenshots: ["before-after.png"] },
    });
    assert.equal(withScreenshots.satisfied, true);
    assert.equal(withScreenshots.status, "completed");

    const withArtifacts = evaluateEvidenceCompletion({
      evidenceRequired: true,
      evidenceArtifacts: { artifacts: ["report.json"] },
    });
    assert.equal(withArtifacts.satisfied, true);
    assert.equal(withArtifacts.status, "completed");
  });

  it("detects FINAL and completion claim wording", () => {
    assert.equal(hasFinalCompletionClaim("FINAL: everything is fixed."), true);
    assert.equal(hasFinalCompletionClaim("Still investigating logs."), false);
  });

  it("false-done guard: code task with only screenshots or artifacts fails with falseDoneGuard", () => {
    const screenshotOnly = evaluateEvidenceCompletion({
      evidenceRequired: true,
      taskKind: "code",
      evidenceArtifacts: { screenshots: ["proof.png"] },
    });
    assert.equal(screenshotOnly.satisfied, false);
    assert.equal(screenshotOnly.status, "needs-evidence");
    assert.equal(screenshotOnly.falseDoneGuard, true);
    assert.equal(screenshotOnly.evidenceCount, 1);

    const artifactOnly = evaluateEvidenceCompletion({
      evidenceRequired: true,
      taskKind: "code",
      evidenceArtifacts: { artifacts: ["report.json"] },
    });
    assert.equal(artifactOnly.satisfied, false);
    assert.equal(artifactOnly.falseDoneGuard, true);
  });

  it("false-done guard: code task passes when changed files exist (direct or git-status)", () => {
    const directFile = evaluateEvidenceCompletion({
      evidenceRequired: true,
      taskKind: "code",
      changedFiles: ["src/app.ts"],
    });
    assert.equal(directFile.satisfied, true);
    assert.equal(directFile.status, "completed");
    assert.notEqual(directFile.falseDoneGuard, true);

    const gitStatusFile = evaluateEvidenceCompletion({
      evidenceRequired: true,
      taskKind: "code",
      gitStatusOutput: " M web-ui/lib/evidenceCompletion.ts\n",
      autoEvidenceFromGitStatus: true,
    });
    assert.equal(gitStatusFile.satisfied, true);
    assert.equal(gitStatusFile.status, "completed");
    assert.notEqual(gitStatusFile.falseDoneGuard, true);
  });

  it("false-done guard does not fire for visual/other task kinds or when gate is off", () => {
    const visualTask = evaluateEvidenceCompletion({
      evidenceRequired: true,
      taskKind: "visual",
      evidenceArtifacts: { screenshots: ["proof.png"] },
    });
    assert.equal(visualTask.satisfied, true);
    assert.equal(visualTask.status, "completed");

    const gateOff = evaluateEvidenceCompletion({
      taskKind: "code",
      evidenceArtifacts: { screenshots: ["proof.png"] },
    });
    assert.equal(gateOff.required, false);
    assert.equal(gateOff.satisfied, true);
  });
});

describe("Evidence completion gate — git status auto-registration", () => {
  it("parseGitStatusPaths normalizes staged, unstaged, quoted, renamed, and untracked entries", () => {
    const out = [
      "M  src/app.ts",
      " M web-ui/lib/evidenceCompletion.ts",
      'AM "spaces and \\"quote\\".png"',
      "R  old/path.ts -> new/path.ts",
      "?? screenshots/before-after.PNG",
      "",
      "  ",
    ].join("\r\n");
    assert.deepEqual(parseGitStatusPaths(out), [
      "src/app.ts",
      "web-ui/lib/evidenceCompletion.ts",
      'spaces and "quote".png',
      "new/path.ts",
      "screenshots/before-after.PNG",
    ]);
    assert.deepEqual(parseGitStatusPaths(""), []);
  });

  it("isScreenshotPath matches image extensions and rejects source files", () => {
    assert.equal(isScreenshotPath("shots/proof.png"), true);
    assert.equal(isScreenshotPath("C:\\tmp\\proof.jpeg"), true);
    assert.equal(isScreenshotPath("docs/diagram.svg"), true);
    assert.equal(isScreenshotPath("lib/app.ts"), false);
    assert.equal(isScreenshotPath("report.json"), false);
  });

  it("collectGitStatusEvidence registers changed files and screenshots from status output", () => {
    const out = "?? lib/a.ts\n M lib/b.ts\n?? shots/proof.png\n";
    const evidence = collectGitStatusEvidence(out);
    assert.deepEqual(evidence.changedFiles, ["lib/a.ts", "lib/b.ts", "shots/proof.png"]);
    assert.deepEqual(evidence.screenshots, ["shots/proof.png"]);
    assert.equal(evidence.truncated, false);
  });

  it("collectGitStatusEvidence caps entries and reports truncation", () => {
    const lines = Array.from(
      { length: MAX_AUTO_EVIDENCE_ENTRIES + 25 },
      (_, i) => `?? generated/file-${i}.txt`
    );
    const evidence = collectGitStatusEvidence(lines.join("\n"), "", 50);
    assert.equal(evidence.changedFiles.length, 50);
    assert.equal(evidence.truncated, true);
  });

  it("collectGitStatusEvidence returns empty evidence for a clean or non-git repo", () => {
    const evidence = collectGitStatusEvidence(
      "",
      path.join(os.tmpdir(), "definitely-not-a-git-root")
    );
    assert.deepEqual(evidence.changedFiles, []);
    assert.deepEqual(evidence.screenshots, []);
    assert.equal(evidence.truncated, false);
  });

  it("evaluateEvidenceCompletion auto-registers git status files as completed evidence", () => {
    const res = evaluateEvidenceCompletion({
      evidenceRequired: true,
      claimText: "FINAL: done.",
      gitStatusOutput: " M lib/evidenceCompletion.ts\n?? shots/after.png\n",
    });
    assert.equal(res.satisfied, true);
    assert.equal(res.status, "completed");
    assert.equal(res.autoRegistered?.changedFiles, 2);
    assert.equal(res.autoRegistered?.screenshots, 1);
    assert.ok(res.evidenceItems.includes("lib/evidenceCompletion.ts"));
    assert.ok(res.evidenceItems.includes("shots/after.png"));
    assert.equal(res.evidenceCount, 2);
  });

  it("auto-registration dedupes against caller-supplied evidence", () => {
    const merged = resolveAutoEvidence({
      changedFiles: ["lib/a.ts", "lib/a.ts"],
      screenshots: ["shots/after.png"],
      gitStatusOutput: "?? lib/a.ts\n?? shots/after.png\n?? lib/b.ts\n",
    });
    assert.deepEqual(merged.changedFiles, ["lib/a.ts", "shots/after.png", "lib/b.ts"]);
    assert.deepEqual(merged.screenshots, ["shots/after.png"]);
    assert.deepEqual(merged.autoRegistered, { changedFiles: 1, screenshots: 0 });
  });

  it("autoEvidenceFromGitStatus:false opts out of git status collection", () => {
    const res = evaluateEvidenceCompletion({
      evidenceRequired: true,
      gitStatusOutput: "?? lib/a.ts\n",
      autoEvidenceFromGitStatus: false,
    });
    assert.equal(res.satisfied, false);
    assert.equal(res.status, "needs-evidence");
    assert.deepEqual(res.autoRegistered, { changedFiles: 0, screenshots: 0 });
  });

  it("git auto-registration leaves the opt-in gate off when evidenceRequired is unset", () => {
    const res = evaluateEvidenceCompletion({ gitStatusOutput: "?? lib/a.ts\n" });
    assert.equal(res.required, false);
    assert.equal(res.satisfied, true);
    assert.equal(res.status, "completed");
    assert.equal(res.evidenceCount, 1);
  });
});

describe("Evidence completion gate — chat & task behavioral tests", () => {
  let tmpThreadsDir: string;
  let origThreadsDir: string | undefined;
  let origLlmBaseUrl: string | undefined;
  let origLlmEngine: string | undefined;
  let origMcpUrl: string | undefined;
  let origBrowserMcpUrl: string | undefined;
  let origExecute: typeof OvernightSupervisor.prototype.executeTaskWithRecovery;
  let server: http.Server | null = null;

  beforeEach(() => {
    tmpThreadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-completion-"));
    origThreadsDir = process.env.THREADS_DIR;
    origLlmBaseUrl = process.env.LLM_BASE_URL;
    origLlmEngine = process.env.LLM_ENGINE;
    origMcpUrl = process.env.MCP_SERVER_URL;
    origBrowserMcpUrl = process.env.BROWSER_MCP_URL;
    process.env.THREADS_DIR = tmpThreadsDir;
    process.env.LLM_ENGINE = "ollama";
    process.env.MCP_SERVER_URL = "http://127.0.0.1:59997/mcp/sse";
    process.env.BROWSER_MCP_URL = "http://127.0.0.1:59996/browser/sse";
    origExecute = OvernightSupervisor.prototype.executeTaskWithRecovery;
  });

  afterEach(async () => {
    OvernightSupervisor.prototype.executeTaskWithRecovery = origExecute;
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    if (origThreadsDir === undefined) delete process.env.THREADS_DIR;
    else process.env.THREADS_DIR = origThreadsDir;
    if (origLlmBaseUrl === undefined) delete process.env.LLM_BASE_URL;
    else process.env.LLM_BASE_URL = origLlmBaseUrl;
    if (origLlmEngine === undefined) delete process.env.LLM_ENGINE;
    else process.env.LLM_ENGINE = origLlmEngine;
    if (origMcpUrl === undefined) delete process.env.MCP_SERVER_URL;
    else process.env.MCP_SERVER_URL = origMcpUrl;
    if (origBrowserMcpUrl === undefined) delete process.env.BROWSER_MCP_URL;
    else process.env.BROWSER_MCP_URL = origBrowserMcpUrl;
    fs.rmSync(tmpThreadsDir, { recursive: true, force: true });
  });

  it("chat turn with evidenceRequired:true and FINAL claim without evidence becomes needs-evidence", async () => {
    const mock = await startMockLlmServer("FINAL: all fixes are complete.");
    server = mock.server;
    process.env.LLM_BASE_URL = mock.baseUrl;

    const req = new NextRequest("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: "thread-needs-evidence",
        evidenceRequired: true,
        messages: [{ role: "user", content: "Apply the fix and prove it" }],
      }),
    });

    const res = await chatPOST(req);
    const events = await readSseEvents(res);
    const done = events.find((e) => e.type === "done");

    assert.ok(done, "Must emit done event");
    assert.equal(done.status, "needs-evidence");
    assert.equal(done.completionStamp, "needs-evidence");
    assert.match(String(done.content || ""), /Needs evidence/i);

    const store = new ThreadStore(tmpThreadsDir);
    const persisted = await store.getThread("thread-needs-evidence");
    assert.equal(persisted?.status, "needs-evidence");
    const lastAssistant = persisted?.messages.filter((m) => m.role === "assistant").pop();
    assert.equal(lastAssistant?.status, "needs-evidence");
  });

  it("chat turn with evidenceRequired:true and evidenceArtifacts passes as completed", async () => {
    const mock = await startMockLlmServer("FINAL: applied fix and captured screenshot.");
    server = mock.server;
    process.env.LLM_BASE_URL = mock.baseUrl;

    const req = new NextRequest("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: "thread-with-evidence",
        evidenceRequired: true,
        evidenceArtifacts: {
          files: ["src/scene.ts"],
          screenshots: ["verified-scene.png"],
        },
        messages: [{ role: "user", content: "Apply the fix and attach proof" }],
      }),
    });

    const res = await chatPOST(req);
    const events = await readSseEvents(res);
    const done = events.find((e) => e.type === "done");

    assert.ok(done, "Must emit done event");
    assert.notEqual(done.status, "needs-evidence");

    const store = new ThreadStore(tmpThreadsDir);
    const persisted = await store.getThread("thread-with-evidence");
    const lastAssistant = persisted?.messages.filter((m) => m.role === "assistant").pop();
    assert.equal(lastAssistant?.status, "completed");
  });

  it("chat turn without evidenceRequired remains backward-compatible and completes without artifacts", async () => {
    const mock = await startMockLlmServer("FINAL: all done.");
    server = mock.server;
    process.env.LLM_BASE_URL = mock.baseUrl;

    const req = new NextRequest("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        threadId: "thread-default-compat",
        messages: [{ role: "user", content: "Confirm completion" }],
      }),
    });

    const res = await chatPOST(req);
    const events = await readSseEvents(res);
    const done = events.find((e) => e.type === "done");

    assert.ok(done, "Must emit done event");
    assert.notEqual(done.status, "needs-evidence");

    const store = new ThreadStore(tmpThreadsDir);
    const persisted = await store.getThread("thread-default-compat");
    const lastAssistant = persisted?.messages.filter((m) => m.role === "assistant").pop();
    assert.equal(lastAssistant?.status, "completed");
  });

  it("launchTask persists evidenceRequired:true and transitions thread to needs-evidence when task ends needs-evidence", async () => {
    OvernightSupervisor.prototype.executeTaskWithRecovery = async function (task: TaskManifest) {
      task.status = "needs-evidence";
      task.completionStamp = "needs-evidence";
      task.parkedReason = "Evidence required for completion: no artifacts recorded.";
      return task;
    };

    const req = new Request("http://localhost:3000/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "launchTask",
        goal: "Task requiring evidence",
        evidenceRequired: true,
      }),
    });

    const res = await threadsPOST(req);
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.task?.evidenceRequired, true);
    assert.equal(data.thread?.evidenceRequired, true);

    // Wait briefly for fire-and-forget supervisor promise to settle onto threadStore
    const store = new ThreadStore(tmpThreadsDir);
    let persisted = await store.getThread(data.thread.id);
    for (let i = 0; i < 20 && persisted?.status !== "needs-evidence"; i++) {
      await new Promise((r) => setTimeout(r, 25));
      persisted = await store.getThread(data.thread.id);
    }

    assert.equal(persisted?.status, "needs-evidence");
    const lastAssistant = persisted?.messages.filter((m) => m.role === "assistant").pop();
    assert.equal(lastAssistant?.status, "needs-evidence");
  });
});
