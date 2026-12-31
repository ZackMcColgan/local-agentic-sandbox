/**
 * Pure trace normalizer for the Phased Build View.
 *
 * - Strips PowerShell preamble/wrapper boilerplate (preserving raw command for RAW toggle)
 * - Classifies every trace into canonical build phases: explore | edit | verify
 * - Coalesces repeated/consecutive read calls with unique file counts and repeat badges
 * - Groups traces into chronological phase cards capped at <= maxPhases (default 5)
 *   so even 250+ interleaved calls collapse cleanly to <= 5 phase cards
 * - Auto-collapses completed phases (44px header) and keeps the active phase expanded
 * - Extracts honest artifact chips (Plan / Files / Tests / Shots / PR)
 * - Extracts visual gate screenshot thumbnails (MCP image blocks, data URIs, image paths)
 */

import {
  classifyToolKind,
  elideAbsolutePaths,
  elidePathToTail,
  extractTraceError,
  extractTraceOutput,
  extractWriteDiffFromTrace,
  hasWriteDiffStats,
  stripShellBoilerplate,
  type TimelineTraceInput,
  type TimelineWriteDiff,
} from "./activityTimeline";
import type { TimelineMilestoneItem } from "./taskTimelineProjection";
import type { StintTestsSummary } from "./stintDerivation";

export type BuildPhaseKind = "explore" | "edit" | "verify";

export type BuildPhaseStatus = "pending" | "active" | "done" | "error";

export interface VisualGateScreenshot {
  id: string;
  label: string;
  src: string;
  status: "pass" | "fail" | "info";
  tool: string;
  timestamp?: string;
  traceIndex: number;
}

export interface NormalizedTraceEntry {
  id: string;
  index: number;
  tool: string;
  phase: BuildPhaseKind;
  status: "running" | "success" | "error";
  verb: string;
  target: string;
  summary: string;
  command?: string;
  rawCommand?: string;
  output?: string;
  rawPayload: string;
  errorSummary?: string;
  durationMs?: number;
  timestamp?: string;
  round?: number;
  filePath?: string;
  writeDiff?: TimelineWriteDiff;
  screenshot?: VisualGateScreenshot;
  isReadLike: boolean;
  isVisualGate: boolean;
  testPassed?: number;
  testFailed?: number;
}

export interface CoalescedReadFileSummary {
  filePath: string;
  label: string;
  count: number;
  durationMs: number;
  entryIds: string[];
}

export interface CoalescedReadGroup {
  id: string;
  files: CoalescedReadFileSummary[];
  totalCalls: number;
  uniqueFiles: number;
  totalDurationMs: number;
  label: string;
  subline: string;
  entries: NormalizedTraceEntry[];
}

export type PhaseStepItem =
  | { kind: "read_group"; group: CoalescedReadGroup }
  | { kind: "entry"; entry: NormalizedTraceEntry };

export interface BuildPhaseGroup {
  id: string;
  phase: BuildPhaseKind;
  label: string;
  status: BuildPhaseStatus;
  isCollapsedByDefault: boolean;
  totalCalls: number;
  failedCalls: number;
  durationMs: number;
  summaryText: string;
  steps: PhaseStepItem[];
  entries: NormalizedTraceEntry[];
  screenshots: VisualGateScreenshot[];
  filesChanged: string[];
  addedLines?: number;
  removedLines?: number;
  testsPassed?: number;
  testsFailed?: number;
}

export type BuildArtifactChipKind = "plan" | "files" | "tests" | "shots" | "pr";

export interface BuildArtifactChip {
  kind: BuildArtifactChipKind;
  label: string;
  detail?: string;
  tone: "neutral" | "success" | "warning" | "error";
  href?: string;
  phaseId?: string;
}

export interface NormalizeBuildTracesInput {
  traces?: TimelineTraceInput[];
  milestones?: TimelineMilestoneItem[];
  planProse?: string;
  isStreaming?: boolean;
  prUrl?: string;
  testSummary?: StintTestsSummary;
  maxPhases?: number;
}

export interface NormalizedBuildView {
  entries: NormalizedTraceEntry[];
  phases: BuildPhaseGroup[];
  artifacts: BuildArtifactChip[];
  screenshots: VisualGateScreenshot[];
  totalCalls: number;
  failedCalls: number;
  totalDurationMs: number;
  activePhaseId: string | null;
}

export const DEFAULT_MAX_PHASES = 5;

const MAX_SUMMARY_TARGET_LEN = 68;

