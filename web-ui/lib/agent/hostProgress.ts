import crypto from "node:crypto";
import type { HostToolExecutor } from "./tools";

export const MAX_HOST_WORKSPACE_ROOTS = 3;

export interface HostProgressFileEntry {
  path: string;
  sha256?: string;
  bytes: number;
}

export interface HostWorkspaceSnapshot {
  workspaceRoot: string;
  workspaceRoots?: string[];
  gitHead?: string;
  gitChangedFiles: string[];
  nonGitFiles?: string[];
  progressFilePath?: string;
  progressFileExists: boolean;
  progressFileSha256?: string;
  progressFileBytes?: number;
  progressFiles?: HostProgressFileEntry[];
  snapshotHash: string;
}

/**
 * Escapes a value for safe embedding inside a single-quoted PowerShell literal.
 */
export function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

const OBVIOUS_FILE_EXT_RE =
  /\.(?:md|txt|json|html|js|mjs|ts|tsx|css|png|jpg|jpeg|webp|exe|ps1|bat|py|yml|yaml|toml|lock)$/i;

/**
 * Normalizes a candidate Windows directory root (trims trailing slashes/punctuation).
 */
export function normalizeHostRootCandidate(raw: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/[\\/.,;:]+$/, "");
  if (!/^[a-zA-Z]:\\/.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Deduplicates and caps tracked Windows workspace roots at MAX_HOST_WORKSPACE_ROOTS.
 */
export function mergeHostWorkspaceRoots(
  existing: readonly string[],
  candidates: readonly string[]
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...existing, ...candidates]) {
    const norm = normalizeHostRootCandidate(raw);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
    if (out.length >= MAX_HOST_WORKSPACE_ROOTS) break;
  }
  return out;
}

/**
 * Extracts up to MAX_HOST_WORKSPACE_ROOTS Windows workspace directories from a task goal.
 */
