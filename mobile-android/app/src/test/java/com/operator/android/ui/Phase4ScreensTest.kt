package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.github.takahirom.roborazzi.captureRoboImage
import com.operator.android.data.MemoryItem
import com.operator.android.data.MemorySettingsSummary
import com.operator.android.data.ScheduleItem
import com.operator.android.data.SchedulerHealth
import com.operator.android.data.SkillItem
import com.operator.android.data.parseMemoriesResponse
import com.operator.android.data.parseMemorySettingsResponse
import com.operator.android.data.parseSchedulerHealthResponse
import com.operator.android.data.parseSchedulesResponse
import com.operator.android.data.parseSkillsResponse
import org.json.JSONObject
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
class Phase4ScreensTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  @Test fun parsesSchedulesAndHealthPayloads() {
    val schedulesJson = JSONObject(
      """
      {
        "schedules": [
          {
            "id": "sched-1",
            "cronExpression": "0 8 * * *",
            "taskDescription": "Generate morning engineering digest",
            "enabled": true,
            "createdAt": "2026-01-01T00:00:00Z",
            "lastRun": "2026-01-02T08:00:00Z",
            "nextRun": "2026-01-03T08:00:00Z",
            "failureCount": 0
          },
          {
            "id": "sched-2",
            "cronExpression": "*/30 * * * *",
            "taskDescription": "Audit ROCm GPU health and queue depth",
            "enabled": false,
            "nextRun": "2026-01-02T08:30:00Z"
          }
        ]
      }
      """.trimIndent()
    )
    val parsedSchedules = parseSchedulesResponse(schedulesJson)
    assertEquals(2, parsedSchedules.size)
    assertEquals("sched-1", parsedSchedules[0].id)
    assertEquals("0 8 * * *", parsedSchedules[0].cronExpression)
    assertTrue(parsedSchedules[0].enabled)
    assertFalse(parsedSchedules[1].enabled)

