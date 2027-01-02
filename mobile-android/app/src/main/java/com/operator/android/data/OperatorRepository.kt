package com.operator.android.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.BufferedReader
import java.net.HttpURLConnection
import java.net.URI
import kotlin.math.roundToInt

/** One streamed chat event emitted by [OperatorRepository.streamChat]. */
sealed class ChatEvent {
  data class Token(val text: String) : ChatEvent()
  data class Thinking(val text: String) : ChatEvent()
  data class ToolStart(val tool: String, val detail: String) : ChatEvent()
  data class ToolEnd(val tool: String, val detail: String) : ChatEvent()
  data class Usage(
    val contextTokens: Long? = null,
    val tokensPerSec: Double? = null,
    val cacheHitPercent: Int? = null,
    val inputTokens: Long? = null,
    val outputTokens: Long? = null
  ) : ChatEvent()
  data class ModelInfo(val model: String) : ChatEvent()
  data class ApprovalRequired(val approval: Approval) : ChatEvent()
  data class BrowserHandoffEvent(val handoff: BrowserHandoff) : ChatEvent()
  /** [prUrl] is set when the server publishes a pull-request link with the done event. */
  data class Done(
    val content: String,
    val prUrl: String? = null,
    val model: String? = null,
    val usage: Usage? = null
  ) : ChatEvent()
  data class Failure(val message: String) : ChatEvent()
}

/** Parses one JSON SSE payload from POST /api/chat into a typed [ChatEvent]. */
internal fun parseChatSseEvent(rawJson: String): ChatEvent? {
  val event = runCatching { JSONObject(rawJson) }.getOrNull() ?: return null
  return when (event.optString("type")) {
    "token" -> ChatEvent.Token(event.optString("content"))
    "thinking" -> ChatEvent.Thinking(event.optString("content"))
    "tool_start" -> {
      val payload = event.optJSONObject("payload") ?: event
      val tool = payload.optString("tool")
        .ifBlank { payload.optString("toolName") }
        .ifBlank { payload.optString("name") }
        .ifBlank { "tool" }
      val detail = payload.optString("detail")
        .ifBlank { payload.optString("summary") }
        .ifBlank { payload.optString("message") }
        .ifBlank { "running…" }
      ChatEvent.ToolStart(tool = tool, detail = detail)
    }
    "tool_end", "tool_result" -> {
      val payload = event.optJSONObject("payload") ?: event
      val tool = payload.optString("tool")
        .ifBlank { payload.optString("toolName") }
        .ifBlank { payload.optString("name") }
        .ifBlank { "tool" }
      val detail = payload.optString("detail")
        .ifBlank { payload.optString("summary") }
        .ifBlank { payload.optString("message") }
        .ifBlank { "done" }
      ChatEvent.ToolEnd(tool = tool, detail = detail)
    }
    "usage" -> {
      val payload = event.optJSONObject("payload") ?: event
      parseUsageObject(payload)
    }
    "status" -> {
      val model = event.optString("model")
        .ifBlank { event.optString("activeModel") }
        .ifBlank { event.optJSONObject("payload")?.optString("model").orEmpty() }
      if (model.isNotBlank()) ChatEvent.ModelInfo(model) else null
    }
    "approval_required", "approval" -> {
      val approval = event.optJSONObject("approval") ?: event.optJSONObject("payload")
      if (approval != null && approval.optString("id").isNotBlank()) {
        ChatEvent.ApprovalRequired(
          Approval(
            id = approval.optString("id"),
            threadId = approval.optString("threadId"),
            tool = approval.optString("tool"),
            riskReason = approval.optString("riskReason"),
            targetDomain = approval.optString("targetDomain").ifEmpty { null }
          )
        )
      } else null
    }
    "browser_handoff" -> {
      val handoff = event.optJSONObject("handoff") ?: event.optJSONObject("payload") ?: event
      val code = handoff.optString("code").ifBlank { "OWNER_TAKEOVER" }
      val id = handoff.optString("id").ifBlank { "handoff-${System.currentTimeMillis()}" }
      ChatEvent.BrowserHandoffEvent(
        BrowserHandoff(
          id = id,
          code = code,
          reason = handoff.optString("reason"),
          url = handoff.optString("url").ifBlank { null },
          title = handoff.optString("title").ifBlank { null },
          headed = handoff.optBoolean("headed", true)
        )
      )
    }
    "done" -> {
      val prUrl = event.optString("prUrl").ifEmpty { null }
      val model = event.optString("model")
        .ifBlank { event.optJSONObject("message")?.optString("modelUsed").orEmpty() }
        .ifBlank { null }
      val usage = event.optJSONObject("usage")?.let { parseUsageObject(it) }
      ChatEvent.Done(event.optString("content"), prUrl = prUrl, model = model, usage = usage)
    }
    "error" -> ChatEvent.Failure(event.optString("error", "Unknown error"))
    else -> null
  }
}

