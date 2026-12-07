import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type FailureClass =
  "syntax_error" | "type_error" | "import_error" | "test_assertion" | "runtime_crash" | "timeout";

export interface SuspectedLocation {
  file: string;
  line?: number;
  col?: number;
}

export interface StructuredDiagnosticVerdict {
  command: string;
  exit_code: number;
  failure_class: FailureClass;
  failing_tests: string[];
  suspected_locations: SuspectedLocation[];
  stderr_excerpt: string;
  failure_signature: string;
}

export interface LiveCodeSlice {
  file: string;
  centerLine: number;
  startLine: number;
  endLine: number;
  totalLines: number;
  numberedContent: string;
}

export const MAX_FAILING_TESTS = 10;
export const MAX_SUSPECTED_LOCATIONS = 5;
export const STDERR_EXCERPT_MAX_LINES = 60;
export const STDERR_EXCERPT_MAX_BYTES = 2_560; // 2.5 KB
export const LIVE_SLICE_RADIUS_LINES = 25;

// Matches ANSI CSI, OSC, and 2-byte ESC sequences
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

export function stripAnsi(input: string): string {
  if (!input) return "";
  return input.replace(ANSI_ESCAPE_RE, "");
}

const CONCRETE_ERROR_PATTERNS: RegExp[] = [
  /\bSyntaxError\b/i,
  /\bParseError\b/i,
  /\bTypeError\b/,
  /\bReferenceError\b/,
  /\bRangeError\b/,
  /\bAssertionError\b/i,
  /\bERR_ASSERTION\b/,
  /\bERR_MODULE_NOT_FOUND\b/,
  /\bMODULE_NOT_FOUND\b/,
  /Cannot find module\b/i,
  /Cannot find package\b/i,
  /\bImportError\b|\bModuleNotFoundError\b/,
  /Failed to resolve import\b/i,
  /error TS\d{4}\b/,
  /Write gate L[123] rejected\b/i,
  /AST (?:syntax gate|validation) rejected\b/i,
  /^\s*not ok \d+\s+-/,
  /^\s*[✖✕×]\s+/,
  /^\s*FAIL(?:ED)?\s+/,
  /\bUnexpected token\b/i,
  /\bError:\s+\S/,
];

export function classifyFailure(rawOutput: string, exitCode: number): FailureClass {
  const output = stripAnsi(rawOutput || "");

  if (
    exitCode === 124 ||
    /\b(?:ETIMEDOUT|timed?\s*out|timeout\s+exceeded|SIGTERM[^\n]*timeout)\b/i.test(output)
  ) {
    return "timeout";
  }

  if (
    /\b(?:SyntaxError|ParseError|Unexpected token|Invalid syntax)\b/i.test(output) ||
    /error TS1\d{3}\b/.test(output) ||
    /Write gate L[12] rejected/i.test(output) ||
    /AST (?:syntax gate|validation) rejected/i.test(output)
  ) {
    return "syntax_error";
  }

  if (
    /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ImportError|ModuleNotFoundError)\b/.test(output) ||
    /Cannot find (?:module|package)\b/i.test(output) ||
    /Failed to resolve import\b/i.test(output) ||
    /error TS2307\b/.test(output)
  ) {
    return "import_error";
  }

  if (
    /error TS(?:2|7)\d{3}\b/.test(output) ||
    /\bTypeError\b/.test(output) ||
    /Type '[^']+' is not assignable/i.test(output)
  ) {
    return "type_error";
  }

  if (
    /\b(?:AssertionError|ERR_ASSERTION)\b/.test(output) ||
    /^\s*not ok \d+\s+-/m.test(output) ||
    /^\s*[✖✕×]\s+/m.test(output) ||
    /^\s*FAIL(?:ED)?\s+/m.test(output) ||
    /^\s*●\s+/m.test(output) ||
    /\bExpected\b[\s\S]{0,160}\b(?:Received|Actual)\b/i.test(output) ||
    /\bassert\.[a-zA-Z]+\b/.test(output)
  ) {
    return "test_assertion";
  }

  return "runtime_crash";
}

