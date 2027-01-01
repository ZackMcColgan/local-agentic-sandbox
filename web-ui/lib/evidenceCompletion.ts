import { execFileSync } from "node:child_process";

export interface EvidenceArtifacts {
  files?: string[];
  screenshots?: string[];
  artifacts?: string[];
}

export interface EvidenceCompletionInput {
  /** Backward-compatible opt-in gate; defaults to false (off). */
  evidenceRequired?: boolean;
  /**
   * False-done guard for code tasks: when set to "code", screenshots and
   * artifact entries alone no longer satisfy the gate — at least one changed
   * file (recorded changedFiles or git-status auto-registration) is required.
   */
  taskKind?: "code" | "visual" | "other";
  /** Optional assistant/task summary text (for context/diagnostics). */
  claimText?: string;
  /** Changed/created file paths recorded during execution. */
  changedFiles?: readonly string[];
  /** Screenshot paths or names captured during execution. */
  screenshots?: readonly string[];
  /** Structured evidence artifact fields attached to the task/turn. */
  evidenceArtifacts?: EvidenceArtifacts | null;
  /** Raw `git status --porcelain` output; auto-registers changed files + screenshots. */
  gitStatusOutput?: string;
  /** Repo root used to run `git status --porcelain` when `gitStatusOutput` is absent. */
  repoRoot?: string;
  /** Opt out of git auto-registration entirely. */
  autoEvidenceFromGitStatus?: boolean;
  /** Cap on auto-registered entries (defaults to MAX_AUTO_EVIDENCE_ENTRIES). */
  autoEvidenceLimit?: number;
}

export interface EvidenceCompletionResult {
  required: boolean;
  satisfied: boolean;
  status: "completed" | "needs-evidence";
  evidenceCount: number;
  evidenceItems: string[];
  /** How many entries were auto-registered from git status (changed files vs screenshots). */
  autoRegistered?: { changedFiles: number; screenshots: number };
  /** True when the false-done guard for code tasks fired (changed file missing). */
  falseDoneGuard?: boolean;
  reason?: string;
}

export const NEEDS_EVIDENCE_MARKER =
  "⚠️ [Needs evidence: Completion claim cannot be marked completed/FINAL without evidence artifact fields, file-change list, or screenshot list.]";

const FINAL_COMPLETION_CLAIM_RE =
  /\b(final|done|complete|completed|finished|fixed|resolved|shipped|merged|deployed)\b/i;

/** Extensions treated as visual evidence when auto-registering from git status. */
const SCREENSHOT_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|svg)$/i;

/** Hard cap so a dirty worktree cannot balloon the evidence list. */
export const MAX_AUTO_EVIDENCE_ENTRIES = 200;

const GIT_STATUS_TIMEOUT_MS = 5_000;

export function hasFinalCompletionClaim(text: string): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  return FINAL_COMPLETION_CLAIM_RE.test(text);
}

export function normalizeEvidenceList(values?: readonly unknown[]): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of values) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function sanitizeEvidenceArtifacts(raw: unknown): EvidenceArtifacts | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const files = normalizeEvidenceList(rec.files as readonly unknown[] | undefined);
  const screenshots = normalizeEvidenceList(rec.screenshots as readonly unknown[] | undefined);
  const artifacts = normalizeEvidenceList(rec.artifacts as readonly unknown[] | undefined);
  if (files.length === 0 && screenshots.length === 0 && artifacts.length === 0) {
    return undefined;
  }
  return {
    ...(files.length > 0 ? { files } : {}),
    ...(screenshots.length > 0 ? { screenshots } : {}),
    ...(artifacts.length > 0 ? { artifacts } : {}),
  };
}

/** True when a repo-relative path looks like a screenshot image. */
export function isScreenshotPath(filePath: string): boolean {
  if (typeof filePath !== "string") return false;
  return SCREENSHOT_EXT_RE.test(filePath.trim());
}

/**
 * Strips git's C-style quoting from a status path entry. Quoted entries keep
 * their (escaped) separators; unquoted entries are normalized to forward
 * slashes so Windows-style paths match evidence lists elsewhere.
 */
function unquoteStatusPath(raw: string): string {
  let p = raw.trim();
  const quoted = p.length >= 2 && p.startsWith('"') && p.endsWith('"');
  if (quoted) p = p.slice(1, -1);
  p = p.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  if (!quoted) p = p.replace(/\\/g, "/");
  return p.trim();
}

/**
 * Parses `git status --porcelain` output into normalized repo-root-relative paths.
 * Handles quoted paths, rename entries (`old -> new`), and backslash separators.
 */
export function parseGitStatusPaths(statusOut: string): string[] {
  if (typeof statusOut !== "string" || !statusOut.trim()) return [];
  const paths: string[] = [];
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    let entry = rawLine.slice(3).trim();
    if (entry.includes(" -> ")) {
      entry = entry.split(" -> ").pop()!.trim();
    }
    const filePath = unquoteStatusPath(entry);
    if (filePath) paths.push(filePath);
  }
  return paths;
}

