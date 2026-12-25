import crypto from "node:crypto";
import type { HostToolExecutor } from "./tools";

export interface HostWorkspaceSnapshot {
  workspaceRoot: string;
  gitHead?: string;
  gitChangedFiles: string[];
  progressFilePath?: string;
  progressFileExists: boolean;
  progressFileSha256?: string;
  progressFileBytes?: number;
  snapshotHash: string;
}

/**
 * Escapes a value for safe embedding inside a single-quoted PowerShell literal.
 */
export function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Extracts a Windows workspace directory path from the task goal or an observed cwd.
 */
export function inferHostWorkspaceRoot(goal: string, observedCwd?: string): string | undefined {
  if (typeof observedCwd === "string" && /^[a-zA-Z]:\\/.test(observedCwd.trim())) {
    return observedCwd.trim().replace(/[\\/]+$/, "");
  }
  if (!goal) return undefined;

  // Prefer explicit "Workspace C:\..." pattern.
  const explicitMatch = goal.match(/\bworkspace\s+([a-zA-Z]:\\[^\s"'`,;()[\]]+)/i);
  if (explicitMatch?.[1]) {
    return explicitMatch[1].replace(/[\\/.,;:]+$/, "");
  }

  // Fallback to first Windows absolute path without obvious file extension.
  const matches = goal.match(/[a-zA-Z]:\\[^\s"'`,;()[\]]+/g) || [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[\\/.,;:]+$/, "");
    if (!/\.(?:md|txt|json|html|js|mjs|ts|tsx|css|png|jpg|jpeg|webp|exe|ps1|bat)$/i.test(cleaned)) {
      return cleaned;
    }
  }
  return undefined;
}

/**
 * Computes a deterministic SHA-256 hash over a host workspace snapshot so any
 * PowerShell-driven edit, commit, untracked file, or progress-file update
 * advances the progress snapshot.
 */
export function computeHostSnapshotHash(input: {
  workspaceRoot: string;
  gitHead?: string;
  gitChangedFiles: readonly string[];
  progressFileExists: boolean;
  progressFileSha256?: string;
  progressFileBytes?: number;
}): string {
  const hash = crypto.createHash("sha256");
  hash.update(input.workspaceRoot.toLowerCase(), "utf8");
  hash.update("\0HEAD\0");
  hash.update(input.gitHead || "", "utf8");
  hash.update("\0STATUS\0");
  for (const entry of [...input.gitChangedFiles].sort()) {
    hash.update(entry, "utf8");
    hash.update("\0");
  }
  hash.update("\0PROG\0");
  hash.update(input.progressFileExists ? "1" : "0", "utf8");
  hash.update(":", "utf8");
  hash.update(input.progressFileSha256 || "", "utf8");
  hash.update(":", "utf8");
  hash.update(String(input.progressFileBytes ?? 0), "utf8");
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
 * Runs a single strictly read-only PowerShell probe to capture git HEAD,
 * git status --porcelain entries, and progress file SHA-256 / byte size.
 * Fail-closed security invariant: immediately returns null when
 * hostToolsEnabled !== true or hostWorkspaceRoot is missing.
 */
export async function probeHostWorkspaceState(params: {
  hostToolsEnabled: boolean;
  hostWorkspaceRoot?: string;
  progressFile: string;
  hostToolExecutor: HostToolExecutor;
}): Promise<HostWorkspaceSnapshot | null> {
  if (params.hostToolsEnabled !== true) return null;
  const ws = params.hostWorkspaceRoot?.trim();
  if (!ws) return null;

  const progressRel = params.progressFile.trim() || "progress.md";
  const escapedWs = escapePowerShellSingleQuoted(ws);
  const escapedProg = escapePowerShellSingleQuoted(progressRel);

  const script = [
    `$ws = '${escapedWs}'`,
    `$progRel = '${escapedProg}'`,
    "$progPath = if ([System.IO.Path]::IsPathRooted($progRel)) { $progRel } else { Join-Path $ws $progRel }",
    "$res = @{ workspaceRoot = $ws; gitHead = ''; gitChangedFiles = @(); progressFilePath = $progPath; progressFileExists = $false; progressFileSha256 = ''; progressFileBytes = 0 }",
    "if (Test-Path -LiteralPath $ws) {",
    "  Push-Location -LiteralPath $ws",
    "  try {",
    "    if ((Test-Path -LiteralPath (Join-Path $ws '.git')) -and (Get-Command git -ErrorAction SilentlyContinue)) {",
    "      $head = (& git rev-parse HEAD 2>$null | Out-String).Trim()",
    "      if ($LASTEXITCODE -eq 0 -and $head) { $res.gitHead = $head }",
    "      $global:LASTEXITCODE = 0",
    "      $st = @(& git status --porcelain -uall 2>$null)",
    "      if ($LASTEXITCODE -eq 0) {",
    "        $files = @()",
    "        foreach ($line in $st) {",
    "          if ($line -and $line.Length -ge 4) {",
    "            $p = $line.Substring(3).Trim().Trim('\"')",
    "            if ($p -match ' -> ') { $p = ($p -split ' -> ')[1].Trim().Trim('\"') }",
    "            if ($p) {",
    "              $fullP = Join-Path $ws $p",
    "              $meta = ''",
    "              if (Test-Path -LiteralPath $fullP -PathType Leaf) {",
    "                try { $fi = Get-Item -LiteralPath $fullP -ErrorAction SilentlyContinue; if ($fi) { $meta = ':' + $fi.Length + ':' + $fi.LastWriteTimeUtc.Ticks } } catch {}",
    "              }",
    "              $files += ($p + $meta)",
    "            }",
    "          }",
    "        }",
    "        $res.gitChangedFiles = $files",
    "      }",
    "      $global:LASTEXITCODE = 0",
    "    }",
    "  } finally {",
    "    Pop-Location",
    "  }",
    "}",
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
      ...(gitHead ? { gitHead } : {}),
      gitChangedFiles,
      ...(progressFilePath ? { progressFilePath } : {}),
      progressFileExists,
      ...(progressFileSha256 ? { progressFileSha256 } : {}),
      ...(progressFileBytes !== undefined ? { progressFileBytes } : {}),
      snapshotHash: computeHostSnapshotHash({
        workspaceRoot: ws,
        gitHead,
        gitChangedFiles,
        progressFileExists,
        progressFileSha256,
        progressFileBytes,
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
  hostToolExecutor: HostToolExecutor;
}): Promise<string[]> {
  if (params.hostToolsEnabled !== true) return [];
  const unique = Array.from(
    new Set(params.candidatePaths.map((p) => p.trim()).filter(Boolean))
  ).slice(0, 32);
  if (unique.length === 0) return [];

  const ws = params.hostWorkspaceRoot?.trim() || "";
  const escapedWs = escapePowerShellSingleQuoted(ws);
  const literalList = unique.map((p) => `'${escapePowerShellSingleQuoted(p)}'`).join(", ");
  const script = [
    `$ws = '${escapedWs}'`,
    `$items = @(${literalList})`,
    "$verified = @()",
    "foreach ($item in $items) {",
    "  $probe = if ($ws -and -not [System.IO.Path]::IsPathRooted($item)) { Join-Path $ws $item } else { $item }",
    "  if (Test-Path -LiteralPath $probe) { $verified += $item }",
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
