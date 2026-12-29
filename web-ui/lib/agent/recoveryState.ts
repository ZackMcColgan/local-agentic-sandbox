import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "../fsAtomic";
import type { TaskScope } from "../subagents/types";
import { stripOldImagePayloads } from "./context";
import type { AgentMessage } from "./modelClient";

export const MAX_RECOVERY_RECENT_ACTIONS = 20;
export const MAX_RECOVERY_MESSAGES_BYTES = 256 * 1024;
export const MAX_COLD_CAPSULE_PROGRESS_CHARS = 4_000;

export interface AgentRecoveryAction {
  turn: number;
  tool: string;
  targetPath?: string;
  commandPreview?: string;
  ok: boolean;
  timedOut?: boolean;
  summary: string;
  at: string;
}

export interface AgentRecoveryUsage {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  roundPromptTokens: number[];
}

export interface AgentRecoveryState {
  schemaVersion: 1;
  taskId: string;
  threadId?: string;
  goal: string;
  scope?: TaskScope;
  hostAccess?: boolean;
  isScheduled?: boolean;
  isSubagent?: boolean;
  evidenceRequired?: boolean;
  visualVerificationRequired?: boolean;
  visualCriteria?: string[];
  model?: string;
  worktreeRoot: string;
  hostWorkspaceRoot?: string;
  baseSha?: string;
  hostBaseSha?: string;
  progressFile: string;
  turn: number;
  resumeGeneration: number;
  consecutiveResumesWithoutProgress: number;
  startedAt: string;
  lastActivityAt: string;
  lastProgressAt?: string;
  lastProgressTurn: number;
  lastSnapshotHash: string;
  staleTurns: number;
  nudgeSentForCurrentIdleWindow: boolean;
  readOnlyStreak?: number;
  explorationNudgeSentForWindow?: boolean;
  explorationDirectiveSentForWindow?: boolean;
  hostMutatedPaths: string[];
  hostMutationDigests: Record<string, string>;
  hostEvidence: string[];
  inspectedImagePaths?: string[];
  hostActionSeq?: number;
  lastHostEditSeq?: number;
  lastImageInspectSeq?: number;
  lastHostEditPath?: string;
  lastInspectedImagePath?: string;
  recentActions: AgentRecoveryAction[];
  lastError?: string;
  compactionRearmFloorChars: number;
  compactions: number;
  usage: AgentRecoveryUsage;
  /** Bounded compacted message window (<= 256 KB serialized) for warm resume. */
  messages?: AgentMessage[];
}

export function getAgentStatePath(checkpointDir: string, taskId: string): string {
  const safeId = taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(checkpointDir, `${safeId}-agent-state.json`);
}

function capMessagesForState(
  messages: readonly AgentMessage[] | undefined
): AgentMessage[] | undefined {
  if (!Array.isArray(messages) || messages.length < 2) return undefined;
  try {
    // Always strip base64 image_url payloads before persisting to disk so a
    // single screenshot never blows MAX_RECOVERY_MESSAGES_BYTES (256 KB).
    const stripped = stripOldImagePayloads(messages, 0).messages;
    const serialized = JSON.stringify(stripped);
    if (Buffer.byteLength(serialized, "utf8") <= MAX_RECOVERY_MESSAGES_BYTES) {
      return stripped.map((m) => ({ ...m }));
    }
    // Keep system + user + trailing slice that fits within MAX_RECOVERY_MESSAGES_BYTES.
    const head: AgentMessage[] = [stripped[0], stripped[1]];
    const tail: AgentMessage[] = [];
    for (let i = stripped.length - 1; i >= 2; i--) {
      const candidate = [...head, stripped[i], ...tail];
      if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > MAX_RECOVERY_MESSAGES_BYTES) {
        break;
      }
      tail.unshift(stripped[i]);
    }
    if (tail.length === 0) return undefined;
    // Ensure we don't slice right after an assistant tool_calls or leave orphan leading tool message.
    while (tail.length > 0 && tail[0].role === "tool") {
      tail.shift();
    }
    return tail.length > 0 ? [...head, ...tail] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Atomically persists crash recovery state to `<checkpointDir>/<taskId>-agent-state.json`.
 * Bounds `recentActions` to 20 entries and `messages` to <= 256 KB serialized.
 */
export function saveAgentRecoveryState(checkpointDir: string, state: AgentRecoveryState): string {
  fs.mkdirSync(checkpointDir, { recursive: true, mode: 0o770 });
  const filePath = getAgentStatePath(checkpointDir, state.taskId);
  const bounded: AgentRecoveryState = {
    ...state,
    schemaVersion: 1,
    recentActions: state.recentActions.slice(-MAX_RECOVERY_RECENT_ACTIONS),
    messages: capMessagesForState(state.messages),
  };
  atomicWriteFileSync(filePath, JSON.stringify(bounded, null, 2), 0o660);
  return filePath;
}

/**
 * Loads `<checkpointDir>/<taskId>-agent-state.json`.
 * Quarantines corrupt/unparseable files to `.corrupt-<ts>` and returns null safely.
 */
export function loadAgentRecoveryState(
  checkpointDir: string,
  taskId: string
): AgentRecoveryState | null {
  const filePath = getAgentStatePath(checkpointDir, taskId);
  if (!fs.existsSync(filePath)) return null;
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Recovery state root is not an object");
    }
    const obj = parsed as Partial<AgentRecoveryState>;
    if (obj.schemaVersion !== 1 || typeof obj.taskId !== "string" || !obj.taskId) {
      throw new Error("Recovery state schemaVersion/taskId invalid");
    }
    return {
      ...(obj as AgentRecoveryState),
      hostMutatedPaths: Array.isArray(obj.hostMutatedPaths) ? obj.hostMutatedPaths : [],
      hostMutationDigests:
        obj.hostMutationDigests && typeof obj.hostMutationDigests === "object"
          ? obj.hostMutationDigests
          : {},
      hostEvidence: Array.isArray(obj.hostEvidence) ? obj.hostEvidence : [],
      inspectedImagePaths: Array.isArray(obj.inspectedImagePaths) ? obj.inspectedImagePaths : [],
      recentActions: Array.isArray(obj.recentActions)
        ? obj.recentActions.slice(-MAX_RECOVERY_RECENT_ACTIONS)
        : [],
      usage: {
        promptTokens: obj.usage?.promptTokens ?? 0,
        cachedTokens: obj.usage?.cachedTokens ?? 0,
        completionTokens: obj.usage?.completionTokens ?? 0,
        reasoningTokens: obj.usage?.reasoningTokens ?? 0,
        totalTokens: obj.usage?.totalTokens ?? 0,
        roundPromptTokens: Array.isArray(obj.usage?.roundPromptTokens)
          ? obj.usage.roundPromptTokens
          : [],
      },
    };
  } catch {
    try {
      const quarantinePath = `${filePath}.corrupt-${Date.now()}`;
      fs.renameSync(filePath, quarantinePath);
    } catch {
      // ignore quarantine failure
    }
    return null;
  }
}

