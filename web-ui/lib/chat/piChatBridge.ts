/**
 * PR-F — Full Pi cutover bridge for chat, browser, and board turns.
 *
 * Every surface (chat turns, host tasks, browser actions, board execution)
 * drives turns through `runPiTurn` -> `PiWorkerSupervisor` -> `createAgentSession`
 * with `piTools`, normalized shell events, amber approval pause/resume, and
 * temporary in-memory sessions. No legacy loop, no feature flag.
 */

import {
  runPiTurn,
  isPiRoute,
  type PiHostTurnOptions,
  type PiHostTurnResult,
  type PiTurnKind,
} from "../agent/piTurnRunner";
import { resolvePiSessionRef } from "../../../host-bridge/harness/piTools";

export interface PiSurfaceTurnInput extends Omit<
  PiHostTurnOptions,
  "inMemory" | "harnessSessionRef"
> {
  /** Defaults to true (temporary in-memory session). */
  inMemory?: boolean;
  /** Optional explicit session ref; defaults to temp in-memory ref. */
  harnessSessionRef?: string;
}

function withTempSession(
  kind: PiTurnKind,
  input: PiSurfaceTurnInput
): PiHostTurnOptions & { kind: PiTurnKind } {
  const inMemory = input.inMemory !== false;
  return {
    ...input,
    kind,
    inMemory,
    harnessSessionRef:
      input.harnessSessionRef ?? resolvePiSessionRef(`${kind}_${input.threadId}`, inMemory),
  };
}

/** Drives a chat turn through the Pi worker. */
export function runPiChatTurn(input: PiSurfaceTurnInput): Promise<PiHostTurnResult> {
  return runPiTurn(withTempSession("chat", input));
}

/** Drives a browser action turn through the Pi worker. */
export function runPiBrowserTurn(input: PiSurfaceTurnInput): Promise<PiHostTurnResult> {
  return runPiTurn(withTempSession("browser", input));
}

/** Drives a board execution turn through the Pi worker. */
export function runPiBoardTurn(input: PiSurfaceTurnInput): Promise<PiHostTurnResult> {
  return runPiTurn(withTempSession("board", input));
}

export { isPiRoute };
