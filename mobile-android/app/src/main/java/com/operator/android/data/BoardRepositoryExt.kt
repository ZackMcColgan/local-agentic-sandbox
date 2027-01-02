package com.operator.android.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/** Filter categories shown in the Board screen chip strip. */
enum class BoardFilter(val label: String) {
  All("All"),
  Active("Active"),
  Queued("Queued"),
  Done("Done"),
  Failed("Failed")
}

/** Rich board task model parsed from GET /api/board. */
data class BoardTask(
  val id: String,
  val key: String,
  val title: String,
  val status: String,
  val brief: String,
  val priority: String? = null,
  val stage: String? = null,
  val branch: String? = null,
  val sprint: String? = null,
  val parkedReason: String? = null,
  val needsAttention: Boolean = false,
  val prNumber: Int? = null,
  val threadLink: String? = null,
  val dependencies: List<String> = emptyList(),
  val nextStep: String? = null,
  val createdAt: String? = null,
  val updatedAt: String? = null
) {
  /** Maps raw server status strings to the 4 primary board filter buckets. */
  fun category(): BoardFilter {
    val norm = status.trim().lowercase()
    return when {
      norm in ACTIVE_STATUSES -> BoardFilter.Active
      norm in DONE_STATUSES -> BoardFilter.Done
      norm in FAILED_STATUSES -> BoardFilter.Failed
      norm in QUEUED_STATUSES -> if (needsAttention) BoardFilter.Failed else BoardFilter.Queued
      needsAttention -> BoardFilter.Failed
      else -> BoardFilter.Queued
    }
  }

  /** Human-readable status pill label. */
  fun statusLabel(): String = when (status.trim().lowercase()) {
    "working" -> "Working"
    "running" -> "Running"
    "active" -> "Active"
    "in_progress", "in-progress" -> "In Progress"
    "pr-open", "pr_open" -> "PR Open"
    "queued" -> "Queued"
    "pending" -> "Pending"
    "done", "completed" -> "Done"
    "needs-attention", "needs_attention" -> "Attention"
    "parked" -> "Parked"
    "failed", "error" -> "Failed"
    "stopped", "cancelled", "canceled" -> "Stopped"
    else -> status.trim().ifBlank { "Queued" }
  }

  companion object {
    private val ACTIVE_STATUSES = setOf(
      "working", "running", "active", "in_progress", "in-progress", "pr-open", "pr_open", "streaming"
    )
    private val QUEUED_STATUSES = setOf("queued", "pending", "todo", "planning")
    private val DONE_STATUSES = setOf("done", "completed", "merged", "passed")
    private val FAILED_STATUSES = setOf(
      "failed", "error", "needs-attention", "needs_attention", "parked", "blocked", "stopped", "cancelled", "canceled"
    )
  }
}

/** Board dispatcher control state from GET/POST /api/board/control. */
data class BoardControlState(
  val state: String = "stopped",
  val drainBudget: Int? = null,
  val stopAtBoundary: Boolean = false,
  val updatedAt: String? = null,
  val lastAction: String? = null
) {
  val isRunning: Boolean
    get() = state.equals("running", ignoreCase = true)

  val isPaused: Boolean
    get() = state.equals("paused", ignoreCase = true)

  fun displayLabel(): String = when (state.trim().lowercase()) {
    "running" -> "Running"
    "paused" -> "Paused"
    "stopped" -> "Stopped"
    else -> state.trim().ifBlank { "Stopped" }
  }
}

/** Aggregate counts for the Board summary bar. */
data class BoardCounts(
  val total: Int = 0,
  val active: Int = 0,
  val queued: Int = 0,
  val done: Int = 0,
  val failed: Int = 0
)

/** Combined board snapshot returned by [OperatorRepository.fetchBoardOverview]. */
data class BoardOverview(
  val tasks: List<BoardTask> = emptyList(),
  val control: BoardControlState = BoardControlState(),
  val quarantinedFile: String? = null
) {
  val counts: BoardCounts
    get() {
      var active = 0
      var queued = 0
      var done = 0
      var failed = 0
      for (task in tasks) {
        when (task.category()) {
          BoardFilter.Active -> active++
          BoardFilter.Queued -> queued++
          BoardFilter.Done -> done++
          BoardFilter.Failed -> failed++
          BoardFilter.All -> Unit
        }
      }
      return BoardCounts(
        total = tasks.size,
        active = active,
        queued = queued,
        done = done,
        failed = failed
      )
    }
}

/** Entry from GET /api/board/reviewer-audit agreement ledger. */
data class ReviewerAuditEntry(
  val prNumber: Int,
  val headSha: String,
  val reviewerVerdict: String,
  val driverVerdict: String? = null,
  val agreed: Boolean? = null,
  val reason: String? = null,
  val recordedAt: String? = null,
  val updatedAt: String? = null
)