/**
 * Validates and repairs a warm-resume message window.
 * Returns null if the prefix (`[system, user]`) is missing/invalid.
 * Pairs any trailing unpaired `assistant.tool_calls` from a mid-tool crash with
 * a synthetic interrupted-tool response so the next LLM call stays schema-valid.
 */
export function repairCrashedMessageTail(
  messages: readonly AgentMessage[] | undefined
): AgentMessage[] | null {
  if (!Array.isArray(messages) || messages.length < 2) return null;
  if (messages[0]?.role !== "system" || messages[1]?.role !== "user") return null;

  const repaired: AgentMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    repaired.push(msg);
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedIds = new Map<string, string>();
      for (const tc of msg.tool_calls) {
        if (tc.id) expectedIds.set(tc.id, tc.function?.name || "tool");
      }
      // Consume immediately following tool messages that belong to this assistant turn.
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === "tool") {
        const toolMsg = messages[j] as Extract<AgentMessage, { role: "tool" }>;
        if (expectedIds.has(toolMsg.tool_call_id)) {
          repaired.push(toolMsg);
          expectedIds.delete(toolMsg.tool_call_id);
        }
        j++;
      }
      // Synthesize interrupted-tool error for any unpaired tool call (mid-tool crash).
      for (const [missingId, toolName] of expectedIds.entries()) {
        repaired.push({
          role: "tool",
          tool_call_id: missingId,
          name: toolName,
          content:
            "ERROR: Interrupted by crash/restart before tool returned; verify current file/process state before retrying.",
        });
      }
      i = j - 1;
    }
  }
  return repaired;
}

/**
 * Builds a deterministic cold recovery capsule when warm `messages` are absent,
 * corrupt, or oversized.
 */
export function buildColdRecoveryCapsule(
  state: AgentRecoveryState,
  progressFileExcerpt?: string
): string {
  const lines = [
    `[CRASH RECOVERY CAPSULE — RESUME #${state.resumeGeneration}]`,
    `Previous run ended at turn ${state.turn}. Continue from current workspace state without redoing finished work.`,
    `Progress file: ${state.progressFile}`,
  ];
  if (state.lastError) {
    lines.push(`Last error: ${state.lastError}`);
  }
  if (state.hostMutatedPaths.length > 0) {
    lines.push(`Mutated host paths: ${state.hostMutatedPaths.slice(-20).join(", ")}`);
  }
  if (state.recentActions.length > 0) {
    lines.push("Recent actions:");
    for (const action of state.recentActions.slice(-10)) {
      const target = action.targetPath || action.commandPreview || "";
      lines.push(
        `- t${action.turn} ${action.tool}${target ? ` (${target.slice(0, 80)})` : ""} [${action.ok ? "ok" : action.timedOut ? "timeout" : "err"}]: ${action.summary.slice(0, 120)}`
      );
    }
  }
  if (progressFileExcerpt && progressFileExcerpt.trim().length > 0) {
    const capped = progressFileExcerpt.trim().slice(0, MAX_COLD_CAPSULE_PROGRESS_CHARS);
    lines.push("", `Current ${state.progressFile} excerpt:`, capped);
  } else {
    lines.push(`Inspect ${state.progressFile} and git status before continuing.`);
  }
  return lines.join("\n");
}
