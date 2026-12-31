import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  createOpenAiModelClient,
  DEFAULT_AGENT_MAX_OUTPUT_TOKENS,
  DEFAULT_AGENT_SAMPLING_OPTIONS,
  resolveAgentMaxOutputTokens,
  resolveAgentSamplingOptions,
  type AgentMessage,
  type AgentModelClient,
} from "../lib/agent/modelClient";
import {
  AGENT_TOOL_SCHEMAS,
  executeAgentHostTool,
  executeAgentTool,
  HOST_AGENT_TOOL_NAMES,
  MINIMAL_HOST_AGENT_TOOL_NAMES,
  READ_FILE_CAP_CHARS,
  RUN_COMMAND_CAP_CHARS,
  WEB_RESEARCH_AGENT_TOOL_NAMES,
} from "../lib/agent/tools";
import { resetHostSettingsCache, setHostSettings } from "../lib/hostSettings";
import {
  buildAgentSystemPrompt,
  compactAgentMessages,
  COMPACTION_THRESHOLD_CHARS,
  measureMessagesChars,
} from "../lib/agent/context";
import {
  createAgentStreamEmitter,
  DEFAULT_AGENT_IDLE_BLOCK_TURNS,
  DEFAULT_AGENT_MAX_DURATION_MS,
  runAgentLoop,
  type AgentLoopEvent,
} from "../lib/agent/loop";
import { ThreadStore } from "../lib/threads/threadStore";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import type { TaskManifest } from "../lib/subagents/types";
import {
  collectChangedFiles,
  computeWorktreeSnapshotHash,
  filterCollectedChangedFiles,
  parseGitStatusPorcelainPaths,
  verifyAgentWork,
} from "../lib/agent/verifier";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..", "..");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function linkNodeModules(targetRepoRoot: string): void {
  const rootNm = path.join(REPO_ROOT, "node_modules");
  const webUiNm = path.join(REPO_ROOT, "web-ui", "node_modules");
  const linkType = process.platform === "win32" ? "junction" : "dir";

  if (fs.existsSync(rootNm)) {
    fs.symlinkSync(rootNm, path.join(targetRepoRoot, "node_modules"), linkType);
  }
  const webUiLinkSource = fs.existsSync(webUiNm) ? webUiNm : rootNm;
  if (fs.existsSync(webUiLinkSource)) {
    fs.symlinkSync(webUiLinkSource, path.join(targetRepoRoot, "web-ui", "node_modules"), linkType);
  }
}

function unlinkNodeModules(targetRepoRoot: string): void {
  for (const linkPath of [
    path.join(targetRepoRoot, "web-ui", "node_modules"),
    path.join(targetRepoRoot, "node_modules"),
  ]) {
    try {
      if (fs.lstatSync(linkPath).isSymbolicLink()) {
        fs.unlinkSync(linkPath);
      }
    } catch {
      // Already removed or never created
    }
  }
}

interface TempWorktreeFixture {
  baseDir: string;
  originRepo: string;
  worktreeRoot: string;
  cleanup: () => void;
}

/**
 * Creates a real temporary git repository and detached git worktree with a minimal
 * web-ui TypeScript project and linked node_modules so the REAL verifier and REAL
 * runTestGate (tsc --noEmit + tsx --test) execute end-to-end.
 */
