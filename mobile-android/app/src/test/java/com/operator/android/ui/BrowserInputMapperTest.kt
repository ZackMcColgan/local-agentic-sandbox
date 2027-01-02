package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import com.operator.android.data.BrowserInputEvent
import com.operator.android.data.BrowserLiveUiState
import com.operator.android.data.BrowserSessionState
import com.operator.android.data.BrowserSpecialKey
import com.operator.android.data.ViewportPoint
import com.operator.android.data.mapTouchToViewport
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class BrowserInputMapperTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  @Test fun mapsExactAspectFitAndLetterboxedTouchCoordinates() {
    // Exact 16:10 match
    assertEquals(
      ViewportPoint(640, 400),
      mapTouchToViewport(
        touchX = 320f,
        touchY = 200f,
        boxWidth = 640f,
        boxHeight = 400f,
        viewportWidth = 1280,
        viewportHeight = 800
      )
    )
    // Pillarbox: box is 800x400 (aspect 2.0), viewport is 1280x800 (aspect 1.6)
    // Rendered width = 640, offsetX = 80 -> touchX = 80 maps to x = 0, touchX = 720 maps to x = 1280
    assertEquals(
      ViewportPoint(0, 400),
      mapTouchToViewport(
        touchX = 80f,
        touchY = 200f,
        boxWidth = 800f,
        boxHeight = 400f,
        viewportWidth = 1280,
        viewportHeight = 800
      )
    )
    assertEquals(
      ViewportPoint(1280, 800),
      mapTouchToViewport(
        touchX = 799f,
        touchY = 400f,
        boxWidth = 800f,
        boxHeight = 400f,
        viewportWidth = 1280,
        viewportHeight = 800
      )
    )
    // Zero-size guard
    assertEquals(
      ViewportPoint(0, 0),
      mapTouchToViewport(10f, 10f, 0f, 0f, 1280, 800)
    )
  }

  @Test fun serializesCdpInputEventsToExpectedJsonSchema() {
    val mouse = BrowserInputEvent.Mouse("mousePressed", 320, 240, "left", 1).toJson()
    assertEquals("mouse", mouse.getString("kind"))
    assertEquals("mousePressed", mouse.getString("type"))
    assertEquals(320, mouse.getInt("x"))
    assertEquals(240, mouse.getInt("y"))
    assertEquals("left", mouse.getString("button"))

    val wheel = BrowserInputEvent.Wheel(640, 400, 0, 120).toJson()
    assertEquals("wheel", wheel.getString("kind"))
    assertEquals(120, wheel.getInt("deltaY"))

    val text = BrowserInputEvent.Text("hello").toJson()
    assertEquals("text", text.getString("kind"))
    assertEquals("hello", text.getString("text"))

    val key = BrowserInputEvent.Key("keyDown", "Enter", "Enter", 13).toJson()
    assertEquals("key", key.getString("kind"))
    assertEquals("Enter", key.getString("key"))
    assertEquals(13, key.getInt("windowsVirtualKeyCode"))
    assertEquals(13, key.getInt("nativeVirtualKeyCode"))
  }

  @Test fun mobileTakeoverToolbarDispatchesSpecialKeyAndText() {
    val sentKeys = mutableListOf<BrowserSpecialKey>()
    val sentTexts = mutableListOf<String>()
    val live = BrowserLiveUiState(
      sheetOpen = true,
      sessionActive = true,
      takeoverActive = true,
      sessionState = BrowserSessionState.OWNER_TAKEOVER,
      url = "https://github.com/login",
      title = "Sign in to GitHub"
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
          onClose = {},
          onSendText = { sentTexts.add(it) },
          onSendSpecialKey = { sentKeys.add(it) }
        )
      }
    }
    composeRule.onNodeWithText("Owner takeover").assertIsDisplayed()
    composeRule.onNodeWithText("Enter").performScrollTo().performClick()
    composeRule.onNodeWithText("Type into browser…").performScrollTo().performTextInput("operator")
    composeRule.onNodeWithText("Send").performScrollTo().performClick()

    assertEquals(listOf(BrowserSpecialKey.ENTER), sentKeys)
    assertEquals(listOf("operator"), sentTexts)
  }
}
