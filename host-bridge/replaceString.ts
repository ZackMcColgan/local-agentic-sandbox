/**
 * Pure search-and-replace core for the host_replace_string tool.
 *
 * Exact-string semantics only: no regex, and the replacement text is
 * inserted literally (String.replace's $-pattern substitution is NOT
 * applied — code edits routinely contain $ sequences that must survive
 * byte-for-byte). The web-ui diff preview implements the same semantics.
 */
/**
 * Maximum characters permitted in a single replace-string edit operation.
 * Enforces small surgical patches rather than whole-file blob rewrites.
 */
export const MAX_PATCH_OPERATION_CHARS = 8_000;

export interface ReplaceStringResult {
  success: boolean;
  /** New full file content. Present only on success. */
  content?: string;
  /** How many replacements were applied. Present only on success. */
  replacements?: number;
  /** Total exact occurrences of oldString found in the content. */
  occurrences: number;
  /** Human-readable failure reason. Present only on failure. */
  error?: string;
}

export function countOccurrences(content: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let idx = content.indexOf(needle);
  while (idx !== -1) {
    count++;
    idx = content.indexOf(needle, idx + needle.length);
  }
  return count;
}

export function applyReplaceString(
  content: string,
  oldString: string,
  newString: string,
  replaceAll = false,
  maxPatchChars: number = MAX_PATCH_OPERATION_CHARS
): ReplaceStringResult {
  if (typeof oldString !== "string" || oldString.length === 0) {
    return { success: false, occurrences: 0, error: "oldString must not be empty" };
  }
  const opChars = Math.max(oldString.length, typeof newString === "string" ? newString.length : 0);
  if (opChars > maxPatchChars) {
    return {
      success: false,
      occurrences: 0,
      error: `Patch size limit exceeded: operation size (${opChars} chars) exceeds MAX_PATCH_OPERATION_CHARS (${maxPatchChars}). Split into smaller per-file surgical edits.`,
    };
  }
  const occurrences = countOccurrences(content, oldString);
  if (occurrences === 0) {
    return { success: false, occurrences: 0, error: "oldString not found in file content" };
  }
  if (occurrences > 1 && !replaceAll) {
    return {
      success: false,
      occurrences,
      error: `oldString occurs ${occurrences} times; pass replaceAll=true or expand oldString with surrounding context to disambiguate`,
    };
  }
  if (replaceAll) {
    return {
      success: true,
      content: content.split(oldString).join(newString),
      replacements: occurrences,
      occurrences,
    };
  }
  const idx = content.indexOf(oldString);
  const next = content.slice(0, idx) + newString + content.slice(idx + oldString.length);
  return { success: true, content: next, replacements: 1, occurrences };
}
