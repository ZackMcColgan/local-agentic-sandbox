package com.operator.android.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder

/** Scheduled task item served by GET /api/schedules. */
data class ScheduleItem(
  val id: String,
  val name: String,
  val cronExpression: String,
  val taskDescription: String,
  val enabled: Boolean,
  val createdAt: String? = null,
  val lastRun: String? = null,
  val nextRun: String? = null,
  val failureCount: Int = 0
)

/** Scheduler daemon health report served by GET /api/scheduler/health. */
data class SchedulerHealth(
  val status: String,
  val daemonActive: Boolean,
  val daemonPid: Int = 0,
  val daemonLastTick: String? = null,
  val daemonStale: Boolean = false,
  val schedulerActive: Boolean = false,
  val activeScheduleId: String? = null,
  val totalSchedules: Int = 0,
  val enabledSchedules: Int = 0,
  val nextRun: String? = null
)

/** Trigger response served by POST /api/schedules/:id/trigger. */
data class ScheduleTriggerResult(
  val runId: String,
  val status: String
)

/** Skill item aggregated from GET /api/skills (candidates, active files, flywheel patterns). */
data class SkillItem(
  val id: String,
  val name: String,
  val description: String,
  val source: String,
  val category: String = "",
  val content: String = "",
  val tags: List<String> = emptyList(),
  val metadata: Map<String, String> = emptyMap()
)

/** Standing memory fact served by GET /api/memory. */
data class MemoryItem(
  val id: String,
  val key: String,
  val value: String,
  val updatedAt: String? = null,
  val category: String = "fact"
)

/** Owner standing memory settings served by GET /api/settings/memory. */
data class MemorySettingsSummary(
  val text: String = "",
  val updatedAt: String? = null,
  val memoryEnabled: Boolean = text.isNotBlank(),
  val maxChars: Int = 2000
)

/** Parses GET /api/schedules JSON payload into a typed list of [ScheduleItem]. */
internal fun parseSchedulesResponse(json: JSONObject): List<ScheduleItem> {
  val arr = json.optJSONArray("schedules") ?: JSONArray()
  return (0 until arr.length()).mapNotNull { i ->
    val obj = arr.optJSONObject(i) ?: return@mapNotNull null
    parseScheduleObject(obj)
  }
}

/** Parses a single schedule JSON object into a [ScheduleItem]. */
internal fun parseScheduleObject(obj: JSONObject): ScheduleItem? {
  val id = obj.optString("id").trim()
  if (id.isEmpty()) return null
  val description = obj.optString("taskDescription")
    .ifBlank { obj.optString("prompt") }
    .ifBlank { obj.optString("description") }
    .trim()
  val explicitName = obj.optString("name")
    .ifBlank { obj.optString("title") }
    .trim()
  val derivedName = explicitName.ifBlank {
    description.lineSequence().firstOrNull()?.trim()?.take(48).orEmpty().ifBlank { id }
  }
  return ScheduleItem(
    id = id,
    name = derivedName,
    cronExpression = obj.optString("cronExpression")
      .ifBlank { obj.optString("cron") }
      .ifBlank { obj.optString("interval") }
      .trim(),
    taskDescription = description,
    enabled = obj.optBoolean("enabled", true),
    createdAt = obj.optString("createdAt").ifBlank { null },
    lastRun = obj.optString("lastRun").ifBlank { null },
    nextRun = obj.optString("nextRun").ifBlank { null },
    failureCount = obj.optInt("failureCount", 0)
  )
}

/** Parses GET /api/scheduler/health JSON payload into [SchedulerHealth]. */
internal fun parseSchedulerHealthResponse(json: JSONObject): SchedulerHealth {
  val status = json.optString("status").ifBlank { "not-running" }
  val daemon = json.optJSONObject("daemon")
  val scheduler = json.optJSONObject("scheduler")
  val schedules = json.optJSONObject("schedules")
  return SchedulerHealth(
    status = status,
    daemonActive = daemon?.optBoolean("active", false) ?: false,
    daemonPid = daemon?.optInt("pid", 0) ?: 0,
    daemonLastTick = daemon?.optString("lastTick")?.ifBlank { null },
    daemonStale = daemon?.optBoolean("stale", false) ?: false,
    schedulerActive = scheduler?.optBoolean("active", false) ?: false,
    activeScheduleId = scheduler?.optString("scheduleId")?.ifBlank { null },
    totalSchedules = schedules?.optInt("total", 0) ?: 0,
    enabledSchedules = schedules?.optInt("enabled", 0) ?: 0,
    nextRun = schedules?.optString("nextRun")?.ifBlank { null }
  )
}