const EXTRA_PWSH_PREAMBLE_RE =
  /^\s*(?:\[Console\]::OutputEncoding\s*=[^;]+;\s*|\$OutputEncoding\s*=[^;]+;\s*|\$(?:ErrorAction|Progress|Verbose|Information|Warning)Preference\s*=\s*(?:'[^']*'|"[^"]*"|[^\s;]+)\s*;\s*|Set-StrictMode[^;]*;\s*|Import-Module\s+[^;]+;\s*|Push-Location\s+(?:'[^']*'|"[^"]*"|[^\s;&]+)\s*;\s*|Pop-Location\s*;\s*|chcp\s+\d+(?:\s*>\s*\$?null|\s*\|\s*Out-Null)?\s*(?:;|&&)\s*)/i;

const PWSH_EXE_WRAPPER_RE =
  /^\s*(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:-(?:NoProfile|NonInteractive|NoLogo|ExecutionPolicy\s+\S+)\s+)*-(?:Command|c)\s+(?:"([\s\S]*)"|'([\s\S]*)')\s*$/i;

const TRAILING_PWSH_NOISE_RE =
  /(?:\s*\|\s*Out-String(?:\s+-Width\s+\d+)?|\s*\|\s*Out-Null|\s*2>&1|\s*>\s*\$null)\s*$/i;

const VERIFY_TOOL_RE =
  /(?:screenshot|visual[_-]?gate|verify|verification|test[_-]?gate|playwright|lint|typecheck|eslint|prettier)/i;

const VERIFY_COMMAND_RE =
  /(?:\b(?:tsc|eslint|prettier|vitest|jest|pytest|playwright|next\s+build)\b|\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|lint|format|build|check|verify)\b|\btsx\s+(?:--test|scripts\/test-gate)|\bgo\s+(?:test|vet|build)\b|\bcargo\s+(?:test|check|clippy|build)\b|\bdotnet\s+test\b|\btest:gate\b|\btest:e2e\b|\bgit\s+(?:commit|push)\b|\bgh\s+pr\b|\bcurl\b|\bInvoke-WebRequest\b|\bvisual\s*gate\b|\bscreenshot\b)/i;

const EDIT_COMMAND_RE =
  /(?:\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item)\b|\b(?:mkdir|rm|mv|cp|touch)\s+|\bsed\s+-i\b|\bgit\s+(?:apply|am|checkout\s+-b|switch\s+-c)\b|\b(?:npm|pnpm|yarn)\s+(?:ci|install|uninstall|add|remove)\b|\bpip\s+install\b)/i;

const EXPLORE_COMMAND_RE =
  /(?:\b(?:Get-Content|Get-ChildItem|Select-String|Test-Path|Get-Item|Get-Location|Resolve-Path|Measure-Object)\b|^\s*(?:ls|dir|cat|type|head|tail|grep|rg|find|wc|pwd|which|where|echo|tree)\b|\bgit\s+(?:status|diff|log|show|branch|rev-parse|worktree\s+list|remote\s+-v)\b|\bnode\s+-v\b)/i;

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)(?:\?.*)?$/i;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const DATA_IMAGE_IN_TEXT_RE = /data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+/i;
const PR_URL_RE = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/i;