function cleanTestName(raw: string): string {
  return raw
    .trim()
    .replace(/\s+\(\d+(?:\.\d+)?\s*m?s\)\s*$/i, "")
    .replace(/\s+#\s*(?:SKIP|TODO).*$/i, "")
    .trim();
}

/**
 * Parses up to 10 failing test names from Node test runner (TAP/spec), Vitest, Jest, or Pytest output.
 */
export function parseFailingTests(rawOutput: string): string[] {
  const output = stripAnsi(rawOutput || "");
  const lines = output.split(/\r?\n/);
  const found: string[] = [];
  const seen = new Set<string>();

  const pushName = (raw: string) => {
    const cleaned = cleanTestName(raw);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    found.push(cleaned);
  };

  for (const line of lines) {
    if (found.length >= MAX_FAILING_TESTS) break;

    // TAP: "not ok 1 - my failing test" (skip pure runner summary or empty)
    const tapMatch = line.match(/^\s*not ok \d+\s*-\s*(.+)$/);
    if (tapMatch) {
      pushName(tapMatch[1]);
      continue;
    }

    // Node test spec reporter / Vitest: "✖ test name (12.3ms)" or "× test name"
    const specMatch = line.match(/^\s*[✖✕×]\s+(.+)$/);
    if (specMatch) {
      pushName(specMatch[1]);
      continue;
    }

    // Pytest: "FAILED tests/test_foo.py::test_bar - AssertionError"
    const pytestMatch = line.match(/^\s*FAILED\s+([^\s]+::[^\s]+)/);
    if (pytestMatch) {
      pushName(pytestMatch[1]);
      continue;
    }

    // Jest bullet: "  ● suite › test name"
    const jestBullet = line.match(/^\s*●\s+(.+)$/);
    if (jestBullet) {
      pushName(jestBullet[1]);
      continue;
    }

    // Vitest / Jest FAIL line: "FAIL tests/foo.test.ts > test name" or "FAIL tests/foo.test.ts"
    const failMatch = line.match(/^\s*FAIL\s+(.+)$/);
    if (failMatch) {
      pushName(failMatch[1]);
    }
  }

  return found.slice(0, MAX_FAILING_TESTS);
}

function normalizeLocationPath(rawFile: string, repoRoot?: string): string {
  let file = rawFile.trim().replace(/^file:\/\//i, "");
  // Handle Windows file:///C:/...
  if (/^\/[a-zA-Z]:\//.test(file)) {
    file = file.slice(1);
  }
  file = file.replace(/\\/g, "/");
  if (repoRoot) {
    const normRoot = path.resolve(repoRoot).replace(/\\/g, "/").replace(/\/$/, "");
    if (file.toLowerCase().startsWith(normRoot.toLowerCase() + "/")) {
      file = file.slice(normRoot.length + 1);
    }
  }
  file = file.replace(/^\.\//, "");
  return file;
}

function isInternalStackPath(file: string): boolean {
  const lower = file.toLowerCase();
  return (
    lower.startsWith("node:") ||
    lower.includes("node_modules/") ||
    lower.includes("/tsx/dist/") ||
    lower.includes("/esbuild/") ||
    lower.startsWith("internal/") ||
    lower === "<anonymous>"
  );
}

/**
 * Extracts up to 5 suspected file:line:col locations from compiler errors and stack traces.
 */
export function extractSuspectedLocations(
  rawOutput: string,
  repoRoot?: string
): SuspectedLocation[] {
  const output = stripAnsi(rawOutput || "");
  const locations: SuspectedLocation[] = [];
  const seen = new Set<string>();

  const addLoc = (rawFile: string, lineStr?: string, colStr?: string) => {
    if (locations.length >= MAX_SUSPECTED_LOCATIONS) return;
    const file = normalizeLocationPath(rawFile, repoRoot);
    if (!file || isInternalStackPath(file)) return;
    const line = lineStr ? Number.parseInt(lineStr, 10) : undefined;
    const col = colStr ? Number.parseInt(colStr, 10) : undefined;
    const key = `${file.toLowerCase()}:${line ?? 0}:${col ?? 0}`;
    if (seen.has(key)) return;
    seen.add(key);
    locations.push({
      file,
      ...(Number.isFinite(line) && (line as number) > 0 ? { line } : {}),
      ...(Number.isFinite(col) && (col as number) > 0 ? { col } : {}),
    });
  };

  const lines = output.split(/\r?\n/);
  for (const line of lines) {
    if (locations.length >= MAX_SUSPECTED_LOCATIONS) break;

    // 1. TypeScript compiler format: src/host/jobs.ts(42,10): error TS...
    const tsRe =
      /([a-zA-Z]:[\\/][^\s()]+?\.(?:tsx?|jsx?|mjs|cjs|py)|[a-zA-Z0-9_./\\-]+\.(?:tsx?|jsx?|mjs|cjs|py))\((\d+),(\d+)\)/g;
    let m: RegExpExecArray | null;
    while ((m = tsRe.exec(line)) !== null) {
      addLoc(m[1], m[2], m[3]);
    }

    // 2. Python traceback: File "src/app.py", line 17
    const pyRe = /File\s+"([^"]+\.py)",\s+line\s+(\d+)/g;
    while ((m = pyRe.exec(line)) !== null) {
      addLoc(m[1], m[2]);
    }

    // 3. Node / V8 / esbuild / tsx / WriteGate: file:///.../foo.ts:12:5 or src/foo.ts:12:5
    const stackRe =
      /(?:file:\/\/\/?)?((?:[a-zA-Z]:[\\/]|[./]|[a-zA-Z0-9_-]+[\\/])[^\s():"'<>]+?\.(?:tsx?|jsx?|mjs|cjs|py|json)):(\d+)(?::(\d+))?/g;
    while ((m = stackRe.exec(line)) !== null) {
      addLoc(m[1], m[2], m[3]);
    }
  }

  return locations.slice(0, MAX_SUSPECTED_LOCATIONS);
}

function findFirstConcreteErrorLineIndex(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (CONCRETE_ERROR_PATTERNS.some((re) => re.test(line))) {
      return i;
    }
  }
  return -1;
}

/**
 * Produces an ANSI-stripped stderr excerpt of 40-60 lines (capped at <= 2.5 KB)
 * that always preserves the first concrete error line.
 */
export function buildStderrExcerpt(
  rawOutput: string,
  maxLines: number = STDERR_EXCERPT_MAX_LINES,
  maxBytes: number = STDERR_EXCERPT_MAX_BYTES
): string {
  const cleaned = stripAnsi(rawOutput || "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!cleaned) return "(no stderr/stdout captured)";

  const allLines = cleaned.split("\n");
  const firstErrIdx = findFirstConcreteErrorLineIndex(allLines);
  const startIdx = firstErrIdx >= 0 ? Math.max(0, firstErrIdx - 3) : 0;
  const candidateLines = allLines.slice(startIdx, startIdx + maxLines);

  const kept: string[] = [];
  let bytesUsed = 0;

  for (let i = 0; i < candidateLines.length; i++) {
    const line = candidateLines[i];
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytesUsed + lineBytes <= maxBytes) {
      kept.push(line);
      bytesUsed += lineBytes;
    } else {
      if (kept.length === 0) {
        // First line itself exceeds budget — hard-trim UTF-8 safely
        let trimmed = line;
        while (Buffer.byteLength(trimmed, "utf8") > maxBytes && trimmed.length > 0) {
          trimmed = trimmed.slice(0, Math.floor(trimmed.length * 0.85));
        }
        kept.push(trimmed);
      }
      break;
    }
  }

  return kept.join("\n").trim();
}

function normalizeErrorLineForSignature(line: string): string {
  return stripAnsi(line)
    .trim()
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, "<ts>")
    .replace(/0x[0-9a-f]+/gi, "<hex>")
    .replace(/\b\d+(?:\.\d+)?\s*m?s\b/gi, "<dur>")
    .replace(
      /(?:[a-zA-Z]:)?(?:[\\/][^\\/\s]+)+[\\/]([^\\/\s]+\.(?:tsx?|jsx?|mjs|cjs|py|json))/g,
      "$1"
    )
    .replace(/tmp-[a-z0-9_-]+/gi, "<tmp>")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .slice(0, 240);
}

function extractPrimaryErrorLine(excerpt: string, failingTests: string[]): string {
  const lines = excerpt
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const concreteIdx = findFirstConcreteErrorLineIndex(lines);
  let primary = concreteIdx >= 0 ? lines[concreteIdx] : lines[0] || "unknown_error";

  // If the first concrete line is a bare TAP/spec header and the next line has the error message,
  // combine them so different assertion errors in different tests stay distinct.
  if (
    concreteIdx >= 0 &&
    concreteIdx + 1 < lines.length &&
    /^(?:not ok \d+|✖|✕|×|FAIL)\b/.test(primary)
  ) {
    const nextConcrete = lines
      .slice(concreteIdx + 1, concreteIdx + 8)
      .find((l) => /\b(?:Error|Expected|Actual|Received|error TS\d+|Cannot find)\b/i.test(l));
    if (nextConcrete) {
      primary = `${primary} | ${nextConcrete}`;
    }
  }

  if (failingTests.length > 0 && !primary.toLowerCase().includes(failingTests[0].toLowerCase())) {
    primary = `${failingTests[0]} | ${primary}`;
  }

  return primary;
}

export function computeFailureSignature(params: {
  failureClass: FailureClass;
  primaryFile: string;
  firstErrorLine: string;
}): string {
  const normFile = (params.primaryFile || "unknown").replace(/\\/g, "/").toLowerCase();
  const normErr = normalizeErrorLineForSignature(params.firstErrorLine || "unknown");
  const digest = crypto
    .createHash("sha256")
    .update(`${params.failureClass}|${normFile}|${normErr}`)
    .digest("hex")
    .slice(0, 16);
  return `${params.failureClass}:${digest}`;
}

/**
 * Builds the Layer 2 structured diagnostic verdict for any failing test/gate run.
 */
export function buildStructuredDiagnosticVerdict(params: {
  command: string;
  exitCode: number;
  output: string;
  repoRoot?: string;
  fallbackFile?: string;
}): StructuredDiagnosticVerdict {
  const cleanedOutput = stripAnsi(params.output || "");
  const failure_class = classifyFailure(cleanedOutput, params.exitCode);
  const failing_tests = parseFailingTests(cleanedOutput);
  const suspected_locations = extractSuspectedLocations(cleanedOutput, params.repoRoot);
  const stderr_excerpt = buildStderrExcerpt(cleanedOutput);
  const primaryFile =
    suspected_locations[0]?.file ||
    (params.fallbackFile ? normalizeLocationPath(params.fallbackFile, params.repoRoot) : "unknown");
  const firstErrorLine = extractPrimaryErrorLine(stderr_excerpt, failing_tests);
  const failure_signature = computeFailureSignature({
    failureClass: failure_class,
    primaryFile,
    firstErrorLine,
  });

  return {
    command: params.command || "test",
    exit_code: params.exitCode,
    failure_class,
    failing_tests,
    suspected_locations,
    stderr_excerpt,
    failure_signature,
  };
}

export function formatDiagnosticVerdictForBuilder(verdict: StructuredDiagnosticVerdict): string {
  const locSummary =
    verdict.suspected_locations.length > 0
      ? verdict.suspected_locations
          .map((l) => `${l.file}${l.line ? `:${l.line}${l.col ? `:${l.col}` : ""}` : ""}`)
          .join(", ")
      : "none detected";
  const testsSummary =
    verdict.failing_tests.length > 0 ? verdict.failing_tests.join("; ") : "none parsed";

  return [
    `[NEEDS_FIX DIAGNOSTIC VERDICT]`,
    `command: ${verdict.command}`,
    `exit_code: ${verdict.exit_code}`,
    `failure_class: ${verdict.failure_class}`,
    `failure_signature: ${verdict.failure_signature}`,
    `failing_tests: ${testsSummary}`,
    `suspected_locations: ${locSummary}`,
    `stderr_excerpt:`,
    verdict.stderr_excerpt,
  ].join("\n");
}

/**
 * Reads a live line-numbered slice (±radius lines) from disk around centerLine.
 */
export function readLiveLineNumberedSlice(
  repoRoot: string,
  relFile: string,
  centerLine: number = 1,
  radius: number = LIVE_SLICE_RADIUS_LINES
): LiveCodeSlice | null {
  if (!relFile || !relFile.trim()) return null;
  const fullPath = path.isAbsolute(relFile) ? relFile : path.resolve(repoRoot, relFile);
  if (!fs.existsSync(fullPath)) return null;
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return null;
    const raw = fs.readFileSync(fullPath, "utf8");
    const lines = raw.split(/\r?\n/);
    const totalLines = lines.length;
    const safeCenter = Math.max(1, Math.min(totalLines, Math.floor(centerLine || 1)));
    const startLine = Math.max(1, safeCenter - radius);
    const endLine = Math.min(totalLines, safeCenter + radius);
    const width = String(endLine).length;
    const numberedContent = lines
      .slice(startLine - 1, endLine)
      .map((line, idx) => {
        const lineNo = startLine + idx;
        const marker = lineNo === safeCenter ? ">>>" : "   ";
        return `${marker} ${String(lineNo).padStart(width, " ")} | ${line}`;
      })
      .join("\n");
    return {
      file: normalizeLocationPath(relFile, repoRoot),
      centerLine: safeCenter,
      startLine,
      endLine,
      totalLines,
      numberedContent,
    };
  } catch {
    return null;
  }
}

