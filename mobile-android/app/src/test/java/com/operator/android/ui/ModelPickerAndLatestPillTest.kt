package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import com.operator.android.data.InMemoryThreadModelPreferences
import com.operator.android.data.buildChatRequestPayload
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Unit + Compose UI tests for:
 * - Item 11: Compact "Swift · xhigh" header pill formatting, tapping to open the
 *   Model & Thinking picker sheet, per-thread persistence, and POST /api/chat payload.
 * - Item 12: Latest pill strictly hidden when list is at bottom / canScrollForward == false.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class ModelPickerAndLatestPillTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  @Test
  fun formatsCompactModelLabelsAndThinkingPill() {
    assertEquals("Qwen4 35B", compactModelLabel("swift-qwen4-35b-a3b-gsq-iq3_xxs"))
    assertEquals("Qwen4 35B", compactModelLabel("Pi Qwen4 35B"))
    assertEquals("Swift 1.5", compactModelLabel("Swift-1.5-Qwen3.8-27B-IQ3_XS"))
    assertEquals("Swift", compactModelLabel("swift-15-27b-mtp"))
    assertEquals("Qwen4 35B", compactModelLabel("qwen4-35b-a3b-ud-iq3_xxs"))
    assertEquals("Gemma 4", compactModelLabel("gemma4:e4b"))
    assertEquals("Auto", compactModelLabel(""))

    assertEquals("Qwen4 35B · xhigh", formatModelThinkingPill("swift-qwen4-35b-a3b-gsq-iq3_xxs", "xhigh"))
    assertEquals("Qwen4 35B · low", formatModelThinkingPill("qwen4-35b-a3b-q4_k_m", "low"))
    assertEquals("Auto · high", formatModelThinkingPill("", "high"))
    assertEquals("Qwen4 35B", formatModelThinkingPill("swift-qwen4-35b-a3b-gsq-iq3_xxs", "invalid"))
  }

  @Test
  fun headerHidesDuplicateCtxPillWhenFooterTelemetryPresent() {
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = PhasedUiState(
            model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
            reasoningEffort = "xhigh",
            contextTokens = 48_000L,
            tokenParts = listOf("48 tok/s", "ctx 48k", "cache 71%")
          ),
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {}
        )
      }
    }
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Qwen4 35B · xhigh ▾").assertIsDisplayed()
    composeRule.onNodeWithText("ctx 48k").assertDoesNotExist()
  }

  @Test
  fun chatRequestPayloadIncludesModelAndReasoningEffort() {
    val payload = buildChatRequestPayload(
      threadId = "t-123",
      userMessage = "hello",
      model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
      reasoningEffort = "high"
    )
    assertEquals("t-123", payload.getString("threadId"))
    assertEquals("swift-qwen4-35b-a3b-gsq-iq3_xxs", payload.getString("model"))
    assertEquals("high", payload.getString("reasoning_effort"))

    val minimal = buildChatRequestPayload(
      threadId = "t-456",
      userMessage = "hi",
      model = "",
      reasoningEffort = "bogus"
    )
    assertFalse(minimal.has("model"))
    assertFalse(minimal.has("reasoning_effort"))
  }

  @Test
  fun threadModelPreferencesIsolatePerThread() {
    val prefs = InMemoryThreadModelPreferences()
    prefs.setThreadModel("thread-a", "swift-qwen4-35b-a3b-gsq-iq3_xxs")
    prefs.setThreadReasoningEffort("thread-a", "xhigh")
    prefs.setThreadModel("thread-b", "gemma4:e4b")
    prefs.setThreadReasoningEffort("thread-b", "low")

    assertEquals("swift-qwen4-35b-a3b-gsq-iq3_xxs", prefs.getThreadModel("thread-a"))
    assertEquals("xhigh", prefs.getThreadReasoningEffort("thread-a"))
    assertEquals("gemma4:e4b", prefs.getThreadModel("thread-b"))
    assertEquals("low", prefs.getThreadReasoningEffort("thread-b"))
  }

  @Test
  fun latestPillHiddenWhenAtBottomOrCannotScrollForward() {
    // Empty list -> hidden
    assertFalse(
      shouldShowLatestPill(
        canScrollForward = false,
        totalItemsCount = 0,
        lastVisibleIndex = null,
        lastVisibleItemBottomPx = null,
        viewportEndPx = 1000
      )
    )
    // canScrollForward == false -> hidden
    assertFalse(
      shouldShowLatestPill(
        canScrollForward = false,
        totalItemsCount = 10,
        lastVisibleIndex = 9,
        lastVisibleItemBottomPx = 990,
        viewportEndPx = 1000
      )
    )
    // Last item visible within 24px tolerance (subpixel/padding) -> hidden
    assertFalse(
      shouldShowLatestPill(
        canScrollForward = true,
        totalItemsCount = 10,
        lastVisibleIndex = 9,
        lastVisibleItemBottomPx = 1016,
        viewportEndPx = 1000
      )
    )
    // Genuinely scrolled up (last item not visible) -> visible
    assertTrue(
      shouldShowLatestPill(
        canScrollForward = true,
        totalItemsCount = 10,
        lastVisibleIndex = 6,
        lastVisibleItemBottomPx = 1000,
        viewportEndPx = 1000
      )
    )
    // Last item extends well below viewport -> visible
    assertTrue(
      shouldShowLatestPill(
        canScrollForward = true,
        totalItemsCount = 10,
        lastVisibleIndex = 9,
        lastVisibleItemBottomPx = 1280,
        viewportEndPx = 1000
      )
    )
  }

  @Test
  fun longConversationLandsAtBottomWithLatestPillHidden() {
    val manyMessages = (1..20).flatMap { i ->
      listOf(
        ChatBubble(id = "u-$i", role = "user", content = "Turn $i user question"),
        ChatBubble(id = "a-$i", role = "assistant", content = "Turn $i assistant response with details.")
      )
    }
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = PhasedUiState(
            messages = manyMessages,
            model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
            reasoningEffort = "xhigh"
          ),
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {},
          showLatest = false
        )
      }
    }
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Qwen4 35B · xhigh ▾").assertIsDisplayed()
    composeRule.onNodeWithText("↓ Latest").assertDoesNotExist()
  }

  @Test
  fun tallLastAssistantMessageLandsAtTrueBottomWithLatestPillHidden() {
    val tallReply = (1..60).joinToString("\n\n") { i ->
      "Paragraph $i: Detailed analysis of the system state, tool outputs, and verification steps."
    }
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = PhasedUiState(
            messages = listOf(
              ChatBubble(id = "u-1", role = "user", content = "Give me a full report"),
              ChatBubble(id = "a-1", role = "assistant", content = tallReply)
            ),
            model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
            reasoningEffort = "xhigh"
          ),
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {},
          showLatest = false
        )
      }
    }
    composeRule.waitForIdle()
    composeRule.onNodeWithText("↓ Latest").assertDoesNotExist()
  }

  @Test
  fun tappingCompactPillOpensModelAndThinkingSheet() {
    var pickedModel = ""
    var pickedEffort = ""
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = PhasedUiState(
            model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
            reasoningEffort = "xhigh",
            availableModels = DEFAULT_MODEL_OPTIONS
          ),
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {},
          onSelectModel = { pickedModel = it },
          onSelectReasoningEffort = { pickedEffort = it }
        )
      }
    }
    composeRule.onNodeWithText("Qwen4 35B · xhigh ▾").performClick()
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Model & Thinking").assertIsDisplayed()
    composeRule.onNodeWithText("low").performSemanticsAction(SemanticsActions.OnClick)
    composeRule.waitForIdle()
    composeRule.onNodeWithText("Gemma 4 E4B").performSemanticsAction(SemanticsActions.OnClick)
    composeRule.waitForIdle()
    assertEquals("low", pickedEffort)
    assertEquals("gemma4:e4b", pickedModel)
  }
}
