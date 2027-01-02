export interface HistoryMessageLike {
  id?: string;
  role: string;
  content?: string | null;
  status?: string;
}

export interface BuildConversationMessagesInput {
  systemPrompt: string;
  incomingMessages: HistoryMessageLike[];
  storedMessages?: HistoryMessageLike[] | null;
  compactionSummary?: string | null;
  currentUserMessageId?: string | null;
  currentAssistantMessageId?: string | null;
  docContexts?: string[] | null;
}

export interface ConversationMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface NormalizedTurnMessage {
  id?: string;
  role: "user" | "assistant";
  content: string;
}

function normalizeTurns(
  messages: HistoryMessageLike[] | null | undefined,
  excludedAssistantId?: string | null
): NormalizedTurnMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const normalized: NormalizedTurnMessage[] = [];
  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    if (excludedAssistantId && msg.id && msg.id === excludedAssistantId) continue;
    if (typeof msg.content !== "string" || msg.content.trim().length === 0) continue;
    normalized.push({
      id: msg.id,
      role: msg.role,
      content: msg.content,
    });
  }
  return normalized;
}

/**
 * Builds the full LLM conversation message list for a chat turn by hydrating
 * prior persisted turns from `ThreadStore` when available, injecting any
 * compaction summary, deduplicating the current user turn, falling back to
 * `incomingMessages` when the client supplies more turns (e.g. temporary chat),
 * and appending any parsed document contexts to the final user message.
 */
export function buildConversationMessagesFromThread(
  input: BuildConversationMessagesInput
): ConversationMessage[] {
  const {
    systemPrompt,
    incomingMessages,
    storedMessages,
    compactionSummary,
    currentUserMessageId,
    currentAssistantMessageId,
    docContexts,
  } = input;

  const normalizedIncoming = normalizeTurns(incomingMessages, currentAssistantMessageId);
  const normalizedStored = normalizeTurns(storedMessages, currentAssistantMessageId);

  let selectedTurns: NormalizedTurnMessage[];
  if (normalizedStored.length > 0 && normalizedStored.length >= normalizedIncoming.length) {
    selectedTurns = [...normalizedStored];

    // Ensure the current incoming user turn is included exactly once.
    const incomingLastUser = [...normalizedIncoming].reverse().find((m) => m.role === "user");
    if (incomingLastUser) {
      const hasCurrentById = Boolean(
        currentUserMessageId && selectedTurns.some((m) => m.id === currentUserMessageId)
      );
      const lastStored = selectedTurns[selectedTurns.length - 1];
      const matchesTrailingUser =
        lastStored?.role === "user" &&
        lastStored.content.trim() === incomingLastUser.content.trim();

      if (!hasCurrentById && !matchesTrailingUser) {
        selectedTurns.push({
          id: currentUserMessageId ?? incomingLastUser.id,
          role: "user",
          content: incomingLastUser.content,
        });
      }
    }
  } else {
    selectedTurns = [...normalizedIncoming];
  }

  const result: ConversationMessage[] = [{ role: "system", content: systemPrompt }];

  const trimmedSummary = typeof compactionSummary === "string" ? compactionSummary.trim() : "";
  if (trimmedSummary.length > 0) {
    result.push({
      role: "system",
      content: `[Prior Conversation Summary]\n${trimmedSummary}`,
    });
  }

  for (const turn of selectedTurns) {
    result.push({ role: turn.role, content: turn.content });
  }

  if (Array.isArray(docContexts) && docContexts.length > 0) {
    const nonEmptyDocs = docContexts.filter((d) => typeof d === "string" && d.length > 0);
    if (nonEmptyDocs.length > 0) {
      const lastIdx = result.length - 1;
      if (lastIdx >= 0 && result[lastIdx].role === "user") {
        result[lastIdx] = {
          role: "user",
          content: result[lastIdx].content + nonEmptyDocs.join(""),
        };
      }
    }
  }

  return result;
}
