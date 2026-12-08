import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import ts from "typescript";

/**
 * Maximum total characters permitted in a single edit/patch operation.
 * Enforces small surgical per-file patches rather than whole-file blob rewrites.
 */
export const MAX_PATCH_OPERATION_CHARS = 8_000;

export interface PatchItem {
  search: string;
  replace: string;
}

export function measurePatchOperationChars(patches: ReadonlyArray<PatchItem>): number {
  let total = 0;
  for (const patch of patches) {
    const searchLen = typeof patch?.search === "string" ? patch.search.length : 0;
    const replaceLen = typeof patch?.replace === "string" ? patch.replace.length : 0;
    total += Math.max(searchLen, replaceLen);
  }
  return total;
}

export type WriteGateLayer = "L1" | "L2" | "L3" | "ANCHOR" | "REWRITE_CAP" | "PATH" | "SIZE";

export interface ValidationResult {
  valid: boolean;
  layer?: "L1" | "L2" | "L3";
  code?: string;
  error?: string;
  line?: number;
  col?: number;
}

export interface ValidatePayloadOptions {
  /** Allow envelope-only top-level JSON keys (e.g. for whitelisted fixture files). */
  allowEnvelopeKeys?: boolean;
  /** Additional whitelisted JSON basenames permitted to contain envelope-only keys. */
  whitelistedJsonFiles?: string[];
}

export interface GatewayWriteOptions extends ValidatePayloadOptions {
  /** Reject if target file already exists and is non-empty (strict create mode). */
  createOnly?: boolean;
  /** POSIX file mode (default 0o660). */
  mode?: number;
}

export interface GatewayPatchOptions extends ValidatePayloadOptions {
  /** Override MAX_PATCH_OPERATION_CHARS (primarily for tests). */
  maxPatchChars?: number;
  /** True during targeted repair turns (iteration >= 2). Enforces single-hunk + 40% rewrite cap. */
  repairMode?: boolean;
  /** Failure class from diagnostic verdict; "syntax_error" is exempt from the 40% rewrite cap. */
  failureClass?: string;
  /** Current milestone iteration number. */
  iteration?: number;
  /** POSIX file mode (default 0o660). */
  mode?: number;
}

export interface GatewayRewriteOptions extends ValidatePayloadOptions {
  /** Set tracking files already rewritten in this milestone (max 1 rewrite per file per milestone). */
  rewrittenFiles?: Set<string>;
  /** POSIX file mode (default 0o660). */
  mode?: number;
}

export interface GatewayWriteResult {
  ok: true;
  status: "SUCCESS";
  path: string;
  bytesWritten: number;
  patchesApplied?: number;
  rewritten?: boolean;
  reason?: string;
}

export class WriteGateError extends Error {
  readonly layer: WriteGateLayer;
  readonly code: string;
  readonly filePath: string;
  readonly line?: number;
  readonly col?: number;
  readonly bytesWritten = 0;

  constructor(params: {
    layer: WriteGateLayer;
    code: string;
    filePath: string;
    message: string;
    line?: number;
    col?: number;
  }) {
    super(params.message);
    this.name = "WriteGateError";
    this.layer = params.layer;
    this.code = params.code;
    this.filePath = params.filePath;
    this.line = params.line;
    this.col = params.col;
  }
}

export const ENVELOPE_TOP_LEVEL_KEYS = new Set(["patches", "edits", "hunks", "diff", "tool_calls"]);