    val healthJson = JSONObject(
      """
      {
        "status": "healthy",
        "daemon": { "active": true, "pid": 4210, "lastTick": "2026-01-02T08:05:00Z", "stale": false },
        "scheduler": { "active": false, "scheduleId": "", "lastHeartbeat": "" },
        "schedules": { "total": 2, "enabled": 1, "nextRun": "2026-01-03T08:00:00Z" }
      }
      """.trimIndent()
    )
    val health = parseSchedulerHealthResponse(healthJson)
    assertEquals("healthy", health.status)
    assertTrue(health.daemonActive)
    assertEquals(4210, health.daemonPid)
    assertEquals(2, health.totalSchedules)
    assertEquals(1, health.enabledSchedules)
    assertEquals("2026-01-03T08:00:00Z", health.nextRun)
  }

  @Test fun parsesSkillsMemoriesAndMemorySettingsPayloads() {
    val skillsJson = JSONObject(
      """
      {
        "pendingCount": 1,
        "allCandidates": [
          {
            "id": "gradle-roborazzi",
            "title": "Roborazzi S24 Snapshot Gate",
            "pattern": "android-ui-testing",
            "occurrences": 4,
            "solutionSummary": "Run recordRoborazziDebug with w412dp-h915dp-xxxhdpi qualifiers.",
            "status": "approved",
            "skillMd": "# Roborazzi S24 Snapshot Gate\nAlways pin SDK 35."
          }
        ],
        "activeSkills": [
          "skill-gradle-roborazzi-roborazzi-s24-snapshot-gate.md",
          "skill-api-hardening.md"
        ],
        "flywheelSkills": [
          {
            "skillId": "fw-01",
            "name": "Atomic File Writes",
            "description": "Use temp-file + rename for runtime JSON stores.",
            "domain": "backend",
            "patternTemplate": "Write to .tmp then rename atomically.",
            "sourceTaskId": "task-99",
            "confidenceScore": 0.94,
            "createdAt": "2026-01-01T12:00:00Z",
            "useCount": 6
          }
        ]
      }
      """.trimIndent()
    )
    val skills = parseSkillsResponse(skillsJson)
    assertEquals(3, skills.size)
    assertEquals("Roborazzi S24 Snapshot Gate", skills[0].name)
    assertEquals("approved", skills[0].source)
    assertEquals("Atomic File Writes", skills[1].name)
    assertEquals("flywheel", skills[1].source)
    assertEquals("active", skills[2].source)
    assertEquals(1, filterSkills(skills, "roborazzi").size)

    val memoryJson = JSONObject(
      """
      {
        "facts": [
          {
            "id": "fact-1",
            "key": "default_branch",
            "value": "Target develop for all local-agentic-sandbox PRs.",
            "updatedAt": "2026-01-02T03:00:00Z"
          },
          {
            "id": "fact-2",
            "key": "android_device",
            "value": "Primary verification target is Samsung Galaxy S24 (w412dp-h915dp-xxxhdpi).",
            "updatedAt": "2026-01-02T03:10:00Z"
          }
        ]
      }
      """.trimIndent()
    )
    val memories = parseMemoriesResponse(memoryJson)
    assertEquals(2, memories.size)
    assertEquals("default_branch", memories[0].key)
    assertEquals(1, filterMemories(memories, "galaxy s24").size)

    val settingsJson = JSONObject(
      """
      {
        "text": "Prefer concise PR summaries and run lintDebug before pushing.",
        "updatedAt": "2026-01-02T03:15:00Z"
      }
      """.trimIndent()
    )
    val memSettings = parseMemorySettingsResponse(settingsJson)
    assertTrue(memSettings.memoryEnabled)
    assertEquals(2000, memSettings.maxChars)
    assertTrue(memSettings.text.contains("lintDebug"))
  }

  @Test fun drawerDestinationsIncludePhase4Screens() {
    assertTrue("Schedules" in DrawerNavItems)
    assertTrue("Skills" in DrawerNavItems)
    assertTrue("Memory" in DrawerNavItems)
  }

  @Test fun schedulesScreenUiAndS24Snapshot() {
    var triggeredId: String? = null
    var deletedId: String? = null
    composeRule.setContent {
      OperatorTheme {
        SchedulesScreenContent(
          schedules = listOf(
            ScheduleItem(
              id = "sched-morning",
              name = "Morning PR & CI Digest",
              cronExpression = "0 8 * * *",
              taskDescription = "Review overnight branches, summarize CI results, and post morning report.",
              enabled = true,
              lastRun = "Today 08:00",
              nextRun = "Tomorrow 08:00"
            ),
            ScheduleItem(
              id = "sched-rocm",
              name = "ROCm Thermal & KV Cache Check",
              cronExpression = "*/30 * * * *",
              taskDescription = "Verify llama.cpp server health, KV cache hit rate, and GPU memory headroom.",
              enabled = true,
              lastRun = "14m ago",
              nextRun = "In 16m"
            ),
            ScheduleItem(
              id = "sched-cleanup",
              name = "Stale Worktree Prune",
              cronExpression = "0 3 * * 0",
              taskDescription = "List merged worktrees older than 7 days for owner approval.",
              enabled = false,
              lastRun = "Last Sun",
              nextRun = "Paused"
            )
          ),
          health = SchedulerHealth(
            status = "healthy",
            daemonActive = true,
            daemonPid = 1842,
            totalSchedules = 3,
            enabledSchedules = 2,
            nextRun = "In 16m"
          ),
          loading = false,
          error = null,
          feedback = null,
          onOpenDrawer = {},
          onRefresh = {},
          onCreateSchedule = { _, _ -> },
          onToggleSchedule = { _, _ -> },
          onRunNow = { triggeredId = it.id },
          onDeleteSchedule = { deletedId = it.id }
        )
      }
    }

    composeRule.onNodeWithText("Schedules").assertIsDisplayed()
    composeRule.onNodeWithText("+ Schedule").assertIsDisplayed()
    composeRule.onNodeWithText("Healthy").assertIsDisplayed()
    composeRule.onNodeWithText("2 active / 3 total jobs").assertIsDisplayed()
    composeRule.onNodeWithText("Morning PR & CI Digest").assertIsDisplayed()
    composeRule.onNodeWithText("0 8 * * *").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/schedules_s24.png")

    composeRule.onAllNodesWithText("Run now")[0].performClick()
    assertEquals("sched-morning", triggeredId)
    composeRule.onNodeWithContentDescription("Delete schedule Morning PR & CI Digest").performClick()
    assertEquals("sched-morning", deletedId)
  }

  @Test fun skillsScreenUiAndS24Snapshot() {
    val sampleSkills = listOf(
      SkillItem(
        id = "gradle-roborazzi",
        name = "Roborazzi S24 Snapshot Gate",
        description = "Capture and verify Galaxy S24 OLED Compose snapshots before merging Android UI changes.",
        source = "approved",
        category = "android-ui",
        content = "# Roborazzi S24 Snapshot Gate\n\nRun `:app:recordRoborazziDebug` with `@Config(sdk = [35], qualifiers = \"w412dp-h915dp-xxxhdpi\")`.",
        tags = listOf("approved", "android", "roborazzi"),
        metadata = mapOf("ID" to "gradle-roborazzi", "Status" to "approved", "Occurrences" to "4")
      ),
      SkillItem(
        id = "fw-atomic",
        name = "Atomic JSON Persistence",
        description = "Write runtime settings via temp file + atomic rename with Windows fallback.",
        source = "flywheel",
        category = "backend",
        content = "Always use `atomicWriteFileSync(filePath, payload, 0o660)` for PVC state.",
        tags = listOf("flywheel", "backend"),
        metadata = mapOf("Source" to "flywheel", "Confidence" to "94%", "Uses" to "6")
      ),
      SkillItem(
        id = "sse-reconnect",
        name = "SSE Stream Reconnect",
        description = "Resume live thread deltas cleanly after background/foreground transitions.",
        source = "pending",
        category = "mobile-sync",
        content = "Replay missed sequence IDs via GET /api/threads/:id/history.",
        tags = listOf("pending", "sse"),
        metadata = mapOf("ID" to "sse-reconnect", "Status" to "pending")
      )
    )

    composeRule.setContent {
      OperatorTheme {
        SkillsScreenContent(
          skills = sampleSkills,
          loading = false,
          error = null,
          onOpenDrawer = {},
          onRefresh = {}
        )
      }
    }

    composeRule.onNodeWithText("Skills").assertIsDisplayed()
    composeRule.onNodeWithText("Roborazzi S24 Snapshot Gate").assertIsDisplayed()
    composeRule.onNodeWithText("Atomic JSON Persistence").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/skills_s24.png")

    // Tap a skill card -> ModalBottomSheet shows full instructions & metadata
    composeRule.onNodeWithText("Roborazzi S24 Snapshot Gate").performClick()
    composeRule.onNodeWithText("Instructions").assertIsDisplayed()
    composeRule.onNodeWithText("Metadata").assertIsDisplayed()
  }

  @Test fun memoryScreenUiAndS24Snapshot() {
    var deletedKey: String? = null
    composeRule.setContent {
      OperatorTheme {
        MemoryScreenContent(
          memories = listOf(
            MemoryItem(
              id = "fact-1",
              key = "default_branch",
              value = "Always branch from develop and run lintDebug + unit tests before committing.",
              updatedAt = "2026-01-02 03:10 UTC",
              category = "standing fact"
            ),
            MemoryItem(
              id = "fact-2",
              key = "oled_palette",
              value = "Use #000000 background, #111111 cards, #262626 hairlines, and #10B981 mint accent.",
              updatedAt = "2026-01-02 02:45 UTC",
              category = "design"
            ),
            MemoryItem(
              id = "fact-3",
              key = "primary_device",
              value = "Samsung Galaxy S24 (w412dp-h915dp-xxxhdpi, Android 15 / SDK 35).",
              updatedAt = "2026-01-01 22:15 UTC",
              category = "qa"
            )
          ),
          memorySettings = MemorySettingsSummary(
            text = "Keep PR summaries concise. Never commit runtime PVC files or credentials.",
            updatedAt = "2026-01-02T03:15:00Z",
            memoryEnabled = true,
            maxChars = 2000
          ),
          loading = false,
          error = null,
          feedback = null,
          onOpenDrawer = {},
          onRefresh = {},
          onToggleMemoryEnabled = {},
          onSaveOwnerMemory = {},
          onAddMemory = { _, _ -> },
          onDeleteMemory = { deletedKey = it.key }
        )
      }
    }

    composeRule.onNodeWithText("Memory").assertIsDisplayed()
    composeRule.onNodeWithText("+ Memory").assertIsDisplayed()
    composeRule.onNodeWithText("Owner Memory").assertIsDisplayed()
    composeRule.onNodeWithText("default_branch").assertIsDisplayed()
    composeRule.onNodeWithText("oled_palette").assertIsDisplayed()
    composeRule.onRoot().captureRoboImage("src/test/snapshots/memory_s24.png")

    composeRule.onNodeWithContentDescription("Delete memory default_branch").performClick()
    assertEquals("default_branch", deletedKey)
  }
}
