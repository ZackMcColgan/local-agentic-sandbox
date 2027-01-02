package com.operator.android.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.time.Duration
import java.time.Instant

/** Rich project record served by GET /api/projects. */
data class ProjectDetail(
  val id: String,
  val name: String,
  val rootPath: String,
  val baseBranch: String,
  val toolchain: String = "",
  val allowlisted: Boolean = true,
  val activeTaskId: String? = null,
  val createdAt: String? = null,
  val updatedAt: String? = null
)

/** Project build / task record served by GET /api/projects/{id}/tasks. */
data class ProjectBuildTask(
  val id: String,
  val projectId: String,
  val prompt: String,
  val status: String,
  val branch: String,
  val baseSha: String = "",
  val headSha: String? = null,
  val threadId: String? = null,
  val createdAt: String? = null,
  val completedAt: String? = null,
  val durationLabel: String? = null
)

/** Per-file diff summary served by GET /api/projects/{id}/diff. */
data class ProjectDiffFile(
  val filePath: String,
  val changeType: String,
  val diff: String,
  val status: String = "pending",
  val addedLines: Int = 0,
  val removedLines: Int = 0
)

/** Project tree entry served by GET /api/projects/{id}/files. */
data class ProjectFileEntry(
  val name: String,
  val path: String,
  val isDirectory: Boolean,
  val size: Long? = null
)

/** Latest deploy / build status summary served by GET /api/deploy. */
data class DeployStatusSummary(
  val selfDeployEnabled: Boolean,
  val deploySuspended: Boolean,
  val status: String,
  val service: String,
  val timestamp: String? = null,
  val branchName: String? = null,
  val detail: String? = null,
  val historyCount: Int = 0
)

internal fun countUnifiedDiffLines(diff: String): Pair<Int, Int> {
  if (diff.isBlank()) return 0 to 0
  var added = 0
  var removed = 0
  for (line in diff.lineSequence()) {
    when {
      line.startsWith("+++") || line.startsWith("---") -> Unit
      line.startsWith("+") -> added++
      line.startsWith("-") -> removed++
    }
  }
  return added to removed
}

internal fun formatTaskDuration(createdAt: String?, completedAt: String?): String? {
  if (createdAt.isNullOrBlank() || completedAt.isNullOrBlank()) return null
  return runCatching {
    val start = Instant.parse(createdAt.trim())
    val end = Instant.parse(completedAt.trim())
    val seconds = Duration.between(start, end).seconds.coerceAtLeast(0L)
    when {
      seconds < 60L -> "${seconds}s"
      seconds < 3600L -> "${seconds / 60L}m ${seconds % 60L}s"
      else -> "${seconds / 3600L}h ${(seconds % 3600L) / 60L}m"
    }
  }.getOrNull()
}

private fun JSONObject.optCleanString(key: String): String =
  if (isNull(key)) "" else optString(key, "").trim()

internal fun parseProjectsDetailed(json: JSONObject): List<ProjectDetail> {
  val arr = json.optJSONArray("projects") ?: JSONArray()
  return (0 until arr.length()).mapNotNull { i ->
    val obj = arr.optJSONObject(i) ?: return@mapNotNull null
    val id = obj.optCleanString("project_id")
      .ifBlank { obj.optCleanString("id") }
    val name = obj.optCleanString("name")
    if (id.isBlank() && name.isBlank()) return@mapNotNull null
    val allowlisted = when (val raw = obj.opt("allowlisted")) {
      is Boolean -> raw
      is Number -> raw.toInt() == 1
      is String -> raw == "1" || raw.equals("true", ignoreCase = true)
      else -> false
    }
    ProjectDetail(
      id = id.ifBlank { name },
      name = name.ifBlank { id },
      rootPath = obj.optCleanString("root_path").ifBlank { obj.optCleanString("rootPath") },
      baseBranch = obj.optCleanString("base_branch")
        .ifBlank { obj.optCleanString("baseBranch") }
        .ifBlank { "develop" },
      toolchain = obj.optCleanString("toolchain"),
      allowlisted = allowlisted,
      activeTaskId = obj.optCleanString("active_task_id")
        .ifBlank { obj.optCleanString("activeTaskId") }
        .ifBlank { null },
      createdAt = obj.optCleanString("created_at")
        .ifBlank { obj.optCleanString("createdAt") }
        .ifBlank { null },
      updatedAt = obj.optCleanString("updated_at")
        .ifBlank { obj.optCleanString("updatedAt") }
        .ifBlank { null }
    )
  }
}