const PROTOCOL_ENVELOPE_RE = /^\s*\{\s*"(patches|edits|hunks|diff|tool_calls)"\s*:/;

const WHOLE_FILE_FENCE_RE = /^```[a-zA-Z0-9_+-]*[ \t]*\r?\n[\s\S]*\r?\n```$/;
const EMPTY_FENCE_RE = /^```[a-zA-Z0-9_+-]*[ \t]*\r?\n```$/;
const LEADING_FENCE_RE = /^\s*```/;

const MARKDOWN_TEXT_EXTS = new Set([".md", ".markdown", ".txt", ".rst", ".mdx"]);
const TS_JS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const SINGLE_LINE_CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"]);
const STRICT_CODE_EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".css",
  ".html",
  ".svg",
  ".xml",
  ".drawio",
  ".sh",
  ".ps1",
  ".sql",
  ".yaml",
  ".yml",
  ".json",
]);

/** Default rewrite cap: reject single repair edits replacing >40% of an existing valid file >=40 lines. */
export const REPAIR_REWRITE_CAP_RATIO = 0.4;
export const REPAIR_REWRITE_MIN_LINES = 40;

export function resolveSafeGatewayPath(workspaceRoot: string, userPath: string): string {
  const normalized = path.normalize(userPath).replace(/^(\/|\\)/, "");
  const rootResolved = path.resolve(workspaceRoot);
  const resolved = path.resolve(workspaceRoot, normalized);

  const rel = path.relative(rootResolved, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new WriteGateError({
      layer: "PATH",
      code: "PATH_TRAVERSAL",
      filePath: userPath,
      message: `Security Violation: Path traversal outside workspace is forbidden (${userPath})`,
    });
  }
  return resolved;
}

/**
 * L1 protocol-leak detector (pre-write):
 * Rejects tool/patch envelopes, whole-file markdown code fences, and single-line
 * escaped-newline payloads before touching disk.
 */
export function detectProtocolLeak(
  filePath: string,
  content: string,
  _options?: ValidatePayloadOptions
): ValidationResult {
  const ext = path.extname(filePath).toLowerCase();
  const trimmed = content.trim();

  if (ext !== ".json") {
    // 1. Patch/tool envelope JSON leaked into a non-JSON target
    if (PROTOCOL_ENVELOPE_RE.test(content)) {
      return {
        valid: false,
        layer: "L1",
        code: "PROTOCOL_ENVELOPE_LEAK",
        line: 1,
        col: 1,
        error: `Write gate L1 rejected ${filePath}:1:1: payload matches tool/patch envelope (patches/edits/hunks/diff/tool_calls) for non-JSON target.`,
      };
    }

    // 2. Whole-file markdown code fences
    if (!MARKDOWN_TEXT_EXTS.has(ext)) {
      if (
        WHOLE_FILE_FENCE_RE.test(trimmed) ||
        EMPTY_FENCE_RE.test(trimmed) ||
        (STRICT_CODE_EXTS.has(ext) && LEADING_FENCE_RE.test(content))
      ) {
        return {
          valid: false,
          layer: "L1",
          code: "MARKDOWN_CODE_FENCE_LEAK",
          line: 1,
          col: 1,
          error: `Write gate L1 rejected ${filePath}:1:1: payload contains markdown code fence wrapper instead of raw source.`,
        };
      }
    }

    // 3. Single-line heuristic: .ts/.js/.py payload > 200 bytes on one line containing escaped \n literals
    if (SINGLE_LINE_CODE_EXTS.has(ext)) {
      const byteLen = Buffer.byteLength(content, "utf8");
      if (byteLen > 200 && !/[\r\n]/.test(trimmed) && content.includes("\\n")) {
        return {
          valid: false,
          layer: "L1",
          code: "SINGLE_LINE_ESCAPED_NEWLINE",
          line: 1,
          col: 1,
          error: `Write gate L1 rejected ${filePath}:1:1: single-line code payload (${byteLen} bytes) contains escaped \\n literals (probable serialized JSON/envelope leak).`,
        };
      }
    }
  } else {
    // Even for .json files, reject markdown code fences wrapping JSON
    if (LEADING_FENCE_RE.test(content)) {
      return {
        valid: false,
        layer: "L1",
        code: "MARKDOWN_CODE_FENCE_LEAK",
        line: 1,
        col: 1,
        error: `Write gate L1 rejected ${filePath}:1:1: JSON payload contains markdown code fence wrapper.`,
      };
    }
  }

  return { valid: true };
}

function getTsScriptKind(ext: string): ts.ScriptKind {
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/**
 * L2 extension-bound parser (run on temp buffer before rename, and re-run on L3 readback).
 * JSON.parse success is NEVER treated as validity for a code file.
 */
export function parseByExtension(
  filePath: string,
  contentOrBuffer: string | Buffer,
  options?: ValidatePayloadOptions
): ValidationResult {
  const content = Buffer.isBuffer(contentOrBuffer)
    ? contentOrBuffer.toString("utf8")
    : contentOrBuffer;
  const ext = path.extname(filePath).toLowerCase();

  // 1. TypeScript / JavaScript parsed with explicit ScriptKind via TS compiler API
  if (TS_JS_EXTS.has(ext)) {
    try {
      const sourceFile = ts.createSourceFile(
        filePath,
        content,
        ts.ScriptTarget.Latest,
        true,
        getTsScriptKind(ext)
      );
      const diagnostics =
        (sourceFile as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ||
        [];
      if (diagnostics.length > 0) {
        const first = diagnostics[0];
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(first.start || 0);
        const lineNum = line + 1;
        const colNum = character + 1;
        const message = ts.flattenDiagnosticMessageText(first.messageText, "\n");
        return {
          valid: false,
          layer: "L2",
          code: "TS_PARSE_ERROR",
          line: lineNum,
          col: colNum,
          error: `Syntax error in ${filePath} [line ${lineNum}, col ${colNum}] (${filePath}:${lineNum}:${colNum}): ${message}`,
        };
      }
      return { valid: true };
    } catch (err: unknown) {
      return {
        valid: false,
        layer: "L2",
        code: "TS_PARSER_EXCEPTION",
        error: `AST parser failure in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // 2. Python real AST parse
  if (ext === ".py") {
    const pythonCmds = ["python3", "python"];
    for (const cmd of pythonCmds) {
      try {
        execFileSync(
          cmd,
          ["-c", "import ast, sys; ast.parse(sys.stdin.read(), filename=sys.argv[1])", filePath],
          {
            input: content,
            encoding: "utf8",
            timeout: 5000,
            stdio: ["pipe", "pipe", "pipe"],
          }
        );
        return { valid: true };
      } catch (err: unknown) {
        const e = err as { stderr?: string; message?: string; code?: string; status?: number };
        const stderr = e.stderr ? e.stderr.trim() : e.message || "";
        if (e.code === "ENOENT" || e.status === 9009 || stderr.includes("Python was not found")) {
          continue;
        }
        const lineMatch = stderr.match(/line\s+(\d+)/i);
        const lineNum = lineMatch ? Number.parseInt(lineMatch[1], 10) : 1;
        return {
          valid: false,
          layer: "L2",
          code: "PYTHON_PARSE_ERROR",
          line: lineNum,
          col: 1,
          error: `Python SyntaxError in ${filePath}:${lineNum}:1: ${stderr || "Invalid Python syntax"}`,
        };
      }
    }
    return { valid: true };
  }

  // 3. JSON parse + reject envelope-only top-level keys unless whitelisted
  if (ext === ".json") {
    try {
      const parsed: unknown = JSON.parse(content);
      if (
        !options?.allowEnvelopeKeys &&
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        const basename = path.basename(filePath).toLowerCase();
        const whitelist = new Set(
          (options?.whitelistedJsonFiles || []).map((f) => path.basename(f).toLowerCase())
        );
        if (!whitelist.has(basename)) {
          const keys = Object.keys(parsed as Record<string, unknown>);
          if (keys.length > 0 && keys.every((k) => ENVELOPE_TOP_LEVEL_KEYS.has(k))) {
            return {
              valid: false,
              layer: "L2",
              code: "JSON_ENVELOPE_REJECTED",
              line: 1,
              col: 1,
              error: `Write gate L2 rejected ${filePath}:1:1: JSON contains envelope-only top-level keys (${keys.join(", ")}).`,
            };
          }
        }
      }
      return { valid: true };
    } catch (err: unknown) {
      return {
        valid: false,
        layer: "L2",
        code: "JSON_PARSE_ERROR",
        line: 1,
        col: 1,
        error: `Invalid JSON syntax in ${filePath} (${filePath}:1:1): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // 4. SVG / XML / drawio
  if (ext === ".svg" || ext === ".xml" || ext === ".drawio") {
    const trimmed = content.trim();
    if (ext === ".svg" && (!trimmed.includes("<svg") || !trimmed.includes("</svg>"))) {
      return {
        valid: false,
        layer: "L2",
        code: "SVG_PARSE_ERROR",
        line: 1,
        col: 1,
        error: `Invalid SVG format in ${filePath}:1:1: missing <svg> root element or closing tag.`,
      };
    }
    if (
      (ext === ".xml" || ext === ".drawio") &&
      (!trimmed.startsWith("<") || !trimmed.endsWith(">"))
    ) {
      return {
        valid: false,
        layer: "L2",
        code: "XML_PARSE_ERROR",
        line: 1,
        col: 1,
        error: `Invalid XML format in ${filePath}:1:1: not enclosed in XML tags.`,
      };
    }
    return { valid: true };
  }

  return { valid: true };
}

/**
 * Runs L1 (protocol-leak detector) followed by L2 (extension-bound parser).
 */
export function validateFilePayload(
  filePath: string,
  content: string,
  options?: ValidatePayloadOptions
): ValidationResult {
  const l1 = detectProtocolLeak(filePath, content, options);
  if (!l1.valid) return l1;
  return parseByExtension(filePath, Buffer.from(content, "utf8"), options);
}

/**
 * L3 atomic write + readback verification:
 * 1. L1 pre-write check on payload.
 * 2. L2 extension-bound parse on the temp buffer BEFORE writing/renaming.
 * 3. Write to temp file in same directory, fsync, atomic rename.
 * 4. Read persisted bytes back from disk and re-run L1 + L2 before returning OK.
 * On any failure: abort/rollback, 0 bytes persisted on L1/L2 rejection, throw WriteGateError.
 */
function commitValidatedBytesSync(
  safePath: string,
  displayPath: string,
  content: string,
  options?: ValidatePayloadOptions & { mode?: number }
): number {
  // L1 pre-write protocol-leak detector
  const l1 = detectProtocolLeak(displayPath, content, options);
  if (!l1.valid) {
    throw new WriteGateError({
      layer: "L1",
      code: l1.code || "L1_REJECTED",
      filePath: displayPath,
      message: l1.error || `Write gate L1 rejected ${displayPath}`,
      line: l1.line,
      col: l1.col,
    });
  }

  // L2 extension-bound parser on the temp buffer BEFORE touching disk / rename
  const tempBuffer = Buffer.from(content, "utf8");
  const l2 = parseByExtension(displayPath, tempBuffer, options);
  if (!l2.valid) {
    throw new WriteGateError({
      layer: "L2",
      code: l2.code || "L2_REJECTED",
      filePath: displayPath,
      message: l2.error || `Write gate L2 rejected ${displayPath}`,
      line: l2.line,
      col: l2.col,
    });
  }

  const mode = options?.mode ?? 0o660;
  const dir = path.dirname(safePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const hadPreImage = fs.existsSync(safePath);
  const preImageBytes = hadPreImage ? fs.readFileSync(safePath) : null;

  const base = path.basename(safePath);
  const tempPath = path.join(
    dir,
    `.${base}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  );

  try {
    const fd = fs.openSync(tempPath, "w", mode);
    try {
      fs.writeFileSync(fd, tempBuffer);
      try {
        fs.fsyncSync(fd);
      } catch {
        // Ignore fsync errors on virtual filesystems
      }
    } finally {
      fs.closeSync(fd);
    }

    try {
      fs.renameSync(tempPath, safePath);
    } catch {
      fs.copyFileSync(tempPath, safePath);
      fs.unlinkSync(tempPath);
    }
  } catch (err) {
    if (fs.existsSync(tempPath)) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Best-effort temp cleanup
      }
    }
    throw err;
  }

  // L3 readback verification: read persisted bytes back and re-run L1 + L2
  const persistedBytes = fs.readFileSync(safePath);
  const persistedText = persistedBytes.toString("utf8");
  const readbackCheck = validateFilePayload(displayPath, persistedText, options);
  const bytesMatch = persistedBytes.equals(tempBuffer);

  if (!bytesMatch || !readbackCheck.valid) {
    // Roll back on readback mismatch/corruption
    try {
      if (hadPreImage && preImageBytes) {
        fs.writeFileSync(safePath, preImageBytes);
      } else if (!hadPreImage && fs.existsSync(safePath)) {
        fs.unlinkSync(safePath);
      }
    } catch {
      // Best-effort rollback
    }
    throw new WriteGateError({
      layer: "L3",
      code: readbackCheck.code || "L3_READBACK_MISMATCH",
      filePath: displayPath,
      message: !bytesMatch
        ? `Write gate L3 readback mismatch for ${displayPath}: persisted bytes differed from validated buffer.`
        : `Write gate L3 readback validation failed for ${displayPath}: ${readbackCheck.error}`,
      line: readbackCheck.line,
      col: readbackCheck.col,
    });
  }

  return persistedBytes.length;
}

