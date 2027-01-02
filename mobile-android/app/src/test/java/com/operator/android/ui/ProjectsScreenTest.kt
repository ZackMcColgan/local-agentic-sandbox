package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import com.github.takahirom.roborazzi.captureRoboImage
import com.operator.android.data.DeployStatusSummary
import com.operator.android.data.ProjectBuildTask
import com.operator.android.data.ProjectDetail
import com.operator.android.data.ProjectDiffFile
import com.operator.android.data.ProjectFileEntry
import com.operator.android.data.parseDeployStatus
import com.operator.android.data.parseProjectDiff
import com.operator.android.data.parseProjectFiles
import com.operator.android.data.parseProjectTasks
import com.operator.android.data.parseProjectsDetailed
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
class ProjectsScreenTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  @Test fun parseProjectsDetailedMatchesLiveApiSchema() {
    val json = JSONObject(
      """
      {
        "projects": [
          {
            "project_id": "proj_abc123",
            "name": "local-agentic-sandbox",
            "root_path": "/workspace/local-agentic-sandbox",
            "base_branch": "develop",
            "toolchain": "node:22",
            "allowlisted": 1,
            "active_task_id": "task_99",
            "created_at": "2026-04-01T10:00:00Z",
            "updated_at": "2026-04-01T12:00:00Z"
          },
          {
            "project_id": "proj_def456",
            "name": "mobile-android",
            "root_path": "/workspace/mobile-android",
            "base_branch": "main",
            "toolchain": "gradle:8",
            "allowlisted": 0,
            "active_task_id": null
          }
        ]
      }
      """.trimIndent()
    )
    val parsed = parseProjectsDetailed(json)
    assertEquals(2, parsed.size)
    assertEquals("proj_abc123", parsed[0].id)
    assertEquals("local-agentic-sandbox", parsed[0].name)
    assertEquals("/workspace/local-agentic-sandbox", parsed[0].rootPath)
    assertEquals("develop", parsed[0].baseBranch)
    assertEquals("node:22", parsed[0].toolchain)
    assertTrue(parsed[0].allowlisted)
    assertEquals("task_99", parsed[0].activeTaskId)
    assertFalse(parsed[1].allowlisted)
    assertNull(parsed[1].activeTaskId)
  }

  @Test fun parseProjectTasksCalculatesDuration() {
    val json = JSONObject(
      """
      {
        "tasks": [
          {
            "task_id": "task_1",
            "project_id": "proj_abc123",
            "prompt": "Implement Phase 3 Builds & Projects screen",
            "status": "completed",
            "base_sha": "abc1234",
            "head_sha": "def5678",
            "branch": "feat/android-phase3-builds-projects",
            "created_at": "2026-04-01T10:00:00Z",
            "completed_at": "2026-04-01T10:02:15Z"
          }
        ]
      }
      """.trimIndent()
    )
    val parsed = parseProjectTasks(json)
    assertEquals(1, parsed.size)
    assertEquals("task_1", parsed[0].id)
    assertEquals("completed", parsed[0].status)
    assertEquals("feat/android-phase3-builds-projects", parsed[0].branch)
    assertEquals("2m 15s", parsed[0].durationLabel)
  }

  @Test fun parseProjectDiffCountsAddedAndRemovedLines() {
    val json = JSONObject(
      """
      {
        "taskId": "task_1",
        "baseSha": "abc1234",
        "files": [
          {
            "filePath": "mobile-android/app/src/main/java/com/operator/android/ui/ProjectsScreen.kt",
            "changeType": "M",
            "status": "pending",
            "diff": "--- a/ProjectsScreen.kt\n+++ b/ProjectsScreen.kt\n@@ -1,3 +1,4 @@\n context\n-old line\n+new line 1\n+new line 2"
          }
        ]
      }
      """.trimIndent()
    )
    val parsed = parseProjectDiff(json)
    assertEquals(1, parsed.size)
    assertEquals("M", parsed[0].changeType)
    assertEquals(2, parsed[0].addedLines)
    assertEquals(1, parsed[0].removedLines)
  }

  @Test fun parseProjectFilesParsesTreeEntries() {
    val json = JSONObject(
      """
      {
        "tree": [
          { "name": "src", "path": "src", "type": "directory" },
          { "name": "build.gradle.kts", "path": "app/build.gradle.kts", "type": "file", "size": 2400 }
        ]
      }
      """.trimIndent()
    )
    val parsed = parseProjectFiles(json)
    assertEquals(2, parsed.size)
    assertTrue(parsed[0].isDirectory)
    assertFalse(parsed[1].isDirectory)
    assertEquals(2400L, parsed[1].size)
  }

  @Test fun parseDeployStatusHandlesRecordAndEmptyPayload() {
    assertNull(parseDeployStatus(JSONObject("{}")))
    val json = JSONObject(
      """
      {
        "selfDeployEnabled": true,
        "deploySuspended": false,
        "deployRecord": {
          "status": "deployed",
          "targetImage": "operator/web-ui:2026.04.01",
          "suspended": false,
          "updatedAt": "2026-04-01T14:22:00Z"
        },
        "deployHistory": [
          {
            "deployId": "dep_1",
            "timestamp": "2026-04-01T14:22:00Z",
            "branchName": "develop",
            "status": "deployed"
          }
        ]
      }
      """.trimIndent()
    )
    val parsed = parseDeployStatus(json)
    assertNotNull(parsed)
    assertEquals("deployed", parsed!!.status)
    assertEquals("operator/web-ui:2026.04.01", parsed.service)
    assertEquals("2026-04-01T14:22:00Z", parsed.timestamp)
    assertEquals(1, parsed.historyCount)
  }

  @Test fun projectsListScreenRendersAndCapturesS24Snapshot() {
    composeRule.setContent {
      OperatorTheme {
        BuildsProjectsScreenContent(
          projects = sampleProjects(),
          deployStatus = DeployStatusSummary(
            selfDeployEnabled = true,
            deploySuspended = false,
            status = "deployed",
            service = "operator/web-ui:0.4.2",
            timestamp = "2026-04-01T14:22:00Z",
            branchName = "develop",
            detail = "Rollout verified · HTTP 200 on gateway & threads",
            historyCount = 4
          ),
          loading = false,
          error = null
        )
      }
    }

    composeRule.onNodeWithText("Builds & Projects").assertIsDisplayed()
    composeRule.onNodeWithText("+ Project").assertIsDisplayed()
    composeRule.onNodeWithText("Deploy Pipeline").assertIsDisplayed()
    composeRule.onNodeWithText("operator/web-ui:0.4.2").assertIsDisplayed()
    composeRule.onNodeWithText("local-agentic-sandbox").assertIsDisplayed()
    composeRule.onNodeWithText("Allowlisted").assertIsDisplayed()
    composeRule.onNodeWithText("mobile-android").assertIsDisplayed()
    composeRule.onNodeWithText("Restricted").assertIsDisplayed()

    composeRule.onRoot().captureRoboImage("src/test/snapshots/projects_s24.png")
  }

  @Test fun projectDetailTabsAndDiffExpansionAndS24Snapshot() {
    composeRule.setContent {
      OperatorTheme {
        var tab by remember { mutableStateOf(ProjectDetailTab.Tasks) }
        BuildsProjectsScreenContent(
          projects = sampleProjects(),
          deployStatus = null,
          loading = false,
          error = null,
          selectedProject = sampleProjects().first(),
          selectedTab = tab,
          tasks = sampleTasks(),
          diffs = sampleDiffs(),
          files = sampleFiles(),
          onSelectTab = { tab = it }
        )
      }
    }

    // Builds / Tasks tab visible initially
    composeRule.onNodeWithText("Builds / Tasks").assertIsDisplayed()
    composeRule.onNodeWithText("Wire Phase 3 Builds & Projects screen to live API").assertIsDisplayed()
    composeRule.onNodeWithText("2m 15s").assertIsDisplayed()

    // Capture S24 detail snapshot on the Builds / Tasks tab
    composeRule.onRoot().captureRoboImage("src/test/snapshots/projects_detail_s24.png")

    // Switch to Diffs tab and expand unified diff viewer
    composeRule.onNodeWithText("Diffs").performClick()
    composeRule.onNodeWithText("ui/ProjectsScreen.kt").assertIsDisplayed()
    composeRule.onNodeWithText("+42").assertIsDisplayed()
    composeRule.onNodeWithText("-6").assertIsDisplayed()
    composeRule.onNodeWithText("ui/ProjectsScreen.kt").performClick()
    composeRule.onNodeWithText("+fun ProjectsScreen(repository: OperatorRepository)").assertIsDisplayed()

    // Switch to Files tab
    composeRule.onNodeWithText("Files").performClick()
    composeRule.onNodeWithText("DIR").assertIsDisplayed()
    composeRule.onNodeWithText("FILE").assertIsDisplayed()
    composeRule.onNodeWithText("app/build.gradle.kts").assertIsDisplayed()
  }

  @Test fun addProjectDialogSubmitsNewProject() {
    var submitted: Triple<String, String, String>? = null
    composeRule.setContent {
      OperatorTheme {
        var showDialog by remember { mutableStateOf(false) }
        BuildsProjectsScreenContent(
          projects = sampleProjects(),
          deployStatus = null,
          loading = false,
          error = null,
          showAddDialog = showDialog,
          onOpenAddDialog = { showDialog = true },
          onDismissAddDialog = { showDialog = false },
          onCreateProject = { name, rootPath, baseBranch ->
            submitted = Triple(name, rootPath, baseBranch)
            showDialog = false
          }
        )
      }
    }

    composeRule.onNodeWithText("+ Project").performClick()
    composeRule.onNodeWithText("Add Project").assertIsDisplayed()
    composeRule.onNodeWithText("Project Name").performTextInput("operator-cli")
    composeRule.onNodeWithText("Root Path").performTextInput("/workspace/operator-cli")
    composeRule.onNodeWithText("Add").performClick()

    assertEquals(Triple("operator-cli", "/workspace/operator-cli", "develop"), submitted)
  }

  private fun sampleProjects(): List<ProjectDetail> = listOf(
    ProjectDetail(
      id = "proj_1",
      name = "local-agentic-sandbox",
      rootPath = "/workspace/local-agentic-sandbox",
      baseBranch = "develop",
      toolchain = "node:22",
      allowlisted = true
    ),
    ProjectDetail(
      id = "proj_2",
      name = "mobile-android",
      rootPath = "/workspace/mobile-android",
      baseBranch = "main",
      toolchain = "gradle:8",
      allowlisted = false
    )
  )

  private fun sampleTasks(): List<ProjectBuildTask> = listOf(
    ProjectBuildTask(
      id = "task_1",
      projectId = "proj_1",
      prompt = "Wire Phase 3 Builds & Projects screen to live API",
      status = "completed",
      branch = "feat/android-phase3-builds-projects",
      createdAt = "2026-04-01T10:00:00Z",
      completedAt = "2026-04-01T10:02:15Z",
      durationLabel = "2m 15s"
    ),
    ProjectBuildTask(
      id = "task_2",
      projectId = "proj_1",
      prompt = "Verify Roborazzi S24 snapshots and lint checks",
      status = "running",
      branch = "feat/android-phase3-builds-projects",
      createdAt = "2026-04-01T10:05:00Z"
    )
  )

  private fun sampleDiffs(): List<ProjectDiffFile> = listOf(
    ProjectDiffFile(
      filePath = "ui/ProjectsScreen.kt",
      changeType = "M",
      status = "pending",
      addedLines = 42,
      removedLines = 6,
      diff = """
        --- a/ui/ProjectsScreen.kt
        +++ b/ui/ProjectsScreen.kt
        @@ -1,2 +1,3 @@
        -fun ProjectsScreenStub()
        +fun ProjectsScreen(repository: OperatorRepository)
      """.trimIndent()
    )
  )

  private fun sampleFiles(): List<ProjectFileEntry> = listOf(
    ProjectFileEntry(name = "src", path = "app/src", isDirectory = true),
    ProjectFileEntry(name = "build.gradle.kts", path = "app/build.gradle.kts", isDirectory = false, size = 2480L)
  )
}