function readStringArg(args: Record<string, unknown> | undefined, keys: string[]): string {
  if (!args) return "";
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function truncateText(text: string, maxLen: number): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

function fileBasename(rawPath: string): string {
  const parts = rawPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || rawPath;
}

function normalizePathKey(rawPath: string): string {
  const slashes = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (/^[A-Za-z]:\//.test(slashes)) {
    return (slashes[0].toLowerCase() + slashes.slice(1)).toLowerCase();
  }
  return slashes.toLowerCase();
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/**
 * Strips PowerShell preamble boilerplate, host wrapper invocations,
 * Set-Location/cd prefixes, Write-Host echoes, and noisy trailing output
 * redirects so command summaries show the operative command.
 * Falls back to the original string if stripping would empty it.
 */
export function stripPowerShellBoilerplate(command: string): string {
  const original = command.trim();
  if (!original) return "";

  let current = original;

  // Unwrap `powershell -NoProfile -Command "..."` wrappers
  const wrapperMatch = current.match(PWSH_EXE_WRAPPER_RE);
  if (wrapperMatch) {
    const inner = (wrapperMatch[1] ?? wrapperMatch[2] ?? "").trim();
    if (inner) current = inner;
  }

  // Iteratively strip leading PowerShell boilerplate & existing shell boilerplate
  for (let i = 0; i < 20; i++) {
    const afterBase = stripShellBoilerplate(current).trim();
    const afterExtra = afterBase.replace(EXTRA_PWSH_PREAMBLE_RE, "").trim();
    if (afterExtra === current) break;
    current = afterExtra;
  }

  // Strip simple wrapping `& { ... }` when there is only one command block
  if (current.startsWith("& {") && current.endsWith("}")) {
    const inner = current.slice(3, -1).trim();
    if (inner && !inner.includes("{")) {
      current = inner;
    }
  }

  // Strip noisy trailing redirects/formatters
  for (let i = 0; i < 5; i++) {
    const stripped = current.replace(TRAILING_PWSH_NOISE_RE, "").trim();
    if (stripped === current) break;
    current = stripped;
  }

  // Collapse internal whitespace/newlines for readable single-line display
  current = current.replace(/\s+/g, " ").trim();
  return current || original;
}

/**
 * Classifies a trace into one of three canonical build phases:
 * `explore`, `edit`, or `verify`.
 */
export function classifyTracePhase(trace: TimelineTraceInput): BuildPhaseKind {
  const tool = (trace.tool || "").toLowerCase();
  const kind = classifyToolKind(trace.tool);

  if (VERIFY_TOOL_RE.test(tool)) return "verify";
  if (kind === "write") return "edit";
  if (kind === "read" || kind === "search") return "explore";

  if (kind === "shell") {
    const rawCmd = readStringArg(trace.args, ["command", "cmd", "script"]);
    const cleaned = stripPowerShellBoilerplate(rawCmd);
    if (VERIFY_COMMAND_RE.test(cleaned) || VERIFY_COMMAND_RE.test(rawCmd)) {
      return "verify";
    }
    if (EDIT_COMMAND_RE.test(cleaned)) {
      return "edit";
    }
    if (EXPLORE_COMMAND_RE.test(cleaned)) {
      return "explore";
    }
    return "verify";
  }

  if (kind === "web") {
    return tool.includes("screenshot") ? "verify" : "explore";
  }

  return "explore";
}

function isSafeImageSrc(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/api/")) return trimmed;
  if (IMAGE_EXT_RE.test(trimmed) && !/^[a-z]+:/i.test(trimmed)) {
    return `/api/files?path=${encodeURIComponent(trimmed)}`;
  }
  if (/^[A-Za-z]:\\/.test(trimmed) && IMAGE_EXT_RE.test(trimmed)) {
    return `/api/files?path=${encodeURIComponent(trimmed)}`;
  }
  return null;
}

/**
 * Extracts a visual gate screenshot thumbnail from a trace when present.
 * Only emits sanitized `data:image/*;base64,...`, `http(s)://`, `/api/`, or
 * validated image file paths via `/api/files?path=...`.
 */
export function extractVisualGateScreenshot(
  trace: TimelineTraceInput,
  index: number
): VisualGateScreenshot | null {
  const tool = trace.tool || "";
  const isShotTool = VERIFY_TOOL_RE.test(tool) && /screenshot|shot|visual|capture/i.test(tool);
  const res =
    trace.result && typeof trace.result === "object"
      ? (trace.result as Record<string, unknown>)
      : null;

  let src: string | null = null;
  let label =
    readStringArg(trace.args, ["label", "name", "description", "path", "filePath"]) ||
    (isShotTool ? "Visual gate screenshot" : "Screenshot");

  if (res) {
    // Direct data URI / base64 fields
    const directCandidates = [
      res.thumbnailUrl,
      res.screenshotUrl,
      res.dataUrl,
      res.imageUrl,
      res.screenshot,
      res.thumbnailBase64,
      res.screenshotBase64,
      res.imageBase64,
    ];
    for (const c of directCandidates) {
      if (typeof c !== "string" || !c.trim()) continue;
      const checked = isSafeImageSrc(c);
      if (checked) {
        src = checked;
        break;
      }
      // Bare base64 payload paired with a screenshot field name
      if (/^[A-Za-z0-9+/=]{64,}$/.test(c.trim())) {
        const mime =
          typeof res.mimeType === "string" &&
          /^image\/(?:png|jpeg|jpg|webp|gif)$/i.test(res.mimeType)
            ? res.mimeType
            : "image/png";
        src = `data:${mime};base64,${c.trim()}`;
        break;
      }
    }

    // Standard MCP image content block
    if (!src && Array.isArray(res.content)) {
      for (const block of res.content) {
        if (!block || typeof block !== "object") continue;
        const b = block as { type?: unknown; data?: unknown; mimeType?: unknown; text?: unknown };
        if (
          b.type === "image" &&
          typeof b.data === "string" &&
          typeof b.mimeType === "string" &&
          /^image\/(?:png|jpeg|jpg|webp|gif)$/i.test(b.mimeType) &&
          /^[A-Za-z0-9+/=]+$/.test(b.data.trim())
        ) {
          src = `data:${b.mimeType};base64,${b.data.trim()}`;
          break;
        }
        if (typeof b.text === "string") {
          const match = b.text.match(DATA_IMAGE_IN_TEXT_RE);
          if (match) {
            src = match[0];
            break;
          }
        }
      }
    }

    // `{ mimeType: "image/...", data: "..." }`
    if (
      !src &&
      typeof res.mimeType === "string" &&
      typeof res.data === "string" &&
      /^image\/(?:png|jpeg|jpg|webp|gif)$/i.test(res.mimeType) &&
      /^[A-Za-z0-9+/=]+$/.test(res.data.trim())
    ) {
      src = `data:${res.mimeType};base64,${res.data.trim()}`;
    }

    // Path-based screenshot result
    if (!src && isShotTool) {
      const pathCandidate = readStringArg(res, ["path", "filePath", "file", "outputPath"]);
      if (pathCandidate) {
        src = isSafeImageSrc(pathCandidate);
        if (src) label = fileBasename(pathCandidate);
      }
    }
  } else if (typeof trace.result === "string") {
    const match = trace.result.match(DATA_IMAGE_IN_TEXT_RE);
    if (match) {
      src = match[0];
    } else if (isShotTool) {
      src = isSafeImageSrc(trace.result);
    }
  }

  // Screenshot path in args (for visual gate tool calls without inline base64)
  if (!src && isShotTool) {
    const argPath = readStringArg(trace.args, ["path", "filePath", "output", "savePath"]);
    if (argPath && IMAGE_EXT_RE.test(argPath)) {
      src = isSafeImageSrc(argPath);
      if (src) label = fileBasename(argPath);
    }
  }

  if (!src) return null;

  const err = extractTraceError(trace.result, trace.isError);
  const status: VisualGateScreenshot["status"] =
    err || trace.status === "error" || trace.isError === true
      ? "fail"
      : res?.passed === true || res?.ok === true || res?.success === true || !err
        ? "pass"
        : "info";

  if (label.includes("\\") || label.includes("/")) {
    label = fileBasename(label);
  }

  return {
    id: `shot-${index}`,
    label: truncateText(label, 48),
    src,
    status,
    tool,
    ...(trace.timestamp ? { timestamp: trace.timestamp } : {}),
    traceIndex: index,
  };
}

function extractTestCountsFromText(text: string): { passed: number; failed: number } | null {
  if (!text) return null;
  const gateMatch = text.match(/(\d+)\s+tests?\s+passed,\s+(\d+)\s+failed/i);
  if (gateMatch) {
    return { passed: parseInt(gateMatch[1], 10), failed: parseInt(gateMatch[2], 10) };
  }
  const tapPass = text.match(/^#\s*pass\s+(\d+)/im);
  const tapFail = text.match(/^#\s*fail\s+(\d+)/im);
  if (tapPass) {
    return {
      passed: parseInt(tapPass[1], 10),
      failed: tapFail ? parseInt(tapFail[1], 10) : 0,
    };
  }
  const vitestMatch = text.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed/i);
  if (vitestMatch) {
    return {
      passed: parseInt(vitestMatch[2], 10),
      failed: vitestMatch[1] ? parseInt(vitestMatch[1], 10) : 0,
    };
  }
  return null;
}

function buildEntryVerbAndTarget(
  trace: TimelineTraceInput,
  phase: BuildPhaseKind,
  isRunning: boolean,
  cleanedCommand?: string
): { verb: string; target: string; filePath?: string; isReadLike: boolean } {
  const kind = classifyToolKind(trace.tool);
  const lowerTool = (trace.tool || "").toLowerCase();

  if (kind === "read") {
    const filePath = readStringArg(trace.args, ["path", "filePath", "file_path", "target"]);
    return {
      verb: isRunning ? "Reading" : "Read",
      target: filePath ? truncateText(fileBasename(filePath), MAX_SUMMARY_TARGET_LEN) : "file",
      ...(filePath ? { filePath } : {}),
      isReadLike: true,
    };
  }

  if (kind === "search") {
    const q = readStringArg(trace.args, ["query", "pattern", "q", "path", "dir"]);
    const isList = lowerTool.includes("list_dir");
    return {
      verb: isList ? (isRunning ? "Listing" : "Listed") : isRunning ? "Searching" : "Searched",
      target: q ? truncateText(elidePathToTail(q), MAX_SUMMARY_TARGET_LEN) : "codebase",
      isReadLike: true,
    };
  }

  if (kind === "write") {
    const filePath = readStringArg(trace.args, ["path", "filePath", "file_path", "target"]);
    const isDelete = lowerTool.includes("delete");
    const isEdit =
      lowerTool.includes("edit") || lowerTool.includes("patch") || lowerTool.includes("replace");
    const verb = isDelete
      ? isRunning
        ? "Deleting"
        : "Deleted"
      : isEdit
        ? isRunning
          ? "Editing"
          : "Edited"
        : isRunning
          ? "Writing"
          : "Wrote";
    return {
      verb,
      target: filePath ? truncateText(fileBasename(filePath), MAX_SUMMARY_TARGET_LEN) : "file",
      ...(filePath ? { filePath } : {}),
      isReadLike: false,
    };
  }

  if (kind === "shell") {
    const display = cleanedCommand ? elideAbsolutePaths(cleanedCommand) : trace.tool;
    const isExploreShell = phase === "explore";
    const isVerifyShell = phase === "verify";
    const verb = isRunning
      ? isVerifyShell
        ? "Verifying"
        : "Running"
      : isExploreShell
        ? "Inspected"
        : isVerifyShell
          ? "Verified"
          : "Ran";
    return {
      verb,
      target: truncateText(display, MAX_SUMMARY_TARGET_LEN),
      isReadLike: false,
    };
  }

  if (kind === "web") {
    const url = readStringArg(trace.args, ["url", "uri", "query"]);
    const isShot = lowerTool.includes("screenshot");
    return {
      verb: isShot ? (isRunning ? "Capturing" : "Captured") : isRunning ? "Fetching" : "Fetched",
      target: url ? truncateText(url, MAX_SUMMARY_TARGET_LEN) : isShot ? "screenshot" : "web page",
      isReadLike: !isShot,
    };
  }

  return {
    verb: isRunning ? "Running" : "Ran",
    target: truncateText((trace.tool || "action").replace(/_/g, " "), MAX_SUMMARY_TARGET_LEN),
    isReadLike: false,
  };
}

/**
 * Normalizes raw trace items into classified, boilerplate-stripped entries.
 */
export function normalizeTraceEntry(
  trace: TimelineTraceInput,
  index: number
): NormalizedTraceEntry {
  const kind = classifyToolKind(trace.tool);
  const phase = classifyTracePhase(trace);
  const isRunning = trace.status === "running";
  const errorSummary = isRunning ? undefined : extractTraceError(trace.result, trace.isError);
  const status: NormalizedTraceEntry["status"] = isRunning
    ? "running"
    : errorSummary || trace.status === "error"
      ? "error"
      : "success";

  const rawCommand =
    kind === "shell"
      ? readStringArg(trace.args, ["command", "cmd", "script"]) || undefined
      : undefined;
  const cleanedCommand = rawCommand ? stripPowerShellBoilerplate(rawCommand) : undefined;
  const output = extractTraceOutput(trace.result);
  const writeDiff = extractWriteDiffFromTrace(trace);
  const screenshot = extractVisualGateScreenshot(trace, index) ?? undefined;
  const isVisualGate = Boolean(
    screenshot || (VERIFY_TOOL_RE.test(trace.tool || "") && /shot|visual/i.test(trace.tool || ""))
  );

  const { verb, target, filePath, isReadLike } = buildEntryVerbAndTarget(
    trace,
    phase,
    isRunning,
    cleanedCommand
  );
  const summary = isRunning ? `${verb} ${target}…` : `${verb} ${target}`;
  const testCounts = output ? extractTestCountsFromText(output) : null;

  return {
    id: `norm-${index}`,
    index,
    tool: trace.tool,
    phase,
    status,
    verb,
    target,
    summary,
    ...(cleanedCommand ? { command: cleanedCommand } : {}),
    ...(rawCommand ? { rawCommand } : {}),
    ...(output ? { output } : {}),
    rawPayload: safeJsonStringify({
      tool: trace.tool,
      ...(trace.args ? { args: trace.args } : {}),
      ...(trace.result !== undefined ? { result: trace.result } : {}),
    }),
    ...(errorSummary ? { errorSummary } : {}),
    ...(typeof trace.durationMs === "number" && Number.isFinite(trace.durationMs)
      ? { durationMs: trace.durationMs }
      : {}),
    ...(trace.timestamp ? { timestamp: trace.timestamp } : {}),
    ...(typeof trace.round === "number" ? { round: trace.round } : {}),
    ...(filePath ? { filePath } : {}),
    ...(writeDiff ? { writeDiff } : {}),
    ...(screenshot ? { screenshot } : {}),
    isReadLike,
    isVisualGate,
    ...(testCounts ? { testPassed: testCounts.passed, testFailed: testCounts.failed } : {}),
  };
}

/**
 * Coalesces consecutive non-error read/search entries within a phase into
 * compact expandable read groups, tracking repeat counts per unique file path.
 */
export function coalesceReadEntries(entries: NormalizedTraceEntry[]): PhaseStepItem[] {
  const steps: PhaseStepItem[] = [];
  let i = 0;

  while (i < entries.length) {
    const current = entries[i];
    if (!current.isReadLike || current.status === "error" || current.status === "running") {
      steps.push({ kind: "entry", entry: current });
      i++;
      continue;
    }

    let j = i + 1;
    while (
      j < entries.length &&
      entries[j].isReadLike &&
      entries[j].status !== "error" &&
      entries[j].status !== "running"
    ) {
      j++;
    }

    const slice = entries.slice(i, j);
    if (slice.length === 1) {
      steps.push({ kind: "entry", entry: current });
    } else {
      const fileMap = new Map<string, CoalescedReadFileSummary>();
      let totalDurationMs = 0;
      for (const e of slice) {
        totalDurationMs += e.durationMs ?? 0;
        const keySource = e.filePath || e.target;
        const key = normalizePathKey(keySource);
        const existing = fileMap.get(key);
        if (existing) {
          existing.count += 1;
          existing.durationMs += e.durationMs ?? 0;
          existing.entryIds.push(e.id);
        } else {
          fileMap.set(key, {
            filePath: keySource,
            label: e.target,
            count: 1,
            durationMs: e.durationMs ?? 0,
            entryIds: [e.id],
          });
        }
      }
      const files = Array.from(fileMap.values());
      const uniqueFiles = files.length;
      const totalCalls = slice.length;
      const topLabels = files
        .slice(0, 2)
        .map((f) => (f.count > 1 ? `${f.label} ×${f.count}` : f.label));
      const subline =
        files.length > 2
          ? `${topLabels.join(", ")} +${files.length - 2} more`
          : topLabels.join(", ");
      const label =
        totalCalls === uniqueFiles
          ? `Read ${uniqueFiles} ${uniqueFiles === 1 ? "item" : "items"}`
          : `Read ${uniqueFiles} ${uniqueFiles === 1 ? "item" : "items"} (${totalCalls} calls)`;

      steps.push({
        kind: "read_group",
        group: {
          id: `read-group-${slice[0].index}-${slice[slice.length - 1].index}`,
          files,
          totalCalls,
          uniqueFiles,
          totalDurationMs,
          label,
          subline,
          entries: slice,
        },
      });
    }

    i = j;
  }

  return steps;
}

interface PhaseBucket {
  phase: BuildPhaseKind;
  entries: NormalizedTraceEntry[];
}

function dominantPhase(entries: NormalizedTraceEntry[]): BuildPhaseKind {
  const counts: Record<BuildPhaseKind, number> = { explore: 0, edit: 0, verify: 0 };
  for (const e of entries) counts[e.phase] += 1;
  // Tie-break in build lifecycle order: verify > edit > explore
  if (counts.verify >= counts.edit && counts.verify >= counts.explore && counts.verify > 0) {
    return "verify";
  }
  if (counts.edit >= counts.explore && counts.edit > 0) {
    return "edit";
  }
  return "explore";
}

function basePhaseLabel(phase: BuildPhaseKind, status: BuildPhaseStatus): string {
  if (status === "active") {
    return phase === "explore" ? "Exploring" : phase === "edit" ? "Editing" : "Verifying";
  }
  return phase === "explore" ? "Explore" : phase === "edit" ? "Edit" : "Verify";
}

function summarizePhase(
  entries: NormalizedTraceEntry[],
  filesChanged: string[],
  addedLines: number | undefined,
  removedLines: number | undefined,
  testsPassed: number | undefined,
  testsFailed: number | undefined,
  screenshotsCount: number,
  failedCalls: number
): string {
  const parts: string[] = [];
  const readCount = entries.filter((e) => e.isReadLike).length;
  const cmdCount = entries.filter((e) => !e.isReadLike && !e.writeDiff && !e.isVisualGate).length;

  if (filesChanged.length > 0) {
    const filePart = `${filesChanged.length} ${filesChanged.length === 1 ? "file" : "files"}`;
    if (addedLines !== undefined && removedLines !== undefined) {
      parts.push(`${filePart} +${addedLines} −${removedLines}`);
    } else {
      parts.push(filePart);
    }
  }
  if (testsPassed !== undefined) {
    if (testsFailed && testsFailed > 0) {
      parts.push(`${testsPassed} passed · ${testsFailed} failed`);
    } else {
      parts.push(`${testsPassed} passed`);
    }
  }
  if (screenshotsCount > 0) {
    parts.push(`${screenshotsCount} ${screenshotsCount === 1 ? "shot" : "shots"}`);
  }
  if (readCount > 0) {
    parts.push(`${readCount} ${readCount === 1 ? "read" : "reads"}`);
  }
  if (cmdCount > 0 && testsPassed === undefined) {
    parts.push(`${cmdCount} ${cmdCount === 1 ? "cmd" : "cmds"}`);
  }
  if (failedCalls > 0 && !(testsFailed && testsFailed > 0)) {
    parts.push(`${failedCalls} failed`);
  }

  return parts.length > 0
    ? parts.join(" · ")
    : `${entries.length} ${entries.length === 1 ? "call" : "calls"}`;
}

/**
 * Groups normalized trace entries into chronological phase cards, strictly
 * capped at `maxPhases` (default 5). Even 250 alternating tool calls collapse
 * to at most 5 phase cards.
 */
export function groupEntriesIntoPhases(
  entries: NormalizedTraceEntry[],
  options?: { isStreaming?: boolean; maxPhases?: number }
): BuildPhaseGroup[] {
  if (entries.length === 0) return [];
  const maxPhases = Math.max(1, options?.maxPhases ?? DEFAULT_MAX_PHASES);
  const isStreaming = Boolean(options?.isStreaming);

  // 1. Build contiguous same-phase buckets
  const buckets: PhaseBucket[] = [];
  for (const entry of entries) {
    const last = buckets[buckets.length - 1];
    if (last && last.phase === entry.phase) {
      last.entries.push(entry);
    } else {
      buckets.push({ phase: entry.phase, entries: [entry] });
    }
  }

  // 2. If more than maxPhases, merge smallest adjacent pair while preserving
  //    chronological order (and keeping the trailing active bucket intact while streaming).
  while (buckets.length > maxPhases) {
    const limit = isStreaming && buckets.length > 2 ? buckets.length - 2 : buckets.length - 1;
    let bestIdx = 0;
    let bestSize = Infinity;
    for (let i = 0; i < limit; i++) {
      const pairSize = buckets[i].entries.length + buckets[i + 1].entries.length;
      if (pairSize < bestSize) {
        bestSize = pairSize;
        bestIdx = i;
      }
    }
    const mergedEntries = [...buckets[bestIdx].entries, ...buckets[bestIdx + 1].entries];
    buckets.splice(bestIdx, 2, {
      phase: dominantPhase(mergedEntries),
      entries: mergedEntries,
    });
  }

  // 3. Project buckets into BuildPhaseGroup records
  const phaseOccurrences: Record<BuildPhaseKind, number> = { explore: 0, edit: 0, verify: 0 };
  const totalByPhase: Record<BuildPhaseKind, number> = { explore: 0, edit: 0, verify: 0 };
  for (const b of buckets) totalByPhase[b.phase] += 1;

  return buckets.map((bucket, idx) => {
    const isLast = idx === buckets.length - 1;
    const hasRunning = bucket.entries.some((e) => e.status === "running");
    const failedCalls = bucket.entries.filter((e) => e.status === "error").length;
    const status: BuildPhaseStatus =
      (isStreaming && isLast) || hasRunning ? "active" : failedCalls > 0 ? "error" : "done";

    phaseOccurrences[bucket.phase] += 1;
    const base = basePhaseLabel(bucket.phase, status);
    const label =
      totalByPhase[bucket.phase] > 1 ? `${base} ${phaseOccurrences[bucket.phase]}` : base;

    const filesSet = new Set<string>();
    const filesChanged: string[] = [];
    let addedLines = 0;
    let removedLines = 0;
    let hasStats = false;
    let latestTestPassed: number | undefined;
    let latestTestFailed: number | undefined;
    let durationMs = 0;
    const screenshots: VisualGateScreenshot[] = [];

    for (const e of bucket.entries) {
      durationMs += e.durationMs ?? 0;
      if (e.writeDiff?.filePath) {
        const key = normalizePathKey(e.writeDiff.filePath);
        if (!filesSet.has(key)) {
          filesSet.add(key);
          filesChanged.push(e.writeDiff.filePath);
        }
        if (hasWriteDiffStats(e.writeDiff)) {
          hasStats = true;
          addedLines += e.writeDiff.addedLines!;
          removedLines += e.writeDiff.removedLines!;
        }
      }
      if (e.testPassed !== undefined) {
        latestTestPassed = e.testPassed;
        latestTestFailed = e.testFailed ?? 0;
      }
      if (e.screenshot) {
        screenshots.push(e.screenshot);
      }
    }

    const steps = coalesceReadEntries(bucket.entries);
    const summaryText = summarizePhase(
      bucket.entries,
      filesChanged,
      hasStats ? addedLines : undefined,
      hasStats ? removedLines : undefined,
      latestTestPassed,
      latestTestFailed,
      screenshots.length,
      failedCalls
    );

    return {
      id: `phase-${idx}-${bucket.phase}`,
      phase: bucket.phase,
      label,
      status,
      // Done (and settled error) phases auto-collapse to 44px; active phase stays expanded.
      isCollapsedByDefault: status !== "active",
      totalCalls: bucket.entries.length,
      failedCalls,
      durationMs,
      summaryText,
      steps,
      entries: bucket.entries,
      screenshots,
      filesChanged,
      ...(hasStats ? { addedLines, removedLines } : {}),
      ...(latestTestPassed !== undefined ? { testsPassed: latestTestPassed } : {}),
      ...(latestTestFailed !== undefined ? { testsFailed: latestTestFailed } : {}),
    };
  });
}

function extractPrFromEntries(
  entries: NormalizedTraceEntry[],
  explicitUrl?: string
): { number: number; url: string } | null {
  const candidates: string[] = [];
  if (explicitUrl) candidates.push(explicitUrl);
  for (const e of entries) {
    if (e.output) candidates.push(e.output);
    if (e.rawPayload) candidates.push(e.rawPayload);
  }
  for (const text of candidates) {
    const match = text.match(PR_URL_RE);
    if (match) return { number: parseInt(match[1], 10), url: match[0] };
  }
  return null;
}

/**
 * Extracts honest artifact chips (`Plan`, `Files`, `Tests`, `Shots`, `PR`).
 * Never fabricates missing counts or links.
 */
export function extractBuildArtifacts(input: {
  phases: BuildPhaseGroup[];
  entries: NormalizedTraceEntry[];
  screenshots: VisualGateScreenshot[];
  milestones?: TimelineMilestoneItem[];
  planProse?: string;
  prUrl?: string;
  testSummary?: StintTestsSummary;
}): BuildArtifactChip[] {
  const chips: BuildArtifactChip[] = [];

  // 1. Plan
  const milestones = Array.isArray(input.milestones) ? input.milestones : [];
  if (milestones.length > 0) {
    const done = milestones.filter((m) => m.status === "completed").length;
    chips.push({
      kind: "plan",
      label: `Plan · ${done}/${milestones.length}`,
      detail: `${done} of ${milestones.length} milestones completed`,
      tone: done === milestones.length ? "success" : "neutral",
    });
  } else if (input.planProse && input.planProse.trim()) {
    chips.push({
      kind: "plan",
      label: "Plan",
      detail: truncateText(input.planProse, 80),
      tone: "neutral",
    });
  }

  // 2. Files
  const uniqueFiles = new Set<string>();
  let totalAdded = 0;
  let totalRemoved = 0;
  let hasAnyDiffStats = false;
  let firstEditPhaseId: string | undefined;
  for (const p of input.phases) {
    if (p.filesChanged.length > 0 && !firstEditPhaseId) firstEditPhaseId = p.id;
    for (const f of p.filesChanged) uniqueFiles.add(normalizePathKey(f));
    if (p.addedLines !== undefined && p.removedLines !== undefined) {
      hasAnyDiffStats = true;
      totalAdded += p.addedLines;
      totalRemoved += p.removedLines;
    }
  }
  if (uniqueFiles.size > 0) {
    const countLabel = `${uniqueFiles.size} ${uniqueFiles.size === 1 ? "file" : "files"}`;
    chips.push({
      kind: "files",
      label: hasAnyDiffStats ? `${countLabel} +${totalAdded} −${totalRemoved}` : countLabel,
      tone: "neutral",
      ...(firstEditPhaseId ? { phaseId: firstEditPhaseId } : {}),
    });
  }

  // 3. Tests
  let testsPassed: number | undefined;
  let testsFailed: number | undefined;
  let testPhaseId: string | undefined;
  if (input.testSummary && (input.testSummary.passed > 0 || input.testSummary.failed > 0)) {
    testsPassed = input.testSummary.passed;
    testsFailed = input.testSummary.failed;
  } else {
    for (const p of input.phases) {
      if (p.testsPassed !== undefined) {
        testsPassed = p.testsPassed;
        testsFailed = p.testsFailed ?? 0;
        testPhaseId = p.id;
      }
    }
  }
  if (testsPassed !== undefined) {
    const failed = testsFailed ?? 0;
    chips.push({
      kind: "tests",
      label:
        failed > 0 ? `Tests · ${testsPassed} pass / ${failed} fail` : `Tests · ${testsPassed} pass`,
      tone: failed > 0 ? "error" : "success",
      ...(testPhaseId ? { phaseId: testPhaseId } : {}),
    });
  }

  // 4. Shots (visual gate screenshots)
  if (input.screenshots.length > 0) {
    const shotPhase = input.phases.find((p) => p.screenshots.length > 0);
    const anyFailed = input.screenshots.some((s) => s.status === "fail");
    chips.push({
      kind: "shots",
      label: `Shots · ${input.screenshots.length}`,
      tone: anyFailed ? "error" : "success",
      ...(shotPhase ? { phaseId: shotPhase.id } : {}),
    });
  }

  // 5. PR
  const pr = extractPrFromEntries(input.entries, input.prUrl);
  if (pr) {
    chips.push({
      kind: "pr",
      label: `PR #${pr.number}`,
      href: pr.url,
      tone: "success",
    });
  }

  return chips;
}

/**
 * End-to-end pure normalizer for the Phased Build View.
 */
export function normalizeBuildTraces(input: NormalizeBuildTracesInput): NormalizedBuildView {
  const safeTraces = Array.isArray(input.traces) ? input.traces : [];
  const entries = safeTraces.map((trace, idx) => normalizeTraceEntry(trace, idx));
  const phases = groupEntriesIntoPhases(entries, {
    isStreaming: input.isStreaming,
    maxPhases: input.maxPhases ?? DEFAULT_MAX_PHASES,
  });
  const screenshots = entries
    .map((e) => e.screenshot)
    .filter((s): s is VisualGateScreenshot => Boolean(s));
  const artifacts = extractBuildArtifacts({
    phases,
    entries,
    screenshots,
    milestones: input.milestones,
    planProse: input.planProse,
    prUrl: input.prUrl,
    testSummary: input.testSummary,
  });
  const activePhase = phases.find((p) => p.status === "active") ?? null;

  return {
    entries,
    phases,
    artifacts,
    screenshots,
    totalCalls: entries.length,
    failedCalls: entries.filter((e) => e.status === "error").length,
    totalDurationMs: entries.reduce((sum, e) => sum + (e.durationMs ?? 0), 0),
    activePhaseId: activePhase?.id ?? null,
  };
}