/**
 * Create-file (raw source) mutation entrypoint.
 * Strictly handles raw source — never parses content as patch envelopes and never falls back.
 */
export function gatewayCreateFile(
  workspaceRoot: string,
  relativePath: string,
  content: string,
  options?: GatewayWriteOptions
): GatewayWriteResult {
  const safePath = resolveSafeGatewayPath(workspaceRoot, relativePath);
  if (options?.createOnly && fs.existsSync(safePath)) {
    const existing = fs.readFileSync(safePath, "utf8");
    if (existing.length > 0) {
      throw new WriteGateError({
        layer: "REWRITE_CAP",
        code: "FILE_ALREADY_EXISTS",
        filePath: relativePath,
        message: `Refusing create-file on existing non-empty file ${relativePath}. Use surgical patch or explicit rewrite_file(reason).`,
      });
    }
  }

  const bytesWritten = commitValidatedBytesSync(safePath, relativePath, content, options);
  return {
    ok: true,
    status: "SUCCESS",
    path: relativePath,
    bytesWritten,
  };
}

/**
 * Explicit full-file rewrite entrypoint (`rewrite_file(reason)`).
 * Allowed at most once per file per milestone when `rewrittenFiles` is supplied.
 */
export function gatewayRewriteFile(
  workspaceRoot: string,
  relativePath: string,
  content: string,
  reason: string,
  options?: GatewayRewriteOptions
): GatewayWriteResult {
  const trimmedReason = typeof reason === "string" ? reason.trim() : "";
  if (!trimmedReason) {
    throw new WriteGateError({
      layer: "REWRITE_CAP",
      code: "REWRITE_REASON_REQUIRED",
      filePath: relativePath,
      message: `Explicit rewrite_file(${relativePath}) requires a non-empty reason.`,
    });
  }

  const normalizedKey = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (options?.rewrittenFiles && options.rewrittenFiles.has(normalizedKey)) {
    throw new WriteGateError({
      layer: "REWRITE_CAP",
      code: "REWRITE_LIMIT_EXCEEDED",
      filePath: relativePath,
      message: `Rewrite cap exceeded for ${relativePath}: explicit rewrite_file(reason) is allowed at most once per file per milestone.`,
    });
  }

  const safePath = resolveSafeGatewayPath(workspaceRoot, relativePath);
  const bytesWritten = commitValidatedBytesSync(safePath, relativePath, content, options);

  if (options?.rewrittenFiles) {
    options.rewrittenFiles.add(normalizedKey);
  }

  return {
    ok: true,
    status: "SUCCESS",
    path: relativePath,
    bytesWritten,
    rewritten: true,
    reason: trimmedReason,
  };
}

