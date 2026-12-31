export type HarnessEngine = "pi";

export const DEFAULT_HARNESS_ENGINE: HarnessEngine = "pi";

export function resolveHarnessEngine(): HarnessEngine {
  return DEFAULT_HARNESS_ENGINE;
}

export function isPiEngineEnabled(): boolean {
  return true;
}