/** Converts a legacy [BoardItem] to a [BoardTask] for backwards-compatible callers/tests. */
fun BoardItem.toBoardTask(): BoardTask = BoardTask(
  id = id,
  key = key,
  title = title,
  status = status,
  brief = brief
)

private fun JSONObject.optNonBlankString(key: String): String? =
  if (has(key) && !isNull(key)) optString(key).trim().ifBlank { null } else null

internal fun parseBoardTask(obj: JSONObject): BoardTask? {
  val id = obj.optNonBlankString("id")
    ?: obj.optNonBlankString("taskId")
    ?: obj.optNonBlankString("key")
    ?: return null

  val key = obj.optNonBlankString("key") ?: id
  val title = obj.optNonBlankString("title")
    ?: obj.optNonBlankString("name")
    ?: key
  val status = obj.optNonBlankString("status") ?: "queued"
  val brief = obj.optNonBlankString("brief")
    ?: obj.optNonBlankString("description")
    ?: ""

  val handoff = obj.optJSONObject("handoff")
  val evidence = obj.optJSONObject("evidence")

  val priority = obj.optNonBlankString("priority")
  val stage = obj.optNonBlankString("stage") ?: handoff?.optNonBlankString("state")
  val branch = obj.optNonBlankString("branch") ?: handoff?.optNonBlankString("branch")
  val sprint = obj.optNonBlankString("sprint")
  val parkedReason = obj.optNonBlankString("parkedReason") ?: obj.optNonBlankString("parked_reason")
  val needsAttention = obj.optBoolean("needsAttention", false) ||
    obj.optBoolean("needs_attention", false)

  val prNumber = when {
    evidence != null && evidence.has("prNumber") && !evidence.isNull("prNumber") ->
      evidence.optInt("prNumber", -1).takeIf { it > 0 }
    obj.has("prNumber") && !obj.isNull("prNumber") ->
      obj.optInt("prNumber", -1).takeIf { it > 0 }
    obj.has("pr_number") && !obj.isNull("pr_number") ->
      obj.optInt("pr_number", -1).takeIf { it > 0 }
    else -> null
  }

  val depsArr = obj.optJSONArray("dependencies")
  val dependencies = if (depsArr != null) {
    (0 until depsArr.length()).mapNotNull { idx ->
      if (depsArr.isNull(idx)) null else depsArr.optString(idx).trim().ifBlank { null }
    }
  } else {
    emptyList()
  }

  val nextStep = handoff?.optNonBlankString("nextStep")
  val threadLink = obj.optNonBlankString("threadLink")
  val createdAt = obj.optNonBlankString("createdAt")
  val updatedAt = obj.optNonBlankString("updatedAt")

  return BoardTask(
    id = id,
    key = key,
    title = title,
    status = status,
    brief = brief,
    priority = priority,
    stage = stage,
    branch = branch,
    sprint = sprint,
    parkedReason = parkedReason,
    needsAttention = needsAttention,
    prNumber = prNumber,
    threadLink = threadLink,
    dependencies = dependencies,
    nextStep = nextStep,
    createdAt = createdAt,
    updatedAt = updatedAt
  )
}

internal fun parseBoardControlState(json: JSONObject?): BoardControlState {
  if (json == null) return BoardControlState()
  val ctrl = json.optJSONObject("control") ?: json
  val state = ctrl.optNonBlankString("state") ?: "stopped"
  val drainBudget = if (ctrl.has("drainBudget") && !ctrl.isNull("drainBudget")) {
    ctrl.optInt("drainBudget", -1).takeIf { it >= 1 }
  } else {
    null
  }
  return BoardControlState(
    state = state,
    drainBudget = drainBudget,
    stopAtBoundary = ctrl.optBoolean("stopAtBoundary", false),
    updatedAt = ctrl.optNonBlankString("updatedAt"),
    lastAction = ctrl.optNonBlankString("lastAction")
  )
}

internal fun parseBoardOverview(
  boardJson: JSONObject,
  controlJson: JSONObject? = null
): BoardOverview {
  val itemsArr = boardJson.optJSONArray("items")
    ?: boardJson.optJSONArray("tasks")
    ?: JSONArray()
  val tasks = (0 until itemsArr.length()).mapNotNull { idx ->
    itemsArr.optJSONObject(idx)?.let(::parseBoardTask)
  }
  val control = parseBoardControlState(controlJson ?: boardJson.optJSONObject("control"))
  val quarantinedFile = boardJson.optNonBlankString("quarantinedFile")
  return BoardOverview(
    tasks = tasks,
    control = control,
    quarantinedFile = quarantinedFile
  )
}

