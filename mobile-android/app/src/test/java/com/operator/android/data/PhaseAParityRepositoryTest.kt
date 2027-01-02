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
        "lastResult": {
          "event": "task.completed",
          "ok": false,
          "at": "2027-01-01T22:34:06.437Z",
          "errorSummary": "The operation was aborted due to timeout"
        },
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
    assertEquals("task.completed", parsed.lastResultEvent)
    assertEquals(false, parsed.lastResultOk)
    assertEquals("The operation was aborted due to timeout", parsed.lastResultError)
    assertEquals("2027-01-01T22:34:06.437Z", parsed.lastResultAt)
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
            "traceId": "abcdef0123456789",
            "threadId": "t1",
            "startTime": 1767350000000,
            "totalDurationMs": 420,
            "spans": [{"spanId": "s1", "name": "agent.turn", "status": "ok", "durationMs": 420}]
          }
        ]
      }
      """.trimIndent()
    )
    val list = parseTraceSessionsResponse(listJson)
    assertEquals(1, list.size)
    assertEquals("turn_1", list[0].sessionId)
    assertEquals("abcdef0123456789", list[0].traceId)
    assertEquals("t1", list[0].threadId)
    assertEquals(420L, list[0].durationMs)
    assertTrue(list[0].startedAt?.contains("T") == true)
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
          {
            "taskId": "task-1",
            "goal": "Fix build",
            "status": "parked",
            "branch": "feat/fix",
            "parkedReason": "timeout",
            "ambiguityFlags": [
              {"id": "flag-1", "judgmentCall": "Skip legacy migration?", "reviewed": false}
            ]
          }
        ]
      }
      """.trimIndent()
    )
    val tasks = parseOvernightTasksResponse(json)
    assertEquals(1, tasks.size)
    assertEquals("task-1", tasks[0].taskId)
    assertEquals("timeout", tasks[0].parkedReason)
    assertNull(tasks[0].threadId)
    assertEquals(1, tasks[0].ambiguityFlags.size)
    assertEquals("flag-1", tasks[0].ambiguityFlags[0].id)
    assertFalse(tasks[0].ambiguityFlags[0].reviewed)
  }

  @Test
  fun parseWorkspaceFilePreview_readsSizeAndTruncated() {
    val json = JSONObject(
      """{"path":"src/main.ts","content":"console.log(1)","size":300000,"truncated":true}"""
    )
    val preview = parseWorkspaceFilePreview(json, "fallback.ts")
    assertEquals("src/main.ts", preview.path)
    assertEquals("console.log(1)", preview.content)
    assertEquals(300000L, preview.size)
    assertTrue(preview.truncated)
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
