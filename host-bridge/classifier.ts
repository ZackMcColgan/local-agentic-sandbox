/**
 * Shared Host Classifier Module
 * Single source of truth for destructive host action classification
 * and hardcoded browser profile-path denylist.
 * Imported by both host daemon and web-ui.
 */

import fs from "fs";
import path from "path";

export const BROWSER_PROFILE_PATH_DENIED_CODE = "BROWSER_PROFILE_PATH_DENIED" as const;

export interface BrowserProfileDenylistResult {
  denied: boolean;
  code?: typeof BROWSER_PROFILE_PATH_DENIED_CODE;
  reason?: string;
}

const DENIED_BROWSER_PROFILE_DIR_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])google[\\/]chrome[\\/]user data(?:[\\/]|$)/i,
  /(?:^|[\\/])microsoft[\\/]edge[\\/]user data(?:[\\/]|$)/i,
  /(?:^|[\\/])local-agentic-sandbox[\\/]browser-profiles(?:[\\/]|$)/i,
  /(?:^|[\\/])browser-profiles(?:[\\/]|$)/i,
];

const DENIED_BROWSER_CREDENTIAL_FILENAMES =
  /^(?:cookies|login data|web data|local state|\.sandbox-persistent-cookies\.json)(?:-(?:journal|wal|shm))?$/i;

