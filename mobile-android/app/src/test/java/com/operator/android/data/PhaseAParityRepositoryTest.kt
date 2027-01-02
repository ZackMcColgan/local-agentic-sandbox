package com.operator.android.data

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class PhaseAParityRepositoryTest {
  @Test
  fun parseNotificationSettings_readsNestedTelegramStatus() {
    val json = JSONObject(
      """
      {
        "enabled": true,
        "configured": true,
        "telegram": {
          "enabled": true,
          "configured": true,
          "status": "Active"
        }
      }
      """.trimIndent()
    )
    val parsed = parseNotificationSettings(json)
    assertTrue(parsed.enabled)
    assertTrue(parsed.configured)
    assertEquals("telegram", parsed.channel)
    assertEquals("Active", parsed.statusText)
  }

  @Test
  fun parseNotificationSettings_handlesUnconfiguredDefaults() {
    val parsed = parseNotificationSettings(JSONObject("{}"))
    assertFalse(parsed.enabled)
    assertFalse(parsed.configured)
    assertEquals("Not configured on server", parsed.statusText)
  }

  @Test
  fun parseHostRunnerStatus_detectsShaDrift() {
    val json = JSONObject(
      """
      {
        "hostAccess": true,
        "runnerState": "READY",
        "runnerAvailable": true,
        "expectedSha": "aaa111",
        "actualSha": "bbb222",
        "expectedContractSha": "ccc333",
        "actualContractSha": "ccc333"
      }
      """.trimIndent()
    )
    val status = parseHostRunnerStatus(json)
    assertTrue(status.hostAccess)
    assertEquals("READY", status.runnerState)
    assertTrue(status.runnerAvailable)
    assertTrue(status.hasShaDrift)
    assertFalse(status.hasContractDrift)
  }

  @Test
  fun parseTraceSessionsResponse_parsesListAndSingleSession() {
    val listJson = JSONObject(
      """
      {
        "sessions": [
          {
            "sessionId": "turn_1",
            "threadId": "t1",
            "status": "completed",
            "durationMs": 420,
            "spans": [{"spanId": "s1", "name": "agent.turn", "status": "ok", "durationMs": 420}]
          }
        ]
      }
      """.trimIndent()
    )
    val list = parseTraceSessionsResponse(listJson)
    assertEquals(1, list.size)
    assertEquals("turn_1", list[0].sessionId)
    assertEquals("t1", list[0].threadId)
    assertEquals(1, list[0].spans.size)

    val singleJson = JSONObject("""{"session": {"sessionId": "turn_2", "status": "ok"}}""")
    val single = parseTraceSessionsResponse(singleJson)
    assertEquals(1, single.size)
    assertEquals("turn_2", single[0].sessionId)
  }

  @Test
  fun parseProjectBrowseResponse_parsesEntries() {
    val json = JSONObject(
      """
      {
        "allowedRoot": "/workspace",
        "currentPath": "/workspace/projects",
        "relPath": "projects",
        "isAtRoot": false,
        "parentPath": "/workspace",
        "items": [
          {"name": "demo", "path": "/workspace/projects/demo", "relPath": "projects/demo", "isGitRepo": true, "defaultBranch": "main", "toolchain": "node:22"}
        ]
      }
      """.trimIndent()
    )
    val browse = parseProjectBrowseResponse(json)
    assertEquals("/workspace", browse.allowedRoot)
    assertFalse(browse.isAtRoot)
    assertEquals("/workspace", browse.parentPath)
    assertEquals(1, browse.items.size)
    assertTrue(browse.items[0].isGitRepo)
  }

  @Test
  fun parseOvernightTasksResponse_parsesTaskFields() {
    val json = JSONObject(
      """
      {
        "tasks": [
          {"taskId": "task-1", "goal": "Fix build", "status": "parked", "branch": "feat/fix", "parkedReason": "timeout"}
        ]
      }
      """.trimIndent()
    )
    val tasks = parseOvernightTasksResponse(json)
    assertEquals(1, tasks.size)
    assertEquals("task-1", tasks[0].taskId)
    assertEquals("timeout", tasks[0].parkedReason)
    assertNull(tasks[0].threadId)
  }

  @Test
  fun builders_emitExpectedJson() {
    val skillPayload = buildSkillActionPayload("approve", "cand-1", title = "Lint", description = "Run lint")
    assertEquals("approve", skillPayload.getString("action"))
    assertEquals("cand-1", skillPayload.getString("candidateId"))
    assertEquals("Lint", skillPayload.getString("title"))
    assertEquals("Run lint", skillPayload.getString("solutionSummary"))

    val boardPatch = buildBoardPatchPayload("b-1", status = "queued", title = "Updated")
    assertEquals("b-1", boardPatch.getString("id"))
    assertEquals("queued", boardPatch.getString("status"))
    assertEquals("Updated", boardPatch.getString("title"))
    assertFalse(boardPatch.has("brief"))
  }
}