internal fun parseProjectTasks(json: JSONObject): List<ProjectBuildTask> {
  val arr = json.optJSONArray("tasks") ?: JSONArray()
  return (0 until arr.length()).mapNotNull { i ->
    val obj = arr.optJSONObject(i) ?: return@mapNotNull null
    val id = obj.optCleanString("task_id")
      .ifBlank { obj.optCleanString("id") }
    if (id.isBlank()) return@mapNotNull null
    val createdAt = obj.optCleanString("created_at")
      .ifBlank { obj.optCleanString("createdAt") }
      .ifBlank { null }
    val completedAt = obj.optCleanString("completed_at")
      .ifBlank { obj.optCleanString("completedAt") }
      .ifBlank { null }
    val explicitDuration = obj.optCleanString("duration").ifBlank { null }
    ProjectBuildTask(
      id = id,
      projectId = obj.optCleanString("project_id").ifBlank { obj.optCleanString("projectId") },
      prompt = obj.optCleanString("prompt")
        .ifBlank { obj.optCleanString("title") }
        .ifBlank { "Untitled task" },
      status = obj.optCleanString("status").ifBlank { "queued" },
      branch = obj.optCleanString("branch")
        .ifBlank { obj.optCleanString("branchName") }
        .ifBlank { "main" },
      baseSha = obj.optCleanString("base_sha").ifBlank { obj.optCleanString("baseSha") },
      headSha = obj.optCleanString("head_sha")
        .ifBlank { obj.optCleanString("headSha") }
        .ifBlank { null },
      threadId = obj.optCleanString("thread_id")
        .ifBlank { obj.optCleanString("threadId") }
        .ifBlank { null },
      createdAt = createdAt,
      completedAt = completedAt,
      durationLabel = explicitDuration ?: formatTaskDuration(createdAt, completedAt)
    )
  }
}

internal fun parseProjectDiff(json: JSONObject): List<ProjectDiffFile> {
  val arr = json.optJSONArray("files") ?: JSONArray()
  return (0 until arr.length()).mapNotNull { i ->
    val obj = arr.optJSONObject(i) ?: return@mapNotNull null
    val filePath = obj.optCleanString("filePath")
      .ifBlank { obj.optCleanString("path") }
    if (filePath.isBlank()) return@mapNotNull null
    val diff = if (obj.isNull("diff")) "" else obj.optString("diff", "")
    val (countedAdded, countedRemoved) = countUnifiedDiffLines(diff)
    val added = if (obj.has("addedLines") && !obj.isNull("addedLines")) {
      obj.optInt("addedLines", countedAdded).coerceAtLeast(0)
    } else countedAdded
    val removed = if (obj.has("removedLines") && !obj.isNull("removedLines")) {
      obj.optInt("removedLines", countedRemoved).coerceAtLeast(0)
    } else countedRemoved
    ProjectDiffFile(
      filePath = filePath,
      changeType = obj.optCleanString("changeType").uppercase().ifBlank { "M" },
      diff = diff,
      status = obj.optCleanString("status").ifBlank { "pending" },
      addedLines = added,
      removedLines = removed
    )
  }
}

internal fun parseProjectFiles(json: JSONObject): List<ProjectFileEntry> {
  val arr = json.optJSONArray("tree")
    ?: json.optJSONArray("files")
    ?: JSONArray()
  return (0 until arr.length()).mapNotNull { i ->
    val obj = arr.optJSONObject(i) ?: return@mapNotNull null
    val path = obj.optCleanString("path")
    val name = obj.optCleanString("name").ifBlank { path.substringAfterLast('/') }
    if (path.isBlank() && name.isBlank()) return@mapNotNull null
    val type = obj.optCleanString("type").lowercase()
    val isDir = type == "directory" || obj.optBoolean("isDirectory", false)
    val size = if (!isDir && obj.has("size") && !obj.isNull("size")) {
      obj.optLong("size", -1L).takeIf { it >= 0L }
    } else null
    ProjectFileEntry(
      name = name,
      path = path.ifBlank { name },
      isDirectory = isDir,
      size = size
    )
  }
}

