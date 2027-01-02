package com.operator.android.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder

/** Outbound notification status served by GET/POST /api/settings/notifications. */
data class NotificationSettingsSummary(
  val enabled: Boolean = false,
  val configured: Boolean = false,
  val channel: String = "telegram",
  val statusText: String = "",
  val lastSentAt: String? = null,
  val lastResultEvent: String? = null,
  val lastResultOk: Boolean? = null,
  val lastResultAt: String? = null,
  val lastResultError: String? = null
)

/** Host runner health snapshot served by GET /api/host/status. */
data class HostRunnerStatus(
  val hostAccess: Boolean = false,
  val runnerState: String = "unknown",
  val runnerAvailable: Boolean = false,
  val reason: String? = null,
  val expectedSha: String? = null,
  val actualSha: String? = null,
  val expectedContractSha: String? = null,
  val actualContractSha: String? = null
) {
  /** True when the host runner script SHA differs from the web-ui expected SHA. */
  val hasShaDrift: Boolean
    get() = !expectedSha.isNullOrBlank() && !actualSha.isNullOrBlank() && expectedSha != actualSha

  /** True when the contract SHA differs from the web-ui expected contract SHA. */
  val hasContractDrift: Boolean
    get() = !expectedContractSha.isNullOrBlank() &&
      !actualContractSha.isNullOrBlank() &&
      expectedContractSha != actualContractSha
}

/** Trace span summary served by GET /api/traces. */
data class TraceSpanSummary(
  val spanId: String,
  val name: String,
  val status: String = "ok",
  val durationMs: Long? = null
)

/** Trace session summary served by GET /api/traces. */
data class TraceSessionSummary(
  val sessionId: String,
  val traceId: String? = null,
  val threadId: String? = null,
  val status: String = "completed",
  val startedAt: String? = null,
  val durationMs: Long? = null,
  val spanCount: Int = 0,
  val spans: List<TraceSpanSummary> = emptyList()
)

/** Ambiguity flag attached to an overnight task served by GET /api/tasks. */
data class TaskAmbiguityFlag(
  val id: String,
  val judgmentCall: String,
  val reviewed: Boolean = false
)

/** Workspace file metadata and text preview served by GET /api/explorer/read. */
data class WorkspaceFilePreview(
  val path: String,
  val content: String,
  val size: Long = 0L,
  val truncated: Boolean = false
)

/** Project directory browse entry served by GET /api/projects/browse. */
data class BrowseProjectEntry(
  val name: String,
  val path: String,
  val relPath: String,
  val isGitRepo: Boolean = false,
  val defaultBranch: String = "main",
  val toolchain: String = "node:22"
)

/** Directory browse response served by GET /api/projects/browse. */
data class ProjectBrowseResult(
  val allowedRoot: String,
  val currentPath: String,
  val relPath: String,
  val isAtRoot: Boolean,
  val parentPath: String?,
  val items: List<BrowseProjectEntry>
)

/** Active or historical overnight task summary served by GET /api/tasks. */
data class OvernightTaskSummary(
  val taskId: String,
  val goal: String,
  val status: String,
  val branch: String = "",
  val toolchain: String = "",
  val threadId: String? = null,
  val parkedReason: String? = null,
  val updatedAt: String? = null,
  val ambiguityFlags: List<TaskAmbiguityFlag> = emptyList()
)

/** Result of POST /api/skills approve/reject/propose action. */
data class SkillActionResult(
  val ok: Boolean,
  val action: String,
  val candidateId: String,
  val message: String? = null
)

private fun JSONObject.optCleanNullable(key: String): String? =
  if (has(key) && !isNull(key)) optString(key).trim().ifBlank { null } else null