function createRealTempWorktree(prefix: string): TempWorktreeFixture {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  const originRepo = path.join(baseDir, "origin");
  const worktreeRoot = path.join(baseDir, "wt");

  fs.mkdirSync(path.join(originRepo, "web-ui", "lib"), { recursive: true });
  fs.mkdirSync(path.join(originRepo, "web-ui", "tests"), { recursive: true });

  fs.writeFileSync(
    path.join(originRepo, ".gitignore"),
    "node_modules/\nweb-ui/node_modules/\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(originRepo, "web-ui", "package.json"),
    JSON.stringify({ name: "temp-web-ui", private: true }, null, 2) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(originRepo, "web-ui", "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["lib/**/*.ts", "tests/**/*.ts"],
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(originRepo, "web-ui", "lib", "toolParser.ts"),
    "export function parseLabel(input: string): string {\n  return input.trim();\n}\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(originRepo, "web-ui", "tests", "toolParser.test.ts"),
    [
      'import { describe, it } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { parseLabel } from "../lib/toolParser";',
      "",
      'describe("temp toolParser", () => {',
      '  it("trims labels", () => {',
      '    assert.equal(parseLabel(" ok "), "ok");',
      "  });",
      "});",
      "",
    ].join("\n"),
    "utf8"
  );

  git(originRepo, ["init"]);
  git(originRepo, ["config", "user.email", "agent-test@example.com"]);
  git(originRepo, ["config", "user.name", "Agent Test"]);
  git(originRepo, ["add", "-A"]);
  git(originRepo, ["commit", "-m", "initial fixture"]);
  git(originRepo, ["worktree", "add", "--detach", worktreeRoot, "HEAD"]);

  linkNodeModules(worktreeRoot);

  return {
    baseDir,
    originRepo,
    worktreeRoot,
    cleanup: () => {
      // Always detach node_modules links before git worktree remove / rmSync so
      // Windows junctions are never traversed into the host repository.
      unlinkNodeModules(worktreeRoot);
      try {
        git(originRepo, ["worktree", "remove", "--force", worktreeRoot]);
      } catch {
        // Best-effort worktree cleanup
      }
      fs.rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

describe("Clean-sheet Agent Executor (web-ui/lib/agent)", () => {
  it("1. Real end-to-end verifier test (NO fake gate): writes SMOKE.md, runs real runTestGate, creates zero commits", async () => {
    const fixture = createRealTempWorktree("agent-e2e-smoke");
    try {
      const commitsBefore = Number(git(fixture.worktreeRoot, ["rev-list", "--count", "HEAD"]));
      const events: AgentLoopEvent[] = [];
      let callCount = 0;

      const modelClient: AgentModelClient = async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_smoke",
                name: "write_file",
                rawArguments: JSON.stringify({
                  path: "SMOKE.md",
                  content: "# Smoke Test\n\nVerified end-to-end.\n",
                }),
                arguments: {
                  path: "SMOKE.md",
                  content: "# Smoke Test\n\nVerified end-to-end.\n",
                },
              },
            ],
            usage: { promptTokens: 300, completionTokens: 40, totalTokens: 340 },
          };
        }
        return {
          content: "Created SMOKE.md and verified all checks.",
          toolCalls: [],
          usage: { promptTokens: 360, completionTokens: 25, totalTokens: 385 },
        };
      };

      const result = await runAgentLoop({
        worktreeRoot: fixture.worktreeRoot,
        taskGoal: "Create SMOKE.md at the repository root.",
        modelClient,
        onEvent: (ev) => events.push(ev),
      });

      const commitsAfter = Number(git(fixture.worktreeRoot, ["rev-list", "--count", "HEAD"]));
      assert.equal(result.status, "finished", `Expected finished, got: ${result.reason}`);
      assert.ok(result.changedFiles.includes("SMOKE.md"), "changedFiles must include SMOKE.md");
      assert.equal(
        fs.readFileSync(path.join(fixture.worktreeRoot, "SMOKE.md"), "utf8"),
        "# Smoke Test\n\nVerified end-to-end.\n"
      );
      assert.equal(commitsAfter, commitsBefore, "agent loop must create ZERO git commits");

      const verifyEvent = events.find((e) => e.type === "verify");
      assert.ok(verifyEvent, "verify event must be emitted");
      assert.equal(verifyEvent.ok, true, "real runTestGate must pass");
      assert.match(
        verifyEvent.message,
        /1 passed, 0 failed/,
        "real runTestGate must have executed toolParser.test.ts and reported pass counts"
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("2. In-loop repair: type error fails real verifier with concrete tsc output; next turn receives error and repairs via edit_file", async () => {
    const fixture = createRealTempWorktree("agent-e2e-repair");
    try {
      let step = 0;
      let repairUserMessage = "";

      const modelClient: AgentModelClient = async (req) => {
        step += 1;
        if (step === 1) {
          // Introduce a concrete TypeScript type error in web-ui/lib/toolParser.ts
          return {
            content: "",
            toolCalls: [
              {
                id: "call_break",
                name: "write_file",
                rawArguments: JSON.stringify({
                  path: "web-ui/lib/toolParser.ts",
                  content:
                    'export const brokenCount: number = "not-a-number";\nexport function parseLabel(input: string): string {\n  return input.trim();\n}\n',
                }),
                arguments: {
                  path: "web-ui/lib/toolParser.ts",
                  content:
                    'export const brokenCount: number = "not-a-number";\nexport function parseLabel(input: string): string {\n  return input.trim();\n}\n',
                },
              },
            ],
            usage: { promptTokens: 250, completionTokens: 45, totalTokens: 295 },
          };
        }
        if (step === 2) {
          // Stop to trigger real verifier (tsc --noEmit must fail)
          return {
            content: "Updated web-ui/lib/toolParser.ts.",
            toolCalls: [],
            usage: { promptTokens: 300, completionTokens: 20, totalTokens: 320 },
          };
        }
        if (step === 3) {
          // Capture the verification failure user message injected by the loop
          const lastMsg = req.messages[req.messages.length - 1];
          assert.equal(lastMsg.role, "user");
          repairUserMessage = typeof lastMsg.content === "string" ? lastMsg.content : "";

          return {
            content: "",
            toolCalls: [
              {
                id: "call_fix",
                name: "edit_file",
                rawArguments: JSON.stringify({
                  path: "web-ui/lib/toolParser.ts",
                  old_string: 'export const brokenCount: number = "not-a-number";',
                  new_string: "export const brokenCount: number = 42;",
                }),
                arguments: {
                  path: "web-ui/lib/toolParser.ts",
                  old_string: 'export const brokenCount: number = "not-a-number";',
                  new_string: "export const brokenCount: number = 42;",
                },
              },
            ],
            usage: { promptTokens: 400, completionTokens: 40, totalTokens: 440 },
          };
        }
        return {
          content: "Fixed the TypeScript error in web-ui/lib/toolParser.ts.",
          toolCalls: [],
          usage: { promptTokens: 450, completionTokens: 20, totalTokens: 470 },
        };
      };

      const result = await runAgentLoop({
        worktreeRoot: fixture.worktreeRoot,
        taskGoal: "Add brokenCount export to web-ui/lib/toolParser.ts.",
        modelClient,
      });

      assert.equal(
        result.status,
        "finished",
        `Expected finished after repair, got: ${result.reason}`
      );
      assert.equal(step, 4);
      assert.match(repairUserMessage, /VERIFICATION FAILED \(attempt 1\/3\):/);
      assert.match(
        repairUserMessage,
        /TS2322|not assignable to type 'number'/,
        "loop must pass concrete tsc error text back to the model in a user message"
      );
      assert.match(
        fs.readFileSync(path.join(fixture.worktreeRoot, "web-ui", "lib", "toolParser.ts"), "utf8"),
        /brokenCount: number = 42;/
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("3. Read-after-write: write_file, then failing run_command, then read_file and search_files return real content", async () => {
    const fixture = createRealTempWorktree("agent-read-after-write");
    try {
      const toolOutputs: Record<string, string> = {};
      let step = 0;

      const modelClient: AgentModelClient = async (req) => {
        for (const m of req.messages) {
          if (m.role === "tool" && m.name) {
            toolOutputs[m.tool_call_id] = m.content;
          }
        }
        step += 1;
        if (step === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "c_write",
                name: "write_file",
                rawArguments: JSON.stringify({
                  path: "NOTES.txt",
                  content: "alpha\nbeta\ngamma\n",
                }),
                arguments: { path: "NOTES.txt", content: "alpha\nbeta\ngamma\n" },
              },
            ],
            usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
          };
        }
        if (step === 2) {
          return {
            content: "",
            toolCalls: [
              {
                id: "c_fail_cmd",
                name: "run_command",
                rawArguments: JSON.stringify({
                  command: "node -e \"console.error('intentional-failure'); process.exit(2)\"",
                }),
                arguments: {
                  command: "node -e \"console.error('intentional-failure'); process.exit(2)\"",
                },
              },
            ],
            usage: { promptTokens: 120, completionTokens: 20, totalTokens: 140 },
          };
        }
        if (step === 3) {
          return {
            content: "",
            toolCalls: [
              {
                id: "c_read",
                name: "read_file",
                rawArguments: JSON.stringify({ path: "NOTES.txt", start_line: 1, end_line: 2 }),
                arguments: { path: "NOTES.txt", start_line: 1, end_line: 2 },
              },
              {
                id: "c_search",
                name: "search_files",
                rawArguments: JSON.stringify({ query: "parseLabel", path: "web-ui/lib" }),
                arguments: { query: "parseLabel", path: "web-ui/lib" },
              },
            ],
            usage: { promptTokens: 150, completionTokens: 30, totalTokens: 180 },
          };
        }
        return {
          content: "Finished read-after-write check.",
          toolCalls: [],
          usage: { promptTokens: 180, completionTokens: 15, totalTokens: 195 },
        };
      };

      const result = await runAgentLoop({
        worktreeRoot: fixture.worktreeRoot,
        taskGoal: "Write NOTES.txt, run a failing command, then read and search.",
        modelClient,
        verifier: () => ({
          ok: true,
          changedFiles: ["NOTES.txt"],
          summary: "stub ok",
          output: "",
        }),
      });

      assert.equal(result.status, "finished");
      assert.match(toolOutputs.c_fail_cmd, /^exit=2\n/);
      assert.match(toolOutputs.c_fail_cmd, /intentional-failure/);
      assert.equal(toolOutputs.c_read, "1: alpha\n2: beta");
      assert.match(toolOutputs.c_search, /toolParser\.ts:\d+:export function parseLabel/);
    } finally {
      fixture.cleanup();
    }
  });

  it("4. Safety + containment: destructive run_command blocked without spawning; ../outside paths error without touching fs", () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "agent-safety-"));
    const worktreeRoot = path.join(tmpBase, "wt");
    const outsideTarget = path.join(tmpBase, "outside-secret.txt");
    const sentinel = path.join(worktreeRoot, "sentinel.txt");
    fs.mkdirSync(worktreeRoot, { recursive: true });
    fs.writeFileSync(sentinel, "do-not-delete", "utf8");
    fs.writeFileSync(outsideTarget, "secret-outside-data", "utf8");

    try {
      // Destructive command blocked by real host-bridge/classifier.ts without spawning
      const destructive = executeAgentTool(worktreeRoot, {
        id: "c_del",
        name: "run_command",
        rawArguments: JSON.stringify({ command: "Remove-Item -Force ./sentinel.txt" }),
        arguments: { command: "Remove-Item -Force ./sentinel.txt" },
      });
      assert.equal(destructive.ok, false);
      assert.equal(destructive.blocked, true);
      assert.match(destructive.output, /^BLOCKED by safety policy:/);
      assert.equal(fs.existsSync(sentinel), true, "blocked command must never spawn");

      // ../outside traversal on read_file
      const readEscape = executeAgentTool(worktreeRoot, {
        id: "c_read_esc",
        name: "read_file",
        rawArguments: JSON.stringify({ path: "../outside-secret.txt" }),
        arguments: { path: "../outside-secret.txt" },
      });
      assert.equal(readEscape.ok, false);
      assert.match(readEscape.output, /^ERROR:/);
      assert.ok(!readEscape.output.includes("secret-outside-data"));

      // ../outside traversal on write_file
      const outsideNew = path.join(tmpBase, "should-not-exist.txt");
      const writeEscape = executeAgentTool(worktreeRoot, {
        id: "c_write_esc",
        name: "write_file",
        rawArguments: JSON.stringify({ path: "../should-not-exist.txt", content: "pwned" }),
        arguments: { path: "../should-not-exist.txt", content: "pwned" },
      });
      assert.equal(writeEscape.ok, false);
      assert.match(writeEscape.output, /^ERROR:/);
      assert.equal(fs.existsSync(outsideNew), false, "escaped write must not touch filesystem");

      // ../outside traversal on edit_file
      const editEscape = executeAgentTool(worktreeRoot, {
        id: "c_edit_esc",
        name: "edit_file",
        rawArguments: JSON.stringify({
          path: "../outside-secret.txt",
          old_string: "secret",
          new_string: "hacked",
        }),
        arguments: {
          path: "../outside-secret.txt",
          old_string: "secret",
          new_string: "hacked",
        },
      });
      assert.equal(editEscape.ok, false);
      assert.match(editEscape.output, /^ERROR:/);
      assert.equal(fs.readFileSync(outsideTarget, "utf8"), "secret-outside-data");

      // Absolute path outside worktree & NUL byte rejection
      const absEscape = executeAgentTool(worktreeRoot, {
        id: "c_abs",
        name: "read_file",
        rawArguments: JSON.stringify({ path: outsideTarget }),
        arguments: { path: outsideTarget },
      });
      assert.equal(absEscape.ok, false);
      assert.match(absEscape.output, /^ERROR:/);

      const nulEscape = executeAgentTool(worktreeRoot, {
        id: "c_nul",
        name: "read_file",
        rawArguments: JSON.stringify({ path: "sentinel.txt\0.png" }),
        arguments: { path: "sentinel.txt\0.png" },
      });
      assert.equal(nulEscape.ok, false);
      assert.match(nulEscape.output, /^ERROR:/);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("5. Malformed-call recovery: parseError on turn 1 appends tool error message; turn 2 recovers and finishes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-malformed-"));
    try {
      let step = 0;
      let observedToolError = "";

      const modelClient: AgentModelClient = async (req) => {
        step += 1;
        if (step === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_bad_json",
                name: "write_file",
                rawArguments: "{bad json",
                parseError: "unparseable JSON arguments: Expected property name",
              },
            ],
            usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
          };
        }
        if (step === 2) {
          const lastMsg = req.messages[req.messages.length - 1];
          assert.equal(lastMsg.role, "tool");
          observedToolError = lastMsg.content;
          return {
            content: "",
            toolCalls: [
              {
                id: "call_good",
                name: "write_file",
                rawArguments: JSON.stringify({ path: "ok.txt", content: "recovered\n" }),
                arguments: { path: "ok.txt", content: "recovered\n" },
              },
            ],
            usage: { promptTokens: 150, completionTokens: 20, totalTokens: 170 },
          };
        }
        return {
          content: "Recovered and wrote ok.txt.",
          toolCalls: [],
          usage: { promptTokens: 180, completionTokens: 15, totalTokens: 195 },
        };
      };

      const result = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Write ok.txt",
        modelClient,
        verifier: () => ({
          ok: true,
          changedFiles: ["ok.txt"],
          summary: "verified",
          output: "",
        }),
      });

      assert.equal(result.status, "finished");
      assert.match(
        observedToolError,
        /^ERROR: invalid tool call \(unparseable JSON arguments: Expected property name\)\. Retry with valid arguments\.$/
      );
      assert.equal(fs.readFileSync(path.join(tmpDir, "ok.txt"), "utf8"), "recovered\n");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("6. edit_file semantics (0-match, multi-match, unique-match) and write_file fence/envelope guard", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-edit-guard-"));
    try {
      const target = path.join(tmpDir, "sample.ts");
      fs.writeFileSync(target, "const a = 1;\nconst dup = 2;\nconst dup = 2;\n", "utf8");

      // 0-match
      const zeroMatch = executeAgentTool(tmpDir, {
        id: "e0",
        name: "edit_file",
        rawArguments: JSON.stringify({
          path: "sample.ts",
          old_string: "nonexistent",
          new_string: "replacement",
        }),
        arguments: { path: "sample.ts", old_string: "nonexistent", new_string: "replacement" },
      });
      assert.equal(zeroMatch.ok, false);
      assert.equal(zeroMatch.output, "ERROR: old_string not found in sample.ts");

      // multi-match
      const multiMatch = executeAgentTool(tmpDir, {
        id: "em",
        name: "edit_file",
        rawArguments: JSON.stringify({
          path: "sample.ts",
          old_string: "const dup = 2;",
          new_string: "const dup = 3;",
        }),
        arguments: {
          path: "sample.ts",
          old_string: "const dup = 2;",
          new_string: "const dup = 3;",
        },
      });
      assert.equal(multiMatch.ok, false);
      assert.equal(
        multiMatch.output,
        "ERROR: old_string matched 2 times in sample.ts; include more surrounding lines to make it unique"
      );

      // unique-match
      const uniqueMatch = executeAgentTool(tmpDir, {
        id: "e1",
        name: "edit_file",
        rawArguments: JSON.stringify({
          path: "sample.ts",
          old_string: "const a = 1;",
          new_string: "const a = 10;\nconst b = 20;",
        }),
        arguments: {
          path: "sample.ts",
          old_string: "const a = 1;",
          new_string: "const a = 10;\nconst b = 20;",
        },
      });
      assert.equal(uniqueMatch.ok, true);
      assert.equal(uniqueMatch.output, "ok: edited sample.ts (3 -> 4 lines)");
      assert.match(fs.readFileSync(target, "utf8"), /const a = 10;\nconst b = 20;/);

      // write_file markdown code fence rejection
      const fenced = executeAgentTool(tmpDir, {
        id: "wf",
        name: "write_file",
        rawArguments: JSON.stringify({
          path: "fenced.ts",
          content: "```ts\nexport const x = 1;\n```",
        }),
        arguments: {
          path: "fenced.ts",
          content: "```ts\nexport const x = 1;\n```",
        },
      });
      assert.equal(fenced.ok, false);
      assert.match(
        fenced.output,
        /^ERROR: write rejected — .*Pass raw file content without code fences or JSON patch wrappers\.$/
      );
      assert.equal(fs.existsSync(path.join(tmpDir, "fenced.ts")), false);

      // write_file {"patches": ...} JSON envelope rejection
      const envelope = executeAgentTool(tmpDir, {
        id: "wp",
        name: "write_file",
        rawArguments: JSON.stringify({
          path: "patched.ts",
          content: JSON.stringify({ patches: [{ path: "patched.ts", content: "x" }] }),
        }),
        arguments: {
          path: "patched.ts",
          content: JSON.stringify({ patches: [{ path: "patched.ts", content: "x" }] }),
        },
      });
      assert.equal(envelope.ok, false);
      assert.match(
        envelope.output,
        /^ERROR: write rejected — .*Pass raw file content without code fences or JSON patch wrappers\.$/
      );
      assert.equal(fs.existsSync(path.join(tmpDir, "patched.ts")), false);

      // Clean write succeeds
      const clean = executeAgentTool(tmpDir, {
        id: "wc",
        name: "write_file",
        rawArguments: JSON.stringify({ path: "clean.ts", content: "export const ok = true;\n" }),
        arguments: { path: "clean.ts", content: "export const ok = true;\n" },
      });
      assert.equal(clean.ok, true);
      assert.equal(clean.output, "ok: wrote clean.ts (24 bytes, 1 lines)");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("7. Hard stops: 3 identical repeats -> blocked; 3 failed verifications -> blocked; explicit maxTurns/maxDurationMs/turnBudgetTokens -> budget_exhausted", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hard-stops-"));
    try {
      // (a) 3 identical consecutive call sets -> blocked
      const repeatRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Loop identically",
        modelClient: async () => ({
          content: "",
          toolCalls: [
            {
              id: "rep",
              name: "read_file",
              rawArguments: '{"path":"missing.txt"}',
              arguments: { path: "missing.txt" },
            },
          ],
          usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
        }),
      });
      assert.equal(repeatRes.status, "blocked");
      assert.equal(repeatRes.turns, 3);
      assert.match(repeatRes.reason || "", /identical/i);

      // (b) 3 failed verifications -> blocked with last output in reason
      let verifyCount = 0;
      const verifyFailRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Fail verification 3 times",
        modelClient: async () => ({
          content: "Done.",
          toolCalls: [],
          usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
        }),
        verifier: () => {
          verifyCount += 1;
          return {
            ok: false,
            changedFiles: ["a.ts"],
            summary: `fail #${verifyCount}`,
            output: `FINAL_FAILURE_DIAGNOSTIC_${verifyCount}`,
          };
        },
      });
      assert.equal(verifyFailRes.status, "blocked");
      assert.equal(verifyFailRes.turns, 3);
      assert.match(verifyFailRes.reason || "", /FINAL_FAILURE_DIAGNOSTIC_3/);

      // (c) Explicit caller maxTurns opt-in -> budget_exhausted
      let turnIdx = 0;
      const maxTurnsRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Exceed explicit maxTurns",
        maxTurns: 2,
        modelClient: async () => {
          turnIdx += 1;
          return {
            content: "",
            toolCalls: [
              {
                id: `t_${turnIdx}`,
                name: "read_file",
                rawArguments: JSON.stringify({ path: `file_${turnIdx}.txt` }),
                arguments: { path: `file_${turnIdx}.txt` },
              },
            ],
            usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
          };
        },
      });
      assert.equal(maxTurnsRes.status, "budget_exhausted");
      assert.equal(maxTurnsRes.turns, 2);

      // (d) Hard time ceiling (maxDurationMs) -> budget_exhausted
      assert.ok(DEFAULT_AGENT_MAX_DURATION_MS >= 60_000);
      const timeCeilingRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Exceed hard time ceiling",
        maxDurationMs: 120,
        modelClient: async () => {
          await new Promise((resolve) => setTimeout(resolve, 160));
          return {
            content: "",
            toolCalls: [
              {
                id: "tok_1",
                name: "read_file",
                rawArguments: '{"path":"a.txt"}',
                arguments: { path: "a.txt" },
              },
            ],
            usage: { promptTokens: 5000, completionTokens: 120, totalTokens: 5120 },
          };
        },
      });
      assert.equal(timeCeilingRes.status, "budget_exhausted");
      assert.equal(timeCeilingRes.turns, 1);
      assert.match(timeCeilingRes.reason || "", /hard time ceiling/i);

      // (e) Exceeding per-round turnBudgetTokens -> budget_exhausted
      const contextPressureRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Exceed per-round context pressure budget",
        turnBudgetTokens: 2000,
        modelClient: async () => ({
          content: "",
          toolCalls: [
            {
              id: "ctx_1",
              name: "read_file",
              rawArguments: '{"path":"a.txt"}',
              arguments: { path: "a.txt" },
            },
          ],
          usage: { promptTokens: 2500, completionTokens: 20, totalTokens: 2520 },
        }),
      });
      assert.equal(contextPressureRes.status, "budget_exhausted");
      assert.equal(contextPressureRes.turns, 1);
      assert.match(contextPressureRes.reason || "", /per-round context budget/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("7b. Minimal raw-loop caps: 55 progressing turns with >35k completion tokens and large cached prompt_tokens finishes without blunt cap kill", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-budget-cached-"));
    try {
      git(tmpDir, ["init"]);
      git(tmpDir, ["config", "user.email", "agent-test@example.com"]);
      git(tmpDir, ["config", "user.name", "Agent Test"]);
      fs.writeFileSync(path.join(tmpDir, "README.md"), "# init\n", "utf8");
      git(tmpDir, ["add", "-A"]);
      git(tmpDir, ["commit", "-m", "init"]);

      let step = 0;
      const longTaskRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Complete a 55-turn progressing task without hitting old 40-turn or 32k caps",
        modelClient: async () => {
          step += 1;
          if (step < 55) {
            return {
              content: "",
              toolCalls: [
                {
                  id: `prog_${step}`,
                  name: "write_file",
                  rawArguments: JSON.stringify({
                    path: "progress.md",
                    content: `# Progress\nStep ${step} completed.\n`,
                  }),
                  arguments: {
                    path: "progress.md",
                    content: `# Progress\nStep ${step} completed.\n`,
                  },
                },
              ],
              // 55 turns > old 40-turn cap; 55 * 700 = 38,500 completion tokens > old 32,000 cap;
              // 55 * 15,000 = 825,000 cumulative prompt tokens.
              usage: { promptTokens: 15_000, completionTokens: 700, totalTokens: 15_700 },
            };
          }
          return {
            content: "",
            toolCalls: [
              {
                id: "prog_finish",
                name: "finish",
                rawArguments: JSON.stringify({ summary: "Completed 55 progressing turns." }),
                arguments: { summary: "Completed 55 progressing turns." },
              },
            ],
            usage: { promptTokens: 15_000, completionTokens: 700, totalTokens: 15_700 },
          };
        },
        verifier: () => ({
          ok: true,
          changedFiles: ["progress.md"],
          summary: "verified",
          output: "",
        }),
      });

      assert.equal(
        longTaskRes.status,
        "finished",
        `Progressing 55-turn run with >32k completion tokens must finish; got: ${longTaskRes.reason}`
      );
      assert.equal(longTaskRes.turns, 55);
      assert.equal(longTaskRes.usage.promptTokens, 825_000);
      assert.equal(longTaskRes.usage.completionTokens, 38_500);

      // AGENT_MAX_DURATION_MS env override triggers budget_exhausted with event
      let envStep = 0;
      const envEvents: AgentLoopEvent[] = [];
      const envCapRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Trip AGENT_MAX_DURATION_MS env hard ceiling",
        env: { AGENT_MAX_DURATION_MS: "30" },
        onEvent: (ev) => envEvents.push(ev),
        modelClient: async () => {
          envStep += 1;
          await new Promise((resolve) => setTimeout(resolve, 40));
          return {
            content: "",
            toolCalls: [
              {
                id: `env_cap_${envStep}`,
                name: "read_file",
                rawArguments: JSON.stringify({ path: `f_${envStep}.txt` }),
                arguments: { path: `f_${envStep}.txt` },
              },
            ],
            usage: { promptTokens: 10_000, completionTokens: 200, totalTokens: 10_200 },
          };
        },
      });

      assert.equal(envCapRes.status, "budget_exhausted");
      assert.match(envCapRes.reason || "", /hard time ceiling/i);
      assert.ok(
        envEvents.some((e) => e.type === "budget_exhausted" && e.ok === false),
        "budget_exhausted event must be emitted when hard time ceiling trips"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("8. Compaction: 10 turns of >8 KB tool outputs; messages[0]/[1] byte-identical; caps hold; last 6 turns verbatim; older tool messages compacted under 32K", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-compaction-"));
    try {
      // Also create a >10 KB file to verify read_file's 6,000-char cap directly
      const bigFilePath = path.join(tmpDir, "large.txt");
      const bigLines = Array.from({ length: 400 }, (_, i) => `line_${i + 1}_${"x".repeat(30)}`);
      fs.writeFileSync(bigFilePath, bigLines.join("\n"), "utf8");
      const bigRead = executeAgentTool(tmpDir, {
        id: "r_big",
        name: "read_file",
        rawArguments: JSON.stringify({ path: "large.txt" }),
        arguments: { path: "large.txt" },
      });
      assert.equal(bigRead.ok, true);
      assert.match(
        bigRead.output,
        /\.\.\. \[truncated \d+ chars; call read_file with start_line\/end_line\] \.\.\./
      );
      assert.ok(
        bigRead.output.length < READ_FILE_CAP_CHARS + 120,
        "read_file output must honor 6,000-char cap + truncation marker"
      );

      // Run 10 turns where each run_command prints >8 KB of output (capped at 4,000 chars per turn)
      const snapshots: AgentMessage[][] = [];
      let initialSystem = "";
      let initialUser = "";
      let turn = 0;

      const modelClient: AgentModelClient = async (req) => {
        snapshots.push(JSON.parse(JSON.stringify(req.messages)) as AgentMessage[]);
        if (turn === 0) {
          initialSystem = req.messages[0].content as string;
          initialUser = req.messages[1].content as string;
        } else {
          assert.equal(
            req.messages[0].content,
            initialSystem,
            `messages[0] must stay byte-identical on turn ${turn + 1}`
          );
          assert.equal(
            req.messages[1].content,
            initialUser,
            `messages[1] must stay byte-identical on turn ${turn + 1}`
          );
        }

        turn += 1;
        if (turn <= 10) {
          const marker = `TURN_${turn}_MARKER`;
          return {
            content: "",
            toolCalls: [
              {
                id: `cmd_${turn}`,
                name: "run_command",
                rawArguments: JSON.stringify({
                  command: `node -e "process.stdout.write('${marker}:' + 'A'.repeat(9000))"`,
                }),
                arguments: {
                  command: `node -e "process.stdout.write('${marker}:' + 'A'.repeat(9000))"`,
                },
              },
            ],
            usage: { promptTokens: 1000, completionTokens: 20, totalTokens: 1020 },
          };
        }

        return {
          content: "No changes are needed after inspecting output.",
          toolCalls: [],
          usage: { promptTokens: 1000, completionTokens: 20, totalTokens: 1020 },
        };
      };

      const result = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Inspect 10 turns of large command output.",
        compactionThresholdChars: COMPACTION_THRESHOLD_CHARS,
        modelClient,
      });

      assert.equal(result.status, "finished");
      assert.equal(snapshots.length, 11);

      // Final model call (turn 11) sees all 10 prior turns after compaction
      const finalMessages = snapshots[10];
      const totalChars = measureMessagesChars(finalMessages);
      assert.ok(
        totalChars <= COMPACTION_THRESHOLD_CHARS,
        `Final compacted message history (${totalChars} chars) must stay under ${COMPACTION_THRESHOLD_CHARS}`
      );

      const toolMessages = finalMessages.filter(
        (m): m is Extract<AgentMessage, { role: "tool" }> => m.role === "tool"
      );
      assert.equal(toolMessages.length, 10);

      // Older 4 turns (turns 1-4) must be compacted to stubs
      for (let i = 0; i < 4; i++) {
        assert.match(
          toolMessages[i].content,
          /^\[compacted: run_command -> ok, \d+ chars\]$/,
          `turn ${i + 1} tool output must be compacted to stub`
        );
      }

      // Last 6 turns (turns 5-10) must stay verbatim and honor run_command 4,000-char cap
      for (let i = 4; i < 10; i++) {
        assert.match(
          toolMessages[i].content,
          new RegExp(`TURN_${i + 1}_MARKER`),
          `turn ${i + 1} tool output must stay verbatim`
        );
        assert.match(toolMessages[i].content, /\.\.\. \[truncated \d+ chars\] \.\.\./);
        assert.ok(
          toolMessages[i].content.length < RUN_COMMAND_CAP_CHARS + 80,
          `turn ${i + 1} run_command output must honor 4,000-char cap`
        );
      }

      // All 10 assistant tool_calls must still be preserved
      const assistantWithCalls = finalMessages.filter(
        (m) => m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length === 1
      );
      assert.equal(assistantWithCalls.length, 10, "assistant tool_calls must always be preserved");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("8b. Compaction elides superseded write_file/edit_file arguments and batches sweeps with hysteresis so prefix stays byte-identical between compactions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-compaction-hysteresis-"));
    try {
      // (a) Direct check: superseded write_file arguments are replaced with a compact stub
      // carrying path + byte/line counts while the latest write stays verbatim.
      const largeV1 =
        Array.from({ length: 40 }, (_, i) => `export const v1_${i} = "${"a".repeat(80)}";`).join(
          "\n"
        ) + "\n";
      const largeV2 =
        Array.from({ length: 40 }, (_, i) => `export const v2_${i} = "${"b".repeat(80)}";`).join(
          "\n"
        ) + "\n";

      const msgs: AgentMessage[] = [
        { role: "system", content: "sys" },
        { role: "user", content: "goal" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "w1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "src/app.ts", content: largeV1 }),
              },
            },
          ],
        },
        { role: "tool", tool_call_id: "w1", name: "write_file", content: "ok: wrote src/app.ts" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "w2",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "src/app.ts", content: largeV2 }),
              },
            },
          ],
        },
        { role: "tool", tool_call_id: "w2", name: "write_file", content: "ok: wrote src/app.ts" },
      ];

      const swept = compactAgentMessages(msgs, {
        thresholdChars: 2_000,
        keepRecentTurns: 6,
        rearmDeltaChars: 3_000,
      });
      assert.equal(swept.compactedCount, 1, "superseded write_file args must be stubbed");
      assert.ok(swept.nextRearmFloorChars && swept.nextRearmFloorChars > swept.totalChars);

      const firstAssistant = swept.messages[2];
      assert.equal(firstAssistant.role, "assistant");
      const firstArgs = JSON.parse(firstAssistant.tool_calls![0].function.arguments) as {
        path: string;
        content: string;
      };
      assert.equal(firstArgs.path, "src/app.ts");
      assert.match(
        firstArgs.content,
        /^\[compacted: write_file src\/app\.ts, \d+ bytes, 40 lines\]$/,
        "earlier write_file arguments must be stubbed with path + byte/line counts"
      );

      const secondAssistant = swept.messages[4];
      assert.equal(secondAssistant.role, "assistant");
      const secondArgs = JSON.parse(secondAssistant.tool_calls![0].function.arguments) as {
        path: string;
        content: string;
      };
      assert.equal(secondArgs.content, largeV2, "latest write_file arguments must stay verbatim");

      // (b) End-to-end loop hysteresis check: between compaction events, the existing
      // message prefix must remain byte-identical turn over turn (no per-turn KV thrash).
      const snapshots: AgentMessage[][] = [];
      const compactionTurns: number[] = [];
      let turn = 0;

      const loopRes = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Rewrite target.ts several times with hysteresis compaction",
        compactionThresholdChars: 3_500,
        compactionKeepRecentTurns: 2,
        compactionRearmDeltaChars: 4_500,
        onEvent: (ev) => {
          if (ev.type === "compaction") compactionTurns.push(ev.turn);
        },
        modelClient: async (req) => {
          snapshots.push(JSON.parse(JSON.stringify(req.messages)) as AgentMessage[]);
          turn += 1;
          if (turn <= 8) {
            const payload =
              `// turn ${turn}\n` + `export const s_${turn} = "${"x".repeat(1200)}";\n`;
            return {
              content: "",
              toolCalls: [
                {
                  id: `wt_${turn}`,
                  name: "write_file",
                  rawArguments: JSON.stringify({ path: "target.ts", content: payload }),
                  arguments: { path: "target.ts", content: payload },
                },
              ],
              usage: { promptTokens: 2_000, completionTokens: 50, totalTokens: 2_050 },
            };
          }
          return {
            content: "Rewrote target.ts.",
            toolCalls: [],
            usage: { promptTokens: 2_000, completionTokens: 25, totalTokens: 2_025 },
          };
        },
        verifier: () => ({
          ok: true,
          changedFiles: ["target.ts"],
          summary: "verified",
          output: "",
        }),
      });

      assert.equal(loopRes.status, "finished");
      assert.ok(compactionTurns.length >= 1, "at least one batch compaction sweep must fire");
      assert.ok(
        compactionTurns.length <= 3,
        `hysteresis must batch compactions instead of firing every turn (fired on turns: ${compactionTurns.join(", ")})`
      );

      // On every turn where compaction did NOT fire, the entire previous message list
      // must be a byte-identical prefix of the new message list.
      const compactionTurnSet = new Set(compactionTurns);
      let checkedByteIdenticalTurns = 0;
      for (let t = 1; t < snapshots.length; t++) {
        const turnNumber = t + 1;
        if (compactionTurnSet.has(turnNumber)) continue;
        const prev = snapshots[t - 1];
        const currPrefix = snapshots[t].slice(0, prev.length);
        assert.equal(
          JSON.stringify(currPrefix),
          JSON.stringify(prev),
          `turn ${turnNumber} (no compaction) must keep prior messages byte-identical`
        );
        checkedByteIdenticalTurns += 1;
      }
      assert.ok(
        checkedByteIdenticalTurns >= 4,
        "must verify multiple byte-identical turns between sweeps"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("8c. System prompt command guidance explicitly states commands run from web-ui (cd web-ui && ...)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-prompt-guidance-"));
    try {
      const defaultPrompt = buildAgentSystemPrompt(tmpDir);
      assert.match(defaultPrompt, /cd web-ui && npx tsc --noEmit/);
      assert.match(defaultPrompt, /cd web-ui && npx tsx --test/);

      const customPrompt = buildAgentSystemPrompt(tmpDir, {
        repoInstructions: "Custom instructions without commands.",
      });
      assert.match(customPrompt, /cd web-ui &&/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("9. Model transport via LlamaCppProvider.streamChat: stream:true, n_keep, parallel_tool_calls:true, settled sampling + DIRECT_SAMPLING_* overrides, split usage, and finish_reason length annotation", async () => {
    const createSseResponse = (lines: string[]): Response => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const line of lines) {
            controller.enqueue(encoder.encode(line));
          }
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    assert.deepEqual(DEFAULT_AGENT_SAMPLING_OPTIONS, {
      temperature: 1.0,
      top_p: 0.95,
      top_k: 20,
      min_p: 0.0,
      presence_penalty: 0,
      repetition_penalty: 1.0,
    });
    assert.equal(DEFAULT_AGENT_MAX_OUTPUT_TOKENS, 16384);
    assert.equal(resolveAgentMaxOutputTokens({}), 16384);
    assert.equal(resolveAgentMaxOutputTokens({ AGENT_MAX_OUTPUT_TOKENS: "8192" }), 8192);
    assert.equal(resolveAgentMaxOutputTokens({ DIRECT_SAMPLING_MAX_TOKENS: "4096" }), 4096);

    const overridden = resolveAgentSamplingOptions({
      DIRECT_SAMPLING_TEMPERATURE: "0.7",
      DIRECT_SAMPLING_TOP_P: "0.9",
      DIRECT_SAMPLING_TOP_K: "40",
      DIRECT_SAMPLING_MIN_P: "0.05",
      DIRECT_SAMPLING_PRESENCE_PENALTY: "0.5",
      DIRECT_SAMPLING_REPETITION_PENALTY: "1.1",
    });
    assert.deepEqual(overridden, {
      temperature: 0.7,
      top_p: 0.9,
      top_k: 40,
      min_p: 0.05,
      presence_penalty: 0.5,
      repetition_penalty: 1.1,
    });

    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};
    const client = createOpenAiModelClient({
      baseUrl: "http://127.0.0.1:9999",
      model: "unit-test-model",
      env: {},
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(url);
        capturedBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        return createSseResponse([
          'data: {"model":"unit-test-model","choices":[{"delta":{"content":"Inspecting "}}]}\n\n',
          'data: {"model":"unit-test-model","choices":[{"delta":{"content":"files."}}]}\n\n',
          'data: {"model":"unit-test-model","choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"README.md\\"}"}}]}}]}\n\n',
          'data: {"model":"unit-test-model","choices":[{"delta":{"tool_calls":[{"index":1,"id":"tc_bad","type":"function","function":{"name":"read_file","arguments":"{broken"}}]}}]}\n\n',
          'data: {"model":"unit-test-model","choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          'data: {"model":"unit-test-model","choices":[],"usage":{"prompt_tokens":111,"completion_tokens":22}}\n\n',
          "data: [DONE]\n\n",
        ]);
      }) as typeof fetch,
    });

    const turn = await client({
      messages: [
        { role: "system", content: "You are a software engineering agent working in a repo." },
        { role: "user", content: "goal" },
      ],
      tools: AGENT_TOOL_SCHEMAS,
    });

    assert.equal(capturedUrl, "http://127.0.0.1:9999/v1/chat/completions");
    assert.equal(capturedBody.stream, true, "task transport must stream via LlamaCppProvider");
    assert.equal(capturedBody.parallel_tool_calls, true, "parallel_tool_calls must be enabled");
    assert.ok(
      typeof capturedBody.n_keep === "number" && capturedBody.n_keep >= 64,
      "n_keep prefix pinning must be sent"
    );
    assert.equal(capturedBody.max_tokens, 16384);
    assert.equal(capturedBody.temperature, 1.0);
    assert.equal(capturedBody.top_p, 0.95);
    assert.equal(capturedBody.top_k, 20);
    assert.equal(capturedBody.min_p, 0.0);
    assert.equal(capturedBody.presence_penalty, 0);
    assert.equal(capturedBody.repetition_penalty, 1.0);
    assert.equal(turn.content, "Inspecting files.");
    assert.equal(turn.toolCalls.length, 2);
    assert.deepEqual(turn.toolCalls[0].arguments, { path: "README.md" });
    assert.ok(turn.toolCalls[1].parseError, "malformed tool call JSON must populate parseError");
    assert.equal(turn.usage.promptTokens, 111);
    assert.equal(turn.usage.completionTokens, 22);
    assert.equal(turn.usage.totalTokens, 133);
    assert.equal(turn.usage.cachedTokens, 0);
    assert.equal(turn.usage.reasoningTokens, 0);
    assert.equal(typeof turn.usage.durationMs, "number");
    assert.ok((turn.usage.durationMs ?? -1) >= 0);

    // Env overrides (DIRECT_SAMPLING_* + AGENT_MAX_OUTPUT_TOKENS) and finish_reason === "length" parseError annotation
    let truncatedBody: Record<string, unknown> = {};
    const truncatedClient = createOpenAiModelClient({
      baseUrl: "http://127.0.0.1:9999",
      model: "unit-test-model",
      env: {
        AGENT_MAX_OUTPUT_TOKENS: "4096",
        DIRECT_SAMPLING_TEMPERATURE: "0.7",
        DIRECT_SAMPLING_TOP_K: "40",
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        truncatedBody = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        return createSseResponse([
          'data: {"model":"unit-test-model","choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_trunc","type":"function","function":{"name":"write_file","arguments":"{\\"path\\":\\"a.ts\\",\\"content\\":\\"cut"}}]}}]}\n\n',
          'data: {"model":"unit-test-model","choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":100,"completion_tokens":4096}}\n\n',
          "data: [DONE]\n\n",
        ]);
      }) as typeof fetch,
    });

    const truncatedTurn = await truncatedClient({
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "goal" },
      ],
      tools: AGENT_TOOL_SCHEMAS,
    });

    assert.equal(truncatedBody.max_tokens, 4096);
    assert.equal(truncatedBody.temperature, 0.7);
    assert.equal(truncatedBody.top_k, 40);
    assert.equal(truncatedTurn.finishReason, "length");
    assert.equal(truncatedTurn.usage.promptTokens, 100);
    assert.equal(truncatedTurn.usage.completionTokens, 4096);
    assert.equal(truncatedTurn.usage.totalTokens, 4196);
    assert.equal(truncatedTurn.usage.cachedTokens, 0);
    assert.equal(truncatedTurn.usage.reasoningTokens, 0);
    assert.equal(typeof truncatedTurn.usage.durationMs, "number");
    assert.ok((truncatedTurn.usage.durationMs ?? -1) >= 0);
    assert.match(
      truncatedTurn.toolCalls[0].parseError || "",
      /finish_reason="length".*max_tokens=4096/,
      "truncated tool call must annotate parseError with finish_reason length"
    );
  });

  it("10. Verifier collectChangedFiles excludes node_modules segments and git-ignored paths", () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-nm-filter-"));
    try {
      git(tmpRepo, ["init"]);
      git(tmpRepo, ["config", "user.email", "agent-test@example.com"]);
      git(tmpRepo, ["config", "user.name", "Agent Test"]);
      fs.writeFileSync(
        path.join(tmpRepo, ".gitignore"),
        "node_modules/\nweb-ui/node_modules/\nignored.log\n",
        "utf8"
      );
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# init\n", "utf8");
      git(tmpRepo, ["add", "-A"]);
      git(tmpRepo, ["commit", "-m", "init"]);

      // Simulate symlink-style git status entries where a non-directory `node_modules`
      // entry is NOT matched by trailing-slash `.gitignore` rules, plus nested paths.
      fs.mkdirSync(path.join(tmpRepo, "web-ui"), { recursive: true });
      fs.writeFileSync(path.join(tmpRepo, "node_modules"), "link-placeholder", "utf8");
      fs.writeFileSync(path.join(tmpRepo, "web-ui", "node_modules"), "link-placeholder", "utf8");
      fs.writeFileSync(path.join(tmpRepo, "ignored.log"), "secret-log", "utf8");
      fs.writeFileSync(path.join(tmpRepo, "SMOKE.md"), "# ok\n", "utf8");

      const rawStatus = git(tmpRepo, ["status", "--porcelain", "-uall"]);
      assert.match(
        rawStatus,
        /node_modules/,
        "fixture git status must contain node_modules entries to prove filtering"
      );

      const collected = collectChangedFiles(tmpRepo);
      assert.deepEqual(collected, ["SMOKE.md"]);

      // Direct unit check on porcelain parsing + filtering with nested node_modules and git-ignored paths
      const parsed = parseGitStatusPorcelainPaths(
        [
          "?? node_modules",
          "?? web-ui/node_modules",
          "?? web-ui/node_modules/pkg/index.js",
          "?? packages/app/node_modules/dep/file.ts",
          "?? ignored.log",
          " M SMOKE.md",
          "?? web-ui/lib/node_modules_helper.ts",
        ].join("\n")
      );
      const filtered = filterCollectedChangedFiles(tmpRepo, parsed);
      assert.deepEqual(filtered, ["SMOKE.md", "web-ui/lib/node_modules_helper.ts"]);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("11. Verifier rejects zero-edit 'already complete' final message; accepts explicit no-changes statement or NO_CHANGES_NEEDED marker", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-zero-edit-"));
    try {
      git(tmpRepo, ["init"]);
      git(tmpRepo, ["config", "user.email", "agent-test@example.com"]);
      git(tmpRepo, ["config", "user.name", "Agent Test"]);
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# init\n", "utf8");
      git(tmpRepo, ["add", "-A"]);
      git(tmpRepo, ["commit", "-m", "init"]);

      const alreadyComplete = await verifyAgentWork({
        repoRoot: tmpRepo,
        finalMessage: "Everything looks good; the task is already complete.",
      });
      assert.equal(alreadyComplete.ok, false, "zero edits + 'already complete' must fail");

      const alreadyImplemented = await verifyAgentWork({
        repoRoot: tmpRepo,
        finalMessage: "This feature is already implemented and up to date.",
      });
      assert.equal(alreadyImplemented.ok, false, "zero edits + 'already implemented' must fail");

      const explicitStatement = await verifyAgentWork({
        repoRoot: tmpRepo,
        finalMessage: "Verified all assertions; no file changes required.",
      });
      assert.equal(explicitStatement.ok, true);
      assert.equal(explicitStatement.noChangesNeeded, true);

      const explicitMarker = await verifyAgentWork({
        repoRoot: tmpRepo,
        finalMessage: "NO_CHANGES_NEEDED: target behavior matches specification.",
      });
      assert.equal(explicitMarker.ok, true);
      assert.equal(explicitMarker.noChangesNeeded, true);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("12. Identical-call repeat breaker normalizes JSON argument whitespace jitter", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-repeat-ws-"));
    try {
      const variants = [
        '{"path":"missing.txt","start_line":1}',
        '{ "start_line" : 1 , "path" : "missing.txt" }',
        '{\n  "path": "missing.txt",\n  "start_line": 1\n}',
      ];
      let turn = 0;
      const result = await runAgentLoop({
        worktreeRoot: tmpDir,
        taskGoal: "Test whitespace jitter repeat detection",
        modelClient: async () => {
          const raw = variants[turn % variants.length];
          turn += 1;
          return {
            content: "",
            toolCalls: [
              {
                id: `rep_${turn}`,
                name: "read_file",
                rawArguments: raw,
                arguments: { path: "missing.txt", start_line: 1 },
              },
            ],
            usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
          };
        },
      });

      assert.equal(result.status, "blocked");
      assert.equal(result.turns, 3, "3 calls differing only by JSON formatting must trip breaker");
      assert.match(result.reason || "", /identical/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("13. read_file with start_line beyond file line count returns a note with total line count", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-read-oob-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "three.txt"), "line1\nline2\nline3\n", "utf8");
      const res = executeAgentTool(tmpDir, {
        id: "r_oob",
        name: "read_file",
        rawArguments: JSON.stringify({ path: "three.txt", start_line: 10 }),
        arguments: { path: "three.txt", start_line: 10 },
      });
      assert.equal(res.ok, true);
      assert.ok(res.output.length > 0, "out-of-range start_line must not return empty string");
      assert.match(res.output, /3 lines/, "note must state the file's total line count");
      assert.match(res.output, /start_line 10/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("14. Emitter: scripted run upserts one assistant ChatMessage with traces[], thought, and settled status/content on finish and block", async () => {
    const threadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-emitter-"));
    try {
      const store = new ThreadStore(threadsDir);

      // (a) Finish path
      const finishThread = store.createThread({
        id: "thread-emitter-finish",
        title: "Emitter finish test",
      });
      const finishTask: TaskManifest = {
        taskId: "task-emitter-finish",
        threadId: finishThread.id,
        goal: "Write file and verify",
        toolchain: "node:22",
        branchName: "feat/emitter-finish",
        status: "active",
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const emitFinish = createAgentStreamEmitter({
        task: finishTask,
        threadId: finishThread.id,
        threadsDirectory: threadsDir,
      });

      // Immediately after emitter creation: one streaming assistant message with empty traces/thought/content
      let thread = await store.getThread(finishThread.id);
      assert.ok(thread);
      let assistantMsgs = thread.messages.filter((m) => m.role === "assistant");
      assert.equal(assistantMsgs.length, 1, "must seed exactly one assistant ChatMessage");
      assert.equal(assistantMsgs[0].status, "streaming");
      assert.deepEqual(assistantMsgs[0].traces, []);
      assert.equal(assistantMsgs[0].thought, "");
      assert.equal(assistantMsgs[0].content, "");

      // Assistant prose -> appends to thought
      emitFinish({
        type: "assistant",
        turn: 1,
        message: "Reading existing config before editing.",
      });

      // tool_start -> running ExecutionTraceItem
      emitFinish({
        type: "tool_start",
        turn: 1,
        toolName: "write_file",
        targetPath: "web-ui/lib/demo.ts",
        message: "Running write_file (web-ui/lib/demo.ts)",
      });

      thread = await store.getThread(finishThread.id);
      assert.ok(thread);
      assistantMsgs = thread.messages.filter((m) => m.role === "assistant");
      assert.equal(assistantMsgs.length, 1);
      assert.equal(assistantMsgs[0].traces?.length, 1);
      const runningTrace = assistantMsgs[0].traces![0] as {
        tool: string;
        args: Record<string, unknown>;
        status?: string;
        timestamp: string;
      };
      assert.equal(runningTrace.tool, "write_file");
      assert.equal(runningTrace.args.path, "web-ui/lib/demo.ts");
      assert.equal(runningTrace.status, "running");
      assert.ok(runningTrace.timestamp.length > 0);

      // tool_result -> updates trace item to completed with first-line summary
      emitFinish({
        type: "tool_result",
        turn: 1,
        toolName: "write_file",
        targetPath: "web-ui/lib/demo.ts",
        ok: true,
        message: "ok: wrote web-ui/lib/demo.ts (120 bytes, 4 lines)\nextra line ignored",
      });

      // verify -> records verifier trace
      emitFinish({
        type: "verify",
        turn: 2,
        ok: true,
        message: "Verified web-ui/lib/demo.ts (1 passed, 0 failed)",
      });

      // finished -> settles status to completed and writes final summary to content
      emitFinish({
        type: "finished",
        turn: 2,
        ok: true,
        message: "Created web-ui/lib/demo.ts and verified tests pass.",
      });

      thread = await store.getThread(finishThread.id);
      assert.ok(thread);
      assistantMsgs = thread.messages.filter((m) => m.role === "assistant");
      assert.equal(assistantMsgs.length, 1, "must keep exactly one assistant ChatMessage");
      const settled = assistantMsgs[0];
      assert.equal(settled.status, "completed");
      assert.equal(settled.content, "Created web-ui/lib/demo.ts and verified tests pass.");
      assert.equal(settled.thought, "Reading existing config before editing.");
      assert.equal(settled.traces?.length, 2);
      const writeTrace = settled.traces![0] as {
        tool: string;
        result: unknown;
        status?: string;
        isError?: boolean;
      };
      assert.equal(writeTrace.tool, "write_file");
      assert.equal(writeTrace.status, "completed");
      assert.equal(writeTrace.isError, false);
      assert.equal(writeTrace.result, "ok: wrote web-ui/lib/demo.ts (120 bytes, 4 lines)");
      const verifyTrace = settled.traces![1] as {
        tool: string;
        result: unknown;
        status?: string;
        isError?: boolean;
      };
      assert.equal(verifyTrace.tool, "verifier");
      assert.equal(verifyTrace.status, "completed");
      assert.equal(verifyTrace.isError, false);
      assert.equal(verifyTrace.result, "Verified web-ui/lib/demo.ts (1 passed, 0 failed)");

      // task.journal must only contain terminal milestones, not per-turn tool/assistant strings
      assert.equal(
        finishTask.journal.some(
          (j) => j.action === "agent:tool_result" || j.action === "agent:assistant"
        ),
        false,
        "per-turn strings must not be pushed into task.journal"
      );
      assert.equal(
        finishTask.journal.some((j) => j.action === "agent:finished"),
        true,
        "terminal finished milestone must remain in task.journal"
      );

      // (b) Block path
      const blockThread = store.createThread({
        id: "thread-emitter-block",
        title: "Emitter block test",
      });
      const blockTask: TaskManifest = {
        taskId: "task-emitter-block",
        threadId: blockThread.id,
        goal: "Fail verification",
        toolchain: "node:22",
        branchName: "feat/emitter-block",
        status: "active",
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const emitBlock = createAgentStreamEmitter({
        task: blockTask,
        threadId: blockThread.id,
        threadsDirectory: threadsDir,
      });

      emitBlock({
        type: "tool_start",
        turn: 1,
        toolName: "run_command",
        message: "Running run_command",
      });
      emitBlock({
        type: "tool_result",
        turn: 1,
        toolName: "run_command",
        ok: false,
        message: "exit=1\nTS2322: Type error",
      });
      emitBlock({
        type: "blocked",
        turn: 1,
        ok: false,
        message: "Verification failed 3/3 times: typecheck errors remain.",
      });

      const settledBlockThread = await store.getThread(blockThread.id);
      assert.ok(settledBlockThread);
      const blockAssistantMsgs = settledBlockThread.messages.filter((m) => m.role === "assistant");
      assert.equal(blockAssistantMsgs.length, 1);
      const blockMsg = blockAssistantMsgs[0];
      assert.equal(blockMsg.status, "completed");
      assert.equal(blockMsg.content, "Verification failed 3/3 times: typecheck errors remain.");
      assert.equal(blockMsg.traces?.length, 1);
      const errTrace = blockMsg.traces![0] as {
        tool: string;
        status?: string;
        isError?: boolean;
        result: unknown;
      };
      assert.equal(errTrace.tool, "run_command");
      assert.equal(errTrace.status, "error");
      assert.equal(errTrace.isError, true);
      assert.equal(errTrace.result, "exit=1");
      assert.equal(
        blockTask.journal.some((j) => j.action === "agent:blocked"),
        true,
        "terminal blocked milestone must remain in task.journal"
      );
    } finally {
      fs.rmSync(threadsDir, { recursive: true, force: true });
    }
  });

  it("15. Convergence replay: failing TS test + 5 varied read-only commands triggers real runTestGate on turn 6, feeds failure to turn 7, edits, and finishes on turn 8", async () => {
    const fixture = createRealTempWorktree("agent-convergence-replay");
    try {
      const commitsBefore = Number(git(fixture.worktreeRoot, ["rev-list", "--count", "HEAD"]));
      const events: AgentLoopEvent[] = [];
      let step = 0;
      let turn7UserMessage = "";

      const failingTestContent = [
        'import { describe, it } from "node:test";',
        'import assert from "node:assert/strict";',
        'import { parseLabel } from "../lib/toolParser";',
        "",
        'describe("convergence replay", () => {',
        '  it("trims labels cleanly", () => {',
        '    assert.equal(parseLabel(" ok "), "WRONG_EXPECTED");',
        "  });",
        "});",
        "",
      ].join("\n");

      const modelClient: AgentModelClient = async (req) => {
        step += 1;
        if (step === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "conv_write",
                name: "write_file",
                rawArguments: JSON.stringify({
                  path: "web-ui/tests/convergenceReplay.test.ts",
                  content: failingTestContent,
                }),
                arguments: {
                  path: "web-ui/tests/convergenceReplay.test.ts",
                  content: failingTestContent,
                },
              },
            ],
            usage: { promptTokens: 300, completionTokens: 60, totalTokens: 360 },
          };
        }
        if (step >= 2 && step <= 6) {
          const n = step - 1;
          return {
            content: "",
            toolCalls: [
              {
                id: `conv_echo_${n}`,
                name: "run_command",
                rawArguments: JSON.stringify({ command: `echo ${n}` }),
                arguments: { command: `echo ${n}` },
              },
            ],
            usage: { promptTokens: 400, completionTokens: 20, totalTokens: 420 },
          };
        }
        if (step === 7) {
          const lastMsg = req.messages[req.messages.length - 1];
          assert.equal(lastMsg.role, "user", "turn 7 must receive auto-verification user feedback");
          turn7UserMessage = typeof lastMsg.content === "string" ? lastMsg.content : "";

          return {
            content: "",
            toolCalls: [
              {
                id: "conv_fix",
                name: "edit_file",
                rawArguments: JSON.stringify({
                  path: "web-ui/tests/convergenceReplay.test.ts",
                  old_string: 'assert.equal(parseLabel(" ok "), "WRONG_EXPECTED");',
                  new_string: 'assert.equal(parseLabel(" ok "), "ok");',
                }),
                arguments: {
                  path: "web-ui/tests/convergenceReplay.test.ts",
                  old_string: 'assert.equal(parseLabel(" ok "), "WRONG_EXPECTED");',
                  new_string: 'assert.equal(parseLabel(" ok "), "ok");',
                },
              },
            ],
            usage: { promptTokens: 500, completionTokens: 40, totalTokens: 540 },
          };
        }
        return {
          content: "",
          toolCalls: [
            {
              id: "conv_finish",
              name: "finish",
              rawArguments: JSON.stringify({
                summary: "Added and fixed web-ui/tests/convergenceReplay.test.ts.",
              }),
              arguments: {
                summary: "Added and fixed web-ui/tests/convergenceReplay.test.ts.",
              },
            },
          ],
          usage: { promptTokens: 550, completionTokens: 25, totalTokens: 575 },
        };
      };

      const result = await runAgentLoop({
        worktreeRoot: fixture.worktreeRoot,
        taskGoal: "Add convergenceReplay.test.ts and ensure all tests pass.",
        modelClient,
        onEvent: (ev) => events.push(ev),
      });

      const commitsAfter = Number(git(fixture.worktreeRoot, ["rev-list", "--count", "HEAD"]));
      assert.equal(result.status, "finished", `Expected finished, got: ${result.reason}`);
      assert.equal(result.turns, 8);
      assert.equal(commitsAfter, commitsBefore, "agent loop must create ZERO git commits");
      assert.ok(result.changedFiles.includes("web-ui/tests/convergenceReplay.test.ts"));
      assert.equal(result.verifierTestGatePassed, true);

      const verifyEvents = events.filter((e) => e.type === "verify");
      assert.equal(
        verifyEvents.length,
        2,
        "expected staleness verify on turn 6 + finish on turn 8"
      );
      assert.equal(verifyEvents[0].turn, 6);
      assert.equal(verifyEvents[0].ok, false);
      assert.equal(verifyEvents[1].turn, 8);
      assert.equal(verifyEvents[1].ok, true);

      assert.match(
        turn7UserMessage,
        /^AUTO-VERIFICATION FAILED \(no file edits for 5 turns; attempt 1\/3\):/
      );
      assert.match(
        turn7UserMessage,
        /WRONG_EXPECTED/,
        "staleness failure message must include exact failing assertion from real runTestGate"
      );
      assert.match(turn7UserMessage, /Fix the failing check above or call finish\.$/);
    } finally {
      fixture.cleanup();
    }
  });

  it("16. Stuck run blocks early: broken TS file + varied trivial commands across 3 forced-verification cycles parks blocked well before maxTurns with real tsc diagnostic and intact file", async () => {
    const fixture = createRealTempWorktree("agent-stuck-blocks");
    try {
      const commitsBefore = Number(git(fixture.worktreeRoot, ["rev-list", "--count", "HEAD"]));
      const events: AgentLoopEvent[] = [];
      let step = 0;

      const brokenSource =
        'export const brokenCount: number = "still-not-a-number";\nexport function parseLabel(input: string): string {\n  return input.trim();\n}\n';

      const modelClient: AgentModelClient = async () => {
        step += 1;
        if (step === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "stuck_write",
                name: "write_file",
                rawArguments: JSON.stringify({
                  path: "web-ui/lib/toolParser.ts",
                  content: brokenSource,
                }),
                arguments: {
                  path: "web-ui/lib/toolParser.ts",
                  content: brokenSource,
                },
              },
            ],
            usage: { promptTokens: 250, completionTokens: 45, totalTokens: 295 },
          };
        }
        return {
          content: "",
          toolCalls: [
            {
              id: `stuck_cmd_${step}`,
              name: "run_command",
              rawArguments: JSON.stringify({ command: `echo probe_${step}` }),
              arguments: { command: `echo probe_${step}` },
            },
          ],
          usage: { promptTokens: 300, completionTokens: 20, totalTokens: 320 },
        };
      };

      const result = await runAgentLoop({
        worktreeRoot: fixture.worktreeRoot,
        taskGoal: "Update web-ui/lib/toolParser.ts without fixing the type error.",
        modelClient,
        onEvent: (ev) => events.push(ev),
      });

      const commitsAfter = Number(git(fixture.worktreeRoot, ["rev-list", "--count", "HEAD"]));
      assert.equal(result.status, "blocked");
      assert.equal(result.turns, 16, "turn 1 write + 3 cycles x 5 stale turns = 16 turns");
      assert.equal(commitsAfter, commitsBefore, "agent loop must create ZERO git commits");

      const verifyEvents = events.filter((e) => e.type === "verify");
      assert.equal(verifyEvents.length, 3, "verifyFailures === 3 must park blocked");
      assert.deepEqual(
        verifyEvents.map((e) => e.turn),
        [6, 11, 16]
      );
      assert.ok(verifyEvents.every((e) => e.ok === false));

      assert.match(
        result.reason || "",
        /TS2322|not assignable to type 'number'/,
        "blocked reason must contain the real tsc diagnostic"
      );
      assert.ok(result.changedFiles.includes("web-ui/lib/toolParser.ts"));
      assert.equal(
        fs.readFileSync(path.join(fixture.worktreeRoot, "web-ui", "lib", "toolParser.ts"), "utf8"),
        brokenSource,
        "on-disk file must remain intact on block"
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("17. Trivial task via finish: turn 1 write_file(SMOKE.md), turn 2 finish -> status finished in 2 turns, real runTestGate passes, zero in-loop commits", async () => {
    const fixture = createRealTempWorktree("agent-finish-smoke");
    try {
      const commitsBefore = Number(git(fixture.worktreeRoot, ["rev-list", "--count", "HEAD"]));
      const events: AgentLoopEvent[] = [];
      let step = 0;

      const modelClient: AgentModelClient = async () => {
        step += 1;
        if (step === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "fin_smoke_write",
                name: "write_file",
                rawArguments: JSON.stringify({ path: "SMOKE.md", content: "ok\n" }),
                arguments: { path: "SMOKE.md", content: "ok\n" },
              },
            ],
            usage: { promptTokens: 250, completionTokens: 30, totalTokens: 280 },
          };
        }
        return {
          content: "",
          toolCalls: [
            {
              id: "fin_smoke_done",
              name: "finish",
              rawArguments: JSON.stringify({ summary: "Created SMOKE.md" }),
              arguments: { summary: "Created SMOKE.md" },
            },
          ],
          usage: { promptTokens: 300, completionTokens: 20, totalTokens: 320 },
        };
      };

      const result = await runAgentLoop({
        worktreeRoot: fixture.worktreeRoot,
        taskGoal: "Create SMOKE.md containing ok.",
        modelClient,
        onEvent: (ev) => events.push(ev),
      });

      const commitsAfter = Number(git(fixture.worktreeRoot, ["rev-list", "--count", "HEAD"]));
      assert.equal(result.status, "finished", `Expected finished, got: ${result.reason}`);
      assert.equal(result.turns, 2);
      assert.equal(result.finalMessage, "Created SMOKE.md");
      assert.ok(result.changedFiles.includes("SMOKE.md"));
      assert.equal(fs.readFileSync(path.join(fixture.worktreeRoot, "SMOKE.md"), "utf8"), "ok\n");
      assert.equal(commitsAfter, commitsBefore, "agent loop must create ZERO git commits");

      const verifyEvent = events.find((e) => e.type === "verify");
      assert.ok(verifyEvent, "verify event must be emitted");
      assert.equal(verifyEvent.ok, true, "real runTestGate must pass");
      assert.match(verifyEvent.message, /1 passed, 0 failed/);

      const finishedEvent = events.find((e) => e.type === "finished");
      assert.ok(finishedEvent, "finished event must be emitted");
      assert.equal(finishedEvent.message, "Created SMOKE.md");
    } finally {
      fixture.cleanup();
    }
  });

  it("18. Convergence mechanics: finish schema/pairing/no_changes_needed, untracked byte snapshot hashing, idle block at 12 turns, and shared maxVerifyFailures", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-conv-unit-"));
    try {
      git(tmpRepo, ["init"]);
      git(tmpRepo, ["config", "user.email", "agent-test@example.com"]);
      git(tmpRepo, ["config", "user.name", "Agent Test"]);
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# init\n", "utf8");
      git(tmpRepo, ["add", "-A"]);
      git(tmpRepo, ["commit", "-m", "init"]);

      // (a) Schema surface: 5 original tools untouched + 6th finish tool; Completion prompt mentions finish
      assert.deepEqual(
        AGENT_TOOL_SCHEMAS.map((s) => s.function.name),
        ["read_file", "edit_file", "write_file", "search_files", "run_command", "finish"]
      );
      const finishSchema = AGENT_TOOL_SCHEMAS[5].function.parameters;
      assert.deepEqual(finishSchema.required, ["summary"]);
      assert.equal(finishSchema.additionalProperties, false);
      assert.match(buildAgentSystemPrompt(tmpRepo), /Completion:\n.*finish tool/i);

      // (b) computeWorktreeSnapshotHash hashes untracked file bytes and deletions
      const cleanHash = computeWorktreeSnapshotHash(tmpRepo);
      const untrackedPath = path.join(tmpRepo, "untracked.txt");
      fs.writeFileSync(untrackedPath, "v1\n", "utf8");
      const v1Hash = computeWorktreeSnapshotHash(tmpRepo);
      assert.notEqual(v1Hash, cleanHash, "adding untracked file must change snapshot hash");
      fs.writeFileSync(untrackedPath, "v2-updated\n", "utf8");
      const v2Hash = computeWorktreeSnapshotHash(tmpRepo);
      assert.notEqual(v2Hash, v1Hash, "editing untracked file bytes must change snapshot hash");
      fs.unlinkSync(untrackedPath);
      assert.equal(computeWorktreeSnapshotHash(tmpRepo), cleanHash);

      // Tracked deletion produces a distinct hash from clean worktree
      fs.unlinkSync(path.join(tmpRepo, "README.md"));
      const deletedHash = computeWorktreeSnapshotHash(tmpRepo);
      assert.notEqual(deletedHash, cleanHash, "deleting tracked file must change snapshot hash");
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# init\n", "utf8");

      // (c) finish executes non-finish calls in the same turn first, pairs tool_call_id on failure, and supports no_changes_needed
      const pairedVerifyOutputs: string[] = [];
      let finishFailTurn = 0;
      let verifyInvocations = 0;
      const finishRetryRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "Write note then finish",
        modelClient: async (req) => {
          finishFailTurn += 1;
          if (finishFailTurn === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "same_turn_write",
                  name: "write_file",
                  rawArguments: JSON.stringify({ path: "same.txt", content: "v1\n" }),
                  arguments: { path: "same.txt", content: "v1\n" },
                },
                {
                  id: "same_turn_finish",
                  name: "finish",
                  rawArguments: JSON.stringify({ summary: "Wrote same.txt" }),
                  arguments: { summary: "Wrote same.txt" },
                },
              ],
              usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
            };
          }
          const finishToolMsg = req.messages.find(
            (m): m is Extract<AgentMessage, { role: "tool" }> =>
              m.role === "tool" && m.tool_call_id === "same_turn_finish"
          );
          assert.ok(finishToolMsg, "finish failure must append role:tool response for finish id");
          pairedVerifyOutputs.push(finishToolMsg.content);
          return {
            content: "",
            toolCalls: [
              {
                id: "retry_finish",
                name: "finish",
                rawArguments: JSON.stringify({ summary: "Verified same.txt" }),
                arguments: { summary: "Verified same.txt" },
              },
            ],
            usage: { promptTokens: 120, completionTokens: 15, totalTokens: 135 },
          };
        },
        verifier: () => {
          verifyInvocations += 1;
          assert.equal(
            fs.existsSync(path.join(tmpRepo, "same.txt")),
            true,
            "non-finish tool calls in the same turn must execute before verify"
          );
          if (verifyInvocations === 1) {
            return {
              ok: false,
              changedFiles: ["same.txt"],
              summary: "first check failed",
              output: "CHECK_FAIL_1",
            };
          }
          return {
            ok: true,
            changedFiles: ["same.txt"],
            summary: "verified",
            output: "",
          };
        },
      });
      assert.equal(finishRetryRes.status, "finished");
      assert.equal(finishRetryRes.turns, 2);
      assert.match(
        pairedVerifyOutputs[0],
        /VERIFICATION FAILED \(attempt 1\/3\):[\s\S]*CHECK_FAIL_1/
      );
      fs.unlinkSync(path.join(tmpRepo, "same.txt"));

      // finish with no_changes_needed: true passes real verifyAgentWork on clean worktree
      const noChangesRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "Inspect repo; no changes required.",
        modelClient: async () => ({
          content: "",
          toolCalls: [
            {
              id: "fin_no_changes",
              name: "finish",
              rawArguments: JSON.stringify({
                summary: "Already satisfied.",
                no_changes_needed: true,
              }),
              arguments: { summary: "Already satisfied.", no_changes_needed: true },
            },
          ],
          usage: { promptTokens: 80, completionTokens: 15, totalTokens: 95 },
        }),
      });
      assert.equal(noChangesRes.status, "finished");
      assert.equal(noChangesRes.noChangesNeeded, true);
      assert.deepEqual(noChangesRes.changedFiles, []);

      // (d) Trigger B: idleBlockTurns (24) consecutive idle turns with 0 changed files blocks early
      let idleStep = 0;
      const idleBlockRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "Spin without producing any edits",
        modelClient: async () => {
          idleStep += 1;
          return {
            content: "",
            toolCalls: [
              {
                id: `idle_${idleStep}`,
                name: "run_command",
                rawArguments: JSON.stringify({ command: `echo idle_${idleStep}` }),
                arguments: { command: `echo idle_${idleStep}` },
              },
            ],
            usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
          };
        },
      });
      assert.equal(idleBlockRes.status, "blocked");
      assert.equal(idleBlockRes.turns, DEFAULT_AGENT_IDLE_BLOCK_TURNS);
      assert.equal(
        idleBlockRes.reason,
        `No worktree changes produced after ${DEFAULT_AGENT_IDLE_BLOCK_TURNS} consecutive turns.`
      );
      assert.deepEqual(idleBlockRes.changedFiles, []);

      // (e) Shared maxVerifyFailures (3) across staleness + finish + zero-tool-call
      let mixedStep = 0;
      let mixedVerifyCount = 0;
      const mixedRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "Fail across all three verification triggers",
        staleTurns: 2,
        modelClient: async () => {
          mixedStep += 1;
          if (mixedStep === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "m_write",
                  name: "write_file",
                  rawArguments: JSON.stringify({ path: "mixed.txt", content: "bad\n" }),
                  arguments: { path: "mixed.txt", content: "bad\n" },
                },
              ],
              usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
            };
          }
          if (mixedStep === 2 || mixedStep === 3) {
            // 2 stale turns -> staleness trigger fires failure #1 on turn 3
            return {
              content: "",
              toolCalls: [
                {
                  id: `m_cmd_${mixedStep}`,
                  name: "run_command",
                  rawArguments: JSON.stringify({ command: `echo m_${mixedStep}` }),
                  arguments: { command: `echo m_${mixedStep}` },
                },
              ],
              usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
            };
          }
          if (mixedStep === 4) {
            // finish trigger fires failure #2 on turn 4
            return {
              content: "",
              toolCalls: [
                {
                  id: "m_finish",
                  name: "finish",
                  rawArguments: JSON.stringify({ summary: "Attempt finish" }),
                  arguments: { summary: "Attempt finish" },
                },
              ],
              usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
            };
          }
          // zero-tool-call fallback fires failure #3 on turn 5 -> blocks
          return {
            content: "Stopping now.",
            toolCalls: [],
            usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
          };
        },
        verifier: () => {
          mixedVerifyCount += 1;
          return {
            ok: false,
            changedFiles: ["mixed.txt"],
            summary: `mixed fail ${mixedVerifyCount}`,
            output: `MIXED_DIAGNOSTIC_${mixedVerifyCount}`,
          };
        },
      });
      assert.equal(mixedRes.status, "blocked");
      assert.equal(mixedRes.turns, 5);
      assert.equal(mixedVerifyCount, 3);
      assert.match(mixedRes.reason || "", /MIXED_DIAGNOSTIC_3/);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("HOST scope bypasses git worktree change gate and counts host diffs/evidence artifacts; PROJECT scope remains unchanged", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-host-scope-gate-"));
    const tmpCheckpoints = fs.mkdtempSync(path.join(os.tmpdir(), "agent-host-scope-cp-"));
    try {
      git(tmpRepo, ["init"]);
      git(tmpRepo, ["config", "user.email", "agent-test@example.com"]);
      git(tmpRepo, ["config", "user.name", "Agent Test"]);
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# init\n", "utf8");
      git(tmpRepo, ["add", "-A"]);
      git(tmpRepo, ["commit", "-m", "init"]);
      // 1. HOST scope: 14 consecutive turns with 0 git worktree changes does NOT block at 12 turns,
      // and host file diffs / evidence artifacts count as progress and completion evidence.
      let hostStep = 0;
      const dynamicHostDiffs: string[] = [];
      const hostRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "Build game files in external workspace D:\\external-workspace\\game-project",
        scope: "HOST",
        hostAccess: true,
        evidenceArtifacts: {
          screenshots: ["D:/external-workspace/game-project/gameplay.png"],
        },
        collectHostEvidence: () => dynamicHostDiffs,
        modelClient: async () => {
          hostStep += 1;
          if (hostStep === 5) {
            dynamicHostDiffs.push("D:/external-workspace/game-project/index.html");
          }
          if (hostStep <= DEFAULT_AGENT_IDLE_BLOCK_TURNS + 2) {
            return {
              content: "",
              toolCalls: [
                {
                  id: `host_cmd_${hostStep}`,
                  name: "run_command",
                  rawArguments: JSON.stringify({ command: `echo host_step_${hostStep}` }),
                  arguments: { command: `echo host_step_${hostStep}` },
                },
              ],
              usage: { promptTokens: 60, completionTokens: 15, totalTokens: 75 },
            };
          }
          return {
            content: "",
            toolCalls: [
              {
                id: "host_finish",
                name: "finish",
                rawArguments: JSON.stringify({
                  summary:
                    "Updated game assets in D:\\external-workspace\\game-project and verified gameplay screenshot.",
                }),
                arguments: {
                  summary:
                    "Updated game assets in D:\\external-workspace\\game-project and verified gameplay screenshot.",
                },
              },
            ],
            usage: { promptTokens: 60, completionTokens: 20, totalTokens: 80 },
          };
        },
      });
      // Gate now runs on HOST: 0 git worktree changes without no_changes_needed fails verification.
      assert.equal(hostRes.status, "blocked");
      assert.match(
        hostRes.verifierSummary || hostRes.reason || "",
        /no file changes detected|verification/i
      );

      // 2. HOST scope still enforces maxIdenticalRepeats anti-loop guard.
      const hostLoopRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "HOST task stuck repeating identical tool call",
        scope: "HOST",
        hostAccess: true,
        modelClient: async () => ({
          content: "",
          toolCalls: [
            {
              id: "dup_host_cmd",
              name: "run_command",
              rawArguments: JSON.stringify({ command: "echo stuck" }),
              arguments: { command: "echo stuck" },
            },
          ],
          usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
        }),
      });
      assert.equal(hostLoopRes.status, "blocked");
      assert.match(
        hostLoopRes.reason || "",
        /Identical tool-call set repeated 3 consecutive turns/
      );

      // 3. PROJECT scope remains unchanged: 12 turns with 0 worktree changes still blocks.
      let projectStep = 0;
      const projectIdleRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "PROJECT task spinning without worktree edits",
        scope: "PROJECT",
        hostAccess: false,
        modelClient: async () => {
          projectStep += 1;
          return {
            content: "",
            toolCalls: [
              {
                id: `proj_cmd_${projectStep}`,
                name: "run_command",
                rawArguments: JSON.stringify({ command: `echo proj_${projectStep}` }),
                arguments: { command: `echo proj_${projectStep}` },
              },
            ],
            usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
          };
        },
      });
      assert.equal(projectIdleRes.status, "blocked");
      assert.equal(projectIdleRes.turns, DEFAULT_AGENT_IDLE_BLOCK_TURNS);
      assert.equal(
        projectIdleRes.reason,
        `No worktree changes produced after ${DEFAULT_AGENT_IDLE_BLOCK_TURNS} consecutive turns.`
      );

      // 4. PROJECT scope finish on clean worktree without no_changes_needed still fails verifyAgentWork.
      const projectVerifyRes = await verifyAgentWork({
        repoRoot: tmpRepo,
        scope: "PROJECT",
        finalMessage: "Claimed work done without editing repo files.",
      });
      assert.equal(projectVerifyRes.ok, false);
      assert.match(projectVerifyRes.summary, /no file changes detected/i);

      // 5. Supervisor end-to-end: HOST task with evidenceRequired:true and host evidenceArtifacts
      // completes cleanly across >12 turns with 0 git worktree changes.
      const supervisor = new OvernightSupervisor({ checkpointDirectory: tmpCheckpoints });
      let supStep = 0;
      const hostTask: TaskManifest = {
        taskId: "task-host-gate-e2e",
        goal: "Update external game workspace",
        toolchain: "node:22",
        scope: "HOST",
        hostAccess: true,
        evidenceRequired: true,
        evidenceArtifacts: {
          files: ["D:/external-workspace/game-project/game.js"],
          screenshots: ["D:/external-workspace/game-project/title.png"],
        },
        branchName: "feat/host-gate-e2e",
        status: "active",
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        enableGitOps: false,
      };
      const completedHostTask = await supervisor.executeTaskWithRecovery(hostTask, {
        repoRoot: tmpRepo,
        agentModelClient: async () => {
          supStep += 1;
          if (supStep === 5) {
            hostTask.evidenceArtifacts = {
              ...hostTask.evidenceArtifacts,
              files: [
                ...(hostTask.evidenceArtifacts?.files || []),
                "D:/external-workspace/game-project/progress.md",
              ],
            };
          }
          if (supStep <= DEFAULT_AGENT_IDLE_BLOCK_TURNS + 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: `sup_host_${supStep}`,
                  name: "run_command",
                  rawArguments: JSON.stringify({ command: `echo sup_host_${supStep}` }),
                  arguments: { command: `echo sup_host_${supStep}` },
                },
              ],
              usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 },
            };
          }
          return {
            content: "",
            toolCalls: [
              {
                id: "sup_host_finish",
                name: "finish",
                rawArguments: JSON.stringify({
                  summary: "Updated game.js and verified title.png in external workspace.",
                }),
                arguments: {
                  summary: "Updated game.js and verified title.png in external workspace.",
                },
              },
            ],
            usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65 },
          };
        },
      });
      assert.equal(completedHostTask.status, "blocked");

      // 6. Supervisor end-to-end: HOST task with evidenceRequired:true and NO evidence artifacts
      // does not block on worktree changes, and transitions to needs-evidence.
      const missingEvidenceHostTask: TaskManifest = {
        ...hostTask,
        taskId: "task-host-needs-evidence-e2e",
        evidenceArtifacts: undefined,
        journal: [],
        status: "active",
      };
      const needsEvidenceTask = await supervisor.executeTaskWithRecovery(missingEvidenceHostTask, {
        repoRoot: tmpRepo,
        agentModelClient: async () => ({
          content: "",
          toolCalls: [
            {
              id: "sup_host_no_ev_finish",
              name: "finish",
              rawArguments: JSON.stringify({ summary: "Finished host command." }),
              arguments: { summary: "Finished host command." },
            },
          ],
          usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
        }),
      });
      assert.equal(needsEvidenceTask.status, "blocked");
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
      fs.rmSync(tmpCheckpoints, { recursive: true, force: true });
    }
  });

  it("HOST direct executor exposes host bridge tools and prompt guidance, routes host calls to bridge not container, and denies PROJECT/scheduled/subagent/disabled", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-host-tools-wire-"));
    const tmpSettings = fs.mkdtempSync(path.join(os.tmpdir(), "agent-host-tools-settings-"));
    const tmpCheckpoints = fs.mkdtempSync(path.join(os.tmpdir(), "agent-host-tools-cp-"));
    const tmpThreads = fs.mkdtempSync(path.join(os.tmpdir(), "agent-host-tools-threads-"));
    const origSettingsDir = process.env.SETTINGS_DIR;

    try {
      process.env.SETTINGS_DIR = tmpSettings;
      resetHostSettingsCache();
      setHostSettings({ hostAccessEnabled: true });

      git(tmpRepo, ["init"]);
      git(tmpRepo, ["config", "user.email", "agent-test@example.com"]);
      git(tmpRepo, ["config", "user.name", "Agent Test"]);
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# init\n", "utf8");
      git(tmpRepo, ["add", "-A"]);
      git(tmpRepo, ["commit", "-m", "init"]);

      // 1. HOST + hostAccess:true + settings enabled -> tool list includes host bridge tools,
      // system prompt states Windows host workspace path is real via host tools and container is not host,
      // and host tool calls route to the host bridge executor rather than the container filesystem.
      let seenHostToolNames: string[] = [];
      let seenHostSystemPrompt = "";
      const bridgeCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
      const observedToolOutputs: string[] = [];
      let hostTurn = 0;

      const hostRun = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "Inspect and update D:\\external-workspace\\candy-valley\\index.html",
        scope: "HOST",
        hostAccess: true,
        hostToolExecutor: async (tool, args) => {
          bridgeCalls.push({ tool, args });
          if (tool === "host_list_dir") {
            return {
              success: true,
              items: [{ name: "index.html", isDirectory: false, length: 42 }],
            };
          }
          if (tool === "host_read_file") {
            return { success: true, content: "<h1>Old Title</h1>" };
          }
          if (tool === "host_write_file") {
            return {
              success: true,
              path: String(args.path),
              preImageExists: true,
              preImageContent: "<h1>Old Title</h1>",
            };
          }
          if (tool === "host_run_powershell") {
            return { success: true, exitCode: 0, output: "WINDOWS_HOST_OK" };
          }
          return { success: false, error: `unexpected tool ${tool}` };
        },
        modelClient: async (req) => {
          hostTurn += 1;
          if (hostTurn === 1) {
            seenHostToolNames = req.tools.map((t) => t.function.name);
            seenHostSystemPrompt =
              req.messages[0]?.role === "system" ? req.messages[0].content : "";
            return {
              content: "",
              toolCalls: [
                {
                  id: "h1",
                  name: "host_list_dir",
                  rawArguments: JSON.stringify({ path: "D:\\external-workspace\\candy-valley" }),
                  arguments: { path: "D:\\external-workspace\\candy-valley" },
                },
                {
                  id: "h2",
                  name: "host_read_file",
                  rawArguments: JSON.stringify({
                    path: "D:\\external-workspace\\candy-valley\\index.html",
                  }),
                  arguments: { path: "D:\\external-workspace\\candy-valley\\index.html" },
                },
                {
                  id: "h3",
                  name: "host_write_file",
                  rawArguments: JSON.stringify({
                    path: "D:\\external-workspace\\candy-valley\\index.html",
                    content: "<h1>Candy Valley</h1>\n",
                  }),
                  arguments: {
                    path: "D:\\external-workspace\\candy-valley\\index.html",
                    content: "<h1>Candy Valley</h1>\n",
                  },
                },
                {
                  id: "h4",
                  name: "host_run_powershell",
                  rawArguments: JSON.stringify({ command: "Write-Output 'WINDOWS_HOST_OK'" }),
                  arguments: { command: "Write-Output 'WINDOWS_HOST_OK'" },
                },
                {
                  id: "h5",
                  name: "host_delete_path",
                  rawArguments: JSON.stringify({
                    path: "D:\\external-workspace\\candy-valley\\index.html",
                  }),
                  arguments: { path: "D:\\external-workspace\\candy-valley\\index.html" },
                },
              ],
              usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 },
            };
          }
          for (const m of req.messages) {
            if (m.role === "tool") observedToolOutputs.push(m.content);
          }
          return {
            content: "",
            toolCalls: [
              {
                id: "h_finish",
                name: "finish",
                rawArguments: JSON.stringify({
                  summary: "Updated index.html on the Windows host via host bridge tools.",
                }),
                arguments: {
                  summary: "Updated index.html on the Windows host via host bridge tools.",
                },
              },
            ],
            usage: { promptTokens: 90, completionTokens: 20, totalTokens: 110 },
          };
        },
      });

      // Gate now runs on HOST: 0 git worktree changes without no_changes_needed fails verification.
      assert.equal(hostRun.status, "blocked");
      assert.deepEqual(
        seenHostToolNames,
        [...MINIMAL_HOST_AGENT_TOOL_NAMES, ...Array.from(WEB_RESEARCH_AGENT_TOOL_NAMES), "finish"],
        "HOST direct executor must expose minimal host powershell/read/write + Layer 1-2 web research + finish tool surface only"
      );
      assert.equal(
        seenHostToolNames.some((n) =>
          ["read_file", "edit_file", "write_file", "search_files", "run_command"].includes(n)
        ),
        false,
        "HOST direct executor must NOT mix container tools into the HOST tool surface"
      );
      assert.match(seenHostSystemPrompt, /Windows host/i);
      assert.match(seenHostSystemPrompt, /container filesystem.*NOT the Windows host/i);
      assert.match(seenHostSystemPrompt, /progress file/i);
      assert.match(seenHostSystemPrompt, /evidence/i);
      const nonProbeBridgeCalls = bridgeCalls.filter(
        (c) =>
          !(
            c.tool === "host_run_powershell" &&
            typeof c.args.command === "string" &&
            c.args.command.includes("ConvertTo-Json")
          )
      );
      assert.deepEqual(
        nonProbeBridgeCalls.map((c) => c.tool),
        ["host_list_dir", "host_read_file", "host_write_file", "host_run_powershell"],
        "Non-destructive host tool calls must route to host bridge; destructive host_delete_path must be blocked before bridge"
      );
      // Also verify direct executeAgentHostTool safety block on destructive host_delete_path
      const directDeleteBlocked = await executeAgentHostTool(
        {
          id: "del_check",
          name: "host_delete_path",
          rawArguments: JSON.stringify({
            path: "D:\\external-workspace\\candy-valley\\index.html",
          }),
          arguments: { path: "D:\\external-workspace\\candy-valley\\index.html" },
        },
        { hostToolsEnabled: true }
      );
      assert.equal(directDeleteBlocked.blocked, true);
      assert.match(directDeleteBlocked.output, /^BLOCKED by safety policy:/);
      assert.equal(bridgeCalls[2].args.path, "D:\\external-workspace\\candy-valley\\index.html");
      assert.ok(
        observedToolOutputs.some((out) => out.includes("WINDOWS_HOST_OK")),
        "Bridge stdout must be returned to the model"
      );
      assert.ok(
        observedToolOutputs.some((out) => out.startsWith("BLOCKED by safety policy:")),
        "Destructive host_delete_path must be blocked by safety policy"
      );
      assert.deepEqual(
        fs.readdirSync(tmpRepo).filter((f) => f !== ".git"),
        ["README.md"],
        "Host tool calls must NOT write into the container worktree"
      );

      // 2. PROJECT scope does NOT include host tools (even if hostAccess:true) and prompt is unchanged.
      let seenProjectToolNames: string[] = [];
      let seenProjectSystemPrompt = "";
      let projectBridgeCalled = false;
      const projectRun = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "Inspect repo in PROJECT scope",
        scope: "PROJECT",
        hostAccess: true,
        hostToolExecutor: async () => {
          projectBridgeCalled = true;
          return { success: true };
        },
        modelClient: async (req) => {
          seenProjectToolNames = req.tools.map((t) => t.function.name);
          seenProjectSystemPrompt =
            req.messages[0]?.role === "system" ? req.messages[0].content : "";
          return {
            content: "",
            toolCalls: [
              {
                id: "p_finish",
                name: "finish",
                rawArguments: JSON.stringify({
                  summary: "No changes needed",
                  no_changes_needed: true,
                }),
                arguments: { summary: "No changes needed", no_changes_needed: true },
              },
            ],
            usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65 },
          };
        },
      });
      assert.equal(projectRun.status, "finished");
      assert.equal(projectBridgeCalled, false);
      assert.equal(
        seenProjectToolNames.some((n) => HOST_AGENT_TOOL_NAMES.has(n)),
        false,
        "PROJECT task tool list must NOT include host tools"
      );
      assert.equal(
        seenProjectSystemPrompt,
        buildAgentSystemPrompt(tmpRepo),
        "PROJECT system prompt must remain unchanged"
      );

      // 3. Scheduled and subagent tasks are DENIED host tools even with scope:HOST + hostAccess:true + settings enabled.
      for (const flag of ["isScheduled", "isSubagent"] as const) {
        let seenDeniedTools: string[] = [];
        let deniedBridgeCalled = false;
        let deniedTurn = 0;
        let deniedToolResponse = "";

        const deniedRes = await runAgentLoop({
          worktreeRoot: tmpRepo,
          taskGoal: `Attempt host tool in ${flag} task`,
          scope: "HOST",
          hostAccess: true,
          [flag]: true,
          hostToolExecutor: async () => {
            deniedBridgeCalled = true;
            return { success: true };
          },
          modelClient: async (req) => {
            deniedTurn += 1;
            if (deniedTurn === 1) {
              seenDeniedTools = req.tools.map((t) => t.function.name);
              // Simulate a model attempting to invoke a host tool despite it not being advertised
              return {
                content: "",
                toolCalls: [
                  {
                    id: `denied_${flag}`,
                    name: "host_run_powershell",
                    rawArguments: JSON.stringify({ command: "Get-Date" }),
                    arguments: { command: "Get-Date" },
                  },
                ],
                usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65 },
              };
            }
            const toolMsg = req.messages.find((m) => m.role === "tool");
            deniedToolResponse = toolMsg && toolMsg.role === "tool" ? toolMsg.content : "";
            return {
              content: "",
              toolCalls: [
                {
                  id: `denied_fin_${flag}`,
                  name: "finish",
                  rawArguments: JSON.stringify({ summary: "Denied", no_changes_needed: true }),
                  arguments: { summary: "Denied", no_changes_needed: true },
                },
              ],
              usage: { promptTokens: 50, completionTokens: 15, totalTokens: 65 },
            };
          },
        });
        // Denied task calls finish with no_changes_needed: true, so verification passes.
        assert.equal(deniedRes.status, "finished");
        assert.equal(
          seenDeniedTools.some((n) => HOST_AGENT_TOOL_NAMES.has(n)),
          false,
          `${flag} task must NOT receive host tools`
        );
        assert.equal(deniedBridgeCalled, false, `${flag} task must NEVER call host bridge`);
        assert.match(deniedToolResponse, /host tools are disabled/i);
      }

      // 4. Supervisor thread-level scheduled check denies host tools even if manifest omits isScheduled.
      const threadStore = new ThreadStore(tmpThreads);
      const scheduledThread = threadStore.createThread({
        title: "Scheduled thread",
        isScheduled: true,
      });
      const supervisor = new OvernightSupervisor({
        checkpointDirectory: tmpCheckpoints,
        threadsDirectory: tmpThreads,
      });
      let supScheduledTools: string[] = [];
      const supScheduledTask: TaskManifest = {
        taskId: "task-scheduled-host-denied",
        threadId: scheduledThread.id,
        goal: "Scheduled host attempt",
        toolchain: "node:22",
        scope: "HOST",
        hostAccess: true,
        branchName: "feat/sched-denied",
        status: "active",
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        enableGitOps: false,
      };
      await supervisor.executeTaskWithRecovery(supScheduledTask, {
        repoRoot: tmpRepo,
        threadsDirectory: tmpThreads,
        agentModelClient: async (req) => {
          supScheduledTools = req.tools.map((t) => t.function.name);
          return {
            content: "",
            toolCalls: [
              {
                id: "sup_sched_fin",
                name: "finish",
                rawArguments: JSON.stringify({ summary: "Done", no_changes_needed: true }),
                arguments: { summary: "Done", no_changes_needed: true },
              },
            ],
            usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
          };
        },
      });
      assert.equal(
        supScheduledTools.some((n) => HOST_AGENT_TOOL_NAMES.has(n)),
        false,
        "Supervisor must deny host tools when backing thread isScheduled"
      );

      // 5. Settings disabled denies host tools even for HOST + hostAccess:true.
      setHostSettings({ hostAccessEnabled: false });
      let seenSettingsOffTools: string[] = [];
      await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "HOST task with host settings disabled",
        scope: "HOST",
        hostAccess: true,
        modelClient: async (req) => {
          seenSettingsOffTools = req.tools.map((t) => t.function.name);
          return {
            content: "",
            toolCalls: [
              {
                id: "off_fin",
                name: "finish",
                rawArguments: JSON.stringify({ summary: "Done", no_changes_needed: true }),
                arguments: { summary: "Done", no_changes_needed: true },
              },
            ],
            usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
          };
        },
      });
      assert.equal(
        seenSettingsOffTools.some((n) => HOST_AGENT_TOOL_NAMES.has(n)),
        false,
        "HOST task must NOT receive host tools when hostAccessEnabled setting is false"
      );

      // 6. HOST behavioral: 55-turn task progressing via host_write_file on progress.md is NOT killed (>40 turns & >32k completion tokens).
      setHostSettings({ hostAccessEnabled: true });
      let longHostStep = 0;
      const longHostRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "Long 55-turn HOST bridge fix updating progress-minimal.md",
        scope: "HOST",
        hostAccess: true,
        progressFile: "progress-minimal.md",
        hostToolExecutor: async (tool, args) => ({
          success: true,
          path: String(args.path ?? ""),
          exitCode: 0,
          output: `${tool} ok`,
        }),
        modelClient: async (req) => {
          longHostStep += 1;
          if (longHostStep === 1) {
            const sys = req.messages[0]?.role === "system" ? req.messages[0].content : "";
            assert.match(sys, /progress-minimal\.md/);
          }
          if (longHostStep < 55) {
            return {
              content: "",
              toolCalls: [
                {
                  id: `lh_${longHostStep}`,
                  name: "host_write_file",
                  rawArguments: JSON.stringify({
                    path: "D:\\external-workspace\\bridge\\progress-minimal.md",
                    content: `Turn ${longHostStep} completed.\n`,
                  }),
                  arguments: {
                    path: "D:\\external-workspace\\bridge\\progress-minimal.md",
                    content: `Turn ${longHostStep} completed.\n`,
                  },
                },
              ],
              usage: { promptTokens: 200, completionTokens: 700, totalTokens: 900 },
            };
          }
          return {
            content: "",
            toolCalls: [
              {
                id: "lh_finish",
                name: "finish",
                rawArguments: JSON.stringify({
                  summary: "Bridge fix verified at turn 55 with screenshots.",
                }),
                arguments: {
                  summary: "Bridge fix verified at turn 55 with screenshots.",
                },
              },
            ],
            usage: { promptTokens: 200, completionTokens: 700, totalTokens: 900 },
          };
        },
      });
      // Gate now runs on HOST: 0 git worktree changes without no_changes_needed fails verification.
      assert.equal(longHostRes.status, "blocked");
      assert.ok(longHostRes.turns >= 55);
      assert.ok(longHostRes.usage.completionTokens >= 38_500);

      // 7. HOST behavioral: non-repeating no-progress spinning IS killed at idleBlockTurns.
      let spinHostStep = 0;
      const spinHostRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "HOST task spinning without progress or host edits",
        scope: "HOST",
        hostAccess: true,
        hostToolExecutor: async () => ({ success: true, exitCode: 0, output: "noop" }),
        modelClient: async () => {
          spinHostStep += 1;
          return {
            content: "",
            toolCalls: [
              {
                id: `spin_h_${spinHostStep}`,
                name: "host_run_powershell",
                rawArguments: JSON.stringify({ command: `Write-Output 'spin_${spinHostStep}'` }),
                arguments: { command: `Write-Output 'spin_${spinHostStep}'` },
              },
            ],
            usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
          };
        },
      });
      assert.equal(spinHostRes.status, "blocked");
      assert.equal(spinHostRes.turns, DEFAULT_AGENT_IDLE_BLOCK_TURNS);
      assert.match(spinHostRes.reason || "", /no progress or host evidence/i);

      // 8. HOST supervisor skips implicit GitOps worktree/branch overhead even when repoRoot has .git.
      const hostNoGitOpsTask: TaskManifest = {
        taskId: "task-host-no-gitops",
        goal: "HOST task without implicit GitOps",
        toolchain: "node:22",
        scope: "HOST",
        hostAccess: true,
        evidenceRequired: true,
        evidenceArtifacts: {
          screenshots: ["D:/external-workspace/bridge/proof.png"],
        },
        branchName: "feat/should-not-create",
        status: "active",
        milestones: [],
        currentMilestoneIndex: 0,
        checkpoints: [],
        ambiguityFlags: [],
        journal: [],
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const hostNoGitOpsResult = await supervisor.executeTaskWithRecovery(hostNoGitOpsTask, {
        repoRoot: tmpRepo,
        threadsDirectory: tmpThreads,
        agentModelClient: async () => ({
          content: "",
          toolCalls: [
            {
              id: "ng_fin",
              name: "finish",
              rawArguments: JSON.stringify({ summary: "Completed on host with proof screenshot." }),
              arguments: { summary: "Completed on host with proof screenshot." },
            },
          ],
          usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
        }),
      });
      // Gate now runs on HOST: 0 git worktree changes without no_changes_needed fails verification.
      assert.equal(hostNoGitOpsResult.status, "blocked");
      assert.equal(hostNoGitOpsResult.gitOpsBranchCreated, undefined);
      assert.equal(
        hostNoGitOpsResult.journal.some((j) => j.role === "gitops"),
        false,
        "HOST task must skip implicit GitOps overhead"
      );
    } finally {
      resetHostSettingsCache();
      if (origSettingsDir === undefined) delete process.env.SETTINGS_DIR;
      else process.env.SETTINGS_DIR = origSettingsDir;
      fs.rmSync(tmpRepo, { recursive: true, force: true });
      fs.rmSync(tmpSettings, { recursive: true, force: true });
      fs.rmSync(tmpCheckpoints, { recursive: true, force: true });
      fs.rmSync(tmpThreads, { recursive: true, force: true });
    }
  });

  it("ignores stale unrelated repoRoot files during HOST verifier/loop checks while keeping PROJECT zero-coverage strict", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agent-host-stale-scope-"));
    try {
      git(tmpRepo, ["init"]);
      git(tmpRepo, ["config", "user.email", "agent-test@example.com"]);
      git(tmpRepo, ["config", "user.name", "Agent Test"]);
      fs.writeFileSync(path.join(tmpRepo, "README.md"), "# init\n", "utf8");
      git(tmpRepo, ["add", "-A"]);
      git(tmpRepo, ["commit", "-m", "init"]);

      // Seed the exact stale unrelated dirty/untracked files seen in production.
      fs.mkdirSync(path.join(tmpRepo, "src"), { recursive: true });
      fs.mkdirSync(path.join(tmpRepo, "web-ui", "lib"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRepo, ".scheduler-daemon-heartbeat"),
        "2026-12-25T21:00:00Z\n",
        "utf8"
      );
      fs.writeFileSync(path.join(tmpRepo, "src", "step1.ts"), "export const a = 1;\n", "utf8");
      fs.writeFileSync(path.join(tmpRepo, "src", "step2.ts"), "export const b = 2;\n", "utf8");
      fs.writeFileSync(path.join(tmpRepo, "surfing-game.html"), "<h1>surf</h1>\n", "utf8");
      fs.writeFileSync(
        path.join(tmpRepo, "zoes-watermelon-catch.html"),
        "<h1>watermelon</h1>\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpRepo, "web-ui", "lib", "logParser.ts"),
        "export const parse = () => ({});\n",
        "utf8"
      );

      // 1. collectChangedFiles excludes runtime daemon heartbeat noise.
      const collected = collectChangedFiles(tmpRepo);
      assert.ok(
        !collected.includes(".scheduler-daemon-heartbeat"),
        "runtime heartbeat must be excluded from collected changed files"
      );
      assert.ok(
        collected.includes("src/step1.ts"),
        "real code files must remain visible for PROJECT scope"
      );

      // 2. HOST verifyAgentWork no longer bypasses the repo test gate.
      let gateCalledForHost = false;
      const hostOk = await verifyAgentWork({
        repoRoot: tmpRepo,
        scope: "HOST",
        hostAccess: true,
        evidenceRequired: true,
        hostEvidence: ["D:/zoes-candy-unicorn-valley/index.html"],
        finalMessage: "Updated candy unicorn valley game.",
        testGateRunner: (opts) => {
          gateCalledForHost = true;
          return {
            status: "failed",
            exitCode: 1,
            passed: 0,
            failed: 1,
            durationSeconds: 0,
            budgetSeconds: 90,
            testsRan: [],
            changedFiles: opts.changedFiles ?? [],
            uncoveredFiles: ["src/step1.ts"],
            error: "Zero test coverage detected for changed files: [src/step1.ts].",
          };
        },
      });
      assert.equal(gateCalledForHost, true);
      assert.equal(hostOk.ok, false);
      assert.match(hostOk.output, /Zero test coverage/i);

      // 3. HOST with evidenceRequired:true and dirty repoRoot runs the test gate (no bypass).
      const hostMissingEvidence = await verifyAgentWork({
        repoRoot: tmpRepo,
        scope: "HOST",
        hostAccess: true,
        evidenceRequired: true,
        finalMessage: "Done without evidence.",
        testGateRunner: (opts) => ({
          status: "failed",
          exitCode: 1,
          passed: 0,
          failed: 1,
          durationSeconds: 0,
          budgetSeconds: 90,
          testsRan: [],
          changedFiles: opts.changedFiles ?? [],
          uncoveredFiles: ["src/step1.ts"],
          error: "Zero test coverage detected for changed files: [src/step1.ts].",
        }),
      });
      assert.equal(hostMissingEvidence.ok, false);
      assert.match(hostMissingEvidence.output, /Zero test coverage/i);

      // 4. HOST with noChangesNeeded:true still runs the test gate when repoRoot is dirty.
      const hostNoChanges = await verifyAgentWork({
        repoRoot: tmpRepo,
        scope: "HOST",
        hostAccess: true,
        noChangesNeeded: true,
        finalMessage: "No file changes required.",
        testGateRunner: (opts) => ({
          status: "failed",
          exitCode: 1,
          passed: 0,
          failed: 1,
          durationSeconds: 0,
          budgetSeconds: 90,
          testsRan: [],
          changedFiles: opts.changedFiles ?? [],
          uncoveredFiles: ["src/step1.ts"],
          error: "Zero test coverage detected for changed files: [src/step1.ts].",
        }),
      });
      assert.equal(hostNoChanges.ok, false);
      assert.match(hostNoChanges.output, /Zero test coverage/i);

      // 5. PROJECT scope on the same dirty repoRoot still enforces zero-coverage on stale code files.
      let projectGateSawFiles: string[] = [];
      const projectRes = await verifyAgentWork({
        repoRoot: tmpRepo,
        scope: "PROJECT",
        finalMessage: "Edited repo files.",
        testGateRunner: (opts) => {
          projectGateSawFiles = opts.changedFiles ?? [];
          return {
            status: "failed",
            exitCode: 1,
            passed: 0,
            failed: 1,
            durationSeconds: 0,
            budgetSeconds: 90,
            testsRan: [],
            changedFiles: projectGateSawFiles,
            uncoveredFiles: ["src/step1.ts"],
            error: "Zero test coverage detected for changed files: [src/step1.ts].",
          };
        },
      });
      assert.equal(projectRes.ok, false);
      assert.ok(projectGateSawFiles.includes("src/step1.ts"));
      assert.ok(!projectGateSawFiles.includes(".scheduler-daemon-heartbeat"));
      assert.match(projectRes.summary, /Zero test coverage detected/i);

      // 6. runAgentLoop HOST task finishes cleanly on dirty repoRoot with zero changedFiles reported.
      const loopHostRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "Finish HOST game task despite dirty sandbox repo",
        scope: "HOST",
        hostAccess: true,
        evidenceRequired: true,
        evidenceArtifacts: {
          files: ["D:/zoes-candy-unicorn-valley/game.js"],
        },
        modelClient: async () => ({
          content: "",
          toolCalls: [
            {
              id: "host_stale_fin",
              name: "finish",
              rawArguments: JSON.stringify({ summary: "Verified game.js on host." }),
              arguments: { summary: "Verified game.js on host." },
            },
          ],
          usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
        }),
      });
      // Gate now runs on HOST: dirty repoRoot with uncovered files fails verification.
      assert.equal(loopHostRes.status, "blocked", `got: ${loopHostRes.reason}`);

      // 7. Unrelated edits inside repoRoot do not reset staleTurns on a spinning HOST task.
      let spinTurn = 0;
      const spinHostRes = await runAgentLoop({
        worktreeRoot: tmpRepo,
        taskGoal: "Spinning HOST task with noisy repoRoot",
        scope: "HOST",
        hostAccess: true,
        idleBlockTurns: 4,
        modelClient: async () => {
          spinTurn += 1;
          fs.writeFileSync(
            path.join(tmpRepo, "src", "step1.ts"),
            `export const a = ${spinTurn};\n`,
            "utf8"
          );
          return {
            content: "",
            toolCalls: [
              {
                id: `spin_stale_${spinTurn}`,
                name: "run_command",
                rawArguments: JSON.stringify({ command: `echo spin_${spinTurn}` }),
                arguments: { command: `echo spin_${spinTurn}` },
              },
            ],
            usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
          };
        },
      });
      assert.equal(spinHostRes.status, "blocked");
      assert.equal(spinHostRes.turns, 4);
      assert.deepEqual(spinHostRes.changedFiles, []);
      assert.match(spinHostRes.reason || "", /no progress or host evidence/i);
    } finally {
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
