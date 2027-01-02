package com.operator.android.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.github.takahirom.roborazzi.captureRoboImage
import com.operator.android.data.BrowserHandoff
import java.io.ByteArrayOutputStream
import com.operator.android.data.BrowserLiveAction
import com.operator.android.data.BrowserLiveEvent
import com.operator.android.data.BrowserLiveUiState
import com.operator.android.data.BrowserSessionState
import com.operator.android.data.ChatEvent
import com.operator.android.data.formatBrowserActionSummary
import com.operator.android.data.formatCompactUrl
import com.operator.android.data.parseBrowserLiveSseEvent
import com.operator.android.data.parseBrowserSessionState
import com.operator.android.data.parseChatSseEvent
import com.operator.android.data.shouldShowBrowserDockPill
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.util.Base64

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class BrowserLiveTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  @Test fun parsesLiveStateAndFrameAndActionSseEvents() {
    val stateEvt = parseBrowserLiveSseEvent(
      "state",
      """
        {
          "sessionActive": true,
          "sessionState": "agent_acting",
          "takeoverActive": false,
          "privacyBlurred": false,
          "url": "https://www.github.com/ZackMcColgan/local-agentic-sandbox",
          "title": "GitHub",
          "viewportWidth": 1280,
          "viewportHeight": 800,
          "recentActions": [
            {"ts": "2027-01-01T00:00:00Z", "tool": "browser_navigate", "url": "https://github.com", "outcome": "ok"}
          ]
        }
      """.trimIndent()
    ) as BrowserLiveEvent.StateUpdate
    assertEquals(true, stateEvt.sessionActive)
    assertEquals(BrowserSessionState.AGENT_ACTING, stateEvt.sessionState)
    assertEquals(1280, stateEvt.viewportWidth)
    assertEquals(1, stateEvt.recentActions?.size)

    val sampleBytes = byteArrayOf(1, 2, 3, 4)
    val b64 = Base64.getEncoder().encodeToString(sampleBytes)
    val frameEvt = parseBrowserLiveSseEvent(
      "frame",
      """
        {
          "seq": 7,
          "ts": 1700000000,
          "mimeType": "image/jpeg",
          "data": "$b64",
          "viewportWidth": 1280,
          "viewportHeight": 800,
          "url": "https://github.com/pulls",
          "title": "Pull Requests",
          "privacyBlurred": false,
          "sessionState": "owner_takeover"
        }
      """.trimIndent()
    ) as BrowserLiveEvent.Frame
    assertEquals(7, frameEvt.frame.seq)
    assertTrue(frameEvt.frame.jpegBytes.contentEquals(sampleBytes))
    assertEquals(BrowserSessionState.OWNER_TAKEOVER, frameEvt.sessionState)

    val actionEvt = parseBrowserLiveSseEvent(
      "action",
      """{"tool": "browser_act", "action": "click", "elementName": "Merge pull request", "outcome": "ok"}"""
    ) as BrowserLiveEvent.Action
    assertEquals("click \"Merge pull request\"", formatBrowserActionSummary(actionEvt.item))
  }

  @Test fun parsesBrowserHandoffChatSseAndReducesState() {
    val parsed = parseChatSseEvent(
      """
        {
          "type": "browser_handoff",
          "handoff": {
            "id": "ho-42",
            "code": "CREDENTIAL_FIELD_BLOCKED",
            "reason": "Password field detected",
            "url": "https://accounts.example.com/login",
            "title": "Sign in",
            "headed": true
          }
        }
      """.trimIndent()
    )
    assertNotNull(parsed)
    val handoffEvent = parsed as ChatEvent.BrowserHandoffEvent
    assertEquals("ho-42", handoffEvent.handoff.id)
    assertEquals("CREDENTIAL_FIELD_BLOCKED", handoffEvent.handoff.code)

    val reduced = reduceChatEvent(ChatUiState(), handoffEvent)
    assertTrue(reduced.browserLive.sessionActive)
    assertTrue(reduced.browserLive.privacyBlurred)
    assertEquals(BrowserSessionState.HANDOFF, reduced.browserLive.sessionState)
    assertEquals("https://accounts.example.com/login", reduced.browserLive.url)
  }

  @Test fun formatsCompactUrlAndDockPillVisibility() {
    val compact = formatCompactUrl("https://www.github.com/org/repo?tab=pulls")
    assertEquals("github.com", compact.host)
    assertEquals("github.com/org/repo?tab=pulls", compact.display)
    assertTrue(compact.isHttps)

    val idle = BrowserLiveUiState()
    assertFalse(shouldShowBrowserDockPill(idle, pendingBrowserApprovals = 0))
    assertTrue(shouldShowBrowserDockPill(idle, pendingBrowserApprovals = 1))
    assertTrue(shouldShowBrowserDockPill(idle.copy(sessionActive = true), pendingBrowserApprovals = 0))
    assertFalse(shouldShowBrowserDockPill(idle.copy(sessionActive = true, sheetOpen = true), pendingBrowserApprovals = 1))
    assertEquals(BrowserSessionState.WAITING_APPROVAL, parseBrowserSessionState("waiting_approval"))
  }

  @Test fun dockPillAndLiveSheetRenderAndTriggerCallbacks() {
    var opened = false
    var takeoverStarted = false
    var privacyToggled = false
    val live = BrowserLiveUiState(
      sessionActive = true,
      sessionState = BrowserSessionState.AGENT_ACTING,
      url = "https://github.com/ZackMcColgan/local-agentic-sandbox",
      title = "local-agentic-sandbox",
      recentActions = listOf(
        BrowserLiveAction(tool = "browser_navigate", url = "https://github.com/ZackMcColgan/local-agentic-sandbox", outcome = "ok"),
        BrowserLiveAction(tool = "browser_act", action = "click", elementName = "Checks", outcome = "ok")
      )
    )
    composeRule.setContent {
      OperatorTheme {
        BrowserDockPill(
          liveState = live,
          pendingBrowserApprovals = 0,
          onOpen = { opened = true }
        )
      }
    }
    composeRule.onNodeWithText("Browsing · github.com").assertIsDisplayed()
    composeRule.onNodeWithText("Open ›").performClick()
    assertTrue(opened)
  }

  @Test fun liveSheetTakeoverAndPrivacyButtonsInvokeCallbacks() {
    var takeoverStarted = false
    var privacyToggled = false
    val live = BrowserLiveUiState(
      sessionActive = true,
      sessionState = BrowserSessionState.AGENT_ACTING,
      url = "https://github.com/ZackMcColgan/local-agentic-sandbox",
      title = "GitHub",
      handoff = null
    )
    composeRule.setContent {
      OperatorTheme {
        BrowserLiveSheetContent(
          liveState = live,
          browserApprovals = listOf(
            ApprovalUi(
              id = "appr-1",
              tool = "browser_act",
              riskReason = "Click Submit on github.com",
              targetDomain = "github.com"
            )
          ),
          onReconnect = {},
          onStartTakeover = { takeoverStarted = true },
          onEndTakeover = {},
          onTogglePrivacy = { privacyToggled = true },
          onApprove = {},
          onReject = {},
          onClose = {}
        )
      }
    }
    composeRule.onNodeWithText("Waiting approval").assertIsDisplayed()
    composeRule.onNodeWithText("Take over").performScrollTo().performClick()
    composeRule.onNodeWithText("Blur").performScrollTo().performClick()
    composeRule.onNodeWithText("Approve").performScrollTo().assertIsDisplayed()
    assertTrue(takeoverStarted)
    assertTrue(privacyToggled)
  }

  @Test fun liveSheetFullscreenToggleDecodesValidJpegAndRestoresChrome() {
    val bmp = Bitmap.createBitmap(320, 200, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bmp)
    canvas.drawColor(Color.rgb(12, 24, 20))
    val out = ByteArrayOutputStream()
    bmp.compress(Bitmap.CompressFormat.JPEG, 90, out)
    val jpegBytes = out.toByteArray()
    assertTrue("Encoded sample must pass JPEG SOI verification", isValidJpegFrame(jpegBytes))

    val live = BrowserLiveUiState(
      sessionActive = true,
      sessionState = BrowserSessionState.AGENT_ACTING,
      url = "https://github.com/ZackMcColgan/local-agentic-sandbox",
      title = "Repository",
      frameBytes = jpegBytes,
      frameSeq = 1
    )
    composeRule.setContent {
      OperatorTheme {
        BrowserLiveSheetContent(
          liveState = live,
          browserApprovals = emptyList(),
          onReconnect = {},
          onStartTakeover = {},
          onEndTakeover = {},
          onTogglePrivacy = {},
          onApprove = {},
          onReject = {},
          onClose = {}
        )
      }
    }

    composeRule.onNodeWithContentDescription("Live Chromium browser viewport").assertIsDisplayed()
    composeRule.onNodeWithText("Full").assertIsDisplayed().performClick()
    composeRule.onNodeWithText("Take over").assertDoesNotExist()
    composeRule.onNodeWithText("Exit full").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/browserFullscreen.png")
    composeRule.onNodeWithText("Exit full").performClick()
    composeRule.onNodeWithText("Full").assertIsDisplayed()
    composeRule.onNodeWithText("Take over").assertIsDisplayed()
  }
}
