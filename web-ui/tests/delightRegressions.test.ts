/**
 * Delight Program Rung 1 — Named 2026-12-30 Owner Screenshot Regressions & Backend Invariants
 *
 * Covers every merged 2026-12-30 owner screenshot bug against real production modules:
 *   - REGRESSION_2026_12_30_0232_CT_BROWSER_PERMISSION_CALM (PR #340)
 *   - REGRESSION_2026_12_30_1020_CT_TAINT_READONLY_INSPECTION (PR #342)
 *   - REGRESSION_2026_12_30_1025_CT_HARD_ROUND_CAP_40 (PR #343)
 *   - REGRESSION_2026_12_30_1025_CT_SYNTHESIS_EMPTY_DEAD_END (PR #343)
 *   - REGRESSION_2026_12_30_1108_CT_REPETITION_LOOP_ROUNDS_1 (PR #343)
 *
 * Also verifies:
 *   - Real ThreadStore.deleteThread removes JSON, attachments subtree, steer, and sidecar files.
 *   - Latency budget evaluator enforces pass/warn/fail thresholds deterministically.
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  checkBrowserProfilePathDenylist,
  classifyHostActionForTaint,
  classifyPowerShellForTaint,
} from "../../host-bridge/classifier";
import {
  classifyBrowserAction,
  extractDomainsFromPrompt,
  isDomainAllowed,
} from "../../host-bridge/browserClassifier";
import {
  createChatLoopGuard,
  DEFAULT_CHAT_HARD_ROUND_CAP,
  DEFAULT_CHAT_REPEAT_NUDGE_THRESHOLD,
  DEFAULT_CHAT_REPEAT_THRESHOLD,
} from "../lib/chat/loopGuard";
import { buildSynthesisFallbackText, evaluateTurnCompletion } from "../lib/chatStatus";
import { ThreadStore } from "../lib/threads/threadStore";
import { DELIGHT_LATENCY_BUDGETS, evaluateLatencyBudget } from "./e2e/helpers/latencyBudgets";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Delight Rung 1 — 2026-12-30 Owner Screenshot Regressions", () => {
  it("REGRESSION_2026_12_30_0232_CT_BROWSER_PERMISSION_CALM: weather reads auto-allow, purchase gates once", () => {
    const domains = extractDomainsFromPrompt("Check the weather on weather.com for Mobile, AL");
    assert.ok(domains.includes("weather.com"));
    assert.equal(isDomainAllowed("https://weather.com/weather/today", domains), true);

    const weatherRead = classifyBrowserAction("browser_navigate", {
      url: "https://weather.com/weather/today/l/Mobile+AL",
    });
    assert.equal(weatherRead.requiresApproval, false);

    const purchaseSubmit = classifyBrowserAction(
      "browser_act",
      { action: "click", ref: "@e14" },
      {
        currentUrl: "https://amazon.com/checkout",
        refs: new Map([
          [
            "@e14",
            {
              ref: "@e14",
              tag: "button",
              role: "button",
              name: "Place your order",
              type: "submit",
            },
          ],
        ]),
        allowedDomains: ["amazon.com"],
      }
    );
    assert.equal(purchaseSubmit.requiresApproval, true);
    assert.equal(purchaseSubmit.category, "form_submit");

    // Safety invariant: profile-path denylist remains active
    const denied = checkBrowserProfilePathDenylist("host_read_file", {
      path: "C:\\Users\\example\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies",
    });
    assert.equal(denied.denied, true);
  });

  it("REGRESSION_2026_12_30_1020_CT_TAINT_READONLY_INSPECTION: read-only PowerShell after web read never gates; mutations/egress/obfuscation do", () => {
    const readOnlyInspection =
      "$f = Get-Item 'C:\\Program Files\\Plex\\Plex Media Server\\Plex Media Server.exe'; " +
      "$b = [System.IO.File]::ReadAllBytes($f.FullName); " +
      "$s = [System.Text.Encoding]::ASCII.GetString($b); " +
      "Write-Output ('LEN=' + $f.Length + ' COUNT=' + ([regex]::Matches($s, 'hevc')).Count)";

    const ro = classifyPowerShellForTaint(readOnlyInspection);
    assert.equal(ro.isMutating, false);
    assert.equal(ro.isEgress, false);
    assert.equal(ro.actionClass, "read_only");

    assert.equal(
      classifyHostActionForTaint("host_read_file", { path: "C:\\tmp\\sample.txt" }).isMutating,
      false
    );
    assert.equal(
      classifyHostActionForTaint("host_list_dir", { path: "C:\\tmp" }).isMutating,
      false
    );
    assert.equal(
      classifyHostActionForTaint("host_read_image", { path: "C:\\tmp\\shot.png" }).isMutating,
      false
    );

    const mutating = classifyPowerShellForTaint("Start-Process notepad.exe");
    assert.equal(mutating.isMutating, true);
    assert.equal(mutating.actionClass, "process_mutation");

    const egress = classifyPowerShellForTaint(
      "Invoke-WebRequest -Uri https://example.com/upload -Method POST -Body $data"
    );
    assert.equal(egress.isMutating, true);
    assert.equal(egress.isEgress, true);
    assert.equal(egress.actionClass, "network_egress");
    assert.equal(egress.rememberableForTurn, false);

    const obfuscated = classifyPowerShellForTaint("powershell -EncodedCommand SQBFAFgA");
    assert.equal(obfuscated.isMutating, true);
    assert.equal(obfuscated.actionClass, "obfuscated_or_dynamic");
    assert.equal(obfuscated.rememberableForTurn, false);
  });

  it("REGRESSION_2026_12_30_1025_CT_HARD_ROUND_CAP_40: interactive chat turns run past 40 rounds without blocking", () => {
    assert.equal(DEFAULT_CHAT_HARD_ROUND_CAP, null);
    const guard = createChatLoopGuard({ env: {} });
    assert.equal(guard.hardRoundCap, null);

    for (const round of [40, 41, 45, 60, 120]) {
      const decision = guard.checkHardRoundCap(round);
      assert.equal(decision.blocked, false);
      assert.equal(decision.action, "none");
    }
  });

  it("REGRESSION_2026_12_30_1025_CT_SYNTHESIS_EMPTY_DEAD_END: double-empty synthesis yields usable fallback instead of [Turn incomplete]", () => {
    const narrationFallback = evaluateTurnCompletion({
      content: "",
      round: 3,
      maxToolRounds: 1000,
      tracesCount: 2,
      lastSubstantiveText: "Plex encoder logs indicate the GPU device is healthy and idle.",
      traces: [{ tool: "host_run_powershell", args: { command: "Get-Content plex.log" } }],
    });
    assert.equal(narrationFallback.turnStatus, "completed");
    assert.equal(narrationFallback.isIncomplete, undefined);
    assert.ok(!narrationFallback.cleanedContent.includes("[Turn incomplete"));
    assert.ok(narrationFallback.cleanedContent.includes("Plex encoder logs"));

    const toolSummaryFallback = buildSynthesisFallbackText({
      lastSubstantiveText: "",
      traces: [{ tool: "host_list_dir", args: { path: "C:\\tmp" } }],
    });
    assert.ok(toolSummaryFallback.length > 0);
    assert.ok(!toolSummaryFallback.includes("[Turn incomplete"));
  });

  it("REGRESSION_2026_12_30_1108_CT_REPETITION_LOOP_ROUNDS_1: 1-round turn never blocks and separate turns never accumulate", () => {
    assert.ok(DEFAULT_CHAT_REPEAT_NUDGE_THRESHOLD >= 4);
    assert.ok(DEFAULT_CHAT_REPEAT_THRESHOLD >= 8);

    const singleTurnGuard = createChatLoopGuard({
      repeatNudgeThreshold: 4,
      repeatThreshold: 8,
    });
    const r1 = singleTurnGuard.recordRound({
      text: "Checking status",
      toolCalls: [{ function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
    });
    assert.equal(r1.blocked, false);
    assert.equal(r1.action, "none");

    // 10 separate turns repeating the exact same signature never accumulate
    for (let turn = 0; turn < 10; turn++) {
      const freshGuard = createChatLoopGuard({ env: {} });
      const decision = freshGuard.recordRound({
        text: "Same check",
        toolCalls: [{ function: { name: "host_list_dir", arguments: '{"path":"."}' } }],
      });
      assert.equal(decision.blocked, false);
      assert.equal(decision.action, "none");
    }

    // Distinct tool calls with repeated narration never trip repetition guard
    const narrationGuard = createChatLoopGuard({ repeatNudgeThreshold: 2, repeatThreshold: 3 });
    for (let i = 0; i < 12; i++) {
      const decision = narrationGuard.recordRound({
        text: "Inspecting next item.",
        toolCalls: [{ function: { name: "read_file", arguments: JSON.stringify({ i }) } }],
      });
      assert.equal(decision.blocked, false);
      assert.equal(decision.action, "none");
    }
  });
});

describe("Delight Rung 1 — Delete Artifact Cleanup & Latency Budget Evaluator", () => {
  it("ThreadStore.deleteThread removes transcript JSON, attachments dir, and steer file without touching siblings", () => {
    const storeDir = makeTempDir("delight-thread-store-");
    const store = new ThreadStore(storeDir);

    const target = store.createThread({ title: "Delete target" });
    const sibling = store.createThread({ title: "Keep sibling" });

    const attachDir = path.join(storeDir, target.id, "attachments");
    fs.mkdirSync(attachDir, { recursive: true });
    const attachFile = path.join(attachDir, "note.txt");
    fs.writeFileSync(attachFile, "attachment body", "utf8");

    const steerFile = path.join(storeDir, `${target.id}.steer.json`);
    fs.writeFileSync(steerFile, JSON.stringify({ items: ["queued"] }), "utf8");

    assert.equal(fs.existsSync(path.join(storeDir, `${target.id}.json`)), true);
    assert.equal(fs.existsSync(attachFile), true);
    assert.equal(fs.existsSync(steerFile), true);

    store.deleteThread(target.id);

    assert.equal(fs.existsSync(path.join(storeDir, `${target.id}.json`)), false);
    assert.equal(fs.existsSync(path.join(storeDir, target.id)), false);
    assert.equal(fs.existsSync(steerFile), false);
    assert.equal(fs.existsSync(path.join(storeDir, `${sibling.id}.json`)), true);
  });

  it("evaluateLatencyBudget classifies pass, warn, and fail thresholds accurately", () => {
    const spec = DELIGHT_LATENCY_BUDGETS.firstTokenMs;

    const pass = evaluateLatencyBudget("firstTokenMs", spec.warnMs - 100);
    assert.equal(pass.status, "pass");

    const warn = evaluateLatencyBudget("firstTokenMs", spec.warnMs + 100);
    assert.equal(warn.status, "warn");

    const fail = evaluateLatencyBudget("firstTokenMs", spec.budgetMs + 1);
    assert.equal(fail.status, "fail");
    assert.ok(fail.message.includes("regressed"));

    const invalid = evaluateLatencyBudget("firstTokenMs", -5);
    assert.equal(invalid.status, "fail");
  });
});