/**
 * Evaluates the repair-turn 40% rewrite cap against an existing file.
 * Exempts: files < 40 lines, invalid existing files, and failure_class === "syntax_error".
 */
export function evaluateRepairRewriteCap(params: {
  filePath: string;
  existingContent: string;
  patches: ReadonlyArray<PatchItem>;
  failureClass?: string;
  iteration?: number;
}): { allowed: boolean; error?: string; replacedRatio?: number } {
  if (params.patches.length !== 1) {
    return {
      allowed: false,
      error: `Repair turn for ${params.filePath} must use a single-hunk edit (got ${params.patches.length} hunks).`,
    };
  }

  if (params.failureClass === "syntax_error") {
    return { allowed: true };
  }

  const existingLines = params.existingContent.split(/\r?\n/);
  if (existingLines.length < REPAIR_REWRITE_MIN_LINES) {
    return { allowed: true };
  }

  // Only enforce cap on existing valid files
  const existingValidity = validateFilePayload(params.filePath, params.existingContent);
  if (!existingValidity.valid) {
    return { allowed: true };
  }

  const hunk = params.patches[0];
  const searchLines = hunk.search.split(/\r?\n/).length;
  const lineRatio = searchLines / existingLines.length;
  const charRatio =
    params.existingContent.length > 0 ? hunk.search.length / params.existingContent.length : 0;
  const replacedRatio = Math.max(lineRatio, charRatio);

  if (replacedRatio > REPAIR_REWRITE_CAP_RATIO) {
    const pct = Math.round(replacedRatio * 100);
    return {
      allowed: false,
      replacedRatio,
      error: `Rewrite cap rejected single-hunk edit for ${params.filePath} (iter ${params.iteration ?? 2}): edit replaces ${pct}% (>40%) of an existing valid ${existingLines.length}-line file. Use a smaller targeted edit or an explicit rewrite_file(reason) call (at most once per file per milestone).`,
    };
  }

  return { allowed: true, replacedRatio };
}

