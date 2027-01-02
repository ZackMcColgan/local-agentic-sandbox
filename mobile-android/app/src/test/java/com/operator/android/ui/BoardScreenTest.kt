package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import com.github.takahirom.roborazzi.captureRoboImage
import com.operator.android.data.BoardControlState
import com.operator.android.data.BoardFilter
import com.operator.android.data.BoardOverview
import com.operator.android.data.BoardTask
import com.operator.android.data.buildBoardControlPayload
import com.operator.android.data.buildBoardIntakePayload
import com.operator.android.data.parseBoardControlState
import com.operator.android.data.parseBoardOverview
import com.operator.android.data.parseReviewerAuditEntries
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
class BoardScreenTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  private fun sampleOverview(): BoardOverview = BoardOverview(
    tasks = listOf(
      BoardTask(
        id = "item-1",
        key = "ITEM-41",
        title = "Wire Android Phase 3 Board screen",
        status = "working",
        brief = "Connect live /api/board, control, drain, and intake endpoints with OLED #111111 cards.",
        priority = "high",
        stage = "implement",
        branch = "feat/android-phase3-board",
        prNumber = 148,
        dependencies = listOf("ITEM-40"),
        nextStep = "Run Roborazzi S24 snapshot and lintDebug"
      ),
      BoardTask(
        id = "item-2",
        key = "ITEM-42",
        title = "Add reviewer audit badge to Morning Report",
        status = "queued",
        brief = "Surface shadow reviewer agreement metrics from /api/board/reviewer-audit.",
        priority = "normal",
        sprint = "S4"
      ),
      BoardTask(
        id = "item-3",
        key = "ITEM-39",
        title = "Harden host bridge token middleware",
        status = "done",
        brief = "Require X-Operator-Token on all state-mutating routes.",
        branch = "fix/host-token-auth",
        prNumber = 142
      ),
      BoardTask(
        id = "item-4",
        key = "ITEM-40",
        title = "Retry flaky browser handoff E2E",
        status = "needs-attention",
        brief = "Headed Chromium takeover timed out under low VRAM pressure.",
        parkedReason = "Waiting for VRAM budget rebalance",
        needsAttention = true,
        priority = "high"
      )
    ),
    control = BoardControlState(
      state = "running",
      drainBudget = 4,
      stopAtBoundary = false
    )
  )

  @Test fun parsesLiveBoardAndControlJson() {
    val boardJson = JSONObject(
      """
      {
        "items": [
          {
            "id": "b1",
            "key": "ITEM-10",
            "title": "Build board API client",
            "brief": "Add fetchBoardOverview and controlBoard",
            "status": "working",
            "sprint": "S3",
            "dependencies": ["ITEM-9"],
            "evidence": { "prNumber": 151 },
            "handoff": {
              "state": "review",
              "branch": "feat/board-ext",
              "nextStep": "Merge after CI"
            }
          },
          {
            "id": "b2",
            "key": "ITEM-11",
            "title": "Parked retry item",
            "brief": "Needs manual attention",
            "status": "parked",
            "parkedReason": "Flaky test",
            "needsAttention": true
          }
        ],
        "quarantinedFile": null
      }
      """.trimIndent()
    )
    val controlJson = JSONObject(
      """
      {
        "control": {
          "state": "paused",
          "drainBudget": 3,
          "stopAtBoundary": true,
          "lastAction": "pause"
        }
      }
      """.trimIndent()
    )

    val overview = parseBoardOverview(boardJson, controlJson)
    assertEquals(2, overview.tasks.size)
    assertEquals("paused", overview.control.state)
    assertTrue(overview.control.isPaused)
    assertFalse(overview.control.isRunning)
    assertEquals(3, overview.control.drainBudget)
    assertTrue(overview.control.stopAtBoundary)

    val first = overview.tasks[0]
    assertEquals("ITEM-10", first.key)
    assertEquals("review", first.stage)
    assertEquals("feat/board-ext", first.branch)
    assertEquals(151, first.prNumber)
    assertEquals(listOf("ITEM-9"), first.dependencies)
    assertEquals("Merge after CI", first.nextStep)
    assertEquals(BoardFilter.Active, first.category())

    val second = overview.tasks[1]
    assertEquals(BoardFilter.Failed, second.category())
    assertEquals("Flaky test", second.parkedReason)
    assertEquals(1, overview.counts.active)
    assertEquals(1, overview.counts.failed)
    assertEquals(0, overview.counts.queued)
    assertEquals(0, overview.counts.done)
  }

  @Test fun parsesAlternateTasksVariantAndReviewerAudit() {
    val altBoardJson = JSONObject(
      """
      {
        "tasks": [
          {
            "taskId": "t-99",
            "name": "Fallback shape task",
            "description": "Parsed from alternate fields",
            "status": "completed",
            "priority": "low",
            "branch": "chore/cleanup",
            "pr_number": 77
          }
        ],
        "control": { "state": "running" }
      }
      """.trimIndent()
    )
    val overview = parseBoardOverview(altBoardJson)
    assertEquals(1, overview.tasks.size)
    val task = overview.tasks.first()
    assertEquals("t-99", task.id)
    assertEquals("Fallback shape task", task.title)
    assertEquals("Parsed from alternate fields", task.brief)
    assertEquals("low", task.priority)
    assertEquals("chore/cleanup", task.branch)
    assertEquals(77, task.prNumber)
    assertEquals(BoardFilter.Done, task.category())
    assertTrue(overview.control.isRunning)

    val auditJson = JSONObject(
      """
      {
        "ledger": {
          "entries": [
            {
              "prNumber": 148,
              "headSha": "abc1234",
              "reviewerVerdict": "PASS",
              "driverVerdict": "PASS",
              "agreed": true
            },
            {
              "prNumber": 149,
              "headSha": "def5678",
              "reviewerVerdict": "NO_VERDICT",
              "driverVerdict": null,
              "agreed": null
            }
          ]
        }
      }
      """.trimIndent()
    )
    val audit = parseReviewerAuditEntries(auditJson)
    assertEquals(2, audit.size)
    assertEquals(148, audit[0].prNumber)
    assertEquals("PASS", audit[0].reviewerVerdict)
    assertEquals(true, audit[0].agreed)
    assertNull(audit[1].driverVerdict)
    assertNull(audit[1].agreed)
  }

  @Test fun buildsValidControlAndIntakePayloads() {
    val ctrl = buildBoardControlPayload("cancel", taskId = "item-1")
    assertEquals("stop", ctrl.getString("action"))
    assertEquals("item-1", ctrl.getString("taskId"))

    val resumeCtrl = buildBoardControlPayload("retry", taskId = "item-4")
    assertEquals("start", resumeCtrl.getString("action"))
    assertEquals("item-4", resumeCtrl.getString("taskId"))

    val parsedDefault = parseBoardControlState(null)
    assertEquals("stopped", parsedDefault.state)

    val intake = buildBoardIntakePayload(
      title = "Add GPU metrics",
      brief = "Show VRAM utilization in header",
      priority = "high"
    )
    assertEquals("confirm", intake.getString("action"))
    val items = intake.getJSONArray("items")
    assertEquals(1, items.length())
    val item = items.getJSONObject(0)
    assertEquals("Add GPU metrics", item.getString("title"))
    assertTrue(item.getString("brief").contains("[Priority: high]"))
    assertTrue(item.getJSONArray("fileAllowlist").length() > 0)
    assertTrue(item.getJSONArray("acceptanceCriteria").length() > 0)
  }

  @Test fun filterChipsFilterTasks() {
    val overview = sampleOverview()
    composeRule.setContent {
      OperatorTheme {
        var filter by remember { mutableStateOf(BoardFilter.All) }
        BoardScreenBody(
          overview = overview,
          loading = false,
          error = null,
          selectedFilter = filter,
          onSelectFilter = { filter = it },
          onOpenDrawer = {},
          onRefresh = {},
          onTogglePauseResume = {},
          onDrain = {},
          onSubmitIntake = { _, _, _ -> },
          onTaskAction = { _, _ -> }
        )
      }
    }

    composeRule.onNodeWithText("ITEM-41").assertIsDisplayed()
    composeRule.onNodeWithText("ITEM-42").assertIsDisplayed()

    composeRule.onNodeWithTag("board_filter_failed").performClick()
    composeRule.onNodeWithText("ITEM-40").assertIsDisplayed()
    composeRule.onNodeWithText("ITEM-41").assertDoesNotExist()
  }

  @Test fun emptyAndErrorStatesRender() {
    composeRule.setContent {
      OperatorTheme {
        BoardScreenBody(
          overview = BoardOverview(),
          loading = false,
          error = "HTTP 503: Board unavailable",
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
    }

    composeRule.onNodeWithText("HTTP 503: Board unavailable").assertIsDisplayed()
    composeRule.onNodeWithText("No tasks on the board").assertIsDisplayed()
  }

  @Test fun intakeDialogSubmitsNewTask() {
    var submittedTitle: String? = null
    var submittedBrief: String? = null
    var submittedPriority: String? = null

    composeRule.setContent {
      OperatorTheme {
        BoardScreenBody(
          overview = BoardOverview(),
          loading = false,
          error = null,
          selectedFilter = BoardFilter.All,
          onSelectFilter = {},
          onOpenDrawer = {},
          onRefresh = {},
          onTogglePauseResume = {},
          onDrain = {},
          onSubmitIntake = { title, brief, priority ->
            submittedTitle = title
            submittedBrief = brief
            submittedPriority = priority
          },
          onTaskAction = { _, _ -> }
        )
      }
    }

    composeRule.onNodeWithTag("board_new_task_btn").performClick()
    composeRule.onNodeWithText("New Board Task").assertIsDisplayed()
    composeRule.onNodeWithTag("board_intake_title").performTextReplacement("Audit board drain")
    composeRule.onNodeWithTag("board_intake_brief").performTextReplacement("Verify mutex and budget cap.")
    composeRule.onNodeWithTag("board_intake_submit").performClick()

    assertEquals("Audit board drain", submittedTitle)
    assertEquals("Verify mutex and budget cap.", submittedBrief)
    assertEquals("normal", submittedPriority)
  }

  @Test fun detailSheetShowsMetadataAndTriggersAction() {
    var actionTaskId: String? = null
    var actionName: String? = null
    val overview = sampleOverview()

    composeRule.setContent {
      OperatorTheme {
        BoardScreenBody(
          overview = overview,
          loading = false,
          error = null,
          selectedFilter = BoardFilter.All,
          onSelectFilter = {},
          onOpenDrawer = {},
          onRefresh = {},
          onTogglePauseResume = {},
          onDrain = {},
          onSubmitIntake = { _, _, _ -> },
          onTaskAction = { task, action ->
            actionTaskId = task.id
            actionName = action
          }
        )
      }
    }

    composeRule.onNodeWithText("ITEM-41").performClick()
    composeRule.onNodeWithText("Run Roborazzi S24 snapshot and lintDebug").assertIsDisplayed()
    composeRule.onNodeWithText("Cancel Task").performClick()

    assertEquals("item-1", actionTaskId)
    assertEquals("stop", actionName)
  }

  @Test fun captureBoardS24Screenshot() {
    composeRule.setContent {
      OperatorTheme {
        BoardScreenBody(
          overview = sampleOverview(),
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
    }

    composeRule.onNodeWithText("Board").assertIsDisplayed()
    composeRule.onNodeWithText("ITEM-41").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/board_s24.png")
  }
}
