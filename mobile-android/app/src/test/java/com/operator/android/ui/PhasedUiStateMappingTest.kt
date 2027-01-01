package com.operator.android.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * PR #400 blockers: the live mapping must keep every assistant message (streaming
 * included), treat thoughts as transient, and treat running as busy-only.
 */
class PhasedUiStateMappingTest {
  private val live =
    ChatUiState(
      messages = listOf(
        ChatBubble(id = "u1", role = "user", content = "do the thing"),
        ChatBubble(id = "a1", role = "assistant", content = "working…", pending = true),
        ChatBubble(id = "a2", role = "assistant", content = "earlier reply")
      ),
      thoughts = listOf(ChatBubble(id = "s1", role = "thinking", content = "pondering")),
      busy = true
    )

  @Test
  fun runningIsBusyOnly() {
    val mapped = phasedUiStateFrom(live)
    assertTrue(mapped.running)
    assertTrue(mapped.busy)
    val idle = phasedUiStateFrom(live.copy(busy = false))
    assertFalse("thoughts must not keep running true", idle.running)
  }

  @Test
  fun allMessagesMappedInOrder() {
    val mapped = phasedUiStateFrom(live)
    assertEquals(live.messages.map { it.id }, mapped.messages.map { it.id })
    assertEquals(live.thoughts, mapped.thoughts)
  }

  @Test
  fun startNewChatClearsThoughts() {
    val cleared =
      live.copy(messages = emptyList(), thoughts = emptyList(), busy = false, error = null)
    val mapped = phasedUiStateFrom(cleared)
    assertTrue(mapped.messages.isEmpty())
    assertTrue(mapped.thoughts.isEmpty())
    assertFalse(mapped.running)
  }
}