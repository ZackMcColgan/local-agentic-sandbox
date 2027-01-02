package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.ClipboardManager
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.text.AnnotatedString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class MessageActionsTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  private class FakeClipboardManager : ClipboardManager {
    var lastText: String? = null
    override fun getText(): AnnotatedString? = lastText?.let { AnnotatedString(it) }
    override fun setText(annotatedString: AnnotatedString) {
      lastText = annotatedString.text
    }
  }

  private class FakeTtsEngine : TtsSpeechEngine {
    val spoken = mutableListOf<Pair<String, String>>()
    var stopCount = 0
    var shutdownCount = 0
    var lastOnDone: (() -> Unit)? = null

    override fun speak(
      utteranceId: String,
      text: String,
      onDone: () -> Unit,
      onError: () -> Unit
    ): Boolean {
      spoken += utteranceId to text
      lastOnDone = onDone
      return true
    }

    override fun stop() {
      stopCount += 1
    }

    override fun shutdown() {
      shutdownCount += 1
    }
  }

  @Test
  fun stripMarkdownForSpeechStripsHeadingsBoldItalicLinksAndFencedCode() {
    val markdown = """
      ## Release Summary
      
      Here is **bold text**, *italic text*, and _underlined italic_ plus `inline_var` and my_snake_case.
      Read the [release notes](https://example.com/notes) and ![diagram](https://example.com/a.png).
      
      - First bullet
      - Second bullet
      
      ```kotlin
      fun hiddenCode() {
        println("do not read code syntax")
      }
      ```
      
      > Final takeaway.
    """.trimIndent()

    val clean = stripMarkdownForSpeech(markdown)

    assertFalse("Should strip heading hashes: $clean", clean.contains("##"))
    assertFalse("Should strip bold/italic asterisks: $clean", clean.contains("*"))
    assertFalse("Should strip backticks: $clean", clean.contains("`"))
    assertFalse("Should strip raw URLs: $clean", clean.contains("https://"))
    assertFalse("Should strip fenced code body: $clean", clean.contains("hiddenCode"))
    assertFalse("Should strip blockquote marker: $clean", clean.contains(">"))
    assertTrue("Should keep heading text: $clean", clean.contains("Release Summary"))
    assertTrue("Should keep bold text: $clean", clean.contains("bold text"))
    assertTrue("Should keep italic text: $clean", clean.contains("italic text"))
    assertTrue("Should keep link label: $clean", clean.contains("release notes"))
    assertTrue("Should keep inline code text: $clean", clean.contains("inline_var"))
    assertTrue("Should keep snake_case identifier: $clean", clean.contains("my_snake_case"))
    assertTrue("Should keep final takeaway: $clean", clean.contains("Final takeaway."))
  }

  @Test
  fun assistantActionRowRendersUnderCompletedResponseAndHidesWhilePending() {
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = PhasedUiState(
            messages = listOf(
              ChatBubble(id = "a-done", role = "assistant", content = "Completed answer.", pending = false),
              ChatBubble(id = "a-stream", role = "assistant", content = "Still streaming...", pending = true)
            )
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
    // Exactly one Copy, Share, and Read aloud button (for a-done; a-stream is pending so hidden).
    assertEquals(1, composeRule.onAllNodesWithContentDescription("Copy response").fetchSemanticsNodes().size)
    assertEquals(1, composeRule.onAllNodesWithContentDescription("Share response").fetchSemanticsNodes().size)
    assertEquals(1, composeRule.onAllNodesWithContentDescription("Read aloud").fetchSemanticsNodes().size)
    composeRule.onNodeWithContentDescription("Copy response").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Share response").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Read aloud").assertIsDisplayed()
  }

  @Test
  fun clickingCopyCopiesFullAssistantResponseToClipboard() {
    val clipboard = FakeClipboardManager()
    val fullResponse = "## Plan\n\nRun the **full** suite and verify `MessageActionsTest`."
    var sharedText: String? = null

    composeRule.setContent {
      CompositionLocalProvider(LocalClipboardManager provides clipboard) {
        OperatorTheme {
          PhasedChatContent(
            state = PhasedUiState(
              messages = listOf(
                ChatBubble(id = "a1", role = "assistant", content = fullResponse, pending = false)
              )
            ),
            onApprove = {},
            onDeny = {},
            onAttach = {},
            onMic = {},
            onSend = {},
            onSteer = {},
            onStop = {},
            onLatest = {},
            onShareMessage = { sharedText = it }
          )
        }
      }
    }

    composeRule.onNodeWithContentDescription("Copy response").performClick()
    composeRule.waitForIdle()
    assertEquals(fullResponse, clipboard.lastText)
    composeRule.onNodeWithContentDescription("Copied").assertIsDisplayed()

    composeRule.onNodeWithContentDescription("Share response").performClick()
    composeRule.waitForIdle()
    assertEquals(fullResponse, sharedText)
  }

  @Test
  fun clickingTtsTogglesSpeakingStateAndSwitchesCleanlyBetweenMessages() {
    val fakeEngine = FakeTtsEngine()
    val controller = MessageTtsController(fakeEngine)

    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = PhasedUiState(
            messages = listOf(
              ChatBubble(id = "a1", role = "assistant", content = "**First** message", pending = false),
              ChatBubble(id = "a2", role = "assistant", content = "## Second message", pending = false)
            )
          ),
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {},
          ttsController = controller
        )
      }
    }

    // Tap first message's Read aloud -> starts speaking a1 with stripped markdown
    composeRule.onAllNodesWithContentDescription("Read aloud")[0].performClick()
    composeRule.waitForIdle()
    assertEquals("a1", controller.speakingMessageId)
    assertEquals("First message", fakeEngine.spoken.last().second)
    composeRule.onNodeWithContentDescription("Stop reading").assertIsDisplayed()

    // Tap second message's Read aloud -> switches cleanly to a2
    composeRule.onNodeWithContentDescription("Read aloud").performClick()
    composeRule.waitForIdle()
    assertEquals("a2", controller.speakingMessageId)
    assertEquals("Second message", fakeEngine.spoken.last().second)

    // Tap Stop reading -> stops playback
    composeRule.onNodeWithContentDescription("Stop reading").performClick()
    composeRule.waitForIdle()
    assertNull(controller.speakingMessageId)
    assertEquals(2, composeRule.onAllNodesWithContentDescription("Read aloud").fetchSemanticsNodes().size)
  }

  @Test
  fun userMessageCopyCopiesFullTruncatedPromptAndComposerCopyCopiesDraft() {
    val clipboard = FakeClipboardManager()
    val longUserPrompt =
      "Please inspect the entire repository, summarize every architectural module, and list all failing tests with root causes."
    val draftText = "Follow up question in composer"

    composeRule.setContent {
      CompositionLocalProvider(LocalClipboardManager provides clipboard) {
        OperatorTheme {
          PhasedChatContent(
            state = PhasedUiState(
              messages = listOf(
                ChatBubble(id = "u1", role = "user", content = longUserPrompt)
              ),
              draft = draftText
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
    }

    // User bubble is collapsed by default, but Copy message copies the FULL prompt
    composeRule.onNodeWithText("Expand").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Copy message").assertIsDisplayed().performClick()
    composeRule.waitForIdle()
    assertEquals(longUserPrompt, clipboard.lastText)

    // Composer Copy draft button copies the current draft
    composeRule.onNodeWithContentDescription("Copy draft").assertIsDisplayed().performClick()
    composeRule.waitForIdle()
    assertEquals(draftText, clipboard.lastText)
  }

  @Test
  fun codeBlockCardCopyCopiesCodeBody() {
    val clipboard = FakeClipboardManager()
    val snippet = "val answer = 42\nprintln(answer)"

    composeRule.setContent {
      CompositionLocalProvider(LocalClipboardManager provides clipboard) {
        OperatorTheme {
          CodeBlockCard(language = "kotlin", code = snippet)
        }
      }
    }

    composeRule.onNodeWithText("Copy").performClick()
    composeRule.waitForIdle()
    assertEquals(snippet, clipboard.lastText)
    composeRule.onNodeWithText("Copied").assertIsDisplayed()
  }
}
