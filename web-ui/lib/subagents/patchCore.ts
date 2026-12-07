import {
  MAX_PATCH_OPERATION_CHARS,
  measurePatchOperationChars,
  resolveSafeGatewayPath,
  gatewayPatchFile,
  type PatchItem,
  type GatewayPatchOptions,
} from "./fileMutationGateway";

export { MAX_PATCH_OPERATION_CHARS, measurePatchOperationChars, type PatchItem };

export interface PatchFileOptions extends GatewayPatchOptions {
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
  return resolveSafeGatewayPath(workspaceRoot, userPath);
}

/**
 * Surgical Search/Replace Patch Tool.
 * Routes all mutations through the shared L1+L2+L3 fileMutationGateway.
 * Fails loudly if search target is not found — never writes raw output or envelopes.
 */
export async function workspacePatchFile(
  workspaceRoot: string,
  relativePath: string,
  patches: Array<PatchItem>,
  options?: PatchFileOptions
): Promise<PatchFileResult> {
  const res = gatewayPatchFile(workspaceRoot, relativePath, patches, options);
  return {
    status: "SUCCESS",
    path: res.path,
    patchesApplied: res.patchesApplied ?? patches.length,
    bytesWritten: res.bytesWritten,
  };
}