private fun parseUsageObject(json: JSONObject): ChatEvent.Usage? {
  fun optPositiveLong(vararg keys: String): Long? {
    for (key in keys) {
      if (json.has(key) && !json.isNull(key)) {
        val value = json.optLong(key, -1L)
        if (value > 0L) return value
      }
    }
    return null
  }

  fun optPositiveDouble(vararg keys: String): Double? {
    for (key in keys) {
      if (json.has(key) && !json.isNull(key)) {
        val value = json.optDouble(key, Double.NaN)
        if (!value.isNaN() && value > 0.0) return value
      }
    }
    return null
  }

  val inputTokens = optPositiveLong("inputTokens", "promptTokens", "prompt_tokens", "input_tokens")
  val outputTokens = optPositiveLong("outputTokens", "completionTokens", "completion_tokens", "output_tokens")
  val totalTokens = optPositiveLong("totalTokens", "total_tokens")
  val contextTokens = optPositiveLong("contextTokens", "context_tokens")
    ?: inputTokens
    ?: totalTokens
  val tokensPerSec = optPositiveDouble("tokensPerSec", "tokPerSec", "tokens_per_sec", "tps")
  val explicitCachePct = optPositiveDouble("cacheHitPercent", "cache_hit_percent", "cacheHitRate", "cache_hit_rate")
  val cacheRead = optPositiveLong("cacheReadTokens", "cache_read_tokens", "cachedTokens", "cached_tokens")
  val cacheHitPercent = when {
    explicitCachePct != null -> {
      val pct = if (explicitCachePct <= 1.0) (explicitCachePct * 100.0).roundToInt() else explicitCachePct.roundToInt()
      pct.takeIf { it > 0 }?.coerceIn(1, 100)
    }
    cacheRead != null && inputTokens != null && inputTokens > 0L -> {
      val pct = ((cacheRead.toDouble() / inputTokens.toDouble()) * 100.0).roundToInt()
      pct.takeIf { it > 0 }?.coerceIn(1, 100)
    }
    else -> null
  }

  if (contextTokens == null && tokensPerSec == null && cacheHitPercent == null &&
    inputTokens == null && outputTokens == null
  ) {
    return null
  }
  return ChatEvent.Usage(
    contextTokens = contextTokens,
    tokensPerSec = tokensPerSec,
    cacheHitPercent = cacheHitPercent,
    inputTokens = inputTokens,
    outputTokens = outputTokens
  )
}

/** Approval card payload served by GET /api/host/approvals. */
data class Approval(
  val id: String,
  val threadId: String,
  val tool: String,
  val riskReason: String,
  val targetDomain: String?
)

/**
 * Chat session (thread) summary served by GET /api/threads. [status] mirrors the
 * server thread status used for the recents status dot; [pinned] is optional and
 * defaults to false when the server omits it.
 */
data class Session(
  val id: String,
  val title: String,
  val updatedAt: String? = null,
  val status: String = "",
  val pinned: Boolean = false
)

/** In-app update metadata served by GET /api/app-version. */
data class AppVersion(
  val versionCode: Int,
  val apkUrl: String,
  val sha256: String? = null
)

/**
 * Browser takeover handoff payload from POST /api/host/browser.
 * Slice 3 surfaces the live browser state on the chat screen.
 */
data class BrowserHandoff(
  val id: String,
  val code: String,
  val reason: String,
  val url: String?,
  val title: String?,
  val headed: Boolean
)

/** Result of a browser takeover/resume action against the sandbox API. */
sealed class BrowserActionResult {
  data class Success(val handoff: BrowserHandoff?, val message: String) : BrowserActionResult()
  data class Failure(val message: String) : BrowserActionResult()
}

/** Per-file unified diff attached to an assistant message (GET /api/threads/{id}). */
data class MessageDiff(
  val path: String,
  val diff: String,
  val addedLines: Int = 0,
  val removedLines: Int = 0
)

/** Past chat message stored on a thread (GET /api/threads/{id}). */
data class StoredMessage(
  val id: String,
  val role: String,
  val content: String,
  val thought: String? = null,
  val diffs: List<MessageDiff> = emptyList()
)

/** Server-owned context meter contract from GET /api/threads/{id}. */
data class ContextMeter(
  val usedTokens: Long,
  val windowTokens: Long,
  val triggerTokens: Long? = null,
  val fillPercent: Int = 0,
  val tickPercent: Int? = null,
  val usedLabel: String = "",
  val windowLabel: String = ""
)

/** Cumulative token economics for a thread from GET /api/threads/{id}. */
data class TokenEconomics(
  val rounds: Int = 0,
  val promptTokens: Long = 0L,
  val outputTokens: Long = 0L,
  val compactions: Int = 0
)

/** Last compaction boundary metadata stored on a thread. */
data class CompactionInfo(
  val summary: String,
  val compactedAt: String? = null,
  val tokensBefore: Long = 0L,
  val tokensAfter: Long = 0L
)

/** Result of POST /api/threads/{id}/compact. */
data class CompactResult(
  val ok: Boolean,
  val compacted: Boolean = false,
  val tokensBefore: Long? = null,
  val tokensAfter: Long? = null,
  val summary: String? = null,
  val message: String? = null
)

/** Inference engine status snapshot from GET /api/engine. */
data class EngineStatus(
  val status: String,
  val reachable: Boolean,
  val engine: String? = null,
  val model: String? = null,
  val vramMb: Int? = null,
  val maxContext: Long? = null,
  val budgetTokens: Long? = null,
  val triggerTokens: Long? = null,
  val error: String? = null
)

internal fun parseEngineStatus(json: JSONObject): EngineStatus = EngineStatus(
  status = json.optString("status", "unknown").trim().ifBlank { "unknown" },
  reachable = json.optBoolean("reachable", false),
  engine = json.optString("engine").trim().ifBlank { null },
  model = json.optString("model").trim().ifBlank { null },
  vramMb = if (json.has("vram_mb") && !json.isNull("vram_mb")) json.optInt("vram_mb", -1).takeIf { it >= 0 } else null,
  maxContext = if (json.has("max_context") && !json.isNull("max_context")) json.optLong("max_context", -1L).takeIf { it > 0L } else null,
  budgetTokens = if (json.has("budget_tokens") && !json.isNull("budget_tokens")) json.optLong("budget_tokens", -1L).takeIf { it > 0L } else null,
  triggerTokens = if (json.has("trigger_tokens") && !json.isNull("trigger_tokens")) json.optLong("trigger_tokens", -1L).takeIf { it > 0L } else null,
  error = json.optString("error").trim().ifBlank { null }
)

