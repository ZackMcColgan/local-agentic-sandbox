import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { resolveRealConfinedPath } from "./pathConfinement.js";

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

export type WriteGateLayer = "L1" | "L2" | "L3" | "ANCHOR" | "PATH" | "SIZE";

export interface ValidationResult {
  valid: boolean;
  layer?: "L1" | "L2" | "L3";
  code?: string;
  error?: string;
  line?: number;
  col?: number;
}

export interface ValidatePayloadOptions {
  allowEnvelopeKeys?: boolean;
  whitelistedJsonFiles?: string[];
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

export function detectProtocolLeak(
  filePath: string,
  content: string,
  _options?: ValidatePayloadOptions
): ValidationResult {
  const ext = path.extname(filePath).toLowerCase();
  const trimmed = content.trim();

  if (ext !== ".json") {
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
  } else if (LEADING_FENCE_RE.test(content)) {
    return {
      valid: false,
      layer: "L1",
      code: "MARKDOWN_CODE_FENCE_LEAK",
      line: 1,
      col: 1,
      error: `Write gate L1 rejected ${filePath}:1:1: JSON payload contains markdown code fence wrapper.`,
    };
  }

  return { valid: true };
}

function getTsScriptKind(ext: string): ts.ScriptKind {
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export function parseByExtension(
  filePath: string,
  contentOrBuffer: string | Buffer,
  options?: ValidatePayloadOptions
): ValidationResult {
  const content = Buffer.isBuffer(contentOrBuffer)
    ? contentOrBuffer.toString("utf8")
    : contentOrBuffer;
  const ext = path.extname(filePath).toLowerCase();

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

export function validateFilePayload(
  filePath: string,
  content: string,
  options?: ValidatePayloadOptions
): ValidationResult {
  const l1 = detectProtocolLeak(filePath, content, options);
  if (!l1.valid) return l1;
  return parseByExtension(filePath, Buffer.from(content, "utf8"), options);
}

export function commitValidatedBytesSync(
  safePath: string,
  displayPath: string,
  content: string,
  options?: ValidatePayloadOptions & { createDirs?: boolean }
): number {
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

  const dir = path.dirname(safePath);
  if (options?.createDirs !== false && !fs.existsSync(dir)) {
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
    const fd = fs.openSync(tempPath, "w", 0o660);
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
      } catch {}
    }
    throw err;
  }

  const persistedBytes = fs.readFileSync(safePath);
  const persistedText = persistedBytes.toString("utf8");
  const readbackCheck = validateFilePayload(displayPath, persistedText, options);
  const bytesMatch = persistedBytes.equals(tempBuffer);

  if (!bytesMatch || !readbackCheck.valid) {
    try {
      if (hadPreImage && preImageBytes) {
        fs.writeFileSync(safePath, preImageBytes);
      } else if (!hadPreImage && fs.existsSync(safePath)) {
        fs.unlinkSync(safePath);
      }
    } catch {}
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

export function mcpGatewayCreateFile(
  workspaceRoot: string,
  relativePath: string,
  content: string,
  options?: ValidatePayloadOptions & { createDirs?: boolean; stripWorkspacePrefix?: boolean }
): { status: "SUCCESS"; path: string; bytesWritten: number } {
  const safePath = resolveRealConfinedPath(workspaceRoot, relativePath, {
    stripWorkspacePrefix: options?.stripWorkspacePrefix,
  });
  const bytesWritten = commitValidatedBytesSync(safePath, relativePath, content, options);
  return { status: "SUCCESS", path: relativePath, bytesWritten };
}

export function mcpGatewayPatchFile(
  workspaceRoot: string,
  relativePath: string,
  patches: ReadonlyArray<PatchItem>,
  options?: ValidatePayloadOptions & { maxPatchChars?: number }
): { status: "SUCCESS"; path: string; patchesApplied: number; bytesWritten: number } {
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

  const safePath = resolveRealConfinedPath(workspaceRoot, relativePath);
  if (!fs.existsSync(safePath)) {
    throw new WriteGateError({
      layer: "ANCHOR",
      code: "FILE_NOT_FOUND",
      filePath: relativePath,
      message: `File not found to patch: ${relativePath}`,
    });
  }

  let content = fs.readFileSync(safePath, "utf8");
  const isCrlf = content.includes("\r\n");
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
    status: "SUCCESS",
    path: relativePath,
    patchesApplied: appliedCount,
    bytesWritten,
  };
}