const DENIED_BROWSER_PROFILE_CMD_PATTERNS: readonly RegExp[] = [
  /google[\\/]chrome[\\/]user\s*data\b/i,
  /microsoft[\\/]edge[\\/]user\s*data\b/i,
  /local-agentic-sandbox[\\/]browser-profiles\b/i,
  /(?:^|[\s"'\\/:=`(,])browser-profiles(?=$|[\s"'\\/;)`},])/i,
  /\b(?:chrome|edge)\b[^\r\n]{0,80}\buser\s+data\b/i,
  /[\\/](?:cookies|login\s+data|web\s+data|local\s+state)(?:-(?:journal|wal|shm))?(?=$|[\s"'\\/;)`},])/i,
];

const PROFILE_DENYLIST_HOST_TOOLS: ReadonlySet<string> = new Set([
  "host_read_file",
  "host_read_image",
  "host_list_dir",
  "host_write_file",
  "host_replace_string",
  "host_delete_path",
  "host_run_powershell",
]);

function stripSurroundingQuotes(p: string): string {
  return p.trim().replace(/^["']+|["']+$/g, "");
}

function normalizePathForDenylist(p: string): string {
  return stripSurroundingQuotes(p).replace(/\//g, "\\");
}

function isWindowsStylePath(p: string): boolean {
  return /^[a-zA-Z]:(?:[\\/]|$)/.test(p) || /^\\\\/.test(p);
}

function extractPathBasename(p: string): string {
  const withoutTrailingSep = p.replace(/[\\/]+$/, "");
  if (!withoutTrailingSep) return "";
  const segments = withoutTrailingSep.split(/[\\/]/);
  return segments[segments.length - 1] || "";
}

function isInsideDirectory(candidatePath: string, rootDir: string): boolean {
  const cleanCandidate = stripSurroundingQuotes(candidatePath);
  const cleanRoot = stripSurroundingQuotes(rootDir);
  if (!cleanCandidate || !cleanRoot) return false;

  const candidateIsWin = isWindowsStylePath(cleanCandidate);
  const rootIsWin = isWindowsStylePath(cleanRoot);

  if (candidateIsWin && rootIsWin) {
    const normCandidate = path.win32.resolve(cleanCandidate.replace(/\//g, "\\")).toLowerCase();
    const normRoot = path.win32.resolve(cleanRoot.replace(/\//g, "\\")).toLowerCase();
    if (normCandidate === normRoot) return true;
    const prefix = normRoot.endsWith("\\") ? normRoot : `${normRoot}\\`;
    return normCandidate.startsWith(prefix);
  }

  if (path.sep !== "\\" && (candidateIsWin || rootIsWin)) {
    return false;
  }

  const normCandidate = path.resolve(cleanCandidate).toLowerCase();
  const normRoot = path.resolve(cleanRoot).toLowerCase();
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normCandidate.startsWith(prefix);
}

/**
 * Hardcoded profile-path denylist (DESIGN.md Section 2, Rung 3).
 * Blocks access to the isolated automation profile (`browser-profiles`), daily Chrome/Edge
 * `User Data`, and Chromium credential/cookie/state databases (`Cookies`, `Login Data`,
 * `Web Data`, `Local State`). Cannot be overridden by settings or approval tokens.
 */
export function isDeniedBrowserProfilePath(
  rawPath: string,
  effectiveCwd?: string
): BrowserProfileDenylistResult {
  const trimmed = (rawPath || "").trim();
  if (!trimmed) return { denied: false };

  const unquoted = stripSurroundingQuotes(trimmed);
  if (!unquoted) return { denied: false };

  const nativeCandidates = new Set<string>([unquoted]);

  const baseCwd =
    effectiveCwd && effectiveCwd.trim() ? stripSurroundingQuotes(effectiveCwd) : process.cwd();
  let resolved = "";
  try {
    if (isWindowsStylePath(unquoted)) {
      resolved = path.win32.resolve(unquoted.replace(/\//g, "\\"));
    } else if (isWindowsStylePath(baseCwd) && !path.isAbsolute(unquoted)) {
      resolved = path.win32.resolve(baseCwd.replace(/\//g, "\\"), unquoted.replace(/\//g, "\\"));
    } else {
      resolved = path.isAbsolute(unquoted)
        ? path.resolve(unquoted)
        : path.resolve(baseCwd, unquoted);
    }
    if (resolved) nativeCandidates.add(resolved);
  } catch {}

  if (resolved) {
    try {
      if (fs.existsSync(resolved)) {
        const real = fs.realpathSync(resolved);
        nativeCandidates.add(real);
      }
    } catch {}
  }

  const configuredProfileDir = process.env.HOST_BROWSER_PROFILE_DIR?.trim();

  for (const rawCandidate of nativeCandidates) {
    const candidate = normalizePathForDenylist(rawCandidate);
    for (const pattern of DENIED_BROWSER_PROFILE_DIR_PATTERNS) {
      if (pattern.test(candidate)) {
        return {
          denied: true,
          code: BROWSER_PROFILE_PATH_DENIED_CODE,
          reason: `Access to browser profile directory is hard-blocked by security policy: '${trimmed}'`,
        };
      }
    }

    const baseName = extractPathBasename(candidate);
    if (baseName && DENIED_BROWSER_CREDENTIAL_FILENAMES.test(baseName)) {
      return {
        denied: true,
        code: BROWSER_PROFILE_PATH_DENIED_CODE,
        reason: `Access to browser credential/cookie database '${baseName}' is hard-blocked by security policy.`,
      };
    }

    if (configuredProfileDir && isInsideDirectory(rawCandidate, configuredProfileDir)) {
      return {
        denied: true,
        code: BROWSER_PROFILE_PATH_DENIED_CODE,
        reason: `Access to configured browser profile directory is hard-blocked by security policy: '${trimmed}'`,
      };
    }
  }

  return { denied: false };
}

function collapseStringConcatenations(cmd: string): string {
  // Collapse simple PowerShell string literal concatenations like 'browser-' + 'profiles' or "User" + " Data"
  return cmd.replace(/(['"])([^'"\r\n]*)\1(?:\s*\+\s*(['"])([^'"\r\n]*)\3)+/g, (match) => {
    const parts = Array.from(match.matchAll(/(['"])([^'"\r\n]*)\1/g)).map((m) => m[2]);
    return `"${parts.join("")}"`;
  });
}

/**
 * Inspects a PowerShell command (including backtick escapes, string concatenations,
 * subexpressions, and base64 `-EncodedCommand` payloads) for access to browser profiles
 * or Chrome/Edge User Data directories.
 */
export function isDeniedBrowserProfileCommand(
  rawCmd: string,
  depth = 0
): BrowserProfileDenylistResult {
  const cmd = String(rawCmd || "");
  if (!cmd.trim()) return { denied: false };

  const normalized = unquoteInvokedCommands(normalizeBackticks(cmd));
  const concatFolded = collapseStringConcatenations(normalized);
  const views = new Set<string>([cmd, normalized, concatFolded]);
  const configuredProfileDir = process.env.HOST_BROWSER_PROFILE_DIR?.trim();

  for (const view of views) {
    for (const pattern of DENIED_BROWSER_PROFILE_CMD_PATTERNS) {
      if (pattern.test(view)) {
        return {
          denied: true,
          code: BROWSER_PROFILE_PATH_DENIED_CODE,
          reason:
            "PowerShell command targeting browser profile or Chrome/Edge User Data is hard-blocked by security policy.",
        };
      }
    }
    if (
      configuredProfileDir &&
      view
        .replace(/\//g, "\\")
        .toLowerCase()
        .includes(configuredProfileDir.replace(/\//g, "\\").toLowerCase())
    ) {
      return {
        denied: true,
        code: BROWSER_PROFILE_PATH_DENIED_CODE,
        reason:
          "PowerShell command targeting configured browser profile directory is hard-blocked by security policy.",
      };
    }

    const encodedMatch = ENCODED_COMMAND_ARG_PATTERN.exec(view);
    if (encodedMatch?.[1] && depth < 4) {
      try {
        const decoded = Buffer.from(encodedMatch[1], "base64").toString("utf16le");
        const decodedCheck = isDeniedBrowserProfileCommand(decoded, depth + 1);
        if (decodedCheck.denied) {
          return decodedCheck;
        }
      } catch {}
    }
  }

  if (depth < 4) {
    for (const view of views) {
      const subexpressions = extractSubexpressions(view);
      for (const sub of subexpressions) {
        const subCheck = isDeniedBrowserProfileCommand(sub, depth + 1);
        if (subCheck.denied) {
          return subCheck;
        }
      }
    }
  }

  return { denied: false };
}

/**
 * Checks any host_* tool call against the hardcoded browser profile-path denylist.
 * Hard-blocks host_read_file, host_read_image, host_list_dir, host_write_file,
 * host_replace_string, host_delete_path, and host_run_powershell targeting browser-profiles,
 * Chrome/Edge User Data, or browser credential databases.
 */
export function checkBrowserProfilePathDenylist(
  tool: string,
  args: Record<string, unknown> | undefined | null,
  effectiveCwd?: string
): BrowserProfileDenylistResult {
  if (!PROFILE_DENYLIST_HOST_TOOLS.has(tool)) {
    return { denied: false };
  }

  const cwdArg = typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
  const baseCwd = cwdArg || effectiveCwd || process.cwd();

  if (cwdArg) {
    const cwdCheck = isDeniedBrowserProfilePath(cwdArg, effectiveCwd);
    if (cwdCheck.denied) return cwdCheck;
  }

  if (tool === "host_run_powershell") {
    return isDeniedBrowserProfileCommand(String(args?.command || ""));
  }

  if (typeof args?.path === "string" && args.path.trim()) {
    const pathCheck = isDeniedBrowserProfilePath(args.path, baseCwd);
    if (pathCheck.denied) return pathCheck;
  }

  if (Array.isArray(args?.paths)) {
    for (const entry of args.paths) {
      if (typeof entry === "string" && entry.trim()) {
        const entryCheck = isDeniedBrowserProfilePath(entry, baseCwd);
        if (entryCheck.denied) return entryCheck;
      }
    }
  }

  return { denied: false };
}

/**
 * Strips single-quoted ('...') and double-quoted ("...") string literals from PowerShell code,
 * replacing them with empty quotes ("") so tokens inside string literals are never matched.
 */
export function stripQuotedStrings(cmd: string): string {
  return cmd.replace(/'(?:[^']|'')*'/g, '""').replace(/"(?:[^"`]|`[\s\S]|"")*"/g, '""');
}

/**
 * Normalizes PowerShell backtick escapes outside single-quoted string literals.
 * Line-continuation backticks become spaces; backticks before identifier/path characters are removed
 * so obfuscated tokens like `` `Rem`ove-Item `` or `` `d`el `` resolve to their executed form.
 */
function normalizeBackticks(cmd: string): string {
  let out = "";
  let inSingle = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (inSingle) {
      out += ch;
      if (ch === "'") {
        if (cmd[i + 1] === "'") {
          out += "'";
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === "`") {
      const next = cmd[i + 1];
      if (next === "\r" && cmd[i + 2] === "\n") {
        out += " ";
        i += 2;
        continue;
      }
      if (next === "\n") {
        out += " ";
        i += 1;
        continue;
      }
      if (next && /[A-Za-z0-9_\-./\\]/.test(next)) {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Unquotes command names explicitly invoked via the PowerShell call operator (&) or dot-sourcing (.),
 * including optional parenthesized wrappers like `& ("Remove-Item")` or simple concatenation `& ("Re" + "move-Item")`.
 * Quoted string arguments to ordinary commands (e.g. `Write-Output "Remove-Item"`) are left untouched.
 */
function unquoteInvokedCommands(cmd: string): string {
  // Collapse simple string concatenation inside call-operator parens: & ("Re" + "move-Item") -> & ("Remove-Item")
  let result = cmd.replace(
    /((?:^|[;|&({\r\n])\s*[&.]\s*\(\s*)(['"][^'"]+['"](?:\s*\+\s*['"][^'"]+['"])+)(\s*\))/g,
    (_match, prefix: string, expr: string, suffix: string) => {
      const parts = Array.from(expr.matchAll(/(['"])([^'"]*)\1/g)).map((m) => m[2]);
      return `${prefix}"${parts.join("")}"${suffix}`;
    }
  );

  // Unquote & "cmd", & 'cmd', & ("cmd"), & ('cmd')
  result = result.replace(
    /((?:^|[;|&({\r\n])\s*&\s*)(?:\(\s*)?(['"])([^'"\r\n]+)\2(?:\s*\))?/g,
    "$1$3"
  );

  // Unquote dot-sourced command at command position: . "cmd" or . 'cmd'
  result = result.replace(
    /((?:^|[;|&({\r\n])\s*\.\s+)(?:\(\s*)?(['"])([^'"\r\n]+)\2(?:\s*\))?/g,
    "$1$3"
  );

  return result;
}

/**
 * Extracts bodies of PowerShell `$(...)` subexpressions from bare code and double-quoted strings.
 * Single-quoted strings are skipped because PowerShell does not evaluate `$(...)` inside them.
 */
function extractSubexpressions(cmd: string): string[] {
  const results: string[] = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (inSingle) {
      if (ch === "'") {
        if (cmd[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }

    if (inDouble) {
      if (ch === "`") {
        i++; // skip escaped char inside double quotes
        continue;
      }
      if (ch === '"') {
        if (cmd[i + 1] === '"') {
          i++;
        } else {
          inDouble = false;
        }
        continue;
      }
    } else {
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
    }

    if (ch === "$" && cmd[i + 1] === "(") {
      const start = i + 2;
      let depth = 1;
      let j = start;
      let subSingle = false;
      let subDouble = false;

      while (j < cmd.length && depth > 0) {
        const c = cmd[j];
        if (subSingle) {
          if (c === "'") {
            if (cmd[j + 1] === "'") {
              j++;
            } else {
              subSingle = false;
            }
          }
        } else if (subDouble) {
          if (c === "`") {
            j++;
          } else if (c === '"') {
            if (cmd[j + 1] === '"') {
              j++;
            } else {
              subDouble = false;
            }
          }
        } else {
          if (c === "'") {
            subSingle = true;
          } else if (c === '"') {
            subDouble = true;
          } else if (c === "(") {
            depth++;
          } else if (c === ")") {
            depth--;
            if (depth === 0) {
              break;
            }
          }
        }
        j++;
      }

      if (depth === 0) {
        const body = cmd.slice(start, j).trim();
        if (body.length > 0) {
          results.push(body);
        }
      }
    }
  }

  return results;
}

/**
 * Contract-defined destructive PowerShell patterns:
 * 1. Remove-* cmdlets
 * 2. Format-Volume, Clear-Disk, Initialize-Disk, Restart-Computer, Stop-Computer
 * 3. shutdown or shutdown.exe in command position
 * 4. del, erase, rd, rmdir, ri, rm in command position (start of string or after ;, |, &, (, {, or newline)
 */
export const DESTRUCTIVE_POWERSHELL_PATTERNS: RegExp[] = [
  /\bremove-[a-z0-9_]+\b/i,
  /\b(format-volume|clear-disk|initialize-disk|restart-computer|stop-computer)\b/i,
  /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?(?:shutdown(?:\.exe)?)(?![a-zA-Z0-9_\-])/i,
  /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:del|erase|rd|rmdir|ri|rm)(?![a-zA-Z0-9_\-])(?!\s*=)/i,
];

export interface DestructiveCheckResult {
  isDestructive: boolean;
  reason?: string;
}

const ENCODED_COMMAND_SWITCH_PATTERN =
  /(?:^|[;|&({\r\n\s])(?:[^\s;|&({\r\n]*[/\\])?(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\r\n;|&})]*?\s-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)(?=\s|$|[;|&})])/i;

const ENCODED_COMMAND_ARG_PATTERN =
  /(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\r\n;|&})]*?\s-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)\s+['"]?([A-Za-z0-9+/=]{4,})['"]?/i;

const DOTNET_DELETE_PATTERN =
  /\[\s*(?:system\s*\.\s*)?io\s*\.\s*(?:file|directory)\s*\]\s*::\s*delete\s*\(/i;

const SCRIPTBLOCK_CREATE_PATTERN =
  /\[\s*(?:system\s*\.\s*management\s*\.\s*automation\s*\.\s*)?scriptblock\s*\]\s*::\s*create\s*\(/i;

const DYNAMIC_EXEC_PATTERN =
  /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:iex|invoke-expression)(?![a-zA-Z0-9_\-])(?!\s*=)/i;

const ROBOCOPY_DESTRUCTIVE_PATTERN =
  /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?robocopy(?:\.exe)?\b[^\r\n;|&})]*?\s\/(?:mir|purge)(?=\s|$|[;|&})])/i;

const CMD_INDIRECTION_PATTERN =
  /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?cmd(?:\.exe)?(?:\s+\/[a-z](?::[^\s;|&})]+)?)*\s+\/[ck]\s+([\s\S]+)$/i;

const POWERSHELL_COMMAND_INDIRECTION_PATTERN =
  /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\r\n;|&})]*?\s-(?:c|co|com|comm|comma|comman|command)\s+([\s\S]+)$/i;

function extractLeadingPayload(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('"')) {
    const match = /^"((?:[^"`]|`[\s\S]|"")*)"/.exec(trimmed);
    if (match) {
      return match[1].replace(/""/g, '"');
    }
  }
  if (trimmed.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'/.exec(trimmed);
    if (match) {
      return match[1].replace(/''/g, "'");
    }
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function matchDestructivePatterns(strippedCmd: string): RegExp | undefined {
  return DESTRUCTIVE_POWERSHELL_PATTERNS.find((pattern) => pattern.test(strippedCmd));
}

function evaluatePowerShellCommand(rawCmd: string, depth = 0): DestructiveCheckResult {
  const normalizedCmd = unquoteInvokedCommands(normalizeBackticks(rawCmd));
  const rawStripped = stripQuotedStrings(rawCmd);
  const normStripped = stripQuotedStrings(normalizedCmd);
  const strippedViews = normStripped === rawStripped ? [rawStripped] : [rawStripped, normStripped];
  const fullViews = normalizedCmd === rawCmd ? [rawCmd] : [rawCmd, normalizedCmd];

  for (const view of strippedViews) {
    if (ENCODED_COMMAND_SWITCH_PATTERN.test(view)) {
      for (const fullView of fullViews) {
        const argMatch = ENCODED_COMMAND_ARG_PATTERN.exec(fullView);
        if (argMatch?.[1]) {
          const decoded = Buffer.from(argMatch[1], "base64").toString("utf16le");
          const decodedMatch = matchDestructivePatterns(
            stripQuotedStrings(unquoteInvokedCommands(normalizeBackticks(decoded)))
          );
          if (decodedMatch) {
            return {
              isDestructive: true,
              reason: `Encoded PowerShell command decoded match: ${decodedMatch.source}`,
            };
          }
        }
      }
      return {
        isDestructive: true,
        reason: "Opaque encoded PowerShell command (-EncodedCommand)",
      };
    }

    if (DOTNET_DELETE_PATTERN.test(view)) {
      return {
        isDestructive: true,
        reason: "High-risk .NET static Delete call",
      };
    }

    if (SCRIPTBLOCK_CREATE_PATTERN.test(view)) {
      return {
        isDestructive: true,
        reason: "Dynamic PowerShell scriptblock creation ([scriptblock]::Create)",
      };
    }

    if (DYNAMIC_EXEC_PATTERN.test(view)) {
      return {
        isDestructive: true,
        reason: "Dynamic PowerShell code execution (iex / Invoke-Expression)",
      };
    }

    if (ROBOCOPY_DESTRUCTIVE_PATTERN.test(view)) {
      return {
        isDestructive: true,
        reason: "Destructive robocopy mirror/purge operation",
      };
    }
  }

  if (depth < 4) {
    for (const fullView of fullViews) {
      const cmdMatch = CMD_INDIRECTION_PATTERN.exec(fullView);
      if (cmdMatch?.[1]) {
        const innerCmd = extractLeadingPayload(cmdMatch[1]);
        const innerResult = evaluatePowerShellCommand(innerCmd, depth + 1);
        if (innerResult.isDestructive) {
          return innerResult;
        }
      }

      const psCmdMatch = POWERSHELL_COMMAND_INDIRECTION_PATTERN.exec(fullView);
      if (psCmdMatch?.[1]) {
        const innerCmd = extractLeadingPayload(psCmdMatch[1]);
        const innerResult = evaluatePowerShellCommand(innerCmd, depth + 1);
        if (innerResult.isDestructive) {
          return innerResult;
        }
      }

      const subexpressions = extractSubexpressions(fullView);
      for (const subexpr of subexpressions) {
        const subResult = evaluatePowerShellCommand(subexpr, depth + 1);
        if (subResult.isDestructive) {
          return subResult;
        }
      }
    }
  }

  for (const view of strippedViews) {
    const matchedPattern = matchDestructivePatterns(view);
    if (matchedPattern) {
      return {
        isDestructive: true,
        reason: `High-risk PowerShell command matched: ${matchedPattern.source}`,
      };
    }
  }

  return { isDestructive: false };
}

/**
 * Evaluates whether a host tool action is destructive according to PR #44 audited behavior.
 */
export function isDestructiveHostAction(
  tool: string,
  args: Record<string, unknown> | undefined | null
): DestructiveCheckResult {
  if (tool === "host_delete_path") {
    return {
      isDestructive: true,
      reason: `Permanent deletion of host path: ${args?.path || ""}`,
    };
  }

  if (tool === "host_run_powershell") {
    return evaluatePowerShellCommand(String(args?.command || ""));
  }

  return { isDestructive: false };
}

export type HostTaintClass =
  | "read_only"
  | "file_mutation"
  | "process_mutation"
  | "system_mutation"
  | "network_egress"
  | "obfuscated_or_dynamic"
  | "command_mutation";

export interface HostTaintClassification {
  isMutating: boolean;
  /** True when the command performs or may perform network egress (always gates under taint). */
  isEgress: boolean;
  /** Coarse action class for safe same-class per-turn approval deduplication. */
  actionClass: HostTaintClass;
  /** True when one owner approval may safely cover repeated same-class actions in the same turn. */
  rememberableForTurn: boolean;
  reason?: string;
}

const READ_ONLY_HOST_TOOLS: ReadonlySet<string> = new Set([
  "host_read_file",
  "host_list_dir",
  "host_read_image",
]);

const TAINT_ESCALATED_FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  "host_write_file",
  "host_replace_string",
]);

const READ_ONLY_ALLOWED_ERROR_PREFS = new Set([
  "$erroractionpreference",
  "$warningpreference",
  "$informationpreference",
  "$verbosepreference",
  "$progresspreference",
  "$debugpreference",
  "$outputencoding",
]);

const TAINT_EGRESS_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?(?:curl|wget)(?:\.exe)?(?![a-zA-Z0-9_\-])(?!\s*=)/i,
    label: "curl/wget network request",
  },
  {
    pattern:
      /\b(?:invoke-webrequest|invoke-restmethod|start-bitstransfer|send-mailmessage|resolve-dnsname|test-netconnection)\b/i,
    label: "PowerShell network/DNS cmdlet",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:iwr|irm|tnc|nslookup|dig|bitsadmin|certutil|scp|sftp|ftp|ssh|rsync|nc|ncat|netcat|socat|telnet|ping|tracert|traceroute)(?:\.exe)?(?![a-zA-Z0-9_\-])(?!\s*=)/i,
    label: "network egress/DNS command",
  },
  {
    pattern:
      /\b(?:system\s*\.\s*)?net\s*\.\s*(?:webclient|http\s*\.\s*httpclient|httpclient|httpwebrequest|webrequest|sockets|dns|mail)\b/i,
    label: ".NET network/DNS API",
  },
  {
    pattern: /\b(?:tcpclient|udpclient|httpclient|webclient)\b/i,
    label: ".NET network client",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?git(?:\.exe)?\s+(?:push|fetch|pull|clone|ls-remote)\b/i,
    label: "git remote network operation",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?(?:npm(?:\.cmd)?\s+(?:install|i|ci|publish|update|view)|pip3?(?:\.exe)?\s+install|winget|choco|scoop|docker\s+(?:pull|push|login)|gh(?:\.exe)?\s|aws(?:\.exe)?\s|az(?:\.cmd)?\s|gcloud(?:\.cmd)?\s)/i,
    label: "external package/cloud network operation",
  },
];

const TAINT_OBFUSCATION_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: ENCODED_COMMAND_SWITCH_PATTERN, label: "encoded PowerShell command" },
  { pattern: DYNAMIC_EXEC_PATTERN, label: "dynamic execution (iex / Invoke-Expression)" },
  { pattern: SCRIPTBLOCK_CREATE_PATTERN, label: "dynamic scriptblock creation" },
  {
    pattern: /\b(?:invoke-command|invoke-scriptblock|add-type|new-object)\b/i,
    label: "dynamic command/type/object construction",
  },
  {
    pattern: /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:icm)(?![a-zA-Z0-9_\-])(?!\s*=)/i,
    label: "Invoke-Command alias (icm)",
  },
  {
    pattern:
      /\b(?:frombase64string|activator\s*::\s*createinstance|assembly\s*::\s*load|dllimport|executioncontext\s*\.\s*invokecommand)\b/i,
    label: "dynamic/obfuscated .NET invocation",
  },
  {
    pattern: /\[\s*(?:system\s*\.\s*)?char\s*\]/i,
    label: "character-code construction",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?(?:powershell|pwsh)(?:\.exe)?(?![a-zA-Z0-9_\-])/i,
    label: "nested PowerShell invocation",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?(?:cmd|bash|sh|wscript|cscript|mshta|rundll32|regsvr32|forfiles)(?:\.exe)?(?![a-zA-Z0-9_\-])(?!\s*=)/i,
    label: "nested shell/host interpreter invocation",
  },
  {
    pattern: /(?:^|[;|&({\r\n])\s*[&.]\s*(?:\$|["'(])/,
    label: "dynamic call operator or dot-source",
  },
  {
    pattern: /\.\s*(?:invoke|invokereturnasis|begininvoke|endinvoke)\s*\(/i,
    label: "dynamic Invoke() method call",
  },
];

const TAINT_SYSTEM_MUTATION_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  {
    pattern:
      /\b(?:start-service|stop-service|restart-service|set-service|new-service|remove-service|set-executionpolicy|set-acl|set-itemproperty|new-itemproperty|remove-itemproperty|clear-itemproperty|rename-itemproperty|copy-itemproperty|move-itemproperty|write-eventlog|import-module|import-clixml|import-csv|enable-[a-z0-9_]+|disable-[a-z0-9_]+|install-[a-z0-9_]+|uninstall-[a-z0-9_]+|update-[a-z0-9_]+|mount-[a-z0-9_]+|dismount-[a-z0-9_]+|register-[a-z0-9_]+|unregister-[a-z0-9_]+|grant-[a-z0-9_]+|revoke-[a-z0-9_]+|set-net[a-z0-9_]+|new-net[a-z0-9_]+|remove-net[a-z0-9_]+|set-dns[a-z0-9_]+|clear-dns[a-z0-9_]+|publish-[a-z0-9_]+|connect-[a-z0-9_]+|disconnect-[a-z0-9_]+|send-[a-z0-9_]+)\b/i,
    label: "system/registry/service/network configuration change",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?reg(?:\.exe)?\s+(?:add|delete|import|restore|copy|load|unload|save)\b/i,
    label: "registry modification (reg.exe)",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?sc(?:\.exe)?\s+(?:config|create|delete|start|stop|pause|continue|sdset|failure)\b/i,
    label: "service modification (sc.exe)",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?(?:netsh|schtasks|icacls|takeown)(?:\.exe)?(?![a-zA-Z0-9_\-])(?!\s*=)/i,
    label: "system/firewall/task/ACL modification",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?net(?:\.exe)?\s+(?:user|localgroup|group|share|start|stop|use|accounts|config)\b/i,
    label: "system account/service/share modification (net.exe)",
  },
];

const TAINT_PROCESS_MUTATION_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  {
    pattern:
      /\b(?:start-process|stop-process|restart-process|start-job|stop-job|start-threadjob|start-sleep)\b/i,
    label: "process/job lifecycle cmdlet",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?(?:saps|spps|start|kill|taskkill|wmic)(?:\.exe)?(?![a-zA-Z0-9_\-])(?!\s*=)/i,
    label: "process start/stop command",
  },
  {
    pattern: /\[\s*(?:system\s*\.\s*)?diagnostics\s*\.\s*process\s*\]\s*::\s*start\s*\(/i,
    label: ".NET Process::Start",
  },
];

const TAINT_FILE_MUTATION_PATTERNS: readonly { pattern: RegExp; label: string }[] = [
  {
    pattern:
      /\b(?:set-content|add-content|clear-content|out-file|new-item|copy-item|move-item|rename-item|set-item|clear-item|tee-object|expand-archive|compress-archive|unblock-file|export-[a-z0-9_]+|save-[a-z0-9_]+|backup-[a-z0-9_]+|restore-[a-z0-9_]+)\b/i,
    label: "file write/copy/move/export cmdlet",
  },
  {
    pattern:
      /(?:^|[;|&({\r\n])\s*(?:[&.]\s+)?(?:[^\s;|&({\r\n]*[/\\])?(?:ni|cp|copy|mv|move|ren|rni|ac|clc|mkdir|md|tee|xcopy|robocopy|mklink|fsutil|attrib)(?:\.exe)?(?![a-zA-Z0-9_\-])(?!\s*=)/i,
    label: "file mutation command",
  },
  {
    pattern:
      /\[\s*(?:system\s*\.\s*)?io\s*\.\s*(?:file|directory|streamwriter|filestream|binarywriter)\s*\]\s*::\s*(?:write[a-z0-9_]*|append[a-z0-9_]*|create[a-z0-9_]*|copy|move|replace|openwrite|set[a-z0-9_]*)\s*\(/i,
    label: ".NET file mutation call",
  },
  {
    pattern: /\b(?:streamwriter|filestream|binarywriter)\b/i,
    label: ".NET writable file stream",
  },
  {
    pattern:
      /\.\s*(?:delete|moveto|copyto|create|createtext|appendtext|openwrite|write|writeline|writeallbytes|writealltext|writealllines|setvalue|deletevalue|createsubkey|deletesubkey|kill)\s*\(/i,
    label: "mutating .NET instance method call",
  },
];

const SAFE_READ_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  // File/dir/text inspection aliases and utilities
  "dir",
  "ls",
  "type",
  "cat",
  "pwd",
  "gl",
  "gci",
  "gc",
  "gi",
  "gp",
  "gps",
  "gsv",
  "gcm",
  "gm",
  "sls",
  "select-string",
  "findstr",
  "head",
  "tail",
  "wc",
  // Pipeline projection / filtering / formatting / conversion (pure in-memory)
  "select-object",
  "select",
  "where-object",
  "where",
  "?",
  "foreach-object",
  "foreach",
  "%",
  "sort-object",
  "sort",
  "group-object",
  "group",
  "measure-object",
  "measure",
  "compare-object",
  "compare",
  "diff",
  "format-table",
  "ft",
  "format-list",
  "fl",
  "format-wide",
  "fw",
  "format-hex",
  "fhx",
  "format-custom",
  "fc",
  "out-string",
  "out-null",
  "convertto-json",
  "convertfrom-json",
  "convertto-csv",
  "convertfrom-csv",
  "convertto-xml",
  "convertfrom-stringdata",
  // Path & test helpers
  "test-path",
  "resolve-path",
  "split-path",
  "join-path",
  // Console output only
  "echo",
  "write-output",
  "write-host",
  "write-verbose",
  "write-debug",
  "write-information",
  "write-warning",
  "write-error",
  // Ephemeral session cwd helpers (no disk mutation)
  "set-location",
  "cd",
  "chdir",
  "sl",
  "push-location",
  "pushd",
  "pop-location",
  "popd",
  // Read-only system identity/status utilities
  "whoami",
  "hostname",
  "ver",
  "systeminfo",
  "tasklist",
  "netstat",
  "where.exe",
]);

const SAFE_DOTNET_STATIC_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "io.file",
    new Set([
      "readallbytes",
      "readalltext",
      "readalllines",
      "readlines",
      "exists",
      "getattributes",
      "getcreationtime",
      "getcreationtimeutc",
      "getlastwritetime",
      "getlastwritetimeutc",
      "getlastaccesstime",
      "getlastaccesstimeutc",
    ]),
  ],
  [
    "io.directory",
    new Set([
      "exists",
      "getfiles",
      "getdirectories",
      "getfilesystementries",
      "enumeratefiles",
      "enumeratedirectories",
      "enumeratefilesystementries",
      "getcurrentdirectory",
    ]),
  ],
  [
    "io.path",
    new Set([
      "combine",
      "getfilename",
      "getfilenamewithoutextension",
      "getextension",
      "getdirectoryname",
      "getfullpath",
      "getpathroot",
      "hasextension",
      "ispathrooted",
    ]),
  ],
  [
    "text.encoding",
    new Set([
      "ascii",
      "utf8",
      "unicode",
      "utf32",
      "bigendianunicode",
      "default",
      "getencoding",
      "latin1",
    ]),
  ],
  ["text.regularexpressions.regex", new Set(["matches", "match", "ismatch", "escape"])],
  ["regex", new Set(["matches", "match", "ismatch", "escape"])],
  [
    "convert",
    new Set([
      "tobase64string",
      "tohexstring",
      "toint32",
      "toint64",
      "tostring",
      "touint32",
      "touint64",
    ]),
  ],
  [
    "bitconverter",
    new Set([
      "tostring",
      "toint16",
      "toint32",
      "toint64",
      "touint16",
      "touint32",
      "touint64",
      "getbytes",
      "islittleendian",
    ]),
  ],
  [
    "math",
    new Set([
      "abs",
      "round",
      "min",
      "max",
      "floor",
      "ceiling",
      "sqrt",
      "pow",
      "log",
      "log10",
      "truncate",
    ]),
  ],
  [
    "string",
    new Set(["isnullorempty", "isnullorwhitespace", "join", "concat", "format", "compare"]),
  ],
  ["datetime", new Set(["now", "utcnow", "today", "parse", "tryparse", "fromfiletime"])],
  [
    "timespan",
    new Set(["fromseconds", "fromminutes", "fromhours", "frommilliseconds", "fromdays"]),
  ],
  ["diagnostics.fileversioninfo", new Set(["getversioninfo"])],
]);

const SAFE_INSTANCE_METHODS: ReadonlySet<string> = new Set([
  "tostring",
  "tolower",
  "toupper",
  "tolowerinvariant",
  "toupperinvariant",
  "trim",
  "trimstart",
  "trimend",
  "split",
  "substring",
  "indexof",
  "lastindexof",
  "contains",
  "startswith",
  "endswith",
  "replace",
  "getstring",
  "getbytes",
  "getbytecount",
  "matches",
  "match",
  "ismatch",
  "getvalue",
  "toarray",
  "gettype",
  "format",
  "equals",
  "compareto",
  "padleft",
  "padright",
  "count",
  "keys",
  "values",
  "containskey",
  "containsvalue",
  "getenumerator",
  "enum",
  "readtoend",
]);

function stripPowerShellComments(cmd: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (inSingle) {
      out += ch;
      if (ch === "'") {
        if (cmd[i + 1] === "'") {
          out += "'";
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === "`" && i + 1 < cmd.length) {
        out += cmd[i + 1];
        i++;
      } else if (ch === '"') {
        if (cmd[i + 1] === '"') {
          out += '"';
          i++;
        } else {
          inDouble = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === "<" && cmd[i + 1] === "#") {
      const end = cmd.indexOf("#>", i + 2);
      if (end === -1) {
        out += " ";
        break;
      }
      out += " ";
      i = end + 1;
      continue;
    }
    if (ch === "#") {
      while (i < cmd.length && cmd[i] !== "\n" && cmd[i] !== "\r") {
        i++;
      }
      if (i < cmd.length) {
        out += cmd[i];
      }
      continue;
    }
    out += ch;
  }
  return out;
}

function hasIntraWordBacktickObfuscation(cmd: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (inSingle) {
      if (ch === "'") {
        if (cmd[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === "`") {
        i++; // Allow standard PowerShell string escapes inside double quotes
      } else if (ch === '"') {
        if (cmd[i + 1] === '"') {
          i++;
        } else {
          inDouble = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      const next = cmd[i + 1];
      if (next === "\n" || (next === "\r" && cmd[i + 2] === "\n")) {
        // Line-continuation backtick is legitimate
        continue;
      }
      if (next && /[A-Za-z0-9_\-]/.test(next)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Detects unquoted PowerShell file redirection operators (`>`, `>>`, `*>`, `1>`, `2>`, etc.),
 * allowing safe stream merges (`2>&1`, `*>&1`) and explicit discards to `$null`.
 */
function hasFileRedirection(strippedCmd: string): boolean {
  const re = /(?:[1-6*])?>>?(?:\s*([^\s;|)}]*))?/g;
  for (const match of strippedCmd.matchAll(re)) {
    const target = (match[1] || "").trim().toLowerCase();
    // Safe stream merge (e.g. 2>&1, *>&1) or explicit discard to $null
    if (/^&[1-6]$/.test(target) || target === "$null") {
      continue;
    }
    return true;
  }
  return false;
}

function splitTopLevel(input: string, separators: ReadonlySet<string>): string[] {
  const parts: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inSingle) {
      current += ch;
      if (ch === "'") {
        if (input[i + 1] === "'") {
          current += "'";
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === "`" && i + 1 < input.length) {
        current += input[i + 1];
        i++;
      } else if (ch === '"') {
        if (input[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inDouble = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;

    if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && separators.has(ch)) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts;
}

function extractTopLevelBraceBodies(input: string): string[] {
  const bodies: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let braceDepth = 0;
  let start = -1;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inSingle) {
      if (ch === "'") {
        if (input[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "`") i++;
      else if (ch === '"') {
        if (input[i + 1] === '"') i++;
        else inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "{") {
      if (braceDepth === 0) start = i + 1;
      braceDepth++;
    } else if (ch === "}" && braceDepth > 0) {
      braceDepth--;
      if (braceDepth === 0 && start !== -1) {
        const body = input.slice(start, i).trim();
        if (body) bodies.push(body);
        start = -1;
      }
    }
  }
  return bodies;
}

function extractBalancedParen(
  input: string,
  openIdx: number
): { body: string; endIdx: number } | null {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIdx + 1; i < input.length; i++) {
    const ch = input[i];
    if (inSingle) {
      if (ch === "'") {
        if (input[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "`") i++;
      else if (ch === '"') {
        if (input[i + 1] === '"') i++;
        else inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        return { body: input.slice(openIdx + 1, i).trim(), endIdx: i };
      }
    }
  }
  return null;
}

function validateDotNetStaticAndInstanceMethods(stripped: string): HostTaintClassification | null {
  // Check every [Type]::Member reference against the explicit read-only allowlist.
  const staticRe = /\[\s*([A-Za-z0-9_.\s]+?)\s*\]\s*::\s*([A-Za-z0-9_]+)/g;
  for (const match of stripped.matchAll(staticRe)) {
    const rawType = match[1].replace(/\s+/g, "").toLowerCase();
    const normType = rawType.startsWith("system.") ? rawType.slice("system.".length) : rawType;
    const member = match[2].toLowerCase();
    const allowedMembers = SAFE_DOTNET_STATIC_METHODS.get(normType);
    if (!allowedMembers || !allowedMembers.has(member)) {
      return {
        isMutating: true,
        isEgress: false,
        actionClass: "command_mutation",
        rememberableForTurn: false,
        reason: `Unclassified .NET static call [${match[1].trim()}]::${match[2]} requires owner approval under web taint.`,
      };
    }
  }

  // Check every .Method(...) call against the explicit safe read-only instance method allowlist.
  const methodRe = /\.\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (const match of stripped.matchAll(methodRe)) {
    const methodName = match[1].toLowerCase();
    if (!SAFE_INSTANCE_METHODS.has(methodName)) {
      return {
        isMutating: true,
        isEgress: false,
        actionClass: "command_mutation",
        rememberableForTurn: false,
        reason: `Unclassified .NET method call .${match[1]}() requires owner approval under web taint.`,
      };
    }
  }

  return null;
}

function isSafeReadOnlyGitStage(stage: string): boolean {
  const m = /^(?:[^\s;|&]*[/\\])?git(?:\.exe)?\s+([a-z0-9\-]+)(.*)$/i.exec(stage.trim());
  if (!m) return false;
  const sub = m[1].toLowerCase();
  const rest = stripQuotedStrings(m[2] || "");
  if (
    sub === "status" ||
    sub === "diff" ||
    sub === "log" ||
    sub === "show" ||
    sub === "rev-parse" ||
    sub === "ls-files" ||
    sub === "ls-tree" ||
    sub === "describe"
  ) {
    return true;
  }
  if (sub === "branch") {
    return !/(?:^|\s)(?:-[dDmMcC]|--delete|--move|--copy|--set-upstream-to|--unset-upstream|--edit-description)\b/.test(
      rest
    );
  }
  if (sub === "tag") {
    return /(?:^|\s)(?:-l|--list)(?=\s|$)/.test(rest);
  }
  return false;
}

function isSafeReadOnlyStage(stage: string, depth: number): HostTaintClassification | null {
  const trimmed = stage.trim();
  if (!trimmed) return null;

  const stripped = stripQuotedStrings(trimmed);

  // Check static/instance .NET calls inside this stage
  const methodCheck = validateDotNetStaticAndInstanceMethods(stripped);
  if (methodCheck) return methodCheck;

  // Pure variable / literal / quoted string / numeric expression
  if (/^(?:""|true|false|\$true|\$false|\$null|-?\d+(?:\.\d+)?)$/i.test(stripped)) {
    return null;
  }
  if (
    /^\$[A-Za-z_][A-Za-z0-9_]*(?:\s*(?:\.\s*[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?|\[[^\]]+\]))*$/i.test(
      stripped
    )
  ) {
    return null;
  }

  // Static .NET expression (already validated against allowlist above)
  if (/^\[\s*[A-Za-z0-9_.\s]+\s*\]\s*::\s*[A-Za-z0-9_]+/.test(stripped)) {
    return null;
  }

  // Array literal @(...)
  if (trimmed.startsWith("@(") && trimmed.endsWith(")")) {
    const inner = extractBalancedParen(trimmed, 1);
    if (inner && inner.endIdx === trimmed.length - 1) {
      return classifyPowerShellForTaintInternal(inner.body, depth + 1, true);
    }
  }

  // Parenthesized expression (...) possibly followed by property/method access or arithmetic/comparison
  if (trimmed.startsWith("(")) {
    const inner = extractBalancedParen(trimmed, 0);
    if (inner) {
      const innerRes = classifyPowerShellForTaintInternal(inner.body, depth + 1, true);
      if (innerRes.isMutating) return innerRes;
      const tail = trimmed.slice(inner.endIdx + 1).trim();
      if (!tail) return null;
      const tailStripped = stripQuotedStrings(tail);
      if (
        /^(?:\.\s*[A-Za-z_][A-Za-z0-9_]*(?:\s*\([\s\S]*\))?|\[[^\]]+\]|[-+*/%]|-(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|split|join|replace|in|notin|contains|notcontains|band|bor|and|or|xor)\b)/i.test(
          tailStripped
        )
      ) {
        return validateDotNetStaticAndInstanceMethods(tailStripped);
      }
    }
  }

  // Simple arithmetic/string/comparison expression starting with variable or literal
  if (
    /^(?:\$[A-Za-z_][A-Za-z0-9_]*|""|-?\d+(?:\.\d+)?)(?:\.\s*[A-Za-z_][A-Za-z0-9_]*|\[[^\]]+\])*\s*(?:[-+*/%]|-(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|split|join|replace|in|notin|contains|notcontains|as|is|isnot|band|bor|and|or|xor)\b)/i.test(
      stripped
    )
  ) {
    return null;
  }

  // Command invocation: extract leading command token
  const cmdMatch = /^([A-Za-z0-9_.\-\\/:?%]+)(?:\s|$)/.exec(trimmed);
  if (!cmdMatch) {
    return {
      isMutating: true,
      isEgress: false,
      actionClass: "command_mutation",
      rememberableForTurn: false,
      reason: "Unclassified PowerShell expression requires owner approval under web taint.",
    };
  }
  const rawCmdToken = cmdMatch[1];
  const lowerToken = rawCmdToken.toLowerCase();
  const baseToken = lowerToken.split(/[/\\]/).pop() || lowerToken;
  const cmdName = baseToken.endsWith(".exe") ? baseToken.slice(0, -4) : baseToken;

  // Allow Get-* cmdlets except Get-Credential (interactive prompt)
  const isSafeGetCmdlet = /^get-[a-z0-9]+$/i.test(cmdName) && cmdName !== "get-credential";
  let commandAllowed = isSafeGetCmdlet || SAFE_READ_ONLY_COMMANDS.has(cmdName);

  if (!commandAllowed && cmdName === "git") {
    commandAllowed = isSafeReadOnlyGitStage(trimmed);
  } else if (!commandAllowed && cmdName === "reg") {
    commandAllowed = /^reg(?:\.exe)?\s+query\b/i.test(trimmed);
  } else if (!commandAllowed && cmdName === "sc") {
    commandAllowed = /^sc(?:\.exe)?\s+(?:query|queryex|qc|qdescription)\b/i.test(trimmed);
  } else if (!commandAllowed && cmdName === "ipconfig") {
    commandAllowed = !/(?:^|\s)\/(?:release|renew|flushdns|registerdns|setclassid)\b/i.test(
      stripped
    );
  }

  if (!commandAllowed) {
    return {
      isMutating: true,
      isEgress: false,
      actionClass: "command_mutation",
      rememberableForTurn: false,
      reason: `Unclassified PowerShell command '${rawCmdToken}' requires owner approval under web taint.`,
    };
  }

  // Recursively inspect any scriptblocks attached to allowlisted cmdlets (e.g. Where-Object { ... }, ForEach-Object { ... })
  const braceBodies = extractTopLevelBraceBodies(trimmed);
  for (const body of braceBodies) {
    const bodyRes = classifyPowerShellForTaintInternal(body, depth + 1, true);
    if (bodyRes.isMutating) {
      return bodyRes;
    }
  }

  return null;
}

const READ_ONLY_TAINT_OK: HostTaintClassification = {
  isMutating: false,
  isEgress: false,
  actionClass: "read_only",
  rememberableForTurn: false,
};

function classifyPowerShellForTaintInternal(
  rawCmd: string,
  depth: number,
  allowEmpty: boolean
): HostTaintClassification {
  if (depth > 6) {
    return {
      isMutating: true,
      isEgress: false,
      actionClass: "obfuscated_or_dynamic",
      rememberableForTurn: false,
      reason: "Deeply nested PowerShell script requires owner approval under web taint.",
    };
  }

  const withoutComments = stripPowerShellComments(String(rawCmd || "")).trim();
  if (!withoutComments) {
    return allowEmpty
      ? READ_ONLY_TAINT_OK
      : {
          isMutating: true,
          isEgress: false,
          actionClass: "command_mutation",
          rememberableForTurn: false,
          reason: "Empty PowerShell command requires owner approval under web taint.",
        };
  }

  // Detect intra-word backtick obfuscation before normalizing
  if (hasIntraWordBacktickObfuscation(withoutComments)) {
    return {
      isMutating: true,
      isEgress: false,
      actionClass: "obfuscated_or_dynamic",
      rememberableForTurn: false,
      reason:
        "Obfuscated backtick-escaped PowerShell command requires owner approval under web taint.",
    };
  }

  const normalizedCmd = unquoteInvokedCommands(normalizeBackticks(withoutComments));
  const rawStripped = stripQuotedStrings(withoutComments);
  const normStripped = stripQuotedStrings(normalizedCmd);
  const strippedViews = normStripped === rawStripped ? [rawStripped] : [rawStripped, normStripped];
  const fullViews =
    normalizedCmd === withoutComments ? [withoutComments] : [withoutComments, normalizedCmd];

  // 1. Obfuscation / dynamic execution (always gates, never remembered)
  for (const view of strippedViews) {
    for (const rule of TAINT_OBFUSCATION_PATTERNS) {
      if (rule.pattern.test(view)) {
        return {
          isMutating: true,
          isEgress: false,
          actionClass: "obfuscated_or_dynamic",
          rememberableForTurn: false,
          reason: `Obfuscated or dynamic PowerShell (${rule.label}) requires owner approval under web taint.`,
        };
      }
    }
  }

  // 2. Network egress / DNS exfil patterns (always gates, never remembered)
  for (const view of strippedViews) {
    for (const rule of TAINT_EGRESS_PATTERNS) {
      if (rule.pattern.test(view)) {
        return {
          isMutating: true,
          isEgress: true,
          actionClass: "network_egress",
          rememberableForTurn: false,
          reason: `Potential network egress (${rule.label}) requires owner approval under web taint.`,
        };
      }
    }
  }

  // 3. Destructive PowerShell commands (always gates, never remembered)
  const destructive = evaluatePowerShellCommand(withoutComments);
  if (destructive.isDestructive) {
    return {
      isMutating: true,
      isEgress: false,
      actionClass: "command_mutation",
      rememberableForTurn: false,
      reason: destructive.reason || "Destructive PowerShell command requires owner approval.",
    };
  }

  // 4. System / registry / service / firewall mutations (always gates, never remembered)
  for (const view of strippedViews) {
    for (const rule of TAINT_SYSTEM_MUTATION_PATTERNS) {
      if (rule.pattern.test(view)) {
        return {
          isMutating: true,
          isEgress: false,
          actionClass: "system_mutation",
          rememberableForTurn: false,
          reason: `System mutation (${rule.label}) requires owner approval under web taint.`,
        };
      }
    }
  }

  // 5. Process lifecycle mutations (gates; rememberable once per turn)
  for (const view of strippedViews) {
    for (const rule of TAINT_PROCESS_MUTATION_PATTERNS) {
      if (rule.pattern.test(view)) {
        return {
          isMutating: true,
          isEgress: false,
          actionClass: "process_mutation",
          rememberableForTurn: true,
          reason: `Process action (${rule.label}) requires owner approval under web taint.`,
        };
      }
    }
  }

  // 6. File redirection & file mutations (gates; rememberable once per turn)
  for (const view of strippedViews) {
    if (hasFileRedirection(view)) {
      return {
        isMutating: true,
        isEgress: false,
        actionClass: "file_mutation",
        rememberableForTurn: true,
        reason: "File redirection (>) requires owner approval under web taint.",
      };
    }
    for (const rule of TAINT_FILE_MUTATION_PATTERNS) {
      if (rule.pattern.test(view)) {
        return {
          isMutating: true,
          isEgress: false,
          actionClass: "file_mutation",
          rememberableForTurn: true,
          reason: `File mutation (${rule.label}) requires owner approval under web taint.`,
        };
      }
    }
  }

  // 7. Recursively inspect all $(...) subexpressions (including inside double-quoted strings)
  for (const fullView of fullViews) {
    const subexprs = extractSubexpressions(fullView);
    for (const sub of subexprs) {
      const subRes = classifyPowerShellForTaintInternal(sub, depth + 1, true);
      if (subRes.isMutating) {
        return subRes;
      }
    }
  }

  // 8. Conservative statement & pipeline allowlist verification
  const statements = splitTopLevel(withoutComments, new Set([";", "\n", "\r"]));
  for (const rawStmt of statements) {
    const stmt = rawStmt.trim();
    if (!stmt) continue;

    // Handle simple if (...) { ... } [else { ... }] blocks
    const ifMatch = /^if\s*\(/i.exec(stmt);
    if (ifMatch) {
      const cond = extractBalancedParen(stmt, ifMatch[0].length - 1);
      if (!cond) {
        return {
          isMutating: true,
          isEgress: false,
          actionClass: "command_mutation",
          rememberableForTurn: false,
          reason: "Unparseable PowerShell conditional requires owner approval under web taint.",
        };
      }
      const condRes = classifyPowerShellForTaintInternal(cond.body, depth + 1, true);
      if (condRes.isMutating) return condRes;
      const braceBodies = extractTopLevelBraceBodies(stmt.slice(cond.endIdx + 1));
      if (braceBodies.length === 0) {
        return {
          isMutating: true,
          isEgress: false,
          actionClass: "command_mutation",
          rememberableForTurn: false,
          reason: "Unparseable PowerShell if-block requires owner approval under web taint.",
        };
      }
      for (const body of braceBodies) {
        const bodyRes = classifyPowerShellForTaintInternal(body, depth + 1, true);
        if (bodyRes.isMutating) return bodyRes;
      }
      continue;
    }

    // Handle simple foreach ($item in <expr>) { ... } loops
    const foreachMatch = /^foreach\s*\(\s*\$[A-Za-z_][A-Za-z0-9_]*\s+in\s+/i.exec(stmt);
    if (foreachMatch) {
      const openIdx = stmt.indexOf("(");
      const header = extractBalancedParen(stmt, openIdx);
      if (!header) {
        return {
          isMutating: true,
          isEgress: false,
          actionClass: "command_mutation",
          rememberableForTurn: false,
          reason: "Unparseable PowerShell foreach header requires owner approval under web taint.",
        };
      }
      const inIdx = header.body.search(/\bin\b/i);
      const iterExpr = inIdx >= 0 ? header.body.slice(inIdx + 2).trim() : "";
      const iterRes = classifyPowerShellForTaintInternal(iterExpr, depth + 1, false);
      if (iterRes.isMutating) return iterRes;
      const braceBodies = extractTopLevelBraceBodies(stmt.slice(header.endIdx + 1));
      if (braceBodies.length === 0) {
        return {
          isMutating: true,
          isEgress: false,
          actionClass: "command_mutation",
          rememberableForTurn: false,
          reason: "Unparseable PowerShell foreach-block requires owner approval under web taint.",
        };
      }
      for (const body of braceBodies) {
        const bodyRes = classifyPowerShellForTaintInternal(body, depth + 1, true);
        if (bodyRes.isMutating) return bodyRes;
      }
      continue;
    }

    // Strip optional plain variable assignment `$x = <rhs>` (block `$env:...`, `$global:...`, etc.)
    let effectiveStmt = stmt;
    const assignMatch =
      /^(?:\[\s*[A-Za-z0-9_.\[\]]+\s*\]\s*)?(\$[A-Za-z_][A-Za-z0-9_:]*)\s*\+?=\s*([\s\S]+)$/.exec(
        stmt
      );
    if (assignMatch) {
      const lhsVar = assignMatch[1].toLowerCase();
      if (lhsVar.includes(":") && !READ_ONLY_ALLOWED_ERROR_PREFS.has(lhsVar)) {
        return {
          isMutating: true,
          isEgress: false,
          actionClass: "system_mutation",
          rememberableForTurn: false,
          reason: `Assignment to scoped/provider variable '${assignMatch[1]}' requires owner approval under web taint.`,
        };
      }
      if (lhsVar === "$psdefaultparametervalues" || lhsVar === "$executioncontext") {
        return {
          isMutating: true,
          isEgress: false,
          actionClass: "obfuscated_or_dynamic",
          rememberableForTurn: false,
          reason: `Assignment to '${assignMatch[1]}' requires owner approval under web taint.`,
        };
      }
      effectiveStmt = assignMatch[2].trim();
    }

    // Verify every pipeline stage is strictly read-only
    const stages = splitTopLevel(effectiveStmt, new Set(["|"]));
    if (stages.length === 0) {
      return {
        isMutating: true,
        isEgress: false,
        actionClass: "command_mutation",
        rememberableForTurn: false,
        reason: "Unclassifiable PowerShell statement requires owner approval under web taint.",
      };
    }
    for (const stage of stages) {
      const stageErr = isSafeReadOnlyStage(stage, depth);
      if (stageErr) return stageErr;
    }
  }

  return READ_ONLY_TAINT_OK;
}

/**
 * Conservatively classifies a PowerShell command for cross-lane web-taint escalation.
 * Read-only inspection scripts (Get-*, ReadAllBytes, Select-String, dir, type, etc.)
 * return `isMutating: false`; mutating, egress, obfuscated, or unclassifiable scripts
 * return `isMutating: true`.
 */
export function classifyPowerShellForTaint(command: string): HostTaintClassification {
  return classifyPowerShellForTaintInternal(command, 0, false);
}

/**
 * Shared single-source-of-truth classifier for cross-lane web-taint escalation.
 * Applies only to mutating, egress, obfuscated, or unclassifiable host actions.
 */
export function classifyHostActionForTaint(
  tool: string,
  args: Record<string, unknown> | undefined | null
): HostTaintClassification {
  if (READ_ONLY_HOST_TOOLS.has(tool)) {
    return READ_ONLY_TAINT_OK;
  }

  if (tool === "host_delete_path") {
    return {
      isMutating: true,
      isEgress: false,
      actionClass: "file_mutation",
      rememberableForTurn: false,
      reason: `Permanent deletion of host path: ${args?.path || ""}`,
    };
  }

  if (TAINT_ESCALATED_FILE_WRITE_TOOLS.has(tool)) {
    return {
      isMutating: true,
      isEgress: false,
      actionClass: "file_mutation",
      rememberableForTurn: true,
      reason: `Cross-lane taint escalation: untrusted web content was ingested in this turn; '${tool}' modifies host files and requires explicit owner approval.`,
    };
  }

  if (tool === "host_run_powershell") {
    return classifyPowerShellForTaint(String(args?.command || ""));
  }

  return READ_ONLY_TAINT_OK;
}