internal fun parseContextMeter(json: JSONObject?): ContextMeter? {
  if (json == null) return null
  val used = json.optLong("usedTokens", -1L)
  val window = json.optLong("windowTokens", -1L)
  if (window <= 0L) return null
  val safeUsed = used.coerceAtLeast(0L)
  val trigger = if (json.has("triggerTokens") && !json.isNull("triggerTokens")) {
    json.optLong("triggerTokens", -1L).takeIf { it > 0L }
  } else null
  val fillPercent = if (json.has("fillPercent") && !json.isNull("fillPercent")) {
    json.optInt("fillPercent", 0).coerceIn(0, 100)
  } else {
    ((safeUsed.toDouble() / window.toDouble()) * 100.0).roundToInt().coerceIn(0, 100)
  }
  val tickPercent = if (json.has("tickPercent") && !json.isNull("tickPercent")) {
    json.optInt("tickPercent", -1).takeIf { it in 0..100 }
  } else {
    trigger?.let { ((it.toDouble() / window.toDouble()) * 100.0).roundToInt().coerceIn(0, 100) }
  }
  return ContextMeter(
    usedTokens = safeUsed,
    windowTokens = window,
    triggerTokens = trigger,
    fillPercent = fillPercent,
    tickPercent = tickPercent,
    usedLabel = json.optString("usedLabel").trim(),
    windowLabel = json.optString("windowLabel").trim()
  )
}

internal fun parseTokenEconomics(json: JSONObject?): TokenEconomics? {
  if (json == null) return null
  val rounds = json.optInt("rounds", 0).coerceAtLeast(0)
  val prompt = json.optLong("promptTokens", 0L).coerceAtLeast(0L)
  val output = json.optLong("outputTokens", 0L).coerceAtLeast(0L)
  val compactions = json.optInt("compactions", 0).coerceAtLeast(0)
  if (rounds == 0 && prompt == 0L && output == 0L && compactions == 0) return null
  return TokenEconomics(rounds = rounds, promptTokens = prompt, outputTokens = output, compactions = compactions)
}

internal fun parseCompactionInfo(json: JSONObject?): CompactionInfo? {
  if (json == null) return null
  val summary = json.optString("summary").trim()
  val before = json.optLong("tokensBefore", 0L).coerceAtLeast(0L)
  val after = json.optLong("tokensAfter", 0L).coerceAtLeast(0L)
  if (summary.isEmpty() && before == 0L && after == 0L) return null
  return CompactionInfo(
    summary = summary,
    compactedAt = json.optString("compactedAt").trim().ifBlank { null },
    tokensBefore = before,
    tokensAfter = after
  )
}

internal fun parseCompactResult(json: JSONObject): CompactResult {
  val error = json.optString("error").trim().ifBlank { null }
  if (error != null) {
    return CompactResult(ok = false, compacted = false, message = error)
  }
  val compacted = json.optBoolean("compacted", true)
  val before = if (json.has("tokensBefore") && !json.isNull("tokensBefore")) {
    json.optLong("tokensBefore", -1L).takeIf { it >= 0L }
  } else null
  val after = if (json.has("tokensAfter") && !json.isNull("tokensAfter")) {
    json.optLong("tokensAfter", -1L).takeIf { it >= 0L }
  } else null
  val summary = json.optString("summary").trim().ifBlank { null }
  val msg = json.optString("message").trim().ifBlank {
    json.optString("reason").trim().ifBlank { null }
  }
  return CompactResult(
    ok = true,
    compacted = compacted,
    tokensBefore = before,
    tokensAfter = after,
    summary = summary,
    message = msg
  )
}

/** Full thread detail returned by GET /api/threads/{id}, including per-thread model & thinking effort. */
data class ThreadDetail(
  val messages: List<StoredMessage>,
  val model: String? = null,
  val reasoningEffort: String? = null,
  val contextMeter: ContextMeter? = null,
  val tokenEconomics: TokenEconomics? = null,
  val compaction: CompactionInfo? = null
)

/** Model entry surfaced in the Model & Thinking picker sheet. */
data class ModelOption(
  val id: String,
  val name: String,
  val subtitle: String = "",
  val installed: Boolean = false,
  val supportsReasoningEffort: Boolean = true,
  val defaultReasoningEffort: String = "xhigh"
)

/** Builds the JSON request body for POST /api/chat, including optional history, model, and reasoning_effort. */
internal fun buildChatRequestPayload(
  threadId: String,
  userMessage: String,
  model: String? = null,
  reasoningEffort: String? = null,
  history: List<Pair<String, String>> = emptyList(),
  clientLocation: ClientLocation? = null
): JSONObject {
  val messagesArray = org.json.JSONArray()
  for ((role, content) in history) {
    val cleanRole = role.trim().lowercase()
    if ((cleanRole == "user" || cleanRole == "assistant") && content.isNotBlank()) {
      messagesArray.put(JSONObject().put("role", cleanRole).put("content", content))
    }
  }
  messagesArray.put(JSONObject().put("role", "user").put("content", userMessage))
  val payload = JSONObject()
    .put("threadId", threadId)
    .put("messages", messagesArray)
  val cleanModel = model?.trim().orEmpty()
  if (cleanModel.isNotEmpty()) {
    payload.put("model", cleanModel)
  }
  val cleanEffort = reasoningEffort?.trim()?.lowercase().orEmpty()
  if (cleanEffort in setOf("low", "medium", "high", "xhigh")) {
    payload.put("reasoning_effort", cleanEffort)
  }
  if (clientLocation != null && clientLocation.hasLocation) {
    payload.put("clientLocation", clientLocation.toJson())
  }
  return payload
}

/** Board item from GET /api/board. */
data class BoardItem(
  val id: String,
  val key: String,
  val title: String,
  val status: String,
  val brief: String
)

/** Overnight morning report summary from GET /api/morning-report. */
data class MorningSummary(
  val totalTasks: Int,
  val completed: Int,
  val failed: Int,
  val active: Int,
  val summaryText: String
)

/** Project entry from GET /api/projects. */
data class ProjectInfo(
  val id: String,
  val name: String,
  val rootPath: String,
  val baseBranch: String,
  val allowlisted: Boolean
)

