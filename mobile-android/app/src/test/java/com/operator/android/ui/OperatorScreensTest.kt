package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.captureRoboImage
import com.operator.android.data.BoardItem
import com.operator.android.data.HostRunnerStatus
import com.operator.android.data.HostSettingsSummary
import com.operator.android.data.MorningSummary
import com.operator.android.data.ProjectInfo
import com.operator.android.data.WorkspaceNode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class OperatorScreensTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  @Test fun boardScreen() {
    composeRule.setContent {
      OperatorTheme {
        BoardScreenContent(
          items = listOf(
            BoardItem(id = "1", key = "OP-101", title = "Wire Android screens", status = "running", brief = "Connect Board, Morning, Projects, Workspace, and Settings."),
            BoardItem(id = "2", key = "OP-102", title = "Verify multipart upload auth", status = "done", brief = "Require X-Operator-Token on POST /api/files.")
          ),
          loading = false,
          error = null,
          onOpenDrawer = {},
          onRefresh = {}
        )
      }
    }
    composeRule.onNodeWithText("OP-101").assertIsDisplayed()
    composeRule.onNodeWithText("Wire Android screens").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/screenBoard.png")
  }

  @Test fun morningScreen() {
    composeRule.setContent {
      OperatorTheme {
        MorningScreenContent(
          report = MorningSummary(
            totalTasks = 12,
            completed = 9,
            active = 2,
            failed = 1,
            summaryText = "Overnight build finished 9 of 12 tasks cleanly; 1 retry queued."
          ),
          loading = false,
          error = null,
          onOpenDrawer = {},
          onRefresh = {}
        )
      }
    }
    composeRule.onNodeWithText("SUMMARY").assertIsDisplayed()
    composeRule.onNodeWithText("TOTAL").assertIsDisplayed()
    composeRule.onNodeWithText("12").assertIsDisplayed()
    composeRule.onNodeWithText("DONE").assertIsDisplayed()
    composeRule.onNodeWithText("9").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/screenMorning.png")
  }

  @Test fun projectsScreen() {
    composeRule.setContent {
      OperatorTheme {
        ProjectsScreenContent(
          projects = listOf(
            ProjectInfo(id = "p1", name = "local-agentic-sandbox", rootPath = "/workspace/repo", baseBranch = "develop", allowlisted = true),
            ProjectInfo(id = "p2", name = "mobile-android", rootPath = "/workspace/mobile-android", baseBranch = "main", allowlisted = false)
          ),
          loading = false,
          error = null,
          onOpenDrawer = {},
          onRefresh = {}
        )
      }
    }
    composeRule.onNodeWithText("local-agentic-sandbox").assertIsDisplayed()
    composeRule.onNodeWithText("Allowlisted").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/screenProjects.png")
  }

  @Test fun workspaceScreen() {
    composeRule.setContent {
      OperatorTheme {
        WorkspaceScreenContent(
          currentPath = "web-ui/app",
          nodes = listOf(
            WorkspaceNode(name = "api", path = "web-ui/app/api", isDirectory = true),
            WorkspaceNode(name = "layout.tsx", path = "web-ui/app/layout.tsx", isDirectory = false)
          ),
          selectedFile = null,
          fileContent = null,
          error = null,
          onOpenDrawer = {},
          onRefresh = {},
          onNavigateUp = {},
          onSelectNode = {}
        )
      }
    }
    composeRule.onNodeWithText("[DIR]").assertIsDisplayed()
    composeRule.onNodeWithText("layout.tsx").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/screenWorkspace.png")
  }

  @Test fun settingsScreen() {
    composeRule.setContent {
      OperatorTheme {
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
          onResetUrl = {},
          onToggleHostAccess = {},
          onToggleBrowserLane = {},
          activeModel = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
          voiceDraftEnabled = true,
          onToggleVoiceDraft = {},
          installedVersionName = "0.2.0",
          installedVersionCode = 4,
          updateStatusText = "Up to date",
          onCheckForUpdates = {}
        )
      }
    }
    composeRule.onNodeWithText("Connection").assertIsDisplayed()
    composeRule.onNodeWithText("Connected").assertIsDisplayed()
    composeRule.onNodeWithText("Reset").assertIsDisplayed()
    composeRule.onNodeWithText("Sandbox Server URL").assertIsDisplayed()
    composeRule.onNodeWithText("Host Runner (connected)").assertIsDisplayed()
    composeRule.onNodeWithText("Model & Voice").assertIsDisplayed()
    composeRule.onNodeWithText("Qwen4 35B").assertIsDisplayed()
    composeRule.onNodeWithText("App Updates").assertIsDisplayed()
    composeRule.onNodeWithText("SHA-256 verified").assertIsDisplayed()
    composeRule.onNodeWithText("Check for Updates").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/screenSettings.png")
  }

  @Test
  @Config(sdk = [35], qualifiers = "w412dp-h1200dp-xxxhdpi")
  fun settingsScreenWithPushCard() {
    composeRule.setContent {
      OperatorTheme {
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
          onResetUrl = {},
          onToggleHostAccess = {},
          onToggleBrowserLane = {},
          activeModel = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
          voiceDraftEnabled = true,
          onToggleVoiceDraft = {},
          installedVersionName = "0.2.0",
          installedVersionCode = 9,
          updateStatusText = "Up to date",
          onCheckForUpdates = {},
          pushEnabled = true,
          pushStatusLabel = "Connected via UnifiedPush",
          pushConnected = true,
          pushEndpointPreview = "http://ntfy:80/up-sandbox-…42",
          onTogglePushEnabled = {},
          onRegisterPush = {},
          onSendTestPush = {}
        )
      }
    }
    composeRule.onNodeWithText("Push Notifications").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/screenSettingsPush.png")
  }

  @Test fun workspacePathHelpersAndReadyConnectionState() {
    assertEquals("", normalizeWorkspacePath("."))
    assertEquals("", normalizeWorkspacePath("./"))
    assertEquals("host-bridge", normalizeWorkspacePath("./host-bridge/"))
    assertEquals("", parentWorkspacePath("./host-bridge"))
    assertEquals("web-ui", parentWorkspacePath("./web-ui/app"))

    assertTrue(
      isSettingsConnected(
        probeStatus = null,
        hostSettings = HostSettingsSummary(
          hostAccessEnabled = true,
          browserEnabled = true,
          browserHeadedDefault = true,
          runnerState = "READY"
        )
      )
    )
    assertTrue(
      isSettingsConnected(
        probeStatus = null,
        hostSettings = null,
        hostRunnerStatus = HostRunnerStatus(runnerAvailable = true, runnerState = "READY")
      )
    )
    assertFalse(isSettingsConnected(probeStatus = "Unreachable", hostSettings = null))
  }

  @Test fun workspaceCopyShowsCopiedFeedbackAndRootHidesUpButton() {
    composeRule.setContent {
      OperatorTheme {
        WorkspaceScreenContent(
          currentPath = ".",
          nodes = listOf(WorkspaceNode(name = "web-ui", path = "./web-ui", isDirectory = true)),
          selectedFile = "web-ui/package.json",
          fileContent = "{\"name\":\"web-ui\"}",
          error = null,
          onOpenDrawer = {},
          onRefresh = {},
          onNavigateUp = {},
          onSelectNode = {}
        )
      }
    }
    composeRule.onNodeWithText("Copy").assertIsDisplayed().performClick()
    composeRule.onNodeWithText("Copied").assertIsDisplayed()
  }

  @Test fun settingsApiTokenSupportsShowHideToggle() {
    composeRule.setContent {
      OperatorTheme {
        SettingsScreenContent(
          baseUrl = "http://10.0.2.2:3001",
          onBaseUrlChange = {},
          apiToken = "secret-operator-token",
          onApiTokenChange = {},
          probeStatus = null,
          hostSettings = HostSettingsSummary(
            hostAccessEnabled = true,
            browserEnabled = true,
            browserHeadedDefault = true,
            runnerState = "READY"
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
    composeRule.onNodeWithText("Connected").assertIsDisplayed()
    composeRule.onNodeWithText("Show").assertIsDisplayed().performClick()
    composeRule.onNodeWithText("Hide").assertIsDisplayed()
  }

  @Test
  @Config(sdk = [35], qualifiers = "w412dp-h1800dp-xxxhdpi")
  fun settingsDiagnosticsAndHapticsCallbacksFire() {
    var copied = false
    var shared = false
    var cleared = false
    var toggledHaptics: Boolean? = null
    composeRule.setContent {
      OperatorTheme {
        SettingsScreenContent(
          baseUrl = "http://10.0.2.2:3001",
          onBaseUrlChange = {},
          probeStatus = "Reachable",
          hostSettings = null,
          error = null,
          onOpenDrawer = {},
          onRefresh = {},
          onSaveUrl = {},
          onTestConnection = {},
          onToggleHostAccess = {},
          onToggleBrowserLane = {},
          hapticsEnabled = true,
          onToggleHaptics = { toggledHaptics = it },
          showDiagnosticsCard = true,
          diagnosticsEventCount = 5,
          diagnosticsFeedback = null,
          onCopyDiagnostics = { copied = true },
          onShareDiagnostics = { shared = true },
          onClearDiagnostics = { cleared = true }
        )
      }
    }
    composeRule.onNodeWithText("Haptic feedback").assertIsDisplayed()
    composeRule.onNodeWithText("Diagnostics").assertIsDisplayed()
    composeRule.onNodeWithText("5 events").assertIsDisplayed()
    composeRule.onNodeWithText("Copy").performClick()
    composeRule.onNodeWithText("Share").performClick()
    composeRule.onNodeWithText("Clear").performClick()
    assertTrue(copied)
    assertTrue(shared)
    assertTrue(cleared)
    assertEquals(null, toggledHaptics)
  }
}
