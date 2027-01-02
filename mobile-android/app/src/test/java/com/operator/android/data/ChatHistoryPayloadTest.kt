package com.operator.android.data

import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ChatHistoryPayloadTest {

  @Test
  fun includesPriorHistoryInOrderFollowedByCurrentUserMessage() {
    val history = listOf(
      "user" to "My favorite color is cobalt blue.",
      "assistant" to "Got it — cobalt blue!",
      "user" to "Remember that for later.",
      "assistant" to "Will do."
    )

    val payload = buildChatRequestPayload(
      threadId = "thread-test-1",
      userMessage = "What is my favorite color?",
      model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
      reasoningEffort = "high",
      history = history
    )

    assertEquals("thread-test-1", payload.getString("threadId"))
    assertEquals("swift-qwen4-35b-a3b-gsq-iq3_xxs", payload.getString("model"))
    assertEquals("high", payload.getString("reasoning_effort"))

    val messages = payload.getJSONArray("messages")
    assertEquals(5, messages.length())

    assertEquals("user", messages.getJSONObject(0).getString("role"))
    assertEquals("My favorite color is cobalt blue.", messages.getJSONObject(0).getString("content"))

    assertEquals("assistant", messages.getJSONObject(1).getString("role"))
    assertEquals("Got it — cobalt blue!", messages.getJSONObject(1).getString("content"))

    assertEquals("user", messages.getJSONObject(2).getString("role"))
    assertEquals("Remember that for later.", messages.getJSONObject(2).getString("content"))

    assertEquals("assistant", messages.getJSONObject(3).getString("role"))
    assertEquals("Will do.", messages.getJSONObject(3).getString("content"))

    assertEquals("user", messages.getJSONObject(4).getString("role"))
    assertEquals("What is my favorite color?", messages.getJSONObject(4).getString("content"))
  }

  @Test
  fun skipsBlankOrNonConversationHistoryEntries() {
    val history = listOf(
      "system" to "should be ignored",
      "user" to "   ",
      "user" to "First turn",
      "assistant" to "First reply",
      "assistant" to ""
    )

    val payload = buildChatRequestPayload(
      threadId = "temp-test-2",
      userMessage = "Second turn",
      history = history
    )

    val messages = payload.getJSONArray("messages")
    assertEquals(3, messages.length())
    assertEquals("user", messages.getJSONObject(0).getString("role"))
    assertEquals("First turn", messages.getJSONObject(0).getString("content"))
    assertEquals("assistant", messages.getJSONObject(1).getString("role"))
    assertEquals("First reply", messages.getJSONObject(1).getString("content"))
    assertEquals("user", messages.getJSONObject(2).getString("role"))
    assertEquals("Second turn", messages.getJSONObject(2).getString("content"))
  }
}