function normalizeRel(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Resolves ONLY the suspected file(s) to target on a repair turn after needs_fix.
 * Guarantees the milestone does NOT restart at file 1 or re-bank unrelated milestone files.
 */
export function resolveRepairTargetFiles(params: {
  verdict?: StructuredDiagnosticVerdict;
  feedback?: string[];
  plannedFiles?: string[];
  modifiedFiles?: string[];
  lastTargetFile?: string;
  repoRoot: string;
}): string[] {
  const knownFiles = Array.from(
    new Set(
      [...(params.plannedFiles || []), ...(params.modifiedFiles || [])]
        .map(normalizeRel)
        .filter(Boolean)
    )
  );
  const knownByLower = new Map<string, string>(knownFiles.map((f) => [f.toLowerCase(), f]));

  const resolved: string[] = [];
  const seen = new Set<string>();
  const addTarget = (file: string) => {
    const norm = normalizeRel(file);
    if (!norm) return;
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    resolved.push(norm);
  };

  // 1. Prefer suspected_locations from the structured verdict
  if (params.verdict && params.verdict.suspected_locations.length > 0) {
    const matchedKnown: string[] = [];
    const matchedOnDisk: string[] = [];
    for (const loc of params.verdict.suspected_locations) {
      const norm = normalizeLocationPath(loc.file, params.repoRoot);
      const exactKnown = knownByLower.get(norm.toLowerCase());
      if (exactKnown) {
        matchedKnown.push(exactKnown);
        continue;
      }
      const suffixKnown = knownFiles.find(
        (kf) =>
          kf.toLowerCase().endsWith(`/${norm.toLowerCase()}`) ||
          norm.toLowerCase().endsWith(`/${kf.toLowerCase()}`)
      );
      if (suffixKnown) {
        matchedKnown.push(suffixKnown);
        continue;
      }
      // Only consider files strictly inside params.repoRoot
      if (path.isAbsolute(norm)) continue;
      const absCandidate = path.resolve(params.repoRoot, norm);
      const relFromRoot = path.relative(path.resolve(params.repoRoot), absCandidate);
      if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) continue;
      if (fs.existsSync(absCandidate)) {
        matchedOnDisk.push(norm);
      }
    }

    // If any suspected locations match milestone/modified source files, target ONLY those
    if (matchedKnown.length > 0) {
      for (const f of matchedKnown) addTarget(f);
      return resolved;
    }
    if (matchedOnDisk.length > 0) {
      for (const f of matchedOnDisk) addTarget(f);
      return resolved;
    }
  }

  // 2. Scan critic feedback text for explicit mentions of known milestone files
  const combinedFeedback = (params.feedback || []).join("\n");
  if (combinedFeedback) {
    for (const kf of knownFiles) {
      const base = path.basename(kf);
      if (combinedFeedback.includes(kf) || (base.length > 3 && combinedFeedback.includes(base))) {
        addTarget(kf);
      }
    }
    if (resolved.length > 0) return resolved;
  }

  // 3. Fallback to lastTargetFile only (never all plannedFiles)
  if (params.lastTargetFile && params.lastTargetFile.trim()) {
    addTarget(params.lastTargetFile);
    return resolved;
  }

  if (knownFiles.length > 0) {
    addTarget(knownFiles[knownFiles.length - 1]);
  }
  return resolved;
}