internal fun parseReviewerAuditEntries(json: JSONObject): List<ReviewerAuditEntry> {
  val container = json.optJSONObject("ledger") ?: json
  val arr = container.optJSONArray("entries") ?: return emptyList()
  return (0 until arr.length()).mapNotNull { idx ->
    val obj = arr.optJSONObject(idx) ?: return@mapNotNull null
    val prNumber = obj.optInt("prNumber", -1)
    if (prNumber <= 0) return@mapNotNull null
    val agreed = if (obj.has("agreed") && !obj.isNull("agreed")) {
      obj.optBoolean("agreed")
    } else {
      null
    }
    ReviewerAuditEntry(
      prNumber = prNumber,
      headSha = obj.optNonBlankString("headSha") ?: "",
      reviewerVerdict = obj.optNonBlankString("reviewerVerdict") ?: "NO_VERDICT",
      driverVerdict = obj.optNonBlankString("driverVerdict"),
      agreed = agreed,
      reason = obj.optNonBlankString("reason"),
      recordedAt = obj.optNonBlankString("recordedAt"),
      updatedAt = obj.optNonBlankString("updatedAt")
    )
  }
}

/** Builds the POST /api/board/control JSON payload matching web-ui/app/api/board/control/route.ts. */
internal fun buildBoardControlPayload(action: String, taskId: String? = null): JSONObject {
  val normalizedAction = when (action.trim().lowercase()) {
    "resume", "retry", "requeue" -> "start"
    "cancel" -> "stop"
    else -> action.trim().lowercase()
  }
  val body = JSONObject().put("action", normalizedAction)
  val cleanTaskId = taskId?.trim().orEmpty()
  if (cleanTaskId.isNotEmpty()) {
    body.put("taskId", cleanTaskId)
  }
  return body
}

/**
 * Builds the POST /api/board/intake confirm payload matching web-ui/app/api/board/intake/route.ts
 * and validateIntakeStack in web-ui/lib/board/monsterIntake.ts.
 */
internal fun buildBoardIntakePayload(
  title: String,
  brief: String,
  priority: String = "normal"
): JSONObject {
  val trimmedTitle = title.trim()
  val trimmedBrief = brief.trim().ifBlank { trimmedTitle }
  val cleanPriority = priority.trim().lowercase().ifBlank { "normal" }
  val finalBrief = if (cleanPriority != "normal") {
    "[Priority: $cleanPriority] $trimmedBrief"
  } else {
    trimmedBrief
  }
  val item = JSONObject()
    .put("tempKey", "STACK-1")
    .put("title", trimmedTitle)
    .put("brief", finalBrief)
    .put("dependencies", JSONArray())
    .put("fileAllowlist", JSONArray().put("*"))
    .put("acceptanceCriteria", JSONArray().put("Complete task as described in brief"))
  return JSONObject()
    .put("action", "confirm")
    .put("items", JSONArray().put(item))
    .put("startDrain", false)
}

/** Loads the full board items + dispatcher control state from GET /api/board and GET /api/board/control. */
suspend fun OperatorRepository.fetchBoardOverview(): Result<BoardOverview> =
  withContext(Dispatchers.IO) {
    runCatching {
      val boardJson = openJson("GET", "/api/board", null)
      val controlJson = runCatching { openJson("GET", "/api/board/control", null) }.getOrNull()
      parseBoardOverview(boardJson, controlJson)
    }
  }

/** Sends a board control command (start / pause / stop) via POST /api/board/control. */
suspend fun OperatorRepository.controlBoard(
  action: String,
  taskId: String? = null
): Result<JSONObject> = withContext(Dispatchers.IO) {
  runCatching {
    val payload = buildBoardControlPayload(action = action, taskId = taskId)
    openJson("POST", "/api/board/control", payload.toString())
  }
}

/** Triggers a board drain pass via POST /api/board/drain. */
suspend fun OperatorRepository.drainBoard(): Result<JSONObject> =
  withContext(Dispatchers.IO) {
    runCatching {
      openJson("POST", "/api/board/drain", "{}")
    }
  }

/** Submits a new task to POST /api/board/intake (confirm action). */
suspend fun OperatorRepository.submitBoardIntake(
  title: String,
  brief: String,
  priority: String = "normal"
): Result<JSONObject> = withContext(Dispatchers.IO) {
  runCatching {
    val payload = buildBoardIntakePayload(title = title, brief = brief, priority = priority)
    openJson("POST", "/api/board/intake", payload.toString())
  }
}

/** Fetches the reviewer agreement ledger entries from GET /api/board/reviewer-audit. */
suspend fun OperatorRepository.fetchReviewerAudit(): Result<List<ReviewerAuditEntry>> =
  withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/board/reviewer-audit", null)
      parseReviewerAuditEntries(json)
    }
  }
