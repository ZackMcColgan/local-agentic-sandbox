import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyTracePhase,
  coalesceReadEntries,
  DEFAULT_MAX_PHASES,
  extractVisualGateScreenshot,
  groupEntriesIntoPhases,
  normalizeBuildTraces,
  normalizeTraceEntry,
  stripPowerShellBoilerplate,
} from "../lib/traceNormalizer";
import type { TimelineTraceInput } from "../lib/activityTimeline";

describe("traceNormalizer — PowerShell boilerplate stripping", () => {
  it("strips PowerShell preamble, OutputEncoding, chcp, Set-Location, and trailing redirects", () => {
    const raw =
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; chcp 65001 > $null; Set-Location 'C:\\repo\\web-ui'; Write-Host 'running'; npx tsc --noEmit 2>&1 | Out-String";
    assert.equal(stripPowerShellBoilerplate(raw), "npx tsc --noEmit");
  });

  it("unwraps powershell -NoProfile -ExecutionPolicy Bypass -Command wrappers", () => {
    const raw =
      'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Set-Location C:\\repo; git status"';
    assert.equal(stripPowerShellBoilerplate(raw), "git status");
  });

  it("preserves original command if stripping would empty it", () => {
    const raw = "$ErrorActionPreference='Continue';";
    assert.equal(stripPowerShellBoilerplate(raw), raw);
  });

  it("preserves rawCommand alongside cleaned command on normalized entries", () => {
    const raw = "$ErrorActionPreference='Stop'; Set-Location 'C:\\repo'; npm test 2>&1";
    const entry = normalizeTraceEntry(
      {
        tool: "host_run_powershell",
        args: { command: raw },
        result: { exitCode: 0, output: "12 tests passed, 0 failed" },
        durationMs: 400,
      },
      0
    );
    assert.equal(entry.rawCommand, raw);
    assert.equal(entry.command, "npm test");
    assert.equal(entry.phase, "verify");
    assert.equal(entry.testPassed, 12);
    assert.equal(entry.testFailed, 0);
  });
});

describe("traceNormalizer — phase classification (explore / edit / verify)", () => {
  it("classifies read/search/inspection commands as explore", () => {
    assert.equal(
      classifyTracePhase({ tool: "workspace_read_file", args: { path: "a.ts" } }),
      "explore"
    );
    assert.equal(classifyTracePhase({ tool: "grep_search", args: { query: "foo" } }), "explore");
    assert.equal(classifyTracePhase({ tool: "list_dir", args: { path: "src" } }), "explore");
    assert.equal(
      classifyTracePhase({
        tool: "host_run_powershell",
        args: { command: "git status" },
      }),
      "explore"
    );
    assert.equal(
      classifyTracePhase({
        tool: "host_run_powershell",
        args: { command: "Set-Location 'C:\\repo'; Get-Content package.json" },
      }),
      "explore"
    );
  });

  it("classifies write/edit/patch and mutating shell commands as edit", () => {
    assert.equal(
      classifyTracePhase({ tool: "workspace_write_file", args: { path: "a.ts", content: "x" } }),
      "edit"
    );
    assert.equal(
      classifyTracePhase({ tool: "workspace_patch_file", args: { path: "a.ts" } }),
      "edit"
    );
    assert.equal(
      classifyTracePhase({
        tool: "host_replace_string",
        args: { path: "a.ts", oldString: "a", newString: "b" },
      }),
      "edit"
    );
    assert.equal(
      classifyTracePhase({
        tool: "host_run_powershell",
        args: { command: "Set-Content foo.txt 'hello'" },
      }),
      "edit"
    );
  });

  it("classifies test/lint/build/playwright/screenshot/pr commands as verify", () => {
    assert.equal(
      classifyTracePhase({
        tool: "host_run_powershell",
        args: { command: "npx tsc --noEmit" },
      }),
      "verify"
    );
    assert.equal(
      classifyTracePhase({
        tool: "host_run_powershell",
        args: { command: "npm run test:e2e" },
      }),
      "verify"
    );
    assert.equal(
      classifyTracePhase({
        tool: "host_run_powershell",
        args: { command: "npm run lint" },
      }),
      "verify"
    );
    assert.equal(classifyTracePhase({ tool: "browser_screenshot", args: {} }), "verify");
    assert.equal(
      classifyTracePhase({
        tool: "host_run_powershell",
        args: { command: "gh pr create --base develop" },
      }),
      "verify"
    );
  });
});