/** Workspace explorer tree entry from GET /api/explorer/tree. */
data class WorkspaceNode(
  val name: String,
  val path: String,
  val isDirectory: Boolean
)

/** Host settings snapshot from GET/POST /api/settings/host. */
data class HostSettingsSummary(
  val hostAccessEnabled: Boolean,
  val browserEnabled: Boolean,
  val browserHeadedDefault: Boolean,
  val runnerState: String
)

/** Uploaded file metadata returned by POST /api/files. */
data class UploadedFile(
  val name: String,
  val path: String,
  val size: Long
)

/** HTTP client for the Operator sandbox API at 192.168.50.254. */
class OperatorRepository(private val settings: OperatorSettings) {

  /** Queries GET /api/engine for engine liveness, VRAM, and context budget. */
  suspend fun fetchEngineStatus(): Result<EngineStatus> = withContext(Dispatchers.IO) {
    runCatching {
      parseEngineStatus(openJson("GET", "/api/engine", null))
    }
  }

  /** Controls the local inference engine via POST /api/engine {action: "start"|"stop"|"restart"}. */
  suspend fun controlEngine(action: String): Result<EngineStatus> = withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("POST", "/api/engine", JSONObject().put("action", action).toString())
      if (json.has("success") && !json.optBoolean("success", true)) {
        val err = json.optString("error").trim().ifBlank { "Engine $action failed" }
        throw IllegalStateException(err)
      }
      parseEngineStatus(json)
    }
  }

  /** Compacts a thread's conversation history via POST /api/threads/{id}/compact. */
  suspend fun compactThread(threadId: String): Result<CompactResult> = withContext(Dispatchers.IO) {
    runCatching {
      if (threadId.isBlank() || threadId.startsWith("temp-")) {
        return@runCatching CompactResult(
          ok = false,
          compacted = false,
          message = "Temporary chats cannot be compacted."
        )
      }
      val path = "/api/threads/${java.net.URLEncoder.encode(threadId, "UTF-8")}/compact"
      parseCompactResult(openJson("POST", path, "{}"))
    }
  }

  /** Queries GET /api/engine (fallback GET /api/sandbox-status) for the active server model. */
  suspend fun fetchActiveModel(): Result<String?> = withContext(Dispatchers.IO) {
    runCatching {
      val engineModel = runCatching {
        openJson("GET", "/api/engine", null).optString("model").trim()
      }.getOrNull().orEmpty()
      if (engineModel.isNotBlank()) return@runCatching engineModel
      val statusJson = openJson("GET", "/api/sandbox-status", null)
      val llm = statusJson.optJSONObject("services")?.optJSONObject("llm")
      llm?.optString("target_model")?.trim()?.ifBlank { null }
    }
  }

  /** Queries GET /api/sandbox-status (+ /api/engine fallback) for selectable models. */
  suspend fun fetchAvailableModels(): Result<List<ModelOption>> = withContext(Dispatchers.IO) {
    runCatching {
      val statusJson = openJson("GET", "/api/sandbox-status", null)
      val llm = statusJson.optJSONObject("services")?.optJSONObject("llm")
      val installed = mutableSetOf<String>()
      val installedArr = llm?.optJSONArray("installed_models")
      if (installedArr != null) {
        for (i in 0 until installedArr.length()) {
          val id = installedArr.optString(i).trim()
          if (id.isNotEmpty()) installed.add(id)
        }
      }
      val targetModel = llm?.optString("target_model")?.trim().orEmpty()
      val seen = LinkedHashSet<String>()
      val options = mutableListOf<ModelOption>()

      val profilesArr = llm?.optJSONArray("profiles")
      if (profilesArr != null) {
        for (i in 0 until profilesArr.length()) {
          val obj = profilesArr.optJSONObject(i) ?: continue
          val id = obj.optString("id").trim()
          if (id.isEmpty() || !seen.add(id)) continue
          val isInstalled = installed.any { it.equals(id, ignoreCase = true) } ||
            id.equals(targetModel, ignoreCase = true)
          options.add(
            ModelOption(
              id = id,
              name = obj.optString("name").trim().ifEmpty { id },
              subtitle = obj.optString("subtitle").trim().ifEmpty {
                if (isInstalled) "Installed on local engine" else obj.optString("recommendedVRAM").trim()
              },
              installed = isInstalled,
              supportsReasoningEffort = obj.optBoolean("supportsReasoningEffort", true),
              defaultReasoningEffort = obj.optString("defaultReasoningEffort", "xhigh").ifBlank { "xhigh" }
            )
          )
        }
      }

      for (id in installed) {
        if (seen.add(id)) {
          options.add(
            ModelOption(
              id = id,
              name = id,
              subtitle = "Installed on local engine",
              installed = true
            )
          )
        }
      }
      if (targetModel.isNotEmpty() && seen.add(targetModel)) {
        options.add(
          ModelOption(
            id = targetModel,
            name = targetModel,
            subtitle = "Active default model",
            installed = true
          )
        )
      }
      options.sortedByDescending { it.installed }
    }
  }

  /** Persists per-thread model and reasoning effort via POST /api/threads/{id} {action:"setModel"}. */
  suspend fun updateThreadModel(
    threadId: String,
    model: String?,
    reasoningEffort: String?
  ): Result<Unit> = withContext(Dispatchers.IO) {
    runCatching {
      if (threadId.isBlank() || threadId.startsWith("temp-")) return@runCatching
      val body = JSONObject().put("action", "setModel")
      val cleanModel = model?.trim().orEmpty()
      if (cleanModel.isNotEmpty()) body.put("model", cleanModel)
      val cleanEffort = reasoningEffort?.trim()?.lowercase().orEmpty()
      if (cleanEffort in setOf("low", "medium", "high", "xhigh")) {
        body.put("reasoningEffort", cleanEffort)
      }
      val path = "/api/threads/${java.net.URLEncoder.encode(threadId, "UTF-8")}"
      openJson("POST", path, body.toString())
      Unit
    }
  }

  /** Result of an ETag-conditional GET /api/threads/{id} sync poll. */
  sealed class ThreadSyncResult {
    data object NotModified : ThreadSyncResult()
    data class Updated(
      val detail: ThreadDetail,
      val etag: String?,
      val status: String,
      val hasActiveTurn: Boolean
    ) : ThreadSyncResult()
  }

  /**
   * Conditional thread sync via GET /api/threads/{id}?omitHeavyTraceResults=1 with
   * If-None-Match so unchanged threads return HTTP 304 without re-parsing JSON.
   */
  suspend fun syncThreadIfModified(
    threadId: String,
    lastEtag: String?
  ): Result<ThreadSyncResult> = withContext(Dispatchers.IO) {
    runCatching {
      val path = "/api/threads/${java.net.URLEncoder.encode(threadId, "UTF-8")}?omitHeavyTraceResults=1"
      val connection = connect("GET", path)
      if (!lastEtag.isNullOrBlank()) {
        connection.setRequestProperty("If-None-Match", lastEtag)
      }
      try {
        val status = connection.responseCode
        if (status == HttpURLConnection.HTTP_NOT_MODIFIED) {
          return@runCatching ThreadSyncResult.NotModified
        }
        val stream = if (status in 200..299) connection.inputStream else connection.errorStream
        val text = stream?.reader()?.buffered()?.use { it.readText() } ?: ""
        if (status !in 200..299) {
          val msg = runCatching { JSONObject(text).optString("error") }.getOrNull().orEmpty()
          throw IllegalStateException("HTTP $status: ${msg.ifBlank { text.take(120) }}")
        }
        val etag = connection.getHeaderField("ETag")?.trim()?.ifBlank { null }
        val json = JSONObject(text)
        val thread = json.optJSONObject("thread") ?: JSONObject()
        val messages = thread.optJSONArray("messages") ?: org.json.JSONArray()
        val parsedMessages = (0 until messages.length()).mapNotNull { index ->
          val message = messages.getJSONObject(index)
          val id = message.optString("id")
          if (id.isBlank()) null
          else StoredMessage(
            id = id,
            role = message.optString("role"),
            content = message.optString("content"),
            thought = message.optString("thought").ifBlank { null }
          )
        }
        val model = thread.optString("model").trim().ifBlank { null }
        val reasoningEffort = thread.optString("reasoningEffort").trim().lowercase()
          .takeIf { it in setOf("low", "medium", "high", "xhigh") }
        val threadStatus = thread.optString("status").trim()
        val activeTurn = json.optJSONObject("activeTurn")
        val hasActiveTurn = activeTurn != null &&
          activeTurn.optString("status").lowercase() !in setOf("completed", "stopped", "failed", "idle")
        ThreadSyncResult.Updated(
          detail = ThreadDetail(
            messages = parsedMessages,
            model = model,
            reasoningEffort = reasoningEffort
          ),
          etag = etag,
          status = threadStatus,
          hasActiveTurn = hasActiveTurn
        )
      } finally {
        connection.disconnect()
      }
    }
  }

  /** Loads prior messages + per-thread model/effort from GET /api/threads/{id}. */
  suspend fun fetchThreadDetail(threadId: String): Result<ThreadDetail> = withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/threads/${java.net.URLEncoder.encode(threadId, "UTF-8")}", null)
      val thread = json.optJSONObject("thread") ?: org.json.JSONObject()
      val messages = thread.optJSONArray("messages") ?: org.json.JSONArray()
      val parsedMessages = (0 until messages.length()).mapNotNull { index ->
        val message = messages.getJSONObject(index)
        val id = message.optString("id")
        if (id.isBlank()) null
        else {
          val diffsArr = message.optJSONArray("diffs")
          val parsedDiffs = if (diffsArr != null) {
            (0 until diffsArr.length()).mapNotNull { dIdx ->
              val dObj = diffsArr.optJSONObject(dIdx) ?: return@mapNotNull null
              val path = dObj.optString("path").trim()
              val diff = dObj.optString("diff")
              if (path.isEmpty() && diff.isBlank()) null
              else MessageDiff(
                path = path.ifBlank { "changes.diff" },
                diff = diff,
                addedLines = dObj.optInt("addedLines", 0).coerceAtLeast(0),
                removedLines = dObj.optInt("removedLines", 0).coerceAtLeast(0)
              )
            }
          } else emptyList()
          StoredMessage(
            id = id,
            role = message.optString("role"),
            content = message.optString("content"),
            thought = message.optString("thought").ifBlank { null },
            diffs = parsedDiffs
          )
        }
      }
      val model = thread.optString("model").trim().ifBlank { null }
      val reasoningEffort = thread.optString("reasoningEffort").trim().lowercase()
        .takeIf { it in setOf("low", "medium", "high", "xhigh") }
      val contextMeter = parseContextMeter(json.optJSONObject("contextMeter"))
      val tokenEconomics = parseTokenEconomics(thread.optJSONObject("tokenEconomics"))
      val compaction = parseCompactionInfo(thread.optJSONObject("compaction"))
      ThreadDetail(
        messages = parsedMessages,
        model = model,
        reasoningEffort = reasoningEffort,
        contextMeter = contextMeter,
        tokenEconomics = tokenEconomics,
        compaction = compaction
      )
    }
  }

  /** Loads prior messages for a thread from GET /api/threads/{id}; unknown threads yield an empty list. */
  suspend fun fetchThreadMessages(threadId: String): Result<List<StoredMessage>> =
    fetchThreadDetail(threadId).map { it.messages }

  suspend fun fetchSessions(limit: Int = 50): Result<List<Session>> = withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/threads", null)
      val threads = json.optJSONArray("threads") ?: org.json.JSONArray()
      (0 until threads.length()).map { index ->
        val thread = threads.getJSONObject(index)
        Session(
          id = thread.optString("id"),
          title = thread.optString("title"),
          updatedAt = thread.optString("updatedAt").ifEmpty { null },
          status = thread.optString("status"),
          pinned = thread.optBoolean("pinned", false)
        )
      }
        .filter { it.id.isNotBlank() }
        .sortedByDescending { it.updatedAt.orEmpty() }
        .take(limit)
    }
  }

  suspend fun fetchApprovals(threadId: String?): Result<List<Approval>> = withContext(Dispatchers.IO) {
    runCatching {
      val query = if (threadId.isNullOrBlank()) "" else "?threadId=${java.net.URLEncoder.encode(threadId, "UTF-8")}"
      val json = openJson("GET", "/api/host/approvals$query", null)
      val approvals = json.optJSONArray("approvals") ?: org.json.JSONArray()
      (0 until approvals.length()).map { index ->
        val approval = approvals.getJSONObject(index)
        Approval(
          id = approval.optString("id"),
          threadId = approval.optString("threadId"),
          tool = approval.optString("tool"),
          riskReason = approval.optString("riskReason"),
          targetDomain = approval.optString("targetDomain").ifEmpty { null }
        )
      }
    }
  }

  suspend fun decideApproval(approvalId: String, approved: Boolean): Result<Unit> =
    withContext(Dispatchers.IO) {
      runCatching {
        val body = JSONObject()
          .put("approvalId", approvalId)
          .put("action", if (approved) "approved" else "rejected")
        openJson("POST", "/api/host/approvals", body.toString())
        Unit
      }
    }

  /**
   * Slice 3 browser takeover: POST /api/host/browser.
   * [action] is "takeover" or "resume"; never throws, failures come back as [BrowserActionResult.Failure].
   */
  suspend fun browserAction(
    threadId: String,
    action: String,
    handoffId: String? = null
  ): BrowserActionResult = withContext(Dispatchers.IO) {
    runCatching {
      val body = JSONObject()
        .put("threadId", threadId)
        .put("action", action)
      if (!handoffId.isNullOrBlank()) body.put("handoffId", handoffId)
      val json = openJson("POST", "/api/host/browser", body.toString())
      val handoff = json.optJSONObject("handoff")?.let { parseHandoff(it) }
      val message = when {
        json.optBoolean("success", false) && action == "takeover" ->
          handoff?.url?.let { "Takeover active at $it" } ?: "Takeover active in the headed browser window"
        json.optBoolean("success", false) -> "Browser session resumed"
        else -> json.optString("error").ifEmpty { "Browser action failed" }
      }
      if (json.optBoolean("success", false)) BrowserActionResult.Success(handoff, message)
      else BrowserActionResult.Failure(message)
    }.getOrElse { BrowserActionResult.Failure(it.message ?: "Network error") }
  }

  /**
   * In-app update check: GET /api/app-version returns {versionCode, apkUrl}.
   * [apkUrl] may be absolute or a server-relative path; [resolveUrl] makes either fetchable.
   */
  suspend fun fetchAppVersion(): Result<AppVersion> = withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/app-version", null)
      AppVersion(
        versionCode = json.optInt("versionCode", 0),
        apkUrl = json.optString("apkUrl"),
        sha256 = json.optString("sha256").trim().ifEmpty { null }
      )
    }
  }

  /** Joins a possibly relative [url] with the configured base url; absolute urls pass through. */
  fun resolveUrl(url: String): String {
    val trimmed = url.trim()
    if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed
    return settings.baseUrl + (if (trimmed.startsWith("/")) trimmed else "/$trimmed")
  }

  private fun parseHandoff(json: JSONObject): BrowserHandoff = BrowserHandoff(
    id = json.optString("id"),
    code = json.optString("code"),
    reason = json.optString("reason"),
    url = json.optString("url").ifEmpty { null },
    title = json.optString("title").ifEmpty { null },
    headed = json.optBoolean("headed", true)
  )

  /**
   * Slice 3 mid-turn voice steer: POST /api/threads/{id}/steer.
   * The transcript is queued as a steer into the active turn; never throws.
   */
  suspend fun steer(threadId: String, text: String): Result<Unit> = withContext(Dispatchers.IO) {
    runCatching {
      val path = "/api/threads/${java.net.URLEncoder.encode(threadId, "UTF-8")}/steer"
      openJson("POST", path, JSONObject().put("text", text).toString())
      Unit
    }
  }

  /** Pins or unpins a thread via PATCH /api/threads/{id} {action:"pin", pinned}. */
  suspend fun pinThread(threadId: String, pinned: Boolean): Result<Unit> =
    withContext(Dispatchers.IO) {
      runCatching {
        if (threadId.isBlank()) throw IllegalArgumentException("threadId is blank")
        val path = "/api/threads/${java.net.URLEncoder.encode(threadId, "UTF-8")}"
        val body = JSONObject()
          .put("action", "pin")
          .put("pinned", pinned)
        openJson("PATCH", path, body.toString())
        Unit
      }
    }

  /** Renames a thread via PATCH /api/threads/{id} {action:"rename", title}. */
  suspend fun renameThread(threadId: String, title: String): Result<Unit> =
    withContext(Dispatchers.IO) {
      runCatching {
        val trimmed = title.trim()
        if (threadId.isBlank() || trimmed.isEmpty()) {
          throw IllegalArgumentException("threadId or title is blank")
        }
        val path = "/api/threads/${java.net.URLEncoder.encode(threadId, "UTF-8")}"
        val body = JSONObject()
          .put("action", "rename")
          .put("title", trimmed)
        openJson("PATCH", path, body.toString())
        Unit
      }
    }

  /** Deletes a thread via DELETE /api/threads/{id}. */
  suspend fun deleteThread(threadId: String): Result<Unit> =
    withContext(Dispatchers.IO) {
      runCatching {
        if (threadId.isBlank()) throw IllegalArgumentException("threadId is blank")
        val path = "/api/threads/${java.net.URLEncoder.encode(threadId, "UTF-8")}"
        openJson("DELETE", path, null)
        Unit
      }
    }

  /** Stop button: POST /api/threads/{id} {action:"stop"} aborts the run server-side. */
  suspend fun stopTurn(threadId: String): Result<Unit> = withContext(Dispatchers.IO) {
    runCatching {
      val path = "/api/threads/${java.net.URLEncoder.encode(threadId, "UTF-8")}"
      openJson("POST", path, JSONObject().put("action", "stop").toString())
      Unit
    }
  }

  /** Loads board items from GET /api/board. */
  suspend fun fetchBoard(): Result<List<BoardItem>> = withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/board", null)
      val arr = json.optJSONArray("items") ?: org.json.JSONArray()
      (0 until arr.length()).map { i ->
        val obj = arr.getJSONObject(i)
        BoardItem(
          id = obj.optString("id"),
          key = obj.optString("key"),
          title = obj.optString("title"),
          status = obj.optString("status"),
          brief = obj.optString("brief")
        )
      }
    }
  }

  /** Loads overnight morning report from GET /api/morning-report. */
  suspend fun fetchMorningReport(): Result<MorningSummary> = withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/morning-report", null)
      val overnight = json.optJSONObject("overnightReport") ?: JSONObject()
      val summary = overnight.optJSONObject("summary") ?: overnight
      MorningSummary(
        totalTasks = summary.optInt("totalTasks", overnight.optInt("total", 0)),
        completed = summary.optInt("completedCount", summary.optInt("completed", 0)),
        failed = summary.optInt("failedCount", summary.optInt("failed", 0)),
        active = summary.optInt(
          "activeCount",
          summary.optInt(
            "parkedCount",
            summary.optInt("active", summary.optInt("inProgress", 0))
          )
        ),
        summaryText = overnight.optString("summaryMarkdown")
          .ifBlank { overnight.optString("markdown") }
          .ifBlank { overnight.optString("headline") }
          .ifBlank { "No overnight tasks recorded yet." }
      )
    }
  }

  /** Loads registered projects from GET /api/projects. */
  suspend fun fetchProjects(): Result<List<ProjectInfo>> = withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/projects", null)
      val arr = json.optJSONArray("projects") ?: org.json.JSONArray()
      (0 until arr.length()).map { i ->
        val obj = arr.getJSONObject(i)
        ProjectInfo(
          id = obj.optString("id"),
          name = obj.optString("name"),
          rootPath = obj.optString("root_path").ifBlank { obj.optString("rootPath") },
          baseBranch = obj.optString("base_branch").ifBlank { obj.optString("baseBranch", "main") },
          allowlisted = obj.optInt("allowlisted", 0) == 1 || obj.optBoolean("allowlisted", false)
        )
      }
    }
  }

  /** Lists workspace directory entries from GET /api/explorer/tree. */
  suspend fun fetchWorkspaceTree(relPath: String = "", depth: Int? = null): Result<List<WorkspaceNode>> =
    withContext(Dispatchers.IO) {
      runCatching {
        val params = buildList {
          if (relPath.isNotBlank()) add("path=${java.net.URLEncoder.encode(relPath, "UTF-8")}")
          if (depth != null && depth >= 1) add("depth=$depth")
        }
        val query = if (params.isEmpty()) "" else "?${params.joinToString("&")}"
        val json = openJson("GET", "/api/explorer/tree$query", null)
        val tree = json.optJSONObject("tree") ?: JSONObject()
        val children = tree.optJSONArray("children") ?: org.json.JSONArray()
        (0 until children.length()).map { i ->
          val node = children.getJSONObject(i)
          WorkspaceNode(
            name = node.optString("name"),
            path = node.optString("path"),
            isDirectory = node.optString("type") == "directory" || node.optBoolean("isDirectory", false)
          )
        }
      }
    }

  /** Reads a workspace file preview from GET /api/explorer/read. */
  suspend fun fetchWorkspaceFile(relPath: String): Result<String> = withContext(Dispatchers.IO) {
    runCatching {
      val query = "?path=${java.net.URLEncoder.encode(relPath, "UTF-8")}"
      val json = openJson("GET", "/api/explorer/read$query", null)
      json.optString("content")
    }
  }

  /** Loads server host settings from GET /api/settings/host. */
  suspend fun fetchHostSettings(): Result<HostSettingsSummary> = withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/settings/host", null)
      HostSettingsSummary(
        hostAccessEnabled = json.optBoolean("hostAccessEnabled", false),
        browserEnabled = json.optBoolean("browserEnabled", false),
        browserHeadedDefault = json.optBoolean("browserHeadedDefault", false),
        runnerState = json.optString("runnerState", "unknown")
      )
    }
  }

  /** Updates server host settings via POST /api/settings/host. */
  suspend fun updateHostSettings(
    hostAccessEnabled: Boolean? = null,
    browserEnabled: Boolean? = null
  ): Result<HostSettingsSummary> = withContext(Dispatchers.IO) {
    runCatching {
      val body = JSONObject()
      if (hostAccessEnabled != null) body.put("hostAccessEnabled", hostAccessEnabled)
      if (browserEnabled != null) body.put("browserEnabled", browserEnabled)
      val json = openJson("POST", "/api/settings/host", body.toString())
      HostSettingsSummary(
        hostAccessEnabled = json.optBoolean("hostAccessEnabled", false),
        browserEnabled = json.optBoolean("browserEnabled", false),
        browserHeadedDefault = json.optBoolean("browserHeadedDefault", false),
        runnerState = json.optString("runnerState", "updated")
      )
    }
  }

  /** Multipart file upload to POST /api/files. */
  suspend fun uploadFile(
    filename: String,
    mimeType: String,
    bytes: ByteArray
  ): Result<UploadedFile> = withContext(Dispatchers.IO) {
    runCatching {
      val boundary = "----OperatorBoundary${System.currentTimeMillis()}"
      val connection = connect("POST", "/api/files")
      connection.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
      connection.doOutput = true
      try {
        connection.outputStream.use { out ->
          val header = buildString {
            append("--$boundary\r\n")
            append("Content-Disposition: form-data; name=\"file\"; filename=\"$filename\"\r\n")
            append("Content-Type: ${mimeType.ifBlank { "application/octet-stream" }}\r\n\r\n")
          }
          out.write(header.toByteArray(Charsets.UTF_8))
          out.write(bytes)
          out.write("\r\n--$boundary--\r\n".toByteArray(Charsets.UTF_8))
          out.flush()
        }
        val status = connection.responseCode
        val stream = if (status in 200..299) connection.inputStream else connection.errorStream
        val text = stream?.reader()?.buffered()?.use { it.readText() } ?: ""
        if (status !in 200..299) {
          throw IllegalStateException(formatUploadError(status, text))
        }
        val json = JSONObject(text)
        UploadedFile(
          name = json.optString("name", filename),
          path = json.optString("path"),
          size = json.optLong("size", bytes.size.toLong())
        )
      } finally {
        connection.disconnect()
      }
    }
  }

  /** Streams chat completion events over SSE. Never throws; failures arrive as [ChatEvent.Failure]. */
  fun streamChat(
    threadId: String,
    userMessage: String,
    model: String? = null,
    reasoningEffort: String? = null,
    history: List<Pair<String, String>> = emptyList(),
    clientLocation: ClientLocation? = null
  ): Flow<ChatEvent> = flow {
    val connection = connect("POST", "/api/chat")
    val payload = buildChatRequestPayload(
      threadId = threadId,
      userMessage = userMessage,
      model = model,
      reasoningEffort = reasoningEffort,
      history = history,
      clientLocation = clientLocation
    )
    try {
      connection.doOutput = true
      connection.getOutputStream().bufferedWriter().use { it.write(payload.toString()) }
      val status = connection.responseCode
      val stream = if (status in 200..299) connection.inputStream else connection.errorStream
      if (stream == null) {
        emit(ChatEvent.Failure("Server returned HTTP $status"))
        return@flow
      }
      val reader = BufferedReader(stream.reader().buffered())
      while (true) {
        val line = reader.readLine() ?: break
        if (!line.startsWith("data:")) continue
        val json = line.removePrefix("data:").trim()
        if (json.isEmpty()) continue
        val parsed = parseChatSseEvent(json) ?: continue
        emit(parsed)
        if (parsed is ChatEvent.Done || parsed is ChatEvent.Failure) {
          return@flow
        }
      }
      emit(ChatEvent.Failure("Connection closed before completion"))
    } catch (error: Exception) {
      emit(ChatEvent.Failure(error.message ?: "Network error"))
    } finally {
      connection.disconnect()
    }
  }.flowOn(Dispatchers.IO)

  internal fun openRawText(method: String, path: String, body: String? = null): String {
    val connection = connect(method, path)
    if (body != null) {
      connection.setRequestProperty("Content-Type", "application/json")
      connection.doOutput = true
      connection.getOutputStream().bufferedWriter().use { it.write(body) }
    }
    try {
      val status = connection.responseCode
      val stream = if (status in 200..299) connection.inputStream else connection.errorStream
      val text = stream?.reader()?.buffered()?.use { it.readText() } ?: ""
      if (status !in 200..299) {
        val msg = runCatching { JSONObject(text).optString("error") }.getOrNull().orEmpty()
        throw IllegalStateException("HTTP $status: ${msg.ifBlank { text.take(120) }}")
      }
      return text
    } finally {
      connection.disconnect()
    }
  }

  internal fun openJson(method: String, path: String, body: String?): JSONObject {
    val text = openRawText(method, path, body).trim()
    return if (text.isEmpty()) JSONObject() else JSONObject(text)
  }

  /** Returns the configured operator API token, or blank when unset. */
  fun authToken(): String = settings.apiToken

  /** Returns the configured server base URL. */
  fun baseUrl(): String = settings.baseUrl

  /** Creates an authenticated [BrowserLiveClient] backed by the same [OperatorSettings]. */
  fun browserLiveClient(): BrowserLiveClient = BrowserLiveClient(settings)

  /** Registers a UnifiedPush endpoint with the local-first orchestrator (`POST /api/push/register`). */
  suspend fun registerPushEndpoint(
    endpoint: String,
    token: String,
    label: String = "Android"
  ): Result<Unit> = withContext(Dispatchers.IO) {
    runCatching {
      val payload = JSONObject()
        .put("endpoint", endpoint)
        .put("token", token)
        .put("label", label)
      openJson("POST", "/api/push/register", payload.toString())
      Unit
    }
  }

  /** Unregisters a UnifiedPush endpoint from the orchestrator (`DELETE /api/push/register`). */
  suspend fun unregisterPushEndpoint(token: String): Result<Unit> = withContext(Dispatchers.IO) {
    runCatching {
      val payload = JSONObject().put("token", token)
      openJson("DELETE", "/api/push/register", payload.toString())
      Unit
    }
  }

  /** Triggers a test push notification from the orchestrator (`POST /api/push/test`). */
  suspend fun sendTestPush(): Result<Int> = withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("POST", "/api/push/test", "{}")
      json.optInt("delivered", 0)
    }
  }

  private fun connect(method: String, path: String): HttpURLConnection {
    val url = URI(settings.baseUrl + path).toURL()
    return (url.openConnection() as HttpURLConnection).apply {
      requestMethod = method
      connectTimeout = 15_000
      readTimeout = 120_000
      setRequestProperty("Accept", "text/event-stream, application/json")
      val token = settings.apiToken.trim()
      if (token.isNotEmpty()) {
        setRequestProperty("X-Operator-Token", token)
        setRequestProperty("Authorization", "Bearer $token")
      }
      if (method == "POST" || method == "PATCH") setRequestProperty("Content-Type", "application/json")
    }
  }
}