/**
 * Patch-file (surgical search/replace) mutation entrypoint.
 * Strictly requires an existing file and matching search anchor(s).
 * A missed search anchor is an error result (0 bytes written), NEVER a fallback write.
 */
export function gatewayPatchFile(
  workspaceRoot: string,
  relativePath: string,
  patches: ReadonlyArray<PatchItem>,
  options?: GatewayPatchOptions
): GatewayWriteResult {
  if (!patches || !Array.isArray(patches) || patches.length === 0) {
    throw new WriteGateError({
      layer: "ANCHOR",
      code: "EMPTY_PATCHES",
      filePath: relativePath,
      message: "Patches array must contain at least one { search, replace } patch",
    });
  }

  const maxChars =
    typeof options?.maxPatchChars === "number" && options.maxPatchChars > 0
      ? options.maxPatchChars
      : MAX_PATCH_OPERATION_CHARS;
  const opChars = measurePatchOperationChars(patches);
  if (opChars > maxChars) {
    throw new WriteGateError({
      layer: "SIZE",
      code: "PATCH_SIZE_EXCEEDED",
      filePath: relativePath,
      message: `Patch size limit exceeded for ${relativePath}: operation size (${opChars} chars) exceeds MAX_PATCH_OPERATION_CHARS (${maxChars}). Split into smaller per-file surgical patches and commit incrementally.`,
    });
  }

  const safePath = resolveSafeGatewayPath(workspaceRoot, relativePath);
  if (!fs.existsSync(safePath)) {
    throw new WriteGateError({
      layer: "ANCHOR",
      code: "FILE_NOT_FOUND",
      filePath: relativePath,
      message: `File not found to patch: ${relativePath}`,
    });
  }

  const originalContent = fs.readFileSync(safePath, "utf8");
  const isCrlf = originalContent.includes("\r\n");

  if (options?.repairMode) {
    const capCheck = evaluateRepairRewriteCap({
      filePath: relativePath,
      existingContent: originalContent,
      patches,
      failureClass: options.failureClass,
      iteration: options.iteration,
    });
    if (!capCheck.allowed) {
      throw new WriteGateError({
        layer: "REWRITE_CAP",
        code: "REPAIR_REWRITE_CAP",
        filePath: relativePath,
        message: capCheck.error || `Rewrite cap rejected edit for ${relativePath}`,
      });
    }
  }

  let content = originalContent;
  let appliedCount = 0;

  for (let i = 0; i < patches.length; i++) {
    const patch = patches[i];
    if (typeof patch.search !== "string" || typeof patch.replace !== "string") {
      throw new WriteGateError({
        layer: "ANCHOR",
        code: "INVALID_PATCH_ITEM",
        filePath: relativePath,
        message: `Patch at index ${i} must provide 'search' and 'replace' strings`,
      });
    }

    if (patch.search.length === 0) {
      throw new WriteGateError({
        layer: "ANCHOR",
        code: "EMPTY_SEARCH_ANCHOR",
        filePath: relativePath,
        message: `Patch at index ${i} for ${relativePath} has an empty search anchor.`,
      });
    }

    let searchStr = patch.search;
    let replaceStr = patch.replace;
    if (!content.includes(searchStr) && isCrlf) {
      const crlfSearch = searchStr.replace(/\r?\n/g, "\r\n");
      if (content.includes(crlfSearch)) {
        searchStr = crlfSearch;
        replaceStr = replaceStr.replace(/\r?\n/g, "\r\n");
      }
    }

    const idx = content.indexOf(searchStr);
    if (idx === -1) {
      throw new WriteGateError({
        layer: "ANCHOR",
        code: "ANCHOR_NOT_FOUND",
        filePath: relativePath,
        message: `Target text not found in ${relativePath}: ${JSON.stringify(patch.search.slice(0, 100))}`,
      });
    }

    content = content.slice(0, idx) + replaceStr + content.slice(idx + searchStr.length);
    appliedCount++;
  }

  const bytesWritten = commitValidatedBytesSync(safePath, relativePath, content, options);
  return {
    ok: true,
    status: "SUCCESS",
    path: relativePath,
    patchesApplied: appliedCount,
    bytesWritten,
  };
}