internal fun parseNotificationSettings(json: JSONObject): NotificationSettingsSummary {
  val tg = json.optJSONObject("telegram") ?: json
  val enabled = tg.optBoolean("enabled", json.optBoolean("enabled", false))
  val configured = tg.optBoolean(
    "configured",
    tg.optBoolean("hasToken", tg.optBoolean("ready", false))
  )
  val lastResult = tg.optJSONObject("lastResult") ?: json.optJSONObject("lastResult")
  val lastResultOk = if (lastResult != null && lastResult.has("ok") && !lastResult.isNull("ok")) {
    lastResult.optBoolean("ok")
  } else null
  val lastResultEvent = lastResult?.optCleanNullable("event")
  val lastResultAt = lastResult?.optCleanNullable("at")
  val lastResultError = lastResult?.optCleanNullable("errorSummary")
    ?: lastResult?.optCleanNullable("error")
  val statusText = tg.optCleanNullable("status")
    ?: tg.optCleanNullable("reason")
    ?: when {
      !configured -> "Not configured on server"
      enabled -> "Active"
      else -> "Paused"
    }
  return NotificationSettingsSummary(
    enabled = enabled,
    configured = configured,
    channel = tg.optCleanNullable("channel") ?: "telegram",
    statusText = statusText,
    lastSentAt = tg.optCleanNullable("lastSentAt") ?: lastResultAt,
    lastResultEvent = lastResultEvent,
    lastResultOk = lastResultOk,
    lastResultAt = lastResultAt,
    lastResultError = lastResultError
  )
}

internal fun parseHostRunnerStatus(json: JSONObject): HostRunnerStatus = HostRunnerStatus(
  hostAccess = json.optBoolean("hostAccess", false),
  runnerState = json.optCleanNullable("runnerState") ?: "unknown",
  runnerAvailable = json.optBoolean("runnerAvailable", false),
  reason = json.optCleanNullable("reason"),
  expectedSha = json.optCleanNullable("expectedSha"),
  actualSha = json.optCleanNullable("actualSha"),
  expectedContractSha = json.optCleanNullable("expectedContractSha"),
  actualContractSha = json.optCleanNullable("actualContractSha")
)

internal fun parseTraceSession(obj: JSONObject): TraceSessionSummary? {
  val sessionId = obj.optCleanNullable("sessionId")
    ?: obj.optCleanNullable("id")
    ?: return null
  val spansArr = obj.optJSONArray("spans") ?: JSONArray()
  val spans = (0 until spansArr.length()).mapNotNull { i ->
    val s = spansArr.optJSONObject(i) ?: return@mapNotNull null
    val spanId = s.optCleanNullable("spanId") ?: s.optCleanNullable("id") ?: "span-$i"
    val duration = if (s.has("durationMs") && !s.isNull("durationMs")) {
      s.optLong("durationMs", -1L).takeIf { it >= 0L }
    } else null
    TraceSpanSummary(
      spanId = spanId,
      name = s.optCleanNullable("name") ?: spanId,
      status = s.optCleanNullable("status") ?: "ok",
      durationMs = duration
    )
  }
  val duration = when {
    obj.has("totalDurationMs") && !obj.isNull("totalDurationMs") ->
      obj.optLong("totalDurationMs", -1L).takeIf { it >= 0L }
    obj.has("durationMs") && !obj.isNull("durationMs") ->
      obj.optLong("durationMs", -1L).takeIf { it >= 0L }
    else -> null
  }
  val startedAt = obj.optCleanNullable("startedAt") ?: run {
    val raw = obj.opt("startTime")
    when (raw) {
      is Number -> java.time.Instant.ofEpochMilli(raw.toLong()).toString()
      is String -> raw.trim().ifBlank { null }
      else -> null
    }
  }
  val derivedStatus = obj.optCleanNullable("status") ?: when {
    spans.any { it.status.equals("error", ignoreCase = true) } -> "error"
    else -> "completed"
  }
  return TraceSessionSummary(
    sessionId = sessionId,
    traceId = obj.optCleanNullable("traceId"),
    threadId = obj.optCleanNullable("threadId"),
    status = derivedStatus,
    startedAt = startedAt,
    durationMs = duration,
    spanCount = obj.optInt("spanCount", spans.size).coerceAtLeast(spans.size),
    spans = spans
  )
}

