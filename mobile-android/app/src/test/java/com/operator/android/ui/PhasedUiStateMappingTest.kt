package com.operator.android.ui

import com.operator.android.data.ChatEvent
import com.operator.android.data.Session
import com.operator.android.data.parseChatSseEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Unit tests for phased UI state mapping, SSE parsing, thought accumulation,
 * live tool/usage phases, server model pill, and data-backed recents filters.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PhasedUiStateMappingTest {
  private val live =
    ChatUiState(
      messages = listOf(
        ChatBubble(id = "u1", role = "user", content = "do the thing"),
        ChatBubble(id = "a1", role = "assistant", content = "working…", pending = true),
        ChatBubble(id = "a2", role = "assistant", content = "earlier reply")
      ),
      thoughts = listOf(ChatBubble(id = "s1", role = "thinking", content = "pondering")),
      toolPhases = listOf(ToolPhase("bash", "running…", done = false)),
      contextTokens = 48_000L,
      tokenParts = listOf("48 tok/s", "ctx 48k", "cache 71%"),
      model = "Qwen3-35B",
      error = "Temporary error",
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
  fun allMessagesAndLiveFieldsMapped() {
    val mapped = phasedUiStateFrom(live)
    assertEquals(live.messages.map { it.id }, mapped.messages.map { it.id })
    assertEquals(live.thoughts, mapped.thoughts)
    assertEquals(live.toolPhases, mapped.toolPhases)
    assertEquals(48_000L, mapped.contextTokens)
    assertEquals(listOf("48 tok/s", "ctx 48k", "cache 71%"), mapped.tokenParts)
    assertEquals("Qwen3-35B", mapped.model)
    assertEquals("Temporary error", mapped.error)
  }

  @Test
  fun defaultModelIsNeverLiteralOperator() {
    assertNotEquals("operator", ChatUiState().model)
    assertNotEquals("operator", PhasedUiState().model)
    assertEquals("", ChatUiState().model)
    assertEquals("", PhasedUiState().model)
  }

  @Test
  fun thoughtsAccumulatePerTurn() {
    var state = ChatUiState(
      messages = listOf(ChatBubble(id = "u0", role = "user", content = "hi"))
    )
    state = reduceChatEvent(state, ChatEvent.Thinking("step 1 "))
    state = reduceChatEvent(state, ChatEvent.Thinking("step 2"))
    assertEquals(1, state.thoughts.size)
    assertEquals("step 1 step 2", state.thoughts.first().content)
  }

  @Test
  fun parsesToolStartEndAndUsageSseIntoPhasedState() {
    val startEvent = parseChatSseEvent("""{"type":"tool_start","payload":{"tool":"read_file","detail":"ChatScreen.kt"}}""")
    val endEvent = parseChatSseEvent("""{"type":"tool_end","payload":{"tool":"read_file","detail":"380 lines"}}""")
    val usageEvent = parseChatSseEvent("""{"type":"usage","payload":{"contextTokens":48000,"tokensPerSec":48.2,"cacheHitPercent":71}}""")
    val doneEvent = parseChatSseEvent("""{"type":"done","content":"All set","model":"Qwen3-35B"}""")

    var state = ChatUiState(
      busy = true,
      messages = listOf(
        ChatBubble(id = "u0", role = "user", content = "check"),
        ChatBubble(id = "a0", role = "assistant", content = "", pending = true)
      )
    )
    state = reduceChatEvent(state, startEvent!!)
    assertEquals(listOf(ToolPhase("read_file", "ChatScreen.kt", done = false)), state.toolPhases)

    state = reduceChatEvent(state, endEvent!!)
    assertEquals(listOf(ToolPhase("read_file", "380 lines", done = true)), state.toolPhases)

    state = reduceChatEvent(state, usageEvent!!)
    assertEquals(48_000L, state.contextTokens)
    assertEquals(listOf("48 tok/s", "ctx 48k", "cache 71%"), state.tokenParts)

    state = reduceChatEvent(state, doneEvent!!)
    assertFalse(state.busy)
    assertEquals("Qwen3-35B", state.model)
    assertEquals("All set", state.messages.last().content)
  }

  @Test
  fun pinnedAndTempChipsHiddenUntilBackedByData() {
    val plain = listOf(Session(id = "t1", title = "Normal", status = "idle", pinned = false))
    assertEquals(listOf(RecentsFilter.All, RecentsFilter.Running), visibleRecentsFilters(plain))

    val withPinnedAndTemp = listOf(
      Session(id = "t1", title = "Pinned", status = "idle", pinned = true),
      Session(id = "temp-2", title = "Ephemeral", status = "running", pinned = false)
    )
    assertEquals(
      listOf(RecentsFilter.All, RecentsFilter.Running, RecentsFilter.Pinned, RecentsFilter.Temp),
      visibleRecentsFilters(withPinnedAndTemp)
    )
  }

  @Test
  fun drawerNavSplitsMorningAndWorkspace() {
    assertTrue("Morning" in DrawerNavItems)
    assertTrue("Workspace" in DrawerNavItems)
    assertFalse("Morning Workspace" in DrawerNavItems)
  }
}
