/**
 * Normalized Harness Event -> Shell UI Stream Event Bridge
 *
 * Maps normalized Pi harness events onto the existing web-ui shell stream
 * event contract so the UI renders deltas, tools, approvals, usage, and
 * settlement uniformly.
 */

import type { NormalizedHarnessEvent } from "./events";

export interface ShellStreamEvent {
  type:
    | "run_started"
    | "thinking"
    | "token"
    | "tool_start"
    | "tool_end"
    | "tool_error"
    | "approval"
    | "usage"
    | "done"
    | "error";
  runId: string;
  threadId: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

export function toShellStreamEvent(event: NormalizedHarnessEvent): ShellStreamEvent {
  const base = {
    runId: event.runId,
    threadId: event.threadId,
    timestamp: event.timestamp,
  };

  switch (event.type) {
    case "run.started":
      return {
        ...base,
        type: "run_started",
        payload: {
          engine: event.engine,
          ...(event.worktreePath !== undefined ? { worktreePath: event.worktreePath } : {}),
        },
      };
    case "thinking":
      return {
        ...base,
        type: "thinking",
        payload: { text: event.text },
      };
    case "delta":
      return {
        ...base,
        type: "token",
        payload: { text: event.text },
      };
    case "tool": {
      const mappedType =
        event.phase === "start"
          ? "tool_start"
          : event.phase === "error"
            ? "tool_error"
            : "tool_end";
      return {
        ...base,
        type: mappedType,
        payload: {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          ...(event.args !== undefined ? { args: event.args } : {}),
          ...(event.result !== undefined ? { result: event.result } : {}),
          ...(event.isError !== undefined ? { isError: event.isError } : {}),
        },
      };
    }
    case "approval":
      return {
        ...base,
        type: "approval",
        payload: {
          approvalId: event.approvalId,
          status: event.status,
          severity: event.status === "requested" ? "amber" : undefined,
          ...(event.summary !== undefined ? { summary: event.summary } : {}),
        },
      };
    case "usage":
      return {
        ...base,
        type: "usage",
        payload: {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          ...(event.cacheReadTokens !== undefined
            ? { cacheReadTokens: event.cacheReadTokens }
            : {}),
          ...(event.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: event.cacheWriteTokens }
            : {}),
          ...(event.compactions !== undefined ? { compactions: event.compactions } : {}),
        },
      };
    case "run.settled":
      if (event.status === "completed") {
        return {
          ...base,
          type: "done",
          payload: { status: event.status },
        };
      }
      return {
        ...base,
        type: "error",
        payload: {
          status: event.status,
          ...(event.error !== undefined ? { error: event.error } : {}),
          ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
        },
      };
  }
}
