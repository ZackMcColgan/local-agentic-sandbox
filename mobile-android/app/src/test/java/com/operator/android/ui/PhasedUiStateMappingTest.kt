package com.operator.android.ui

import com.operator.android.data.ChatEvent
import com.operator.android.data.Session
import com.operator.android.data.StoredMessage
import com.operator.android.data.parseChatSseEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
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
    assertEquals(listOf(ToolPhase("read_file", "ChatScreen.kt", done = false)), state.messages.last().toolPhases)

    state = reduceChatEvent(state, endEvent!!)
    assertEquals(listOf(ToolPhase("read_file", "380 lines", done = true)), state.messages.last().toolPhases)

    state = reduceChatEvent(state, usageEvent!!)
    assertEquals(48_000L, state.contextTokens)
    assertEquals(listOf("48 tok/s", "ctx 48k", "cache 71%"), state.tokenParts)

    state = reduceChatEvent(state, doneEvent!!)
    assertFalse(state.busy)
    assertEquals("Qwen3-35B", state.model)
    assertEquals("All set", state.messages.last().content)
  }

  @Test
  fun stripsRawToolCallXmlAndExtractsToolPhaseRow() {
    val xml = """
      <tool_call>
      <function=fetch_webpage_markdown>
      <parameter=url>
      https://www.amazon.com
      </parameter>
      </function>
      </tool_call>
    """.trimIndent()
    val parsed = parseAndStripToolCallXml(xml, markDone = true)
    assertEquals("", parsed.cleanText)
    assertEquals(listOf(ToolPhase("fetch_webpage_markdown", "https://www.amazon.com", done = true)), parsed.toolPhases)

    val stored = storedMessageToBubble(StoredMessage("m1", "assistant", xml, thought = "Need to browse Amazon"))
    assertEquals("", stored.content)
    assertEquals("Need to browse Amazon", stored.thought)
    assertEquals(1, stored.toolPhases.size)
    assertEquals("fetch_webpage_markdown", stored.toolPhases.first().tool)
  }

  @Test
  fun stripsInvokeAndFunctionCallsXmlVariantsAndExtractsToolPhase() {
    val invokeXml = """
      Let me check that.
      <function_calls>
      <invoke name="fetch_webpage_markdown">
      <parameter name="url">https://example.com/docs</parameter>
      </invoke>
      </function_calls>
      Done.
    """.trimIndent()
    val parsed = parseAndStripToolCallXml(invokeXml, markDone = true)
    assertEquals("Let me check that.\n\nDone.", parsed.cleanText)
    assertEquals(
      listOf(ToolPhase("fetch_webpage_markdown", "https://example.com/docs", done = true)),
      parsed.toolPhases
    )

    val bareInvoke = """Checking now <invoke name="search_web"><parameter name="query">latest news</parameter></invoke>"""
    val bareParsed = parseAndStripToolCallXml(bareInvoke, markDone = true)
    assertEquals("Checking now", bareParsed.cleanText)
    assertEquals(listOf(ToolPhase("search_web", "latest news", done = true)), bareParsed.toolPhases)

    val streamingPartial = """Searching <invoke name="search_web"><parameter name="query">in progress"""
    val partialParsed = parseAndStripToolCallXml(streamingPartial, markDone = false)
    assertEquals("Searching", partialParsed.cleanText)
  }

  @Test
  fun stripsBracketedToolLeaksAndSpecialTokensWhilePreservingMarkdownLinks() {
    val leaked = """
      [Tool: search_web]
      Here is the forecast.
      [Tool Call: search_web("spanish fort weather")]
      [Tool Result: search_web (ok)]
      <tool_use>internal</tool_use>
      <|tool_call|>{"name":"search_web"}<|/tool_call|>
      ```tool_call
      {"name":"search_web"}
      ```
      See [Tools](https://example.com) for more.
    """.trimIndent()
    val parsed = parseAndStripToolCallXml(leaked, markDone = true)
    assertFalse(parsed.cleanText.contains("[Tool:"))
    assertFalse(parsed.cleanText.contains("[Tool Call:"))
    assertFalse(parsed.cleanText.contains("[Tool Result:"))
    assertFalse(parsed.cleanText.contains("<tool_use>"))
    assertFalse(parsed.cleanText.contains("<|tool_call|>"))
    assertFalse(parsed.cleanText.contains("```tool_call"))
    assertTrue(parsed.cleanText.contains("Here is the forecast."))
    assertTrue(parsed.cleanText.contains("See [Tools](https://example.com) for more."))
    assertTrue(parsed.toolPhases.any { it.tool == "search_web" })

    val partialBracket = "Checking now [Tool: search_web"
    assertEquals("Checking now", parseAndStripToolCallXml(partialBracket, markDone = false).cleanText)
  }

  @Test
  fun thoughtsAreScopedPerTurnWithoutDuplication() {
    var state = ChatUiState(
      busy = true,
      messages = listOf(
        ChatBubble(id = "u0", role = "user", content = "hi"),
        ChatBubble(id = "a0", role = "assistant", content = "", pending = true)
      )
    )
    state = reduceChatEvent(state, ChatEvent.Thinking("Turn 1 reasoning"))
    state = reduceChatEvent(state, ChatEvent.Done("Hello!"))
    assertEquals("Turn 1 reasoning", state.messages[1].thought)
    assertTrue(state.thoughts.isEmpty())

    // Start turn 2
    state = state.copy(
      busy = true,
      messages = state.messages +
        ChatBubble(id = "u2", role = "user", content = "browse to Amazon.com") +
        ChatBubble(id = "a2", role = "assistant", content = "", pending = true)
    )
    state = reduceChatEvent(state, ChatEvent.Thinking("Turn 2 reasoning"))
    state = reduceChatEvent(state, ChatEvent.Done("Opened Amazon."))
    assertEquals("Turn 1 reasoning", state.messages[1].thought)
    assertEquals("Turn 2 reasoning", state.messages[3].thought)
    assertTrue(state.thoughts.isEmpty())
  }

  @Test
  fun zeroUsageAndZeroCacheAreHidden() {
    val zeroEvent = parseChatSseEvent("""{"type":"usage","payload":{"promptTokens":0,"completionTokens":0,"cachedTokens":0}}""")
    assertNull(zeroEvent)

    val noCacheEvent = parseChatSseEvent("""{"type":"usage","payload":{"promptTokens":1450,"completionTokens":120,"cachedTokens":0}}""")
    val usage = noCacheEvent as ChatEvent.Usage
    assertEquals(1450L, usage.contextTokens)
    assertNull(usage.cacheHitPercent)
    assertEquals(listOf("ctx 1.5k"), formatUsageTokenParts(usage))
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