internal fun parseTraceSessionsResponse(json: JSONObject): List<TraceSessionSummary> {
  val single = json.optJSONObject("session")
  if (single != null) {
    return listOfNotNull(parseTraceSession(single))
  }
  val arr = json.optJSONArray("sessions") ?: JSONArray()
  return (0 until arr.length()).mapNotNull { i ->
    arr.optJSONObject(i)?.let(::parseTraceSession)
  }
}

internal fun parseProjectBrowseResponse(json: JSONObject): ProjectBrowseResult {
  val arr = json.optJSONArray("items") ?: JSONArray()
  val items = (0 until arr.length()).mapNotNull { i ->
    val obj = arr.optJSONObject(i) ?: return@mapNotNull null
    val path = obj.optCleanNullable("path") ?: return@mapNotNull null
    BrowseProjectEntry(
      name = obj.optCleanNullable("name") ?: path.substringAfterLast('/'),
      path = path,
      relPath = obj.optCleanNullable("relPath") ?: path,
      isGitRepo = obj.optBoolean("isGitRepo", false),
      defaultBranch = obj.optCleanNullable("defaultBranch") ?: "main",
      toolchain = obj.optCleanNullable("toolchain") ?: "node:22"
    )
  }
  return ProjectBrowseResult(
    allowedRoot = json.optString("allowedRoot"),
    currentPath = json.optString("currentPath"),
    relPath = json.optCleanNullable("relPath") ?: ".",
    isAtRoot = json.optBoolean("isAtRoot", true),
    parentPath = json.optCleanNullable("parentPath"),
    items = items
  )
}

internal fun parseOvernightTasksResponse(json: JSONObject): List<OvernightTaskSummary> {
  val arr = json.optJSONArray("tasks") ?: JSONArray()
  return (0 until arr.length()).mapNotNull { i ->
    val obj = arr.optJSONObject(i) ?: return@mapNotNull null
    val taskId = obj.optCleanNullable("taskId") ?: obj.optCleanNullable("id") ?: return@mapNotNull null
    val flagsArr = obj.optJSONArray("ambiguityFlags") ?: JSONArray()
    val flags = (0 until flagsArr.length()).mapNotNull { fIdx ->
      val f = flagsArr.optJSONObject(fIdx) ?: return@mapNotNull null
      val fId = f.optCleanNullable("id") ?: return@mapNotNull null
      TaskAmbiguityFlag(
        id = fId,
        judgmentCall = f.optCleanNullable("judgmentCall") ?: f.optCleanNullable("description") ?: fId,
        reviewed = f.optBoolean("reviewed", false)
      )
    }
    OvernightTaskSummary(
      taskId = taskId,
      goal = obj.optCleanNullable("goal") ?: taskId,
      status = obj.optCleanNullable("status") ?: "unknown",
      branch = obj.optCleanNullable("branch") ?: obj.optCleanNullable("branchName") ?: "",
      toolchain = obj.optCleanNullable("toolchain") ?: "",
      threadId = obj.optCleanNullable("threadId"),
      parkedReason = obj.optCleanNullable("parkedReason"),
      updatedAt = obj.optCleanNullable("updatedAt") ?: obj.optCleanNullable("startedAt"),
      ambiguityFlags = flags
    )
  }
}

internal fun parseWorkspaceFilePreview(json: JSONObject, fallbackPath: String): WorkspaceFilePreview =
  WorkspaceFilePreview(
    path = json.optCleanNullable("path") ?: fallbackPath,
    content = json.optString("content"),
    size = json.optLong("size", 0L).coerceAtLeast(0L),
    truncated = json.optBoolean("truncated", false)
  )

internal fun buildSkillActionPayload(
  action: String,
  candidateId: String,
  title: String? = null,
  description: String? = null
): JSONObject {
  val body = JSONObject()
    .put("action", action.trim().lowercase())
    .put("candidateId", candidateId.trim())
  if (!title.isNullOrBlank()) body.put("title", title.trim())
  if (!description.isNullOrBlank()) body.put("solutionSummary", description.trim())
  return body
}