/** Runs `git status --porcelain -uall` in `repoRoot`; returns "" when unavailable. */
export function runGitStatusPorcelain(repoRoot: string): string {
  if (typeof repoRoot !== "string" || !repoRoot.trim()) return "";
  try {
    return execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: repoRoot.trim(),
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: GIT_STATUS_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

export interface GitStatusEvidence {
  changedFiles: string[];
  screenshots: string[];
  truncated: boolean;
}

/**
 * Auto-registers evidence from git status: every listed path becomes a changed
 * file, and image paths are additionally registered as screenshots.
 */
export function collectGitStatusEvidence(
  statusOutput: string | undefined,
  repoRoot?: string,
  maxEntries = MAX_AUTO_EVIDENCE_ENTRIES
): GitStatusEvidence {
  const output =
    typeof statusOutput === "string" && statusOutput.trim()
      ? statusOutput
      : runGitStatusPorcelain(repoRoot || "");
  const raw = parseGitStatusPaths(output);
  const limit =
    Number.isFinite(maxEntries) && maxEntries > 0
      ? Math.floor(maxEntries)
      : MAX_AUTO_EVIDENCE_ENTRIES;
  const paths = normalizeEvidenceList(raw).slice(0, limit);
  return {
    changedFiles: paths,
    screenshots: paths.filter(isScreenshotPath),
    truncated: raw.length > limit,
  };
}

/** Merges caller-supplied evidence with git-status auto-registration. */
export function resolveAutoEvidence(input: EvidenceCompletionInput): {
  changedFiles: string[];
  screenshots: string[];
  autoRegistered: { changedFiles: number; screenshots: number };
} {
  const providedFiles = normalizeEvidenceList(input.changedFiles as readonly unknown[] | undefined);
  const providedScreenshots = normalizeEvidenceList(
    input.screenshots as readonly unknown[] | undefined
  );
  const auto =
    input.autoEvidenceFromGitStatus === false
      ? { changedFiles: [] as string[], screenshots: [] as string[], truncated: false }
      : collectGitStatusEvidence(input.gitStatusOutput, input.repoRoot, input.autoEvidenceLimit);

  // Dedupe by normalized path: an entry already recorded (as a file or as a
  // screenshot) is not re-registered by git auto-registration.
  const providedPaths = new Set([...providedFiles, ...providedScreenshots]);
  const changedFiles = normalizeEvidenceList([...providedFiles, ...auto.changedFiles]);
  const screenshots = normalizeEvidenceList([...providedScreenshots, ...auto.screenshots]);
  const autoChangedFiles = changedFiles.filter((p) => !providedPaths.has(p));
  const autoScreenshots = screenshots.filter((p) => !providedPaths.has(p));
  return {
    changedFiles,
    screenshots,
    autoRegistered: {
      changedFiles: autoChangedFiles.length,
      screenshots: autoScreenshots.length,
    },
  };
}

export function evaluateEvidenceCompletion(
  input: EvidenceCompletionInput
): EvidenceCompletionResult {
  const autoEvidence = resolveAutoEvidence(input);
  const combined = normalizeEvidenceList([
    ...autoEvidence.changedFiles,
    ...autoEvidence.screenshots,
    ...(input.evidenceArtifacts?.files || []),
    ...(input.evidenceArtifacts?.screenshots || []),
    ...(input.evidenceArtifacts?.artifacts || []),
  ]);
  const autoRegistered = autoEvidence.autoRegistered;

  if (input.evidenceRequired !== true) {
    return {
      required: false,
      satisfied: true,
      status: "completed",
      evidenceCount: combined.length,
      evidenceItems: combined,
      autoRegistered,
    };
  }

  // False-done guard: a code task cannot be marked completed on screenshots or
  // artifact entries alone — at least one changed file (recorded or
  // git-status auto-registered) must back the completion claim.
  if (input.taskKind === "code") {
    const changedFileEvidence = normalizeEvidenceList([
      ...autoEvidence.changedFiles,
      ...(input.evidenceArtifacts?.files || []),
    ]);
    if (changedFileEvidence.length === 0) {
      return {
        required: true,
        satisfied: false,
        status: "needs-evidence",
        evidenceCount: combined.length,
        evidenceItems: combined,
        autoRegistered,
        falseDoneGuard: true,
        reason:
          "Code task completion requires changed files: only screenshots/artifact entries were recorded; no changed files were recorded.",
      };
    }
  }

  if (combined.length > 0) {
    return {
      required: true,
      satisfied: true,
      status: "completed",
      evidenceCount: combined.length,
      evidenceItems: combined,
      autoRegistered,
    };
  }

  return {
    required: true,
    satisfied: false,
    status: "needs-evidence",
    evidenceCount: 0,
    evidenceItems: [],
    autoRegistered,
    reason:
      "Evidence required for completion: no evidence artifact fields, changed files, git status entries, or screenshots were recorded.",
  };
}
