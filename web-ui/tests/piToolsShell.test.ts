import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createPiTools,
  PI_TOOL_NAMES,
  resolvePiSessionRef,
  type PiToolContext,
} from "../../host-bridge/harness/piTools";
import { toShellStreamEvent } from "../../host-bridge/harness/eventBridge";
import {
  createHarnessEvent,
  isNormalizedHarnessEvent,
  type NormalizedHarnessEvent,
} from "../../host-bridge/harness/events";
import { resolveHarnessEngine, isPiEngineEnabled } from "../../host-bridge/harness/engineConfig";

function makeCtx(overrides: Partial<PiToolContext> = {}): {
  ctx: PiToolContext;
  events: NormalizedHarnessEvent[];
} {
  const events: NormalizedHarnessEvent[] = [];
  const ctx: PiToolContext = {
    runId: "run_test_1",
    threadId: "thread_test_1",
    emit: (ev) => events.push(ev),
    ...overrides,
  };
  return { ctx, events };
}

describe("PR-D+E Pi Tools + Shell", () => {
  it("stays strictly Pi-only with no legacy engine flag", () => {
    assert.equal(resolveHarnessEngine(), "pi");
    assert.equal(isPiEngineEnabled(), true);
    assert.equal(
      isNormalizedHarnessEvent({
        type: "run.started",
        runId: "r1",
        threadId: "t1",
        timestamp: new Date().toISOString(),
        engine: "legacy",
      }),
      false
    );
    assert.equal(
      isNormalizedHarnessEvent({
        type: "run.started",
        runId: "r1",
        threadId: "t1",
        timestamp: new Date().toISOString(),
        engine: "pi",
      }),
      true
    );
  });

  it("registers all required host, git, and browser Pi tools", () => {
    const tools = createPiTools();
    const names = tools.map((t) => t.name);
    assert.deepEqual(names, [...PI_TOOL_NAMES]);
    for (const expected of [
      "host_read",
      "host_write",
      "host_edit",
      "host_shell",
      "host_read_image",
      "git_status",
      "git_diff",
      "git_commit",
      "git_push_pr",
      "browser_navigate",
      "browser_snapshot",
      "browser_screenshot",
      "browser_act",
    ]) {
      assert.ok(names.includes(expected as (typeof PI_TOOL_NAMES)[number]), `missing ${expected}`);
    }
  });

  it("executes host_write, host_read, host_edit, host_read_image, and host_shell", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tools-test-"));
    try {
      const filePath = path.join(tmpDir, "note.txt");
      const imgPath = path.join(tmpDir, "pixel.png");
      fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71]));

      const tools = createPiTools({
        executors: {
          hostShell: async ({ command }) => ({ stdout: `ran:${command}`, exitCode: 0 }),
        },
      });
      const byName = new Map(tools.map((t) => [t.name, t]));
      const { ctx, events } = makeCtx({ worktreePath: tmpDir });

      const writeRes = await byName
        .get("host_write")!
        .execute({ path: filePath, content: "hello world" }, ctx);
      assert.equal(writeRes.ok, true);

      const editRes = await byName
        .get("host_edit")!
        .execute({ path: filePath, oldText: "world", newText: "pi" }, ctx);
      assert.equal(editRes.ok, true);

      const readRes = await byName.get("host_read")!.execute({ path: filePath }, ctx);
      assert.equal(readRes.ok, true);
      assert.equal((readRes.data as { content: string }).content, "hello pi");

      const imgRes = await byName.get("host_read_image")!.execute({ path: imgPath }, ctx);
      assert.equal(imgRes.ok, true);
      assert.equal((imgRes.data as { mime: string }).mime, "image/png");

      const shellRes = await byName.get("host_shell")!.execute({ command: "echo hi" }, ctx);
      assert.equal(shellRes.ok, true);
      assert.equal((shellRes.data as { stdout: string }).stdout, "ran:echo hi");

      assert.ok(events.filter((e) => e.type === "tool" && e.phase === "start").length === 5);
      assert.ok(events.filter((e) => e.type === "tool" && e.phase === "end").length === 5);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("executes git_status, git_diff, git_commit, and git_push_pr", async () => {
    const tools = createPiTools({
      executors: {
        gitStatus: async () => ({ clean: false, files: ["a.ts"] }),
        gitDiff: async ({ staged }) => ({ diff: staged ? "+staged" : "+unstaged" }),
        gitCommit: async ({ message }) => ({ sha: "abc123", message }),
        gitPushPr: async ({ base, title }) => ({ url: "https://example.com/pr/1", base, title }),
      },
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const { ctx } = makeCtx();

    const s = await byName.get("git_status")!.execute({}, ctx);
    assert.equal(s.ok, true);
    assert.deepEqual((s.data as { files: string[] }).files, ["a.ts"]);

    const d = await byName.get("git_diff")!.execute({ staged: true }, ctx);
    assert.equal(d.ok, true);
    assert.equal((d.data as { diff: string }).diff, "+staged");

    const c = await byName.get("git_commit")!.execute({ message: "feat: wire tools" }, ctx);
    assert.equal(c.ok, true);
    assert.equal((c.data as { sha: string }).sha, "abc123");

    const p = await byName.get("git_push_pr")!.execute({ title: "PR D+E" }, ctx);
    assert.equal(p.ok, true);
    assert.equal((p.data as { base: string }).base, "develop");
  });

  it("enforces SSRF guard on private/loopback browser_navigate targets", async () => {
    const tools = createPiTools({
      executors: {
        browserNavigate: async ({ url }) => ({ url }),
      },
    });
    const nav = tools.find((t) => t.name === "browser_navigate")!;
    const { ctx, events } = makeCtx({
      browserContext: {
        localHostAllowlist: [],
      },
    });

    const blockedLocal = await nav.execute({ url: "http://192.168.1.50:8080/admin" }, ctx);
    assert.equal(blockedLocal.ok, false);
    assert.equal(blockedLocal.pendingApproval, true);
    assert.equal(blockedLocal.approvalSeverity, "amber");
    assert.equal(blockedLocal.category, "local_host");
    assert.ok(events.some((e) => e.type === "approval" && e.status === "requested"));
  });

  it("hard-blocks credential fields and amber-pauses purchase/send/delete actions", async () => {
    const tools = createPiTools({
      executors: {
        browserAct: async (args) => ({ acted: args }),
        browserSnapshot: async () => ({ tree: "ok" }),
        browserScreenshot: async () => ({ bytes: 42 }),
      },
    });
    const act = tools.find((t) => t.name === "browser_act")!;
    const snap = tools.find((t) => t.name === "browser_snapshot")!;
    const shot = tools.find((t) => t.name === "browser_screenshot")!;

    const refs = new Map([
      [
        "@e1",
        {
          ref: "@e1",
          role: "textbox",
          name: "Password",
          inputType: "password",
          isCredential: true,
        },
      ],
      ["@e2", { ref: "@e2", role: "button", name: "Purchase Now" }],
      ["@e3", { ref: "@e3", role: "button", name: "Send Message" }],
      ["@e4", { ref: "@e4", role: "button", name: "Delete Account" }],
    ]);
    const { ctx, events } = makeCtx({
      browserContext: {
        currentUrl: "https://shop.example.com",
        currentDomain: "shop.example.com",
        refs,
      },
    });

    // Read-only browser tools auto-allow
    assert.equal((await snap.execute({}, ctx)).ok, true);
    assert.equal((await shot.execute({}, ctx)).ok, true);

    // Credentials -> hard block
    const credRes = await act.execute({ action: "type", ref: "@e1", text: "secret" }, ctx);
    assert.equal(credRes.ok, false);
    assert.equal(credRes.blocked, true);
    assert.equal(credRes.code, "CREDENTIAL_FIELD_BLOCKED");

    // Purchase / Send / Delete -> amber pause
    for (const ref of ["@e2", "@e3", "@e4"]) {
      const res = await act.execute({ action: "click", ref }, ctx);
      assert.equal(res.ok, false);
      assert.equal(res.pendingApproval, true);
      assert.equal(res.approvalSeverity, "amber");
      assert.equal(res.category, "form_submit");
    }
    assert.equal(events.filter((e) => e.type === "approval" && e.status === "requested").length, 3);
  });

  it("maps normalized harness events onto shell UI stream events and supports inMemory temp mode", () => {
    const started = createHarnessEvent({
      type: "run.started",
      runId: "r1",
      threadId: "temp-123",
      engine: "pi",
    });
    const delta = createHarnessEvent({
      type: "delta",
      runId: "r1",
      threadId: "temp-123",
      text: "Hello",
    });
    const approval = createHarnessEvent({
      type: "approval",
      runId: "r1",
      threadId: "temp-123",
      approvalId: "apr_1",
      status: "requested",
      summary: "Approve purchase",
    });
    const done = createHarnessEvent({
      type: "run.settled",
      runId: "r1",
      threadId: "temp-123",
      status: "completed",
    });

    assert.equal(toShellStreamEvent(started).type, "run_started");
    assert.equal(toShellStreamEvent(delta).type, "token");
    assert.equal(toShellStreamEvent(approval).payload.severity, "amber");
    assert.equal(toShellStreamEvent(done).type, "done");

    assert.equal(resolvePiSessionRef("temp-123", true), "in-memory://pi/temp-123");
    assert.equal(resolvePiSessionRef("thr-456", false), "pi://session/thr-456");
  });
});