/**
 * Builds the pre-loaded repair turn prompt context containing the structured verdict
 * and live ±25-line numbered slice(s) read directly from disk.
 */
export function buildRepairPromptContext(params: {
  verdict: StructuredDiagnosticVerdict;
  repoRoot: string;
  targetFiles: string[];
}): string {
  const sections: string[] = [
    "\nTARGETED REPAIR CONTEXT (do NOT touch unrelated milestone files):",
    JSON.stringify(params.verdict, null, 2),
  ];

  // Live line-numbered slice (±25 lines) around the first suspected location inside repoRoot (or targeted file)
  const safeLoc = params.verdict.suspected_locations.find((loc) => {
    const norm = normalizeLocationPath(loc.file, params.repoRoot);
    if (!norm || path.isAbsolute(norm)) return false;
    const abs = path.resolve(params.repoRoot, norm);
    const rel = path.relative(path.resolve(params.repoRoot), abs);
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  });
  const primaryFile = safeLoc?.file || params.targetFiles[0];
  const primaryLine = safeLoc?.line ?? 1;
  if (primaryFile) {
    const slice = readLiveLineNumberedSlice(
      params.repoRoot,
      primaryFile,
      primaryLine,
      LIVE_SLICE_RADIUS_LINES
    );
    if (slice) {
      sections.push(
        `\nLIVE DISK SLICE (${slice.file}, lines ${slice.startLine}-${slice.endLine} of ${slice.totalLines}, centered at line ${slice.centerLine}):\n${slice.numberedContent}`
      );
    }
  }

  return sections.join("\n") + "\n";
}