describe("traceNormalizer — read coalescing", () => {
  it("coalesces consecutive reads and counts repeated reads of the same file", () => {
    const traces: TimelineTraceInput[] = [
      { tool: "workspace_read_file", args: { path: "web-ui/a.ts" }, durationMs: 10 },
      { tool: "workspace_read_file", args: { path: "web-ui/b.ts" }, durationMs: 20 },
      { tool: "workspace_read_file", args: { path: "web-ui/a.ts" }, durationMs: 15 },
      { tool: "grep_search", args: { query: "ActivityTimeline" }, durationMs: 30 },
      {
        tool: "workspace_patch_file",
        args: { path: "web-ui/a.ts", oldString: "1", newString: "2" },
        durationMs: 40,
      },
    ];
    const entries = traces.map((t, i) => normalizeTraceEntry(t, i));
    const steps = coalesceReadEntries(entries);

    assert.equal(steps.length, 2);
    assert.equal(steps[0].kind, "read_group");
    if (steps[0].kind === "read_group") {
      assert.equal(steps[0].group.totalCalls, 4);
      assert.equal(steps[0].group.uniqueFiles, 3);
      assert.equal(steps[0].group.totalDurationMs, 75);
      assert.equal(steps[0].group.label, "Read 3 items (4 calls)");
      assert.ok(steps[0].group.subline.includes("a.ts ×2"));
    }
    assert.equal(steps[1].kind, "entry");
  });

  it("does not swallow failed or running reads into a coalesced read group", () => {
    const entries = [
      normalizeTraceEntry({ tool: "workspace_read_file", args: { path: "a.ts" } }, 0),
      normalizeTraceEntry({ tool: "workspace_read_file", args: { path: "b.ts" } }, 1),
      normalizeTraceEntry(
        {
          tool: "workspace_read_file",
          args: { path: "missing.ts" },
          isError: true,
          result: "ENOENT",
        },
        2
      ),
      normalizeTraceEntry(
        { tool: "workspace_read_file", args: { path: "c.ts" }, status: "running" },
        3
      ),
    ];
    const steps = coalesceReadEntries(entries);
    assert.equal(steps.length, 3);
    assert.equal(steps[0].kind, "read_group");
    assert.equal(steps[1].kind, "entry");
    assert.equal(steps[2].kind, "entry");
  });
});

describe("traceNormalizer — 250 calls collapse to <= 5 phase cards", () => {
  it("collapses 250 alternating explore/edit/verify calls into <= 5 phase cards", () => {
    const traces: TimelineTraceInput[] = [];
    for (let i = 0; i < 250; i++) {
      const mod = i % 3;
      if (mod === 0) {
        traces.push({
          tool: "workspace_read_file",
          args: { path: `src/file-${i % 20}.ts` },
          durationMs: 12,
        });
      } else if (mod === 1) {
        traces.push({
          tool: "workspace_patch_file",
          args: { path: `src/file-${i % 10}.ts`, oldString: "old", newString: "new" },
          durationMs: 25,
        });
      } else {
        traces.push({
          tool: "host_run_powershell",
          args: { command: `Set-Location 'C:\\repo'; npm test -- file-${i % 10}` },
          result: { exitCode: 0, output: "10 tests passed, 0 failed" },
          durationMs: 150,
        });
      }
    }

    const view = normalizeBuildTraces({ traces, isStreaming: false });
    assert.equal(view.totalCalls, 250);
    assert.ok(
      view.phases.length >= 1 && view.phases.length <= DEFAULT_MAX_PHASES,
      `Expected <= ${DEFAULT_MAX_PHASES} phases, got ${view.phases.length}`
    );
    const summedCalls = view.phases.reduce((s, p) => s + p.totalCalls, 0);
    assert.equal(summedCalls, 250, "No traces may be dropped when collapsing phases");
    for (const phase of view.phases) {
      assert.equal(phase.isCollapsedByDefault, true, "Completed phases must auto-collapse");
    }
  });

  it("keeps the active phase expanded while streaming a 250-call run within <= 5 phase cards", () => {
    const traces: TimelineTraceInput[] = [];
    for (let i = 0; i < 249; i++) {
      traces.push(
        i % 2 === 0
          ? { tool: "workspace_read_file", args: { path: `src/mod-${i % 15}.ts` }, durationMs: 8 }
          : {
              tool: "workspace_patch_file",
              args: { path: `src/mod-${i % 8}.ts`, oldString: "a", newString: "b" },
              durationMs: 20,
            }
      );
    }
    traces.push({
      tool: "host_run_powershell",
      args: { command: "npx playwright test" },
      status: "running",
      timestamp: new Date().toISOString(),
    });

    const view = normalizeBuildTraces({ traces, isStreaming: true });
    assert.ok(view.phases.length <= 5, `Expected <= 5 phases, got ${view.phases.length}`);
    const last = view.phases[view.phases.length - 1];
    assert.equal(last.status, "active");
    assert.equal(last.isCollapsedByDefault, false, "Active phase must start expanded");
    assert.equal(view.activePhaseId, last.id);
    for (const donePhase of view.phases.slice(0, -1)) {
      assert.equal(donePhase.isCollapsedByDefault, true, "Prior done phases must auto-collapse");
    }
  });

  it("preserves exact Explore -> Edit -> Verify 3-phase flow when <= 5 runs", () => {
    const entries = [
      normalizeTraceEntry({ tool: "workspace_read_file", args: { path: "a.ts" } }, 0),
      normalizeTraceEntry({ tool: "grep_search", args: { query: "foo" } }, 1),
      normalizeTraceEntry(
        { tool: "workspace_patch_file", args: { path: "a.ts", oldString: "1", newString: "2" } },
        2
      ),
      normalizeTraceEntry(
        {
          tool: "host_run_powershell",
          args: { command: "npm test" },
          result: { exitCode: 0, output: "5 tests passed, 0 failed" },
        },
        3
      ),
    ];
    const phases = groupEntriesIntoPhases(entries);
    assert.equal(phases.length, 3);
    assert.deepEqual(
      phases.map((p) => p.phase),
      ["explore", "edit", "verify"]
    );
    assert.deepEqual(
      phases.map((p) => p.label),
      ["Explore", "Edit", "Verify"]
    );
  });
});