/** Parses GET /api/skills JSON payload into a deduplicated list of [SkillItem]. */
internal fun parseSkillsResponse(json: JSONObject): List<SkillItem> {
  val result = mutableListOf<SkillItem>()
  val seenIds = mutableSetOf<String>()

  fun addUnique(item: SkillItem) {
    if (seenIds.add(item.id)) {
      result.add(item)
    }
  }

  val allCandidates = json.optJSONArray("allCandidates") ?: JSONArray()
  for (i in 0 until allCandidates.length()) {
    val obj = allCandidates.optJSONObject(i) ?: continue
    val id = obj.optString("id").trim()
    if (id.isEmpty()) continue
    val title = obj.optString("title").ifBlank { obj.optString("name") }.ifBlank { id }
    val pattern = obj.optString("pattern").trim()
    val summary = obj.optString("solutionSummary").ifBlank { obj.optString("description") }.trim()
    val status = obj.optString("status").ifBlank { "pending" }
    val skillMd = obj.optString("skillMd").ifBlank { summary }
    val occurrences = obj.optInt("occurrences", 0)
    val meta = buildMap {
      put("ID", id)
      put("Status", status)
      if (pattern.isNotBlank()) put("Pattern", pattern)
      if (occurrences > 0) put("Occurrences", occurrences.toString())
      obj.optString("skillMdPath").takeIf { it.isNotBlank() }?.let { put("Path", it) }
      obj.optString("lastObserved").takeIf { it.isNotBlank() }?.let { put("Last observed", it) }
    }
    addUnique(
      SkillItem(
        id = id,
        name = title,
        description = summary.ifBlank { "Observed pattern: $pattern" },
        source = status,
        category = pattern,
        content = skillMd,
        tags = listOfNotNull(status.takeIf { it.isNotBlank() }, pattern.takeIf { it.isNotBlank() }),
        metadata = meta
      )
    )
  }

  val flywheel = json.optJSONArray("flywheelSkills") ?: JSONArray()
  for (i in 0 until flywheel.length()) {
    val obj = flywheel.optJSONObject(i) ?: continue
    val id = obj.optString("skillId").ifBlank { obj.optString("id") }.trim()
    if (id.isEmpty()) continue
    val name = obj.optString("name").ifBlank { id }
    val description = obj.optString("description").trim()
    val domain = obj.optString("domain").trim()
    val template = obj.optString("patternTemplate").ifBlank { description }
    val useCount = obj.optInt("useCount", 0)
    val confidence = obj.optDouble("confidenceScore", Double.NaN)
    val meta = buildMap {
      put("ID", id)
      put("Source", "flywheel")
      if (domain.isNotBlank()) put("Domain", domain)
      if (useCount > 0) put("Uses", useCount.toString())
      if (!confidence.isNaN()) put("Confidence", "${(confidence * 100).toInt()}%")
      obj.optString("sourceTaskId").takeIf { it.isNotBlank() }?.let { put("Source task", it) }
      obj.optString("createdAt").takeIf { it.isNotBlank() }?.let { put("Created", it) }
    }
    addUnique(
      SkillItem(
        id = id,
        name = name,
        description = description.ifBlank { "Flywheel skill pattern" },
        source = "flywheel",
        category = domain,
        content = template,
        tags = listOfNotNull("flywheel", domain.takeIf { it.isNotBlank() }),
        metadata = meta
      )
    )
  }

  val active = json.optJSONArray("activeSkills") ?: JSONArray()
  for (i in 0 until active.length()) {
    val rawObj = active.optJSONObject(i)
    if (rawObj != null) {
      val id = rawObj.optString("id").ifBlank { rawObj.optString("name") }.trim()
      if (id.isEmpty()) continue
      val name = rawObj.optString("name").ifBlank { id }
      val desc = rawObj.optString("description").trim()
      val cat = rawObj.optString("category").ifBlank { rawObj.optString("domain") }.trim()
      val content = rawObj.optString("content").ifBlank { rawObj.optString("instructions") }.ifBlank { desc }
      val tagsArr = rawObj.optJSONArray("tags")
      val tags = if (tagsArr != null) {
        (0 until tagsArr.length()).mapNotNull { t -> tagsArr.optString(t).takeIf { it.isNotBlank() } }
      } else {
        emptyList()
      }
      addUnique(
        SkillItem(
          id = id,
          name = name,
          description = desc,
          source = rawObj.optString("source").ifBlank { "active" },
          category = cat,
          content = content,
          tags = tags,
          metadata = mapOf("ID" to id, "Source" to "active")
        )
      )
    } else {
      val filename = active.optString(i).trim()
      if (filename.isEmpty()) continue
      // Skip if already represented by an approved candidate whose id is embedded in the filename
      val alreadyRepresented = seenIds.any { existingId ->
        filename.contains("skill-$existingId-", ignoreCase = true) || filename.equals(existingId, ignoreCase = true)
      }
      if (alreadyRepresented) continue
      val cleanName = filename
        .removePrefix("skill-")
        .removeSuffix(".md")
        .replace('-', ' ')
        .replace('_', ' ')
        .trim()
        .ifBlank { filename }
      addUnique(
        SkillItem(
          id = filename,
          name = cleanName,
          description = "Active skill file: $filename",
          source = "active",
          category = "skill.md",
          content = "Active skill loaded from workspace skills directory:\n`$filename`",
          tags = listOf("active", "markdown"),
          metadata = mapOf("File" to filename, "Source" to "active")
        )
      )
    }
  }

  val genericSkills = json.optJSONArray("skills") ?: JSONArray()
  for (i in 0 until genericSkills.length()) {
    val obj = genericSkills.optJSONObject(i) ?: continue
    val id = obj.optString("id").ifBlank { obj.optString("name") }.trim()
    if (id.isEmpty()) continue
    val tagsArr = obj.optJSONArray("tags")
    val tags = if (tagsArr != null) {
      (0 until tagsArr.length()).mapNotNull { t -> tagsArr.optString(t).takeIf { it.isNotBlank() } }
    } else {
      emptyList()
    }
    addUnique(
      SkillItem(
        id = id,
        name = obj.optString("name").ifBlank { id },
        description = obj.optString("description").trim(),
        source = obj.optString("source").ifBlank { "skill" },
        category = obj.optString("category").trim(),
        content = obj.optString("content").ifBlank { obj.optString("instructions") }.trim(),
        tags = tags,
        metadata = mapOf("ID" to id)
      )
    )
  }

  return result
}