export interface LandThenRepairResult {
  /** True when the content landed on disk (L1 passed). */
  landed: boolean;
  /** L1 hard-rejection (nothing written) or L2 parse diagnostics (content landed). */
  layer?: "L1" | "L2";
  code?: string;
  bytesWritten: number;
  /** Exact line:col plus ~10 numbered context lines when L2 reported a parse error. */
  diagnostics?: string;
}

function numberedContextAround(filePath: string, content: string, line: number): string {
  const lines = content.split(/\r?\n/);
  const from = Math.max(1, line - 5);
  const to = Math.min(lines.length, line + 5);
  return lines
    .slice(from - 1, to)
    .map((l, i) => `${from + i}: ${l}`)
    .join("\n");
}

/**
 * Hybrid land-then-repair write used by the direct loop:
 * - L1 (protocol/envelope/fence leaks): hard-rejected at write time, nothing is written.
 * - L2 and beyond: the content LANDS on disk; parse diagnostics are returned with exact
 *   line:col plus ~10 lines of numbered context so the caller repairs with small edits.
 */
export function gatewayWriteLandThenRepair(
  workspaceRoot: string,
  relativePath: string,
  content: string,
  options?: GatewayWriteOptions
): LandThenRepairResult {
  const safePath = resolveSafeGatewayPath(workspaceRoot, relativePath);

  // L1: hard reject before touching disk.
  const l1 = detectProtocolLeak(relativePath, content, options);
  if (!l1.valid) {
    return {
      landed: false,
      layer: "L1",
      code: l1.code,
      bytesWritten: 0,
      diagnostics: l1.error,
    };
  }

  // Everything else LANDS, then we report parse diagnostics for repair.
  const dir = path.dirname(safePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(safePath, content);
  const bytesWritten = Buffer.byteLength(content, "utf8");

  const l2 = parseByExtension(relativePath, Buffer.from(content, "utf8"), options);
  if (!l2.valid) {
    const line = l2.line ?? 1;
    const diagnostics = `${l2.error}\nContext (${relativePath}):\n${numberedContextAround(
      relativePath,
      content,
      line
    )}`;
    return { landed: true, layer: "L2", code: l2.code, bytesWritten, diagnostics };
  }

  return { landed: true, bytesWritten };
}
