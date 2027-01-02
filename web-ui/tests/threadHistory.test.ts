import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildConversationMessagesFromThread } from "../lib/chat/threadHistory";

describe("buildConversationMessagesFromThread", () => {
  const SYSTEM_PROMPT = "You are Operator.";

  it("hydrates Turn 1 user+assistant and Turn 2 user for single-message Android payload without duplicates or empty streaming placeholder", () => {
    const result = buildConversationMessagesFromThread({
      systemPrompt: SYSTEM_PROMPT,
      incomingMessages: [{ role: "user", content: "What is my favorite color?" }],
      storedMessages: [
        { id: "msg-1-u", role: "user", content: "My favorite color is cobalt blue." },
        { id: "msg-1-a", role: "assistant", content: "Got it — cobalt blue!" },
        { id: "msg-2-u", role: "user", content: "What is my favorite color?" },
        { id: "msg-2-a", role: "assistant", content: "", status: "streaming" },
      ],
      currentUserMessageId: "msg-2-u",
      currentAssistantMessageId: "msg-2-a",
    });

    assert.deepEqual(result, [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "My favorite color is cobalt blue." },
      { role: "assistant", content: "Got it — cobalt blue!" },
      { role: "user", content: "What is my favorite color?" },
    ]);
  });

  it("appends current Turn 2 user message when storedMessages only contains prior turns", () => {
    const result = buildConversationMessagesFromThread({
      systemPrompt: SYSTEM_PROMPT,
      incomingMessages: [{ role: "user", content: "And what is my name?" }],
      storedMessages: [
        { id: "msg-1-u", role: "user", content: "Hi, I'm Zack." },
        { id: "msg-1-a", role: "assistant", content: "Hello Zack!" },
      ],
      currentUserMessageId: "msg-2-u",
      currentAssistantMessageId: "msg-2-a",
    });

    assert.deepEqual(result, [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "Hi, I'm Zack." },
      { role: "assistant", content: "Hello Zack!" },
      { role: "user", content: "And what is my name?" },
    ]);
  });

  it("preserves full multi-turn order on Turn 3+", () => {
    const result = buildConversationMessagesFromThread({
      systemPrompt: SYSTEM_PROMPT,
      incomingMessages: [{ role: "user", content: "Turn 3 question" }],
      storedMessages: [
        { id: "u1", role: "user", content: "Turn 1 question" },
        { id: "a1", role: "assistant", content: "Turn 1 answer" },
        { id: "u2", role: "user", content: "Turn 2 question" },
        { id: "a2", role: "assistant", content: "Turn 2 answer" },
        { id: "u3", role: "user", content: "Turn 3 question" },
        { id: "a3", role: "assistant", content: "", status: "streaming" },
      ],
      currentUserMessageId: "u3",
      currentAssistantMessageId: "a3",
    });

    assert.deepEqual(result, [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "Turn 1 question" },
      { role: "assistant", content: "Turn 1 answer" },
      { role: "user", content: "Turn 2 question" },
      { role: "assistant", content: "Turn 2 answer" },
      { role: "user", content: "Turn 3 question" },
    ]);
  });

  it("injects compaction summary as a system preamble before remaining turns", () => {
    const result = buildConversationMessagesFromThread({
      systemPrompt: SYSTEM_PROMPT,
      incomingMessages: [{ role: "user", content: "Continue refactoring." }],
      storedMessages: [
        { id: "u4", role: "user", content: "We moved auth to lib/auth.ts." },
        { id: "a4", role: "assistant", content: "Confirmed, tests pass." },
        { id: "u5", role: "user", content: "Continue refactoring." },
      ],
      compactionSummary: "Earlier turns migrated routing from Express to Next.js App Router.",
      currentUserMessageId: "u5",
      currentAssistantMessageId: "a5",
    });

    assert.deepEqual(result, [
      { role: "system", content: SYSTEM_PROMPT },
      {
        role: "system",
        content:
          "[Prior Conversation Summary]\nEarlier turns migrated routing from Express to Next.js App Router.",
      },
      { role: "user", content: "We moved auth to lib/auth.ts." },
      { role: "assistant", content: "Confirmed, tests pass." },
      { role: "user", content: "Continue refactoring." },
    ]);
  });

  it("uses full incomingMessages for temporary chat when no stored thread exists", () => {
    const result = buildConversationMessagesFromThread({
      systemPrompt: SYSTEM_PROMPT,
      incomingMessages: [
        { role: "user", content: "Temp turn 1" },
        { role: "assistant", content: "Temp reply 1" },
        { role: "user", content: "Temp turn 2" },
      ],
      storedMessages: [],
      currentUserMessageId: "temp-u2",
      currentAssistantMessageId: "temp-a2",
    });

    assert.deepEqual(result, [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "Temp turn 1" },
      { role: "assistant", content: "Temp reply 1" },
      { role: "user", content: "Temp turn 2" },
    ]);
  });

  it("appends docContexts to the final user message", () => {
    const result = buildConversationMessagesFromThread({
      systemPrompt: SYSTEM_PROMPT,
      incomingMessages: [{ role: "user", content: "Summarize this file." }],
      storedMessages: [
        { id: "u1", role: "user", content: "Hello" },
        { id: "a1", role: "assistant", content: "Hi!" },
        { id: "u2", role: "user", content: "Summarize this file." },
      ],
      currentUserMessageId: "u2",
      currentAssistantMessageId: "a2",
      docContexts: [
        "\n\n--- ATTACHED DOCUMENT: notes.txt (text/plain) ---\nHello world\n--- END OF ATTACHED DOCUMENT ---",
      ],
    });

    assert.equal(result.length, 4);
    assert.equal(result[3].role, "user");
    assert.equal(
      result[3].content,
      "Summarize this file.\n\n--- ATTACHED DOCUMENT: notes.txt (text/plain) ---\nHello world\n--- END OF ATTACHED DOCUMENT ---"
    );
  });
});
