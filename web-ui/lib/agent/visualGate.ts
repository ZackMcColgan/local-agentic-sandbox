import path from "node:path";
import type { TaskScope } from "../subagents/types";

const VISUAL_CRITERIA_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  {
    label: "explicit visual criteria header",
    regex:
      /^\s*(?:VISUAL_CRITERIA|VISUAL\s+CRITERIA|SCREENSHOT_CRITERIA|SCREENSHOT\s+CRITERIA)\s*:/im,
  },
  {
    label: "visual criteria/verification clause",
    regex:
      /\bvisual\s+(?:criteria|verification|checks?|acceptance|audit|inspection|gate|requirements?)\b/i,
  },
  {
    label: "screenshot verification/inspection clause",
    regex: /\bscreenshot\s+(?:criteria|verification|checks?|acceptance|audit|inspection|gate)\b/i,
  },
  {
    label: "inspect/verify screenshot instruction",
    regex: /\b(?:inspect|verify|check)\s+(?:the\s+|your\s+|each\s+|all\s+)?screenshots?\b/i,
  },
  {
    label: "explicit host_read_image requirement",
    regex: /\bhost_read_image\b/i,
  },
];

export interface VisualCriteriaDetection {
  declared: boolean;
  matchedMarker?: string;
}

/**
 * Detects whether a task brief/goal declares visual verification criteria.
 * Intentionally strict so ordinary non-visual HOST tasks are never affected.
 */
export function detectVisualCriteriaInBrief(goal: string | undefined): VisualCriteriaDetection {
  const text = typeof goal === "string" ? goal : "";
  if (!text.trim()) return { declared: false };
  for (const pattern of VISUAL_CRITERIA_PATTERNS) {
    if (pattern.regex.test(text)) {
      return { declared: true, matchedMarker: pattern.label };
    }
  }
  return { declared: false };
}

export interface VisualRequirementInput {
  scope?: TaskScope;
  taskGoal?: string;
  visualVerificationRequired?: boolean;
  visualCriteria?: readonly string[];
}

export function resolveVisualVerificationRequirement(input: VisualRequirementInput): {
  required: boolean;
  reason?: string;
} {
  if (input.scope !== "HOST") {
    return { required: false };
  }
  if (input.visualVerificationRequired === true) {
    return { required: true, reason: "task flag visualVerificationRequired=true" };
  }
  if (
    Array.isArray(input.visualCriteria) &&
    input.visualCriteria.some((c) => typeof c === "string" && c.trim().length > 0)
  ) {
    return { required: true, reason: "task visualCriteria array" };
  }
  const detected = detectVisualCriteriaInBrief(input.taskGoal);
  if (detected.declared) {
    return { required: true, reason: `brief declared ${detected.matchedMarker}` };
  }
  return { required: false };
}

/**
 * Returns true when filePath is the task's progress log bookkeeping file
 * (e.g. progress.md or progress-*.md), so logging inspection results after
 * host_read_image does not invalidate the screenshot inspection.
 */
export function isProgressBookkeepingPath(
  filePath: string | undefined,
  progressFile: string
): boolean {
  if (!filePath || !filePath.trim()) return false;
  const normalizedTarget = filePath.trim().replace(/\\/g, "/");
  const targetBase = path.posix.basename(normalizedTarget).toLowerCase();
  const configuredBase = path.posix.basename(progressFile.trim().replace(/\\/g, "/")).toLowerCase();
  if (configuredBase && targetBase === configuredBase) {
    return true;
  }
  return /^progress(?:[-_][a-z0-9._-]+)?\.md$/i.test(targetBase);
}

export interface VisualFinishGateInput {
  visualRequired: boolean;
  noChangesNeeded?: boolean;
  inspectedImagePaths: readonly string[];
  lastHostEditSeq: number;
  lastImageInspectSeq: number;
  lastHostEditPath?: string;
  lastInspectedImagePath?: string;
}

export interface VisualFinishGateResult {
  ok: boolean;
  summary?: string;
  output?: string;
}

/**
 * Enforces that HOST tasks declaring visual criteria have performed a
 * successful host_read_image inspection AFTER the most recent host file edit.
 */
export function evaluateVisualFinishGate(input: VisualFinishGateInput): VisualFinishGateResult {
  if (!input.visualRequired) {
    return { ok: true };
  }

  const hostEditsAfterLastInspect = input.lastHostEditSeq > input.lastImageInspectSeq;
  if (input.noChangesNeeded === true && !hostEditsAfterLastInspect) {
    return { ok: true };
  }

  if (input.inspectedImagePaths.length === 0 || input.lastImageInspectSeq <= 0) {
    return {
      ok: false,
      summary:
        "Verification failed: visual criteria declared, but no screenshot was inspected via host_read_image.",
      output:
        "VISUAL INSPECTION REQUIRED: This HOST task declares visual criteria, but you have not inspected any screenshot with host_read_image. Capture or locate the rendered PNG/JPEG screenshot(s), call host_read_image with the absolute host file path, inspect the rendered image against all visual criteria, fix any defects, and call finish again.",
    };
  }

  if (hostEditsAfterLastInspect) {
    const editedDetail = input.lastHostEditPath ? ` (${input.lastHostEditPath})` : "";
    const inspectedDetail = input.lastInspectedImagePath
      ? ` (${input.lastInspectedImagePath})`
      : "";
    return {
      ok: false,
      summary:
        "Verification failed: host files were edited after the last host_read_image inspection.",
      output: `VISUAL INSPECTION STALE: Host files were edited${editedDetail} after your last host_read_image inspection${inspectedDetail}. Re-capture the updated PNG/JPEG screenshot after your latest edit, call host_read_image on the updated file path to verify all visual criteria, fix any remaining defects, and call finish again.`,
    };
  }

  return { ok: true };
}
