package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.Density
import com.github.takahirom.roborazzi.captureRoboImage
import com.operator.android.data.BoardControlState
import com.operator.android.data.BoardFilter
import com.operator.android.data.BoardOverview
import com.operator.android.data.BoardTask
import com.operator.android.data.ContextMeter
import com.operator.android.data.HostSettingsSummary
import com.operator.android.data.MorningSummary
import com.operator.android.data.OvernightTaskSummary
import com.operator.android.data.Session
import com.operator.android.data.TokenEconomics
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class AccessibilityFontScaleTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  private fun setScaledContent(fontScale: Float, content: @androidx.compose.runtime.Composable () -> Unit) {
    composeRule.setContent {
      val base = LocalDensity.current
      CompositionLocalProvider(LocalDensity provides Density(base.density, fontScale = fontScale)) {
        OperatorTheme { content() }
      }
    }
  }

  @Test fun chatScreen_fontScale150() {
    setScaledContent(1.5f) {
      PhasedChatContent(
        state = PhasedUiState(
          model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
          reasoningEffort = "xhigh",
          contextTokens = 42_100L,
          tokenParts = listOf("48 tok/s", "ctx 42.1k", "cache 86%"),
          messages = listOf(
            ChatBubble("u1", "user", "Check accessibility scaling on S24 Ultra at 1.5x font scale"),
            ChatBubble(
              "a1",
              "assistant",
              "Verified header, user bubble, action row, and composer remain readable without overlap."
            )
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
    composeRule.onNodeWithContentDescription("Open drawer").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Send").assertIsDisplayed()
    composeRule.onNodeWithText("Sandy").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/a11y_chat_150.png")
  }

  @Test fun chatScreen_fontScale200() {
    setScaledContent(2.0f) {
      PhasedChatContent(
        state = PhasedUiState(
          model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
          reasoningEffort = "xhigh",
          contextTokens = 42_100L,
          running = true,
          draft = "Pause after tests",
          messages = listOf(
            ChatBubble("u1", "user", "Verify running composer at 2.0x font scale"),
            ChatBubble("a1", "assistant", "Checking Steer and Stop buttons alongside draft input.")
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
    composeRule.onNodeWithText("Stop").assertIsDisplayed()
    composeRule.onNodeWithText("Steer").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/a11y_chat_200.png")
  }

  @Test
  @Config(sdk = [35], qualifiers = "w412dp-h1400dp-xxxhdpi")
  fun settingsScreen_fontScale150_withHapticsAndDiagnostics() {
    setScaledContent(1.5f) {
      SettingsScreenContent(
        baseUrl = "http://192.168.50.254:3000",
        onBaseUrlChange = {},
        probeStatus = "Reachable",
        hostSettings = HostSettingsSummary(
          hostAccessEnabled = true,
          browserEnabled = true,
          browserHeadedDefault = false,
          runnerState = "connected"
        ),
        error = null,
        onOpenDrawer = {},
        onRefresh = {},
        onSaveUrl = {},
        onTestConnection = {},
        onToggleHostAccess = {},
        onToggleBrowserLane = {},
        activeModel = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
        voiceDraftEnabled = true,
        hapticsEnabled = true,
        showDiagnosticsCard = true,
        diagnosticsEventCount = 14
      )
    }
    composeRule.onNodeWithText("Haptic feedback").assertIsDisplayed()
    composeRule.onNodeWithText("Diagnostics").assertIsDisplayed()
    composeRule.onNodeWithText("14 events").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/a11y_settings_150.png")
  }

  @Test fun boardScreen_fontScale150() {
    setScaledContent(1.5f) {
      BoardScreenBody(
        overview = BoardOverview(
          tasks = listOf(
            BoardTask(
              id = "1",
              key = "OP-430",
              title = "Verify accessibility font scaling across board cards",
              status = "running",
              brief = "Ensure filter chips, control bar, and badges stay crisp at 1.5x.",
              priority = "high",
              stage = "QA"
            )
          ),
          control = BoardControlState(state = "running")
        ),
        loading = false,
        error = null,
        selectedFilter = BoardFilter.All,
        onSelectFilter = {},
        onOpenDrawer = {},
        onRefresh = {},
        onTogglePauseResume = {},
        onDrain = {},
        onSubmitIntake = { _, _, _ -> },
        onTaskAction = { _, _ -> }
      )
    }
    composeRule.onNodeWithText("OP-430").assertIsDisplayed()
    composeRule.onNodeWithText("Pause").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/a11y_board_150.png")
  }

  @Test fun morningScreen_fontScale150() {
    setScaledContent(1.5f) {
      MorningScreenContent(
        report = MorningSummary(
          totalTasks = 18,
          completed = 15,
          active = 2,
          failed = 1,
          summaryText = "# Morning Report\n\nOvernight QA completed 15 of 18 tasks.\n\n## Highlights\n- All unit tests green"
        ),
        loading = false,
        error = null,
        onOpenDrawer = {},
        onRefresh = {}
      )
    }
    composeRule.onNodeWithText("18").assertIsDisplayed()
    composeRule.onNodeWithText("15").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/a11y_morning_150.png")
  }

  @Test fun drawer_fontScale150() {
    setScaledContent(1.5f) {
      OperatorDrawer(
        sessions = listOf(
          Session(id = "s1", title = "S24 Ultra QA pass & font scaling", status = "running", updatedAt = "2027-01-02T11:55:00Z", pinned = true),
          Session(id = "s2", title = "Diagnostics export redaction", status = "idle", updatedAt = "2027-01-02T10:30:00Z")
        ),
        loading = false,
        error = null,
        onRefresh = {},
        onOpen = {},
        onNewChat = {},
        onTempChat = {},
        onSelectDestination = {},
        nowMillis = 1_798_891_200_000L
      )
    }
    composeRule.onNodeWithText("+ New chat").assertIsDisplayed()
    composeRule.onNodeWithText("Settings").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/a11y_drawer_150.png")
  }

  @Test fun tasksAndContext_fontScale150() {
    setScaledContent(1.5f) {
      TasksScreenContent(
        tasks = listOf(
          OvernightTaskSummary(
            taskId = "task-430",
            goal = "Run accessibility fontScale and haptics verification",
            status = "running",
            branch = "qa/android-e2e-a11y-perf",
            toolchain = "gradle:8.9",
            updatedAt = "2027-01-02T12:00:00Z"
          )
        ),
        loading = false,
        error = null,
        onOpenDrawer = {},
        onRefresh = {}
      )
    }
    composeRule.onNodeWithText("Tasks").assertIsDisplayed()
    composeRule.onNodeWithText("Cancel Task").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/a11y_tasks_150.png")
  }

  @Test fun contextSheet_fontScale150() {
    setScaledContent(1.5f) {
      ContextSheetContent(
        meter = ContextMeter(
          usedTokens = 88_400L,
          windowTokens = 131_072L,
          triggerTokens = 110_000L,
          fillPercent = 67,
          tickPercent = 84,
          usedLabel = "88.4K",
          windowLabel = "131K"
        ),
        tokenEconomics = TokenEconomics(rounds = 14, promptTokens = 88_400L, outputTokens = 12_300L),
        compaction = null,
        isStreaming = false,
        isTemporary = false,
        compacting = false,
        compactResult = null,
        onCompact = {},
        onDone = {}
      )
    }
    composeRule.onAllNodesWithText("88.4K")[0].assertIsDisplayed()
    composeRule.onNodeWithText("Compact context").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/a11y_context_150.png")
  }

  @Test
  @Config(sdk = [35], qualifiers = "w412dp-h1800dp-xxxhdpi")
  fun settingsScreen_fontScale150_diagnosticsCard() {
    setScaledContent(1.5f) {
      SettingsScreenContent(
        baseUrl = "http://127.0.0.1:3001",
        onBaseUrlChange = {},
        probeStatus = "Reachable",
        hostSettings = HostSettingsSummary(
          hostAccessEnabled = true,
          browserEnabled = true,
          browserHeadedDefault = false,
          runnerState = "connected"
        ),
        error = null,
        onOpenDrawer = {},
        onRefresh = {},
        onSaveUrl = {},
        onTestConnection = {},
        onToggleHostAccess = {},
        onToggleBrowserLane = {},
        activeModel = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
        voiceDraftEnabled = true,
        hapticsEnabled = true,
        showDiagnosticsCard = true,
        diagnosticsEventCount = 14,
        diagnosticsFeedback = "Diagnostics copied (28 lines)"
      )
    }
    composeRule.onNodeWithText("Diagnostics").assertIsDisplayed()
    composeRule.onNodeWithText("Diagnostics copied (28 lines)").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/a11y_settings_diagnostics_150.png")
  }
}
