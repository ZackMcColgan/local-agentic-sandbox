package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onRoot
import com.github.takahirom.roborazzi.captureRoboImage
import com.operator.android.data.Session
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class ScreenshotTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  @Test fun recents() {
    composeRule.setContent {
      OperatorTheme {
        RecentsScreen(
          sessions = listOf(Session(id = "t1", title = "Fix drawer", updatedAt = "2027-01-01T12:00:00")),
          loading = false, error = null, onRefresh = {}, onOpen = {}
        )
      }
    }
composeRule.onRoot().captureRoboImage()
  }

  @Test fun drawer() {
    composeRule.setContent {
      OperatorTheme {
        OperatorDrawer(
          sessions = listOf(Session(id = "t1", title = "Fix drawer", updatedAt = "2027-01-01T12:00:00")),
          loading = false, error = null, onRefresh = {}, onOpen = {}
        )
      }
    }
    composeRule.onRoot().captureRoboImage()
  }
}
