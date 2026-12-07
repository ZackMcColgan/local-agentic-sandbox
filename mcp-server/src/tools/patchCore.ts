import { resolveRealConfinedPath } from "./pathConfinement.js";
import {
  MAX_PATCH_OPERATION_CHARS,
  measurePatchOperationChars,
  mcpGatewayPatchFile,
  type PatchItem,
} from "./fileMutationGateway.js";

export { MAX_PATCH_OPERATION_CHARS, measurePatchOperationChars, type PatchItem };

export interface PatchFileOptions {
  /** Optional override for MAX_PATCH_OPERATION_CHARS (primarily for tests). */
  maxPatchChars?: number;
}

export interface PatchFileResult {
  status: "SUCCESS" | "EXECUTION_ERROR";
  path: string;
  patchesApplied: number;
  bytesWritten: number;
  error?: string;
}

export function resolveSafeWorkspacePath(workspaceRoot: string, userPath: string): string {
  return resolveRealConfinedPath(workspaceRoot, userPath);
}

/**
 * Surgical Search/Replace Patch Tool.
 * Routes all patches through the shared L1+L2+L3 fileMutationGateway.
 * Fails loudly if search target is not found — never writes raw output or envelopes.
 */
export async function workspacePatchFile(
  workspaceRoot: string,
  relativePath: string,
  patches: Array<PatchItem>,
  options?: PatchFileOptions
): Promise<PatchFileResult> {
  return mcpGatewayPatchFile(workspaceRoot, relativePath, patches, options);
}