internal fun buildBoardPatchPayload(
  id: String,
  status: String? = null,
  title: String? = null,
  brief: String? = null
): JSONObject {
  val body = JSONObject().put("id", id.trim())
  if (!status.isNullOrBlank()) body.put("status", status.trim())
  if (!title.isNullOrBlank()) body.put("title", title.trim())
  if (brief != null) body.put("brief", brief.trim())
  return body
}

/** Loads outbound notification status from GET /api/settings/notifications. */
suspend fun OperatorRepository.fetchNotificationSettings(): Result<NotificationSettingsSummary> =
  withContext(Dispatchers.IO) {
    runCatching {
      parseNotificationSettings(openJson("GET", "/api/settings/notifications", null))
    }
  }

/** Toggles outbound notifications via POST /api/settings/notifications. */
suspend fun OperatorRepository.setNotificationsEnabled(
  enabled: Boolean
): Result<NotificationSettingsSummary> = withContext(Dispatchers.IO) {
  runCatching {
    val body = JSONObject()
      .put("action", "toggle")
      .put("enabled", enabled)
      .toString()
    parseNotificationSettings(openJson("POST", "/api/settings/notifications", body))
  }
}

/** Sends a test outbound notification via POST /api/settings/notifications. */
suspend fun OperatorRepository.sendTestOutboundNotification(): Result<Boolean> =
  withContext(Dispatchers.IO) {
    runCatching {
      val body = JSONObject().put("action", "test").toString()
      openJson("POST", "/api/settings/notifications", body).optBoolean("success", false)
    }
  }

/** Approves a pending skill candidate via POST /api/skills { action: "approve" }. */
suspend fun OperatorRepository.approveSkillCandidate(candidateId: String): Result<SkillActionResult> =
  withContext(Dispatchers.IO) {
    runCatching {
      val payload = buildSkillActionPayload("approve", candidateId)
      val json = openJson("POST", "/api/skills", payload.toString())
      val ok = json.optBoolean("promoted", json.optBoolean("success", true))
      SkillActionResult(
        ok = ok,
        action = "approve",
        candidateId = candidateId,
        message = json.optCleanNullable("error") ?: if (ok) "Skill approved" else "Approval failed"
      )
    }
  }

/** Rejects a pending skill candidate via POST /api/skills { action: "reject" }. */
suspend fun OperatorRepository.rejectSkillCandidate(candidateId: String): Result<SkillActionResult> =
  withContext(Dispatchers.IO) {
    runCatching {
      val payload = buildSkillActionPayload("reject", candidateId)
      val json = openJson("POST", "/api/skills", payload.toString())
      val ok = json.optBoolean("rejected", json.optBoolean("success", true))
      SkillActionResult(
        ok = ok,
        action = "reject",
        candidateId = candidateId,
        message = json.optCleanNullable("error") ?: if (ok) "Skill rejected" else "Rejection failed"
      )
    }
  }

/** Proposes a new skill candidate via POST /api/skills { action: "propose" }. */
suspend fun OperatorRepository.proposeSkillCandidate(
  candidateId: String,
  title: String,
  description: String
): Result<SkillActionResult> = withContext(Dispatchers.IO) {
  runCatching {
    val payload = buildSkillActionPayload("propose", candidateId, title = title, description = description)
    val json = openJson("POST", "/api/skills", payload.toString())
    val ok = json.optBoolean("proposed", true)
    SkillActionResult(
      ok = ok,
      action = "propose",
      candidateId = candidateId,
      message = json.optCleanNullable("error") ?: if (ok) "Skill proposed" else "Proposal failed"
    )
  }
}

/** Creates a board item directly via POST /api/board. */
suspend fun OperatorRepository.createBoardItem(
  title: String,
  brief: String,
  key: String? = null
): Result<BoardTask?> = withContext(Dispatchers.IO) {
  runCatching {
    val body = JSONObject()
      .put("title", title.trim())
      .put("brief", brief.trim())
    if (!key.isNullOrBlank()) body.put("key", key.trim())
    val json = openJson("POST", "/api/board", body.toString())
    json.optJSONObject("item")?.let(::parseBoardTask)
  }
}

