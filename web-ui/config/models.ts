export const DEFAULT_MODEL_CONTEXT_TOKENS = 131072;

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export function isValidReasoningEffort(value: unknown): value is ReasoningEffort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

export interface ModelProfile {
  id: string;
  name: string;
  /** Short line shown under the name in the model picker. */
  subtitle?: string;
  role: "orchestrator" | "sub-agent" | "verifier";
  recommendedVRAM: string;
  /** Native context window (tokens) for this model profile. */
  contextWindowTokens?: number;
  supportsReasoningEffort: boolean;
  defaultReasoningEffort?: ReasoningEffort;
  description: string;
}

export type AgentMode = "auto" | "flash" | "pro";

export interface AgentModeConfig {
  id: AgentMode;
  label: string;
  badgeLabel: string;
  description: string;
  defaultModel: string;
}

export const AGENT_MODES: Record<AgentMode, AgentModeConfig> = {
  auto: {
    id: "auto",
    label: "Auto",
    badgeLabel: "Auto (Hierarchical)",
    description:
      "Hierarchical routing: fast triage with automated escalation on deep synthesis or test failures.",
    defaultModel: "qwen4-35b-a3b-ud-iq3_xxs",
  },
  flash: {
    id: "flash",
    label: "Flash",
    badgeLabel: "Qwen4 35B-A3B",
    description: "Fast execution and native multimodal vision on the installed local model.",
    defaultModel: "qwen4-35b-a3b-ud-iq3_xxs",
  },
  pro: {
    id: "pro",
    label: "Pro",
    badgeLabel: "Pro (Qwen4 35B-A3B)",
    description:
      "Deep reasoning, complete multi-module refactoring, and root-cause analysis on the installed local model.",
    defaultModel: "qwen4-35b-a3b-ud-iq3_xxs",
  },
};

export const DEFAULT_AGENT_MODE: AgentMode = "auto";
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "xhigh";
export const DEFAULT_PRIMARY_MODEL = "qwen4-35b-a3b-ud-iq3_xxs";
export const DEFAULT_SUBAGENT_MODEL = "qwen4-35b-a3b-ud-iq3_xxs";

export const PRESET_MODEL_PROFILES: ModelProfile[] = [
  {
    id: "swift-qwen4-35b-a3b-gsq-iq3_xxs",
    name: "Swift Qwen4 35B-A3B (GSQ IQ3_XXS)",
    subtitle: "Installed on the local engine",
    role: "orchestrator",
    recommendedVRAM: "~16.0 GB",
    contextWindowTokens: 131072,
    supportsReasoningEffort: true,
    defaultReasoningEffort: "xhigh",
    description:
      "Reasoning-efficient Qwen4 35B-A3B derivative served on the local engine with 131072 native context.",
  },
  {
    id: "qwen4-35b-a3b-ud-iq3_xxs",
    name: "Qwen4 35B-A3B (IQ3_XXS)",
    subtitle: "Installed on the local engine",
    role: "orchestrator",
    recommendedVRAM: "~16.0 GB",
    contextWindowTokens: 131072,
    supportsReasoningEffort: true,
    defaultReasoningEffort: "xhigh",
    description: "Qwen4 35B-A3B MoE served on the local engine with 131072 native context.",
  },
  {
    id: "qwen4-35b-a3b-q4_k_m",
    name: "Qwen4 35B-A3B (Q4_K_M)",
    subtitle: "Installed on the local engine",
    role: "orchestrator",
    recommendedVRAM: "~16.0 GB",
    contextWindowTokens: 131072,
    supportsReasoningEffort: true,
    defaultReasoningEffort: "xhigh",
    description:
      "Qwen4 35B-A3B MoE served by the local llama.cpp engine. Multimodal, with 131072 native context.",
  },
  {
    id: "Swift-1.5-Qwen3.8-27B-IQ3_XS",
    name: "Swift 1.5 (27B Qwen 3.8 IQ3_XS)",
    role: "orchestrator",
    recommendedVRAM: "~12.8 GB",
    supportsReasoningEffort: true,
    defaultReasoningEffort: "low",
    description:
      "Artificial Analysis #1 Open Model with embedded MTP speculative decoding. Deep reasoning, code generation & agentic planning.",
  },
  {
    id: "qwen3.8-flash-next-gyro-gyro-s",
    name: "Flash-Next (Gyro-S)",
    role: "orchestrator",
    recommendedVRAM: "~16.0 GB",
    supportsReasoningEffort: true,
    defaultReasoningEffort: "medium",
    description:
      "Strata-served Flash-Next model with deep reasoning, fast inference, and agentic planning.",
  },
  {
    id: "gemma4:e4b",
    name: "Gemma 4 E4B (Flash Multimodal)",
    role: "sub-agent",
    recommendedVRAM: "~4.0 GB",
    supportsReasoningEffort: true,
    defaultReasoningEffort: "low",
    description: "Ultra-fast natively multimodal model (~80 tok/s). Image/diagram ingestion ready.",
  },
  {
    id: "qwen3.8:27b-q3_k_m",
    name: "Qwen 3.8 (27B Q3_K_M Pro)",
    role: "orchestrator",
    recommendedVRAM: "~13.8 GB",
    supportsReasoningEffort: true,
    defaultReasoningEffort: "low",
    description:
      "Artificial Analysis #1 Open Model. Deep reasoning, code generation & agentic planning.",
  },
  {
    id: "hermes3:8b",
    name: "Hermes 3 (8B Llama 3.1)",
    role: "orchestrator",
    recommendedVRAM: "~6.0 GB",
    supportsReasoningEffort: false,
    description:
      "Nous Research Hermes 3. Purpose-built for unconstrained function calling & multi-turn agentic loops.",
  },
  {
    id: "hermes3:70b-q3_k_m",
    name: "Hermes 3 (70B Q3_K_M Pro)",
    role: "orchestrator",
    recommendedVRAM: "~32+ GB",
    supportsReasoningEffort: false,
    description: "Nous Research Hermes 3 70B. Enterprise unconstrained agentic synthesis.",
  },
];

export function isReasoningEffortSupported(modelId?: string): boolean {
  if (!modelId) return false;
  const lower = modelId.toLowerCase();
  const profile = PRESET_MODEL_PROFILES.find((p) => p.id.toLowerCase() === lower);
  if (profile) return profile.supportsReasoningEffort;
  return (
    lower.includes("qwen") ||
    lower.includes("gemma") ||
    lower.includes("swift") ||
    lower.includes("flash")
  );
}

export function getModelProfile(modelId?: string): ModelProfile | undefined {
  if (!modelId) return undefined;
  const lower = modelId.trim().toLowerCase();
  const exact = PRESET_MODEL_PROFILES.find((p) => p.id.toLowerCase() === lower);
  if (exact) return exact;
  if (lower.startsWith("qwen4-35b-a3b")) {
    return PRESET_MODEL_PROFILES.find((p) => p.id === "qwen4-35b-a3b-ud-iq3_xxs");
  }
  return undefined;
}

export function getModelContextWindowTokens(modelId?: string): number {
  const ctx = getModelProfile(modelId)?.contextWindowTokens;
  if (typeof ctx === "number" && Number.isFinite(ctx) && ctx > 0) {
    return Math.floor(ctx);
  }
  return DEFAULT_MODEL_CONTEXT_TOKENS;
}