describe("traceNormalizer — visual gate screenshots & artifact chips", () => {
  it("extracts MCP image content block, data URI, and path-based screenshots safely", () => {
    const fakePngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    const mcpShot = extractVisualGateScreenshot(
      {
        tool: "browser_screenshot",
        args: { label: "Mobile dark home" },
        result: {
          content: [{ type: "image", mimeType: "image/png", data: fakePngBase64 }],
          ok: true,
        },
      },
      0
    );
    assert.ok(mcpShot);
    assert.equal(mcpShot!.label, "Mobile dark home");
    assert.equal(mcpShot!.status, "pass");
    assert.ok(mcpShot!.src.startsWith("data:image/png;base64,"));

    const pathShot = extractVisualGateScreenshot(
      {
        tool: "visual_gate_capture",
        args: { path: "artifacts/verify-desktop.png" },
        result: { passed: true },
      },
      1
    );
    assert.ok(pathShot);
    assert.equal(pathShot!.label, "verify-desktop.png");
    assert.equal(pathShot!.src, "/api/files?path=artifacts%2Fverify-desktop.png");

    // Must reject unsafe javascript: URI
    const unsafeShot = extractVisualGateScreenshot(
      {
        tool: "browser_screenshot",
        result: { screenshotUrl: "javascript:alert(1)" },
      },
      2
    );
    assert.equal(unsafeShot, null);
  });

  it("extracts Plan / Files / Tests / Shots / PR artifact chips honestly", () => {
    const fakePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const view = normalizeBuildTraces({
      milestones: [
        {
          id: "M1",
          index: 0,
          title: "Normalize traces",
          status: "completed",
          isActive: false,
          builderIterations: 1,
          bankedCommitCount: 1,
          modifiedFilesCount: 1,
        },
        {
          id: "M2",
          index: 1,
          title: "Build UI",
          status: "in_progress",
          isActive: true,
          builderIterations: 1,
          bankedCommitCount: 0,
          modifiedFilesCount: 0,
        },
      ],
      prUrl: "https://github.com/ZackMcColgan/local-agentic-sandbox/pull/399",
      traces: [
        { tool: "workspace_read_file", args: { path: "src/a.ts" }, durationMs: 10 },
        {
          tool: "workspace_patch_file",
          args: { path: "src/a.ts" },
          result: { addedLines: 14, removedLines: 3, diff: "@@ -1 +1 @@\n-x\n+y" },
          durationMs: 25,
        },
        {
          tool: "host_run_powershell",
          args: { command: "npx tsx --test tests/traceNormalizer.test.ts" },
          result: { exitCode: 0, output: "18 tests passed, 0 failed" },
          durationMs: 500,
        },
        {
          tool: "browser_screenshot",
          args: { label: "Phased view" },
          result: { dataUrl: fakePng, ok: true },
          durationMs: 120,
        },
      ],
      isStreaming: false,
    });

    assert.deepEqual(
      view.artifacts.map((c) => c.kind),
      ["plan", "files", "tests", "shots", "pr"]
    );
    assert.equal(view.artifacts[0].label, "Plan · 1/2");
    assert.equal(view.artifacts[1].label, "1 file +14 −3");
    assert.equal(view.artifacts[2].label, "Tests · 18 pass");
    assert.equal(view.artifacts[3].label, "Shots · 1");
    assert.equal(view.artifacts[4].label, "PR #399");
    assert.equal(
      view.artifacts[4].href,
      "https://github.com/ZackMcColgan/local-agentic-sandbox/pull/399"
    );
  });

  it("omits unrecorded artifact chips instead of fabricating zeros", () => {
    const view = normalizeBuildTraces({
      traces: [{ tool: "workspace_read_file", args: { path: "README.md" }, durationMs: 5 }],
    });
    assert.equal(view.artifacts.length, 0);
  });
});
