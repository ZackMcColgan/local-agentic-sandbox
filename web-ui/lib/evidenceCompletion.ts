export interface EvidenceArtifacts {
  files?: string[];
  screenshots?: string[];
  artifacts?: string[];
}

export interface EvidenceCompletionInput {
  /** Backward-compatible opt-in gate; defaults to false (off). */
  evidenceRequired?: boolean;
  /** Optional assistant/task summary text (for context/diagnostics). */
  claimText?: string;
  /** Changed/created file paths recorded during execution. */
  changedFiles?: readonly string[];
  /** Screenshot paths or names captured during execution. */
  screenshots?: readonly string[];
  /** Structured evidence artifact fields attached to the task/turn. */
  evidenceArtifacts?: EvidenceArtifacts | null;
}

export interface EvidenceCompletionResult {
  required: boolean;
  satisfied: boolean;
  status: "completed" | "needs-evidence";
  evidenceCount: number;
  evidenceItems: string[];
  reason?: string;
}

export const NEEDS_EVIDENCE_MARKER =
  "⚠️ [Needs evidence: Completion claim cannot be marked completed/FINAL without evidence artifact fields, file-change list, or screenshot list.]";

const FINAL_COMPLETION_CLAIM_RE =
  /\b(final|done|complete|completed|finished|fixed|resolved|shipped|merged|deployed)\b/i;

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

export function evaluateEvidenceCompletion(
  input: EvidenceCompletionInput
): EvidenceCompletionResult {
  const combined = normalizeEvidenceList([
    ...(input.changedFiles || []),
    ...(input.screenshots || []),
    ...(input.evidenceArtifacts?.files || []),
    ...(input.evidenceArtifacts?.screenshots || []),
    ...(input.evidenceArtifacts?.artifacts || []),
  ]);

  if (input.evidenceRequired !== true) {
    return {
      required: false,
      satisfied: true,
      status: "completed",
      evidenceCount: combined.length,
      evidenceItems: combined,
    };
  }

  if (combined.length > 0) {
    return {
      required: true,
      satisfied: true,
      status: "completed",
      evidenceCount: combined.length,
      evidenceItems: combined,
    };
  }

  return {
    required: true,
    satisfied: false,
    status: "needs-evidence",
    evidenceCount: 0,
    evidenceItems: [],
    reason:
      "Evidence required for completion: no evidence artifact fields, changed files, or screenshots were recorded.",
  };
}