/** Parses GET /api/memory JSON payload into a typed list of [MemoryItem]. */
internal fun parseMemoriesResponse(json: JSONObject): List<MemoryItem> {
  val arr = json.optJSONArray("facts")
    ?: json.optJSONArray("memories")
    ?: json.optJSONArray("items")
    ?: JSONArray()
  return (0 until arr.length()).mapNotNull { i ->
    val obj = arr.optJSONObject(i) ?: return@mapNotNull null
    val key = obj.optString("key")
      .ifBlank { obj.optString("category") }
      .ifBlank { obj.optString("scope") }
      .trim()
    val value = obj.optString("value")
      .ifBlank { obj.optString("content") }
      .trim()
    val id = obj.optString("id").ifBlank { key }.trim()
    if (id.isEmpty() && value.isEmpty()) return@mapNotNull null
    MemoryItem(
      id = id.ifBlank { "fact-$i" },
      key = key.ifBlank { id },
      value = value,
      updatedAt = obj.optString("updatedAt")
        .ifBlank { obj.optString("createdAt") }
        .ifBlank { null },
      category = obj.optString("category")
        .ifBlank { obj.optString("scope") }
        .ifBlank { "standing fact" }
    )
  }
}

/** Parses GET /api/settings/memory JSON payload into [MemorySettingsSummary]. */
internal fun parseMemorySettingsResponse(json: JSONObject): MemorySettingsSummary {
  val text = json.optString("text", "")
  val updatedAt = json.optString("updatedAt").ifBlank { null }
  val enabled = if (json.has("memoryEnabled")) {
    json.optBoolean("memoryEnabled", text.isNotBlank())
  } else {
    text.isNotBlank()
  }
  val maxChars = json.optInt("maxChars", 2000).coerceAtLeast(1)
  return MemorySettingsSummary(
    text = text,
    updatedAt = updatedAt,
    memoryEnabled = enabled,
    maxChars = maxChars
  )
}

/** Loads all schedules from GET /api/schedules. */
suspend fun OperatorRepository.fetchSchedules(): Result<List<ScheduleItem>> =
  withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/schedules", null)
      parseSchedulesResponse(json)
    }
  }

/** Loads scheduler daemon health from GET /api/scheduler/health. */
suspend fun OperatorRepository.fetchSchedulerHealth(): Result<SchedulerHealth> =
  withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/scheduler/health", null)
      parseSchedulerHealthResponse(json)
    }
  }

