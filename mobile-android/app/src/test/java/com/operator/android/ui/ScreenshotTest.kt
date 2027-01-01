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

/** Fixed clock so relative timestamps render deterministically in goldens. */
private const val NOW_MILLIS = 1_767_222_000_000L // 2025-12-31T23:00:00Z, pinned by tests

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class ScreenshotTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  private fun session(
    id: String,
    title: String,
    status: String,
    updatedAt: String,
    pinned: Boolean = false
  ) = Session(id = id, title = title, updatedAt = updatedAt, status = status, pinned = pinned)

  /** One-line truncated title, status dot, relative time, and the pinned badge. */
  @Test fun recents() {
    composeRule.setContent {
      OperatorTheme {
        RecentsScreen(
          sessions = listOf(
            session(
              id = "t1",
              title = "Fix drawer truncation in the recents list and add status dots for running sessions",
              status = "running",
              updatedAt = "2026-01-01T00:00:00Z"
            ),
            session(
              id = "t2",
              title = "Failed deployment investigation with a very long thread title that exceeds the row cap",
              status = "failed",
              updatedAt = "2025-12-28T12:00:00Z",
              pinned = true
            ),
            session(
              id = "temp-3",
              title = "Second line of a brief is ignored by the row title\nExtra context",
              status = "needs_input",
              updatedAt = "2025-12-31T18:00:00Z"
            )
          ),
          loading = false,
          error = null,
          onRefresh = {},
          onOpen = {},
          nowMillis = NOW_MILLIS
        )
      }
    }
    composeRule.onRoot().captureRoboImage()
  }

  /** Phased chat mock: brief bubble, thought chip, phase rows, approval, composer. */
  @Test fun chat() {
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = phasedMockState(),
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
    composeRule.onRoot().captureRoboImage()
  }

  /** Phased chat mock while running: Steer/Stop controls and the Latest pill. */
  @Test fun phased() {
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = phasedMockState().copy(
            running = true,
            showLatest = true,
            briefExpanded = true,
            thoughtExpanded = true,
            phases = phasedMockState().phases.map { it.copy(done = true) }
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
    composeRule.onRoot().captureRoboImage()
  }

  @Test fun drawer() {
    composeRule.setContent {
      OperatorTheme {
        OperatorDrawer(
          sessions = listOf(session(id = "t1", title = "Fix drawer", status = "running", updatedAt = "2026-01-01T00:00:00Z")),
          loading = false,
          error = null,
          onRefresh = {},
          onOpen = {},
        )
      }
    }
    composeRule.onRoot().captureRoboImage()
  }

  /** Banner state: published version newer than the installed build. */
  @Test fun updateBannerAvailable() {
    composeRule.setContent {
      OperatorTheme {
        UpdateBanner(state = UpdateState.Available(versionCode = 3), onTap = {})
      }
    }
    composeRule.onRoot().captureRoboImage()
  }

  /** Banner state: the APK is downloading, so the action pill is hidden. */
  @Test fun updateBannerDownloading() {
    composeRule.setContent {
      OperatorTheme {
        UpdateBanner(state = UpdateState.Downloading, onTap = {})
      }
    }
    composeRule.onRoot().captureRoboImage()
  }

  /** Banner state: a failed download surfaces its message in the warning colour. */
  @Test fun updateBannerFailed() {
    composeRule.setContent {
      OperatorTheme {
        UpdateBanner(state = UpdateState.Failed("Download failed: HTTP 500"), onTap = {})
      }
    }
    composeRule.onRoot().captureRoboImage()
  }
}