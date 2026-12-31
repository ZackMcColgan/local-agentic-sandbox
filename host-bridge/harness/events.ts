import type { HarnessEngine } from "./engineConfig";

export const HARNESS_EVENT_TYPES = [
  "run.started",
  "thinking",
  "delta",
  "tool",
  "approval",
  "usage",
  "run.settled",
] as const;

export type HarnessEventType = (typeof HARNESS_EVENT_TYPES)[number];

const HARNESS_EVENT_TYPE_SET: ReadonlySet<string> = new Set(HARNESS_EVENT_TYPES);

export interface BaseHarnessEvent {
  type: HarnessEventType;
  runId: string;
  threadId: string;
  timestamp: string;
}

export interface RunStartedEvent extends BaseHarnessEvent {
  type: "run.started";
  engine: HarnessEngine;
  worktreePath?: string;
}

export interface ThinkingEvent extends BaseHarnessEvent {
  type: "thinking";
  text: string;
}

export interface DeltaEvent extends BaseHarnessEvent {
  type: "delta";
  text: string;
}

export interface ToolEvent extends BaseHarnessEvent {
  type: "tool";
  phase: "start" | "end" | "error";
  toolCallId: string;
  toolName: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
}

export interface ApprovalEvent extends BaseHarnessEvent {
  type: "approval";
  approvalId: string;
  status: "requested" | "approved" | "denied";
  summary?: string;
}

export interface UsageEvent extends BaseHarnessEvent {
  type: "usage";
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  compactions?: number;
}

export interface RunSettledEvent extends BaseHarnessEvent {
  type: "run.settled";
  status: "completed" | "failed" | "aborted" | "crashed";
  error?: string;
  exitCode?: number | null;
}

export type NormalizedHarnessEvent =
  | RunStartedEvent
  | ThinkingEvent
  | DeltaEvent
  | ToolEvent
  | ApprovalEvent
  | UsageEvent
  | RunSettledEvent;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export function createHarnessEvent<T extends NormalizedHarnessEvent>(
  event: DistributiveOmit<T, "timestamp"> & { timestamp?: string }
): T {
  return {
    ...event,
    timestamp: event.timestamp ?? new Date().toISOString(),
  } as unknown as T;
}

export function isNormalizedHarnessEvent(value: unknown): value is NormalizedHarnessEvent {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.type !== "string" ||
    !HARNESS_EVENT_TYPE_SET.has(obj.type) ||
    typeof obj.runId !== "string" ||
    obj.runId.length === 0 ||
    typeof obj.threadId !== "string" ||
    obj.threadId.length === 0 ||
    typeof obj.timestamp !== "string" ||
    obj.timestamp.length === 0
  ) {
    return false;
  }
  switch (obj.type) {
    case "run.started":
      return obj.engine === "pi";
    case "thinking":
      return typeof obj.text === "string";
    case "delta":
      return typeof obj.text === "string";
    case "tool":
      return (
        (obj.phase === "start" || obj.phase === "end" || obj.phase === "error") &&
        typeof obj.toolCallId === "string" &&
        typeof obj.toolName === "string"
      );
    case "approval":
      return (
        typeof obj.approvalId === "string" &&
        (obj.status === "requested" || obj.status === "approved" || obj.status === "denied")
      );
    case "usage":
      return (
        typeof obj.inputTokens === "number" &&
        Number.isFinite(obj.inputTokens) &&
        typeof obj.outputTokens === "number" &&
        Number.isFinite(obj.outputTokens)
      );
    case "run.settled":
      return (
        obj.status === "completed" ||
        obj.status === "failed" ||
        obj.status === "aborted" ||
        obj.status === "crashed"
      );
    default:
      return false;
  }
}