internal fun parseDeployStatus(json: JSONObject): DeployStatusSummary? {
  val record = json.optJSONObject("deployRecord")
  val history = json.optJSONArray("deployHistory")
  val latestHistory = if (history != null && history.length() > 0) {
    history.optJSONObject(0)
  } else null

  val hasFlags = json.has("selfDeployEnabled") || json.has("deploySuspended")
  if (record == null && latestHistory == null && !hasFlags) {
    return null
  }

  val selfDeployEnabled = json.optBoolean("selfDeployEnabled", false)
  val deploySuspended = json.optBoolean("deploySuspended", record?.optBoolean("suspended", false) ?: false)

  val status = when {
    deploySuspended -> "suspended"
    record != null && record.optCleanString("status").isNotBlank() -> record.optCleanString("status")
    latestHistory != null && latestHistory.optCleanString("status").isNotBlank() -> latestHistory.optCleanString("status")
    else -> "idle"
  }

  val service = record?.optCleanString("targetImage")?.ifBlank { null }
    ?: latestHistory?.optCleanString("branchName")?.ifBlank { null }
    ?: "web-ui"

  val timestamp = record?.optCleanString("updatedAt")?.ifBlank { null }
    ?: latestHistory?.optCleanString("timestamp")?.ifBlank { null }

  val branchName = latestHistory?.optCleanString("branchName")?.ifBlank { null }

  val detail = record?.optCleanString("suspendedReason")?.ifBlank { null }
    ?: record?.optCleanString("reason")?.ifBlank { null }
    ?: latestHistory?.optCleanString("errorMessage")?.ifBlank { null }

  return DeployStatusSummary(
    selfDeployEnabled = selfDeployEnabled,
    deploySuspended = deploySuspended,
    status = status,
    service = service,
    timestamp = timestamp,
    branchName = branchName,
    detail = detail,
    historyCount = history?.length() ?: 0
  )
}

/** Loads detailed registered projects from GET /api/projects. */
suspend fun OperatorRepository.fetchProjectsDetailed(): Result<List<ProjectDetail>> =
  withContext(Dispatchers.IO) {
    runCatching {
      parseProjectsDetailed(openJson("GET", "/api/projects", null))
    }
  }

/** Loads build / task history for a project from GET /api/projects/{id}/tasks. */
suspend fun OperatorRepository.fetchProjectTasks(projectId: String): Result<List<ProjectBuildTask>> =
  withContext(Dispatchers.IO) {
    runCatching {
      val encoded = URLEncoder.encode(projectId, "UTF-8")
      parseProjectTasks(openJson("GET", "/api/projects/$encoded/tasks", null))
    }
  }

/** Loads changed file diffs for a project from GET /api/projects/{id}/diff. */
suspend fun OperatorRepository.fetchProjectDiff(projectId: String): Result<List<ProjectDiffFile>> =
  withContext(Dispatchers.IO) {
    runCatching {
      val encoded = URLEncoder.encode(projectId, "UTF-8")
      parseProjectDiff(openJson("GET", "/api/projects/$encoded/diff", null))
    }
  }

/** Loads the project file tree from GET /api/projects/{id}/files. */
suspend fun OperatorRepository.fetchProjectFiles(projectId: String): Result<List<ProjectFileEntry>> =
  withContext(Dispatchers.IO) {
    runCatching {
      val encoded = URLEncoder.encode(projectId, "UTF-8")
      parseProjectFiles(openJson("GET", "/api/projects/$encoded/files", null))
    }
  }

/** Updates a project's allowlist status via PATCH /api/projects/{id}. */
suspend fun OperatorRepository.updateProjectAllowlist(
  projectId: String,
  allowlisted: Boolean
): Result<JSONObject> = withContext(Dispatchers.IO) {
  runCatching {
    val encoded = URLEncoder.encode(projectId, "UTF-8")
    val body = JSONObject().put("allowlisted", allowlisted).toString()
    openJson("PATCH", "/api/projects/$encoded", body)
  }
}

/** Registers a new project via POST /api/projects. */
suspend fun OperatorRepository.createProject(
  name: String,
  rootPath: String,
  baseBranch: String
): Result<JSONObject> = withContext(Dispatchers.IO) {
  runCatching {
    val body = JSONObject()
      .put("name", name.trim())
      .put("rootPath", rootPath.trim())
      .put("baseBranch", baseBranch.trim().ifBlank { "develop" })
      .toString()
    openJson("POST", "/api/projects", body)
  }
}

/** Loads self-deploy status and latest deploy record from GET /api/deploy. */
suspend fun OperatorRepository.fetchDeployStatus(): Result<DeployStatusSummary?> =
  withContext(Dispatchers.IO) {
    runCatching {
      parseDeployStatus(openJson("GET", "/api/deploy", null))
    }
  }
