package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.captureRoboImage
import com.operator.android.data.HostRunnerStatus
import com.operator.android.data.NotificationSettingsSummary
import com.operator.android.data.OvernightTaskSummary
import com.operator.android.data.TaskAmbiguityFlag
import com.operator.android.data.TraceSessionSummary
import com.operator.android.data.TraceSpanSummary
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class TasksAndTracesScreensTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  @Test
  fun tasksScreen_displaysTasksAndTriggersCancelAndRevert() {
    var cancelledId: String? = null
    var revertedFlagId: String? = null
    val sampleTasks = listOf(
      OvernightTaskSummary(
        taskId = "task-1",
        goal = "Wire Phase A parity controls",
        status = "running",
        branch = "feat/parity",
        toolchain = "node:22",
        updatedAt = "2027-01-02T11:20:00Z"
      ),
      OvernightTaskSummary(
        taskId = "task-2",
        goal = "Migrate legacy index",
        status = "parked",
        branch = "feat/migrate",
        parkedReason = "Needs ambiguity review",
        ambiguityFlags = listOf(
          TaskAmbiguityFlag(id = "flag-1", judgmentCall = "Drop deprecated column?", reviewed = false)
        )
      )
    )

    composeRule.setContent {
      OperatorTheme {
        TasksScreenContent(
          tasks = sampleTasks,
          loading = false,
          error = null,
          onOpenDrawer = {},
          onRefresh = {},
          onCancelTask = { cancelledId = it.taskId },
          onResolveAmbiguity = { _, flag, action, _ ->
            if (action == "revert") revertedFlagId = flag.id
          }
        )
      }
    }

    composeRule.onNodeWithText("Wire Phase A parity controls").assertIsDisplayed()
    composeRule.onNodeWithText("Needs ambiguity review").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/screenTasks.png")

    composeRule.onNodeWithText("Cancel Task").performClick()
    assertEquals("task-1", cancelledId)

    composeRule.onNodeWithText("Revert").performClick()
    assertEquals("flag-1", revertedFlagId)
  }

  @Test
  fun tracesScreen_displaysSessionsAndSpanTimeline() {
    val session = TraceSessionSummary(
      sessionId = "sess_17988",
      traceId = "abcdef0123456789abcdef0123456789",
      threadId = "thread-42",
      status = "completed",
      startedAt = "2027-01-02T11:25:00Z",
      durationMs = 1420L,
      spanCount = 2,
      spans = listOf(
        TraceSpanSummary("s1", "agent.turn", "ok", 1420L),
        TraceSpanSummary("s2", "mcp.tool_call", "ok", 310L)
      )
    )

    composeRule.setContent {
      OperatorTheme {
        TracesScreenContent(
          sessions = listOf(session),
          loading = false,
          error = null,
          selectedSession = session,
          onOpenDrawer = {},
          onRefresh = {}
        )
      }
    }

    composeRule.onNodeWithText("mcp.tool_call").assertIsDisplayed()
    composeRule.onNodeWithText("traceId: abcdef0123456789abcdef0123456789").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/screenTraces.png")
  }

  @Test
  @Config(sdk = [35], qualifiers = "w412dp-h1400dp-xxxhdpi")
  fun settingsScreen_showsHostShaDriftAndOutboundLastError() {
    composeRule.setContent {
      OperatorTheme {
        SettingsScreenContent(
          baseUrl = "http://localhost:3000",
          onBaseUrlChange = {},
          probeStatus = "Reachable",
          hostSettings = null,
          hostRunnerStatus = HostRunnerStatus(
            hostAccess = true,
            runnerState = "READY",
            runnerAvailable = true,
            expectedSha = "680e00486b5b",
            actualSha = "fb66d6bad70f",
            expectedContractSha = "817a240ef24b",
            actualContractSha = "817a240ef24b"
          ),
          outboundNotifications = NotificationSettingsSummary(
            enabled = true,
            configured = true,
            channel = "telegram",
            statusText = "Active",
            lastResultEvent = "task.completed",
            lastResultOk = false,
            lastResultError = "The operation was aborted due to timeout"
          ),
          error = null,
          onOpenDrawer = {},
          onRefresh = {},
          onSaveUrl = {},
          onTestConnection = {},
          onToggleHostAccess = {},
          onToggleBrowserLane = {}
        )
      }
    }

    composeRule.onNodeWithText("Runner status: READY · Runner SHA drift").assertIsDisplayed()
    composeRule.onNodeWithText("Runner SHA: fb66d6ba / expected 680e0048").assertIsDisplayed()
    composeRule.onNodeWithText("task.completed failed · The operation was aborted due to timeout").assertIsDisplayed()
  }

  @Test
  fun workspaceScreen_showsFilePreviewSizeAndTruncatedBadge() {
    composeRule.setContent {
      OperatorTheme {
        WorkspaceScreenContent(
          currentPath = "web-ui",
          nodes = emptyList(),
          selectedFile = "web-ui/server.js",
          fileContent = "const http = require('http');\nconsole.log('ready');",
          fileSizeBytes = 300_000L,
          fileTruncated = true,
          error = null,
          onOpenDrawer = {},
          onRefresh = {},
          onNavigateUp = {},
          onSelectNode = {}
        )
      }
    }

    composeRule.onNodeWithText("Copy").assertIsDisplayed()
    composeRule.onNodeWithText("Truncated preview (256 KB limit)").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/screenWorkspaceFile.png")
  }
}