/** Toggles a schedule's enabled flag via PATCH /api/schedules/{id}. */
suspend fun OperatorRepository.toggleSchedule(id: String, enabled: Boolean): Result<ScheduleItem> =
  withContext(Dispatchers.IO) {
    runCatching {
      val encodedId = URLEncoder.encode(id, "UTF-8")
      val body = JSONObject().put("enabled", enabled).toString()
      val json = openJson("PATCH", "/api/schedules/$encodedId", body)
      val schedObj = json.optJSONObject("schedule") ?: json
      parseScheduleObject(schedObj)
        ?: ScheduleItem(
          id = id,
          name = id,
          cronExpression = "",
          taskDescription = "",
          enabled = enabled
        )
    }
  }

/** Triggers an immediate schedule run via POST /api/schedules/{id}/trigger. */
suspend fun OperatorRepository.triggerSchedule(id: String): Result<ScheduleTriggerResult> =
  withContext(Dispatchers.IO) {
    runCatching {
      val encodedId = URLEncoder.encode(id, "UTF-8")
      val json = openJson("POST", "/api/schedules/$encodedId/trigger", "{}")
      ScheduleTriggerResult(
        runId = json.optString("runId").ifBlank { "triggered" },
        status = json.optString("status").ifBlank { "active" }
      )
    }
  }

/** Creates a new schedule via POST /api/schedules. */
suspend fun OperatorRepository.createSchedule(
  cronExpression: String,
  taskDescription: String
): Result<ScheduleItem> = withContext(Dispatchers.IO) {
  runCatching {
    val body = JSONObject()
      .put("cronExpression", cronExpression.trim())
      .put("taskDescription", taskDescription.trim())
      .toString()
    val json = openJson("POST", "/api/schedules", body)
    val id = json.optString("id").ifBlank { "sched-${System.currentTimeMillis()}" }
    val nextRun = json.optString("nextRun").ifBlank { null }
    ScheduleItem(
      id = id,
      name = taskDescription.trim().lineSequence().firstOrNull()?.take(48).orEmpty().ifBlank { id },
      cronExpression = cronExpression.trim(),
      taskDescription = taskDescription.trim(),
      enabled = true,
      nextRun = nextRun
    )
  }
}

/** Deletes a schedule via DELETE /api/schedules/{id}. */
suspend fun OperatorRepository.deleteSchedule(id: String): Result<Unit> =
  withContext(Dispatchers.IO) {
    runCatching {
      val encodedId = URLEncoder.encode(id, "UTF-8")
      openJson("DELETE", "/api/schedules/$encodedId", null)
      Unit
    }
  }

/** Loads skills from GET /api/skills. */
suspend fun OperatorRepository.fetchSkills(): Result<List<SkillItem>> =
  withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/skills", null)
      parseSkillsResponse(json)
    }
  }

/** Loads standing memories from GET /api/memory, optionally filtered by [query]. */
suspend fun OperatorRepository.fetchMemories(query: String? = null): Result<List<MemoryItem>> =
  withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/memory", null)
      val all = parseMemoriesResponse(json)
      val needle = query?.trim()?.lowercase().orEmpty()
      if (needle.isEmpty()) {
        all
      } else {
        all.filter { item ->
          item.key.lowercase().contains(needle) ||
            item.value.lowercase().contains(needle) ||
            item.category.lowercase().contains(needle)
        }
      }
    }
  }

/** Loads owner memory settings from GET /api/settings/memory. */
suspend fun OperatorRepository.fetchMemorySettings(): Result<MemorySettingsSummary> =
  withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/settings/memory", null)
      parseMemorySettingsResponse(json)
    }
  }

/** Saves owner memory settings via PUT /api/settings/memory. */
suspend fun OperatorRepository.updateMemorySettings(text: String): Result<MemorySettingsSummary> =
  withContext(Dispatchers.IO) {
    runCatching {
      val body = JSONObject().put("text", text).toString()
      val json = openJson("PUT", "/api/settings/memory", body)
      parseMemorySettingsResponse(json)
    }
  }

/** Adds or updates a standing memory fact via POST /api/memory. */
suspend fun OperatorRepository.addMemory(
  key: String,
  value: String
): Result<List<MemoryItem>> = withContext(Dispatchers.IO) {
  runCatching {
    val body = JSONObject()
      .put("key", key.trim())
      .put("value", value.trim())
      .toString()
    val json = openJson("POST", "/api/memory", body)
    parseMemoriesResponse(json)
  }
}

/** Deletes a standing memory fact by key via POST /api/memory ({ key, delete: true }). */
suspend fun OperatorRepository.deleteMemory(key: String): Result<List<MemoryItem>> =
  withContext(Dispatchers.IO) {
    runCatching {
      val body = JSONObject()
        .put("key", key.trim())
        .put("delete", true)
        .toString()
      val json = openJson("POST", "/api/memory", body)
      parseMemoriesResponse(json)
    }
  }
