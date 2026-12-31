export type HarnessEngine = "legacy" | "pi";

export const DEFAULT_HARNESS_ENGINE: HarnessEngine = "legacy";

export function resolveHarnessEngine(
  env: Readonly<Record<string, string | undefined>> = process.env
): HarnessEngine {
  const raw = env.HARNESS_ENGINE?.trim().toLowerCase();
  if (!raw) {
    return DEFAULT_HARNESS_ENGINE;
  }
  if (raw === "legacy" || raw === "pi") {
    return raw;
  }
  throw new Error(
    `Invalid HARNESS_ENGINE value "${env.HARNESS_ENGINE}". Expected "legacy" or "pi".`
  );
}

export function isPiEngineEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return resolveHarnessEngine(env) === "pi";
}