/** Updates a board item via PATCH /api/board. */
suspend fun OperatorRepository.updateBoardItem(
  id: String,
  status: String? = null,
  title: String? = null,
  brief: String? = null
): Result<BoardTask?> = withContext(Dispatchers.IO) {
  runCatching {
    val payload = buildBoardPatchPayload(id = id, status = status, title = title, brief = brief)
    val json = openJson("PATCH", "/api/board", payload.toString())
    json.optJSONObject("item")?.let(::parseBoardTask)
  }
}

/** Deletes a board item via DELETE /api/board?id={id}. */
suspend fun OperatorRepository.deleteBoardItem(id: String): Result<Unit> =
  withContext(Dispatchers.IO) {
    runCatching {
      val cleanId = id.trim()
      if (cleanId.isEmpty()) throw IllegalArgumentException("Board item id is blank")
      val encoded = URLEncoder.encode(cleanId, "UTF-8")
      openJson("DELETE", "/api/board?id=$encoded", null)
      Unit
    }
  }

/** Fetches host runner status and SHA drift info from GET /api/host/status. */
suspend fun OperatorRepository.fetchHostStatus(threadId: String? = null): Result<HostRunnerStatus> =
  withContext(Dispatchers.IO) {
    runCatching {
      val query = if (threadId.isNullOrBlank()) {
        ""
      } else {
        "?threadId=${URLEncoder.encode(threadId.trim(), "UTF-8")}"
      }
      parseHostRunnerStatus(openJson("GET", "/api/host/status$query", null))
    }
  }

/** Fetches trace sessions (or a single session when [sessionId] is given) from GET /api/traces. */
suspend fun OperatorRepository.fetchTraces(sessionId: String? = null): Result<List<TraceSessionSummary>> =
  withContext(Dispatchers.IO) {
    runCatching {
      val query = if (sessionId.isNullOrBlank()) {
        ""
      } else {
        "?sessionId=${URLEncoder.encode(sessionId.trim(), "UTF-8")}"
      }
      parseTraceSessionsResponse(openJson("GET", "/api/traces$query", null))
    }
  }

/** Deletes a registered project via DELETE /api/projects/{id}. */
suspend fun OperatorRepository.deleteProject(projectId: String): Result<Unit> =
  withContext(Dispatchers.IO) {
    runCatching {
      val cleanId = projectId.trim()
      if (cleanId.isEmpty()) throw IllegalArgumentException("projectId is blank")
      val encoded = URLEncoder.encode(cleanId, "UTF-8")
      openJson("DELETE", "/api/projects/$encoded", null)
      Unit
    }
  }

/** Browses workspace directories for project registration via GET /api/projects/browse. */
suspend fun OperatorRepository.browseProjectDirs(subpath: String = ""): Result<ProjectBrowseResult> =
  withContext(Dispatchers.IO) {
    runCatching {
      val query = if (subpath.isBlank()) {
        ""
      } else {
        "?subpath=${URLEncoder.encode(subpath.trim(), "UTF-8")}"
      }
      parseProjectBrowseResponse(openJson("GET", "/api/projects/browse$query", null))
    }
  }

/** Initializes a git repo at [targetPath] via POST /api/projects/browse. */
suspend fun OperatorRepository.initProjectRepo(targetPath: String): Result<JSONObject> =
  withContext(Dispatchers.IO) {
    runCatching {
      val body = JSONObject()
        .put("action", "init-repo")
        .put("targetPath", targetPath.trim())
        .toString()
      openJson("POST", "/api/projects/browse", body)
    }
  }

/** Creates a greenfield git project via POST /api/projects/browse. */
suspend fun OperatorRepository.createGreenfieldProject(name: String): Result<JSONObject> =
  withContext(Dispatchers.IO) {
    runCatching {
      val body = JSONObject()
        .put("action", "create-greenfield")
        .put("name", name.trim())
        .toString()
      openJson("POST", "/api/projects/browse", body)
    }
  }