export function extractHostWorkspaceRoots(
  goal: string,
  existing: readonly string[] = []
): string[] {
  const candidates: string[] = [];
  if (goal) {
    const explicitMatch = goal.match(/\bworkspace\s+([a-zA-Z]:\\[^\s"'`,;()[\]]+)/i);
    if (explicitMatch?.[1]) {
      candidates.push(explicitMatch[1]);
    }
    const matches = goal.match(/[a-zA-Z]:\\[^\s"'`,;()[\]]+/g) || [];
    for (const raw of matches) {
      const cleaned = raw.replace(/[\\/.,;:]+$/, "");
      if (!OBVIOUS_FILE_EXT_RE.test(cleaned)) {
        candidates.push(cleaned);
      }
    }
  }
  return mergeHostWorkspaceRoots(existing, candidates);
}

/**
 * Extracts a Windows workspace directory path from the task goal or an observed cwd.
 */
export function inferHostWorkspaceRoot(goal: string, observedCwd?: string): string | undefined {
  if (typeof observedCwd === "string" && /^[a-zA-Z]:\\/.test(observedCwd.trim())) {
    return observedCwd.trim().replace(/[\\/]+$/, "");
  }
  return extractHostWorkspaceRoots(goal)[0];
}

/**
 * Computes a deterministic SHA-256 hash over a host workspace snapshot so any
 * PowerShell-driven edit, commit, untracked file, non-git file mutation, or
 * progress*.md update advances the progress snapshot.
 */
export function computeHostSnapshotHash(input: {
  workspaceRoot: string;
  workspaceRoots?: readonly string[];
  gitHead?: string;
  gitChangedFiles: readonly string[];
  nonGitFiles?: readonly string[];
  progressFileExists: boolean;
  progressFileSha256?: string;
  progressFileBytes?: number;
  progressFiles?: readonly HostProgressFileEntry[];
}): string {
  const hash = crypto.createHash("sha256");
  const roots =
    input.workspaceRoots && input.workspaceRoots.length > 0
      ? input.workspaceRoots
      : [input.workspaceRoot];
  hash.update(roots.map((r) => r.toLowerCase()).join("|"), "utf8");
  hash.update("\0HEAD\0");
  hash.update(input.gitHead || "", "utf8");
  hash.update("\0STATUS\0");
  for (const entry of [...input.gitChangedFiles].sort()) {
    hash.update(entry, "utf8");
    hash.update("\0");
  }
  if (input.nonGitFiles && input.nonGitFiles.length > 0) {
    hash.update("\0NONGIT\0");
    for (const entry of [...input.nonGitFiles].sort()) {
      hash.update(entry, "utf8");
      hash.update("\0");
    }
  }
  hash.update("\0PROG\0");
  hash.update(input.progressFileExists ? "1" : "0", "utf8");
  hash.update(":", "utf8");
  hash.update(input.progressFileSha256 || "", "utf8");
  hash.update(":", "utf8");
  hash.update(String(input.progressFileBytes ?? 0), "utf8");
  if (input.progressFiles && input.progressFiles.length > 0) {
    hash.update("\0PROGS\0");
    const sorted = [...input.progressFiles].sort((a, b) =>
      a.path.toLowerCase().localeCompare(b.path.toLowerCase())
    );
    for (const pf of sorted) {
      hash.update(`${pf.path.toLowerCase()}:${pf.sha256 || ""}:${pf.bytes}`, "utf8");
      hash.update("\0");
    }
  }
  return hash.digest("hex");
}

function extractJsonObject(rawOutput: string): Record<string, unknown> | null {
  const trimmed = rawOutput.trim();
  if (!trimmed) return null;
  // Find the last JSON object line/block emitted by the probe script.
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("{") && lines[i].endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(lines[i]);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // continue searching
      }
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Runs a single strictly read-only PowerShell probe across up to 3 tracked
 * host workspace roots to capture git HEAD, git status --porcelain entries,
 * non-git root file snapshots, and any progress*.md file SHA-256 / byte size.
 * Fail-closed security invariant: immediately returns null when
 * hostToolsEnabled !== true or no workspace root is configured.
 */
export async function probeHostWorkspaceState(params: {
  hostToolsEnabled: boolean;
  hostWorkspaceRoot?: string;
  hostWorkspaceRoots?: readonly string[];
  progressFile: string;
  hostToolExecutor: HostToolExecutor;
}): Promise<HostWorkspaceSnapshot | null> {
  if (params.hostToolsEnabled !== true) return null;
  const roots = mergeHostWorkspaceRoots(
    params.hostWorkspaceRoots ?? [],
    params.hostWorkspaceRoot ? [params.hostWorkspaceRoot] : []
  );
  if (roots.length === 0) return null;
  const ws = roots[0];

  const progressRel = params.progressFile.trim() || "progress.md";
  const escapedWs = escapePowerShellSingleQuoted(ws);
  const escapedProg = escapePowerShellSingleQuoted(progressRel);
  const rootsLiteral = roots.map((r) => `'${escapePowerShellSingleQuoted(r)}'`).join(", ");
  const multiRoot = roots.length > 1 ? "$true" : "$false";

  const script = [
    `$ws = '${escapedWs}'`,
    `$roots = @(${rootsLiteral})`,
    `$multiRoot = ${multiRoot}`,
    `$progRel = '${escapedProg}'`,
    "$progPath = if ([System.IO.Path]::IsPathRooted($progRel)) { $progRel } else { Join-Path $ws $progRel }",
    "$gitHeads = @()",
    "$allGitFiles = @()",
    "$nonGitFiles = @()",
    "$progSeen = @{}",
    "$progFiles = @()",
    "function Add-ProgFile([string]$p) {",
    "  if (-not $p) { return }",
    "  $k = $p.ToLowerInvariant()",
    "  if ($progSeen.ContainsKey($k)) { return }",
    "  if (Test-Path -LiteralPath $p -PathType Leaf) {",
    "    $progSeen[$k] = $true",
    "    try {",
    "      $fi = Get-Item -LiteralPath $p -ErrorAction Stop",
    "      $h = (Get-FileHash -LiteralPath $p -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()",
    "      $script:progFiles += @{ path = $p; sha256 = $h; bytes = [int64]$fi.Length }",
    "    } catch {}",
    "  }",
    "}",
    "foreach ($r in $roots) {",
    "  if (-not (Test-Path -LiteralPath $r)) { continue }",
    "  $isGit = (Test-Path -LiteralPath (Join-Path $r '.git')) -and (Get-Command git -ErrorAction SilentlyContinue)",
    "  if ($isGit) {",
    "    Push-Location -LiteralPath $r",
    "    try {",
    "      $head = (& git rev-parse HEAD 2>$null | Out-String).Trim()",
    "      if ($LASTEXITCODE -eq 0 -and $head) { $gitHeads += $head }",
    "      $global:LASTEXITCODE = 0",
    "      $st = @(& git status --porcelain -uall 2>$null)",
    "      if ($LASTEXITCODE -eq 0) {",
    "        foreach ($line in $st) {",
    "          if ($line -and $line.Length -ge 4) {",
    "            $p = $line.Substring(3).Trim().Trim('\"')",
    "            if ($p -match ' -> ') { $p = ($p -split ' -> ')[1].Trim().Trim('\"') }",
    "            if ($p) {",
    "              $fullP = Join-Path $r $p",
    "              $meta = ''",
    "              if (Test-Path -LiteralPath $fullP -PathType Leaf) {",
    "                try { $fi = Get-Item -LiteralPath $fullP -ErrorAction SilentlyContinue; if ($fi) { $meta = ':' + $fi.Length + ':' + $fi.LastWriteTimeUtc.Ticks } } catch {}",
    "              }",
    "              $entry = if ($multiRoot) { $r + '|' + $p + $meta } else { $p + $meta }",
    "              $allGitFiles += $entry",
    "            }",
    "          }",
    "        }",
    "      }",
    "      $global:LASTEXITCODE = 0",
    "    } finally {",
    "      Pop-Location",
    "    }",
    "  } else {",
    "    try {",
    "      $items = @(Get-ChildItem -LiteralPath $r -File -ErrorAction SilentlyContinue | Select-Object -First 200)",
    "      foreach ($fi in $items) {",
    "        $nonGitFiles += ($r + '|' + $fi.Name + ':' + $fi.Length + ':' + $fi.LastWriteTimeUtc.Ticks)",
    "      }",
    "    } catch {}",
    "  }",
    "  try {",
    "    @(Get-ChildItem -LiteralPath $r -Filter 'progress*.md' -File -ErrorAction SilentlyContinue) | ForEach-Object { Add-ProgFile $_.FullName }",
    "    $docsDir = Join-Path $r 'docs'",
    "    if (Test-Path -LiteralPath $docsDir -PathType Container) {",
    "      @(Get-ChildItem -LiteralPath $docsDir -Filter 'progress*.md' -File -ErrorAction SilentlyContinue) | ForEach-Object { Add-ProgFile $_.FullName }",
    "    }",
    "  } catch {}",
    "}",
    "Add-ProgFile $progPath",
    "$res = @{ workspaceRoot = $ws; workspaceRoots = $roots; gitHead = $(if ($gitHeads.Count -gt 0) { $gitHeads[0] } else { '' }); gitChangedFiles = $allGitFiles; nonGitFiles = $nonGitFiles; progressFilePath = $progPath; progressFileExists = $false; progressFileSha256 = ''; progressFileBytes = 0; progressFiles = $progFiles }",
    "if (Test-Path -LiteralPath $progPath -PathType Leaf) {",
    "  $res.progressFileExists = $true",
    "  try {",
    "    $fi = Get-Item -LiteralPath $progPath -ErrorAction Stop",
    "    $res.progressFileBytes = [int64]$fi.Length",
    "    $res.progressFileSha256 = (Get-FileHash -LiteralPath $progPath -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()",
    "  } catch {}",
    "}",
    "$global:LASTEXITCODE = 0",
    "ConvertTo-Json -InputObject $res -Compress -Depth 4",
  ].join("\n");

  try {
    const rawRes = await params.hostToolExecutor("host_run_powershell", {
      command: script,
      timeoutSeconds: 15,
    });
    if (rawRes?.success === false || rawRes?.ok === false) {
      return null;
    }
    const rawOutput =
      typeof rawRes?.output === "string"
        ? rawRes.output
        : typeof rawRes?.stdout === "string"
          ? rawRes.stdout
          : "";
    const parsed = extractJsonObject(rawOutput);
    if (!parsed) return null;

    const gitHead =
      typeof parsed.gitHead === "string" && parsed.gitHead.trim().length > 0
        ? parsed.gitHead.trim()
        : undefined;
    const rawFiles = Array.isArray(parsed.gitChangedFiles) ? parsed.gitChangedFiles : [];
    const gitChangedFiles = rawFiles
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    const rawNonGit = Array.isArray(parsed.nonGitFiles) ? parsed.nonGitFiles : [];
    const nonGitFiles = rawNonGit
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    const rawProgFiles = Array.isArray(parsed.progressFiles) ? parsed.progressFiles : [];
    const progressFiles: HostProgressFileEntry[] = rawProgFiles
      .filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && typeof item.path === "string"
      )
      .map((item) => ({
        path: String(item.path).trim(),
        ...(typeof item.sha256 === "string" && item.sha256.trim().length > 0
          ? { sha256: item.sha256.trim() }
          : {}),
        bytes:
          typeof item.bytes === "number" && Number.isFinite(item.bytes)
            ? Math.max(0, Math.floor(item.bytes))
            : 0,
      }))
      .filter((item) => item.path.length > 0);
    const progressFilePath =
      typeof parsed.progressFilePath === "string" && parsed.progressFilePath.trim().length > 0
        ? parsed.progressFilePath.trim()
        : undefined;
    const progressFileExists = parsed.progressFileExists === true;
    const progressFileSha256 =
      typeof parsed.progressFileSha256 === "string" && parsed.progressFileSha256.trim().length > 0
        ? parsed.progressFileSha256.trim()
        : undefined;
    const progressFileBytes =
      typeof parsed.progressFileBytes === "number" && Number.isFinite(parsed.progressFileBytes)
        ? Math.max(0, Math.floor(parsed.progressFileBytes))
        : undefined;

    return {
      workspaceRoot: ws,
      workspaceRoots: roots,
      ...(gitHead ? { gitHead } : {}),
      gitChangedFiles,
      ...(nonGitFiles.length > 0 ? { nonGitFiles } : {}),
      ...(progressFilePath ? { progressFilePath } : {}),
      progressFileExists,
      ...(progressFileSha256 ? { progressFileSha256 } : {}),
      ...(progressFileBytes !== undefined ? { progressFileBytes } : {}),
      ...(progressFiles.length > 0 ? { progressFiles } : {}),
      snapshotHash: computeHostSnapshotHash({
        workspaceRoot: ws,
        workspaceRoots: roots,
        gitHead,
        gitChangedFiles,
        nonGitFiles,
        progressFileExists,
        progressFileSha256,
        progressFileBytes,
        progressFiles,
      }),
    };
  } catch {
    return null;
  }
}

/**
 * Extracts plausible file/artifact paths from finish summaries or tool outputs.
 */
export function extractEvidencePathCandidates(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  const winPaths = text.match(/[a-zA-Z]:\\[^\s"'`,;()[\]]+/g) || [];
  for (const raw of winPaths) {
    const cleaned = raw.replace(/[.,;:]+$/, "");
    if (cleaned.length > 3) found.add(cleaned);
  }
  const relArtifacts =
    text.match(
      /\b(?:docs|screenshots|artifacts|verify|reports|dist|out)[\\/][^\s"'`,;()[\]]+\.(?:png|jpg|jpeg|webp|json|md|html|txt)\b/gi
    ) || [];
  for (const raw of relArtifacts) {
    found.add(raw.replace(/[.,;:]+$/, ""));
  }
  return Array.from(found).slice(0, 32);
}

/**
 * Verifies that candidate screenshot/report/file paths exist on the Windows host
 * via one batched read-only Test-Path call. Fail-closed when hostToolsEnabled !== true.
 */
export async function verifyHostEvidencePaths(params: {
  hostToolsEnabled: boolean;
  candidatePaths: readonly string[];
  hostWorkspaceRoot?: string;
  hostWorkspaceRoots?: readonly string[];
  hostToolExecutor: HostToolExecutor;
}): Promise<string[]> {
  if (params.hostToolsEnabled !== true) return [];
  const unique = Array.from(
    new Set(params.candidatePaths.map((p) => p.trim()).filter(Boolean))
  ).slice(0, 32);
  if (unique.length === 0) return [];

  const roots = mergeHostWorkspaceRoots(
    params.hostWorkspaceRoots ?? [],
    params.hostWorkspaceRoot ? [params.hostWorkspaceRoot] : []
  );
  const rootsLiteral = roots.map((r) => `'${escapePowerShellSingleQuoted(r)}'`).join(", ");
  const literalList = unique.map((p) => `'${escapePowerShellSingleQuoted(p)}'`).join(", ");
  const script = [
    `$roots = @(${rootsLiteral})`,
    `$items = @(${literalList})`,
    "$verified = @()",
    "foreach ($item in $items) {",
    "  if ([System.IO.Path]::IsPathRooted($item)) {",
    "    if (Test-Path -LiteralPath $item) { $verified += $item }",
    "  } else {",
    "    $matched = $false",
    "    foreach ($r in $roots) {",
    "      if (Test-Path -LiteralPath (Join-Path $r $item)) { $matched = $true; break }",
    "    }",
    "    if ($matched) { $verified += $item }",
    "  }",
    "}",
    "ConvertTo-Json -InputObject @{ verified = $verified } -Compress -Depth 3",
  ].join("\n");

  try {
    const rawRes = await params.hostToolExecutor("host_run_powershell", {
      command: script,
      timeoutSeconds: 15,
    });
    if (rawRes?.success === false || rawRes?.ok === false) return [];
    const rawOutput =
      typeof rawRes?.output === "string"
        ? rawRes.output
        : typeof rawRes?.stdout === "string"
          ? rawRes.stdout
          : "";
    const parsed = extractJsonObject(rawOutput);
    if (!parsed || !Array.isArray(parsed.verified)) return [];
    return parsed.verified.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0
    );
  } catch {
    return [];
  }
}