/** Recompiles the overnight morning report via POST /api/morning-report. */
suspend fun OperatorRepository.refreshMorningReport(): Result<MorningSummary> =
  withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("POST", "/api/morning-report", "{}")
      val overnight = json.optJSONObject("overnightReport") ?: JSONObject()
      val summary = overnight.optJSONObject("summary") ?: overnight
      MorningSummary(
        totalTasks = summary.optInt("totalTasks", overnight.optInt("total", 0)),
        completed = summary.optInt("completedCount", summary.optInt("completed", 0)),
        failed = summary.optInt("failedCount", summary.optInt("failed", 0)),
        active = summary.optInt(
          "activeCount",
          summary.optInt("parkedCount", summary.optInt("active", summary.optInt("inProgress", 0)))
        ),
        summaryText = overnight.optString("summaryMarkdown")
          .ifBlank { overnight.optString("markdown") }
          .ifBlank { overnight.optString("headline") }
          .ifBlank { "No overnight tasks recorded yet." }
      )
    }
  }

/** Loads overnight tasks from GET /api/tasks. */
suspend fun OperatorRepository.fetchTasks(): Result<List<OvernightTaskSummary>> =
  withContext(Dispatchers.IO) {
    runCatching {
      parseOvernightTasksResponse(openJson("GET", "/api/tasks", null))
    }
  }

/** Cancels a running overnight task via POST /api/tasks { action: "cancel" }. */
suspend fun OperatorRepository.cancelOvernightTask(taskId: String): Result<Unit> =
  withContext(Dispatchers.IO) {
    runCatching {
      val body = JSONObject()
        .put("action", "cancel")
        .put("taskId", taskId.trim())
        .toString()
      openJson("POST", "/api/tasks", body)
      Unit
    }
  }

/** Resolves an ambiguity flag via POST /api/tasks ("revert" or "adjust"). */
suspend fun OperatorRepository.resolveTaskAmbiguity(
  taskId: String,
  flagId: String,
  action: String,
  instruction: String? = null
): Result<Unit> = withContext(Dispatchers.IO) {
  runCatching {
    val body = JSONObject()
      .put("action", action.trim().lowercase())
      .put("taskId", taskId.trim())
      .put("flagId", flagId.trim())
    if (!instruction.isNullOrBlank()) body.put("instruction", instruction.trim())
    openJson("POST", "/api/tasks", body.toString())
    Unit
  }
}

/** Clears a suspended deploy gate via POST /api/deploy { action: "clearSuspension" }. */
suspend fun OperatorRepository.clearDeploySuspension(): Result<Boolean> =
  withContext(Dispatchers.IO) {
    runCatching {
      val body = JSONObject().put("action", "clearSuspension").toString()
      openJson("POST", "/api/deploy", body).optBoolean("deploySuspended", false)
    }
  }

/** Toggles the self-deploy kill switch via POST /api/deploy { action: "toggleKillSwitch" }. */
suspend fun OperatorRepository.toggleDeployKillSwitch(enabled: Boolean): Result<Boolean> =
  withContext(Dispatchers.IO) {
    runCatching {
      val body = JSONObject()
        .put("action", "toggleKillSwitch")
        .put("enabled", enabled)
        .toString()
      openJson("POST", "/api/deploy", body).optBoolean("selfDeployEnabled", enabled)
    }
  }

/** Reads a workspace file preview with size and truncation metadata from GET /api/explorer/read. */
suspend fun OperatorRepository.fetchWorkspaceFilePreview(relPath: String): Result<WorkspaceFilePreview> =
  withContext(Dispatchers.IO) {
    runCatching {
      val query = "?path=${URLEncoder.encode(relPath, "UTF-8")}"
      parseWorkspaceFilePreview(openJson("GET", "/api/explorer/read$query", null), relPath)
    }
  }
