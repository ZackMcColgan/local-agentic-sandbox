package com.operator.android.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLEncoder
import java.util.Base64

/** Lifecycle state of a thread's remote Chromium live session. */
enum class BrowserSessionState {
  IDLE,
  AGENT_ACTING,
  WAITING_APPROVAL,
  HANDOFF,
  OWNER_TAKEOVER
}

/** One browser audit action emitted on the live view SSE stream. */
data class BrowserLiveAction(
  val ts: String = "",
  val tool: String,
  val action: String? = null,
  val domain: String? = null,
  val url: String? = null,
  val elementName: String? = null,
  val outcome: String? = null,
  val error: String? = null
)

/** Decoded JPEG frame payload streamed from GET /api/host/browser/live/stream. */
data class BrowserLiveFrame(
  val seq: Int,
  val ts: Long,
  val mimeType: String,
  val jpegBytes: ByteArray,
  val width: Int,
  val height: Int,
  val viewportWidth: Int,
  val viewportHeight: Int,
  val url: String,
  val title: String,
  val privacyBlurred: Boolean,
  val droppedFrames: Int = 0
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is BrowserLiveFrame) return false
    return seq == other.seq &&
      ts == other.ts &&
      mimeType == other.mimeType &&
      jpegBytes.contentEquals(other.jpegBytes) &&
      width == other.width &&
      height == other.height &&
      viewportWidth == other.viewportWidth &&
      viewportHeight == other.viewportHeight &&
      url == other.url &&
      title == other.title &&
      privacyBlurred == other.privacyBlurred &&
      droppedFrames == other.droppedFrames
  }

  override fun hashCode(): Int {
    var result = seq
    result = 31 * result + ts.hashCode()
    result = 31 * result + mimeType.hashCode()
    result = 31 * result + jpegBytes.contentHashCode()
    result = 31 * result + viewportWidth
    result = 31 * result + viewportHeight
    result = 31 * result + url.hashCode()
    result = 31 * result + privacyBlurred.hashCode()
    return result
  }
}

/** Typed event emitted by [BrowserLiveClient.streamLive]. */
sealed class BrowserLiveEvent {
  data class StateUpdate(
    val sessionActive: Boolean?,
    val sessionState: BrowserSessionState?,
    val takeoverActive: Boolean?,
    val privacyBlurred: Boolean?,
    val privacyReason: String?,
    val url: String?,
    val title: String?,
    val viewportWidth: Int?,
    val viewportHeight: Int?,
    val recentActions: List<BrowserLiveAction>?,
    val error: String?
  ) : BrowserLiveEvent()

  data class Frame(
    val frame: BrowserLiveFrame,
    val sessionState: BrowserSessionState?
  ) : BrowserLiveEvent()

  data class Action(val item: BrowserLiveAction) : BrowserLiveEvent()

  data class Error(val message: String) : BrowserLiveEvent()
}

/** Result of POST /api/host/browser/live/control. */
sealed class BrowserControlResult {
  data class Success(
    val handoff: BrowserHandoff? = null,
    val sessionState: BrowserSessionState? = null,
    val privacyBlurred: Boolean? = null,
    val continuationId: String? = null
  ) : BrowserControlResult()

  data class Failure(val message: String) : BrowserControlResult()
}

/** Compact URL display descriptor for the browser dock pill and live view header. */
data class CompactUrl(
  val display: String,
  val host: String,
  val isHttps: Boolean
)

/** Immutable UI state for the Browser Live View sheet and dock pill. */
data class BrowserLiveUiState(
  val sheetOpen: Boolean = false,
  val connecting: Boolean = false,
  val sessionActive: Boolean = false,
  val sessionState: BrowserSessionState = BrowserSessionState.IDLE,
  val takeoverActive: Boolean = false,
  val privacyBlurred: Boolean = false,
  val privacyReason: String? = null,
  val url: String = "",
  val title: String = "",
  val viewportWidth: Int = 1280,
  val viewportHeight: Int = 800,
  val frameBytes: ByteArray? = null,
  val frameSeq: Int = 0,
  val recentActions: List<BrowserLiveAction> = emptyList(),
  val error: String? = null,
  val busyAction: Boolean = false,
  val handoff: BrowserHandoff? = null
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is BrowserLiveUiState) return false
    return sheetOpen == other.sheetOpen &&
      connecting == other.connecting &&
      sessionActive == other.sessionActive &&
      sessionState == other.sessionState &&
      takeoverActive == other.takeoverActive &&
      privacyBlurred == other.privacyBlurred &&
      privacyReason == other.privacyReason &&
      url == other.url &&
      title == other.title &&
      viewportWidth == other.viewportWidth &&
      viewportHeight == other.viewportHeight &&
      (frameBytes == null && other.frameBytes == null ||
        frameBytes != null && other.frameBytes != null && frameBytes.contentEquals(other.frameBytes)) &&
      frameSeq == other.frameSeq &&
      recentActions == other.recentActions &&
      error == other.error &&
      busyAction == other.busyAction &&
      handoff == other.handoff
  }

  override fun hashCode(): Int {
    var result = sheetOpen.hashCode()
    result = 31 * result + connecting.hashCode()
    result = 31 * result + sessionActive.hashCode()
    result = 31 * result + sessionState.hashCode()
    result = 31 * result + takeoverActive.hashCode()
    result = 31 * result + privacyBlurred.hashCode()
    result = 31 * result + (privacyReason?.hashCode() ?: 0)
    result = 31 * result + url.hashCode()
    result = 31 * result + title.hashCode()
    result = 31 * result + viewportWidth
    result = 31 * result + viewportHeight
    result = 31 * result + (frameBytes?.contentHashCode() ?: 0)
    result = 31 * result + frameSeq
    result = 31 * result + recentActions.hashCode()
    result = 31 * result + (error?.hashCode() ?: 0)
    result = 31 * result + busyAction.hashCode()
    result = 31 * result + (handoff?.hashCode() ?: 0)
    return result
  }
}

/** Parses server-sent live session state strings into [BrowserSessionState]. */
fun parseBrowserSessionState(raw: String?): BrowserSessionState = when (raw?.trim()?.lowercase()) {
  "agent_acting" -> BrowserSessionState.AGENT_ACTING
  "waiting_approval" -> BrowserSessionState.WAITING_APPROVAL
  "handoff" -> BrowserSessionState.HANDOFF
  "owner_takeover" -> BrowserSessionState.OWNER_TAKEOVER
  else -> BrowserSessionState.IDLE
}

/** Formats a raw URL into a compact host + path display string. */
fun formatCompactUrl(url: String?): CompactUrl {
  val raw = url?.trim().orEmpty()
  if (raw.isEmpty()) return CompactUrl(display = "", host = "", isHttps = false)
  return runCatching {
    val uri = URI(raw)
    val scheme = uri.scheme?.lowercase().orEmpty()
    val host = (uri.host ?: "").removePrefix("www.").removePrefix("WWW.")
    if (host.isEmpty()) throw IllegalArgumentException("no host")
    val path = uri.rawPath.orEmpty().let { if (it == "/") "" else it }
    val query = uri.rawQuery?.takeIf { it.isNotEmpty() }?.let { "?$it" }.orEmpty()
    CompactUrl(display = "$host$path$query", host = host, isHttps = scheme == "https")
  }.getOrElse {
    val cleaned = raw.removePrefix("https://").removePrefix("http://").removePrefix("www.")
    val slashIdx = cleaned.indexOf('/')
    val host = if (slashIdx >= 0) cleaned.substring(0, slashIdx) else cleaned
    CompactUrl(display = cleaned, host = host, isHttps = raw.startsWith("https://", ignoreCase = true))
  }
}

/** Formats a [BrowserLiveAction] into a short human-readable status line. */
fun formatBrowserActionSummary(item: BrowserLiveAction): String {
  if (item.tool == "browser_live") {
    return when (item.action) {
      "takeover_start" -> "Takeover started · ${item.domain ?: item.url ?: "live session"}"
      "takeover_end" -> "Takeover resumed · ${item.domain ?: item.url ?: "live session"}"
      else -> "Live session · ${item.action ?: "update"}"
    }
  }
  val verb = when (item.tool) {
    "browser_navigate" -> "navigate"
    "browser_act" -> item.action?.ifBlank { "act" } ?: "act"
    "browser_session" -> "session:${item.action ?: "op"}"
    "browser_tabs" -> "tabs:${item.action ?: "op"}"
    else -> item.tool.removePrefix("browser_")
  }
  val target = when {
    !item.elementName.isNullOrBlank() -> "\"${item.elementName}\""
    !item.url.isNullOrBlank() -> formatCompactUrl(item.url).display
    !item.domain.isNullOrBlank() -> item.domain
    else -> ""
  }
  return if (target.isNotEmpty()) "$verb $target" else verb
}

/**
 * Visibility rule matching web-ui's BrowserDockPill:
 * Mounts above the composer ONLY when the sheet is closed AND the browser is acting,
 * in owner takeover, paused for handoff, or has pending browser_* approvals.
 */
fun shouldShowBrowserDockPill(
  liveState: BrowserLiveUiState,
  pendingBrowserApprovals: Int
): Boolean {
  if (liveState.sheetOpen) return false
  return liveState.sessionActive ||
    liveState.takeoverActive ||
    liveState.handoff != null ||
    liveState.sessionState != BrowserSessionState.IDLE ||
    pendingBrowserApprovals > 0
}

/** Parses one JSON action object from the live view SSE stream. */
internal fun parseBrowserLiveAction(obj: JSONObject): BrowserLiveAction = BrowserLiveAction(
  ts = obj.optString("ts"),
  tool = obj.optString("tool", "browser"),
  action = obj.optString("action").ifBlank { null },
  domain = obj.optString("domain").ifBlank { null },
  url = obj.optString("url").ifBlank { null },
  elementName = obj.optString("elementName").ifBlank { null },
  outcome = obj.optString("outcome").ifBlank { null },
  error = obj.optString("error").ifBlank { null }
)

/** Parses one SSE (eventName, rawJson) pair from GET /api/host/browser/live/stream. */
internal fun parseBrowserLiveSseEvent(eventName: String, rawJson: String): BrowserLiveEvent? {
  val json = runCatching { JSONObject(rawJson) }.getOrNull() ?: return null
  return when (eventName.trim().lowercase()) {
    "state" -> {
      val actionsArr: JSONArray? = json.optJSONArray("recentActions")
      val actions = if (actionsArr != null) {
        (0 until actionsArr.length()).mapNotNull { idx ->
          actionsArr.optJSONObject(idx)?.let { parseBrowserLiveAction(it) }
        }
      } else null
      BrowserLiveEvent.StateUpdate(
        sessionActive = if (json.has("sessionActive")) json.optBoolean("sessionActive") else null,
        sessionState = json.optString("sessionState").takeIf { it.isNotBlank() }?.let { parseBrowserSessionState(it) },
        takeoverActive = if (json.has("takeoverActive")) json.optBoolean("takeoverActive") else null,
        privacyBlurred = if (json.has("privacyBlurred")) json.optBoolean("privacyBlurred") else null,
        privacyReason = json.optString("privacyReason").ifBlank { null },
        url = if (json.has("url") && !json.isNull("url")) json.optString("url") else null,
        title = if (json.has("title") && !json.isNull("title")) json.optString("title") else null,
        viewportWidth = json.optInt("viewportWidth", 0).takeIf { it > 0 },
        viewportHeight = json.optInt("viewportHeight", 0).takeIf { it > 0 },
        recentActions = actions,
        error = json.optString("error").ifBlank { null }
      )
    }
    "frame" -> {
      val dataB64 = json.optString("data")
      val privacyBlurred = json.optBoolean("privacyBlurred", false)
      val bytes = if (!privacyBlurred && dataB64.isNotBlank()) {
        runCatching { Base64.getDecoder().decode(dataB64) }.getOrElse { ByteArray(0) }
      } else {
        ByteArray(0)
      }
      val frame = BrowserLiveFrame(
        seq = json.optInt("seq", 0),
        ts = json.optLong("ts", 0L),
        mimeType = json.optString("mimeType", "image/jpeg"),
        jpegBytes = bytes,
        width = json.optInt("width", 0),
        height = json.optInt("height", 0),
        viewportWidth = json.optInt("viewportWidth", 1280).coerceAtLeast(1),
        viewportHeight = json.optInt("viewportHeight", 800).coerceAtLeast(1),
        url = json.optString("url"),
        title = json.optString("title"),
        privacyBlurred = privacyBlurred,
        droppedFrames = json.optInt("droppedFrames", 0)
      )
      val state = json.optString("sessionState").takeIf { it.isNotBlank() }?.let { parseBrowserSessionState(it) }
      BrowserLiveEvent.Frame(frame = frame, sessionState = state)
    }
    "action" -> BrowserLiveEvent.Action(parseBrowserLiveAction(json))
    else -> null
  }
}

/**
 * Authenticated HTTP/SSE client for `/api/host/browser/live/` endpoints.
 * Mints a signed local-UI session token via POST /api/host/browser/live/session and
 * passes it in the `X-Sandbox-UI-Session` header on all stream and control calls.
 */
class BrowserLiveClient(private val settings: OperatorSettings) {
  @Volatile
  private var cachedSessionToken: String? = null

  /** Mints or returns a cached `X-Sandbox-UI-Session` token. */
  suspend fun ensureSessionToken(forceRefresh: Boolean = false): Result<String> =
    withContext(Dispatchers.IO) {
      if (!forceRefresh) {
        cachedSessionToken?.takeIf { it.isNotBlank() }?.let { return@withContext Result.success(it) }
      }
      runCatching {
        val conn = openConnection("POST", "/api/host/browser/live/session", sessionToken = null)
        try {
          conn.doOutput = true
          conn.getOutputStream().bufferedWriter().use { it.write("{}") }
          val status = conn.responseCode
          val stream = if (status in 200..299) conn.inputStream else conn.errorStream
          val text = stream?.reader()?.buffered()?.use { it.readText() } ?: ""
          if (status !in 200..299) {
            val err = runCatching { JSONObject(text).optString("error") }.getOrNull().orEmpty()
            throw IllegalStateException(err.ifBlank { "Unable to connect to browser view (HTTP $status)" })
          }
          val json = JSONObject(text)
          val token = json.optString("sessionToken").trim()
          if (token.isEmpty()) {
            throw IllegalStateException("Server did not return a live session token")
          }
          cachedSessionToken = token
          token
        } finally {
          conn.disconnect()
        }
      }
    }

  /**
   * Opens the live SSE stream for [threadId], emitting [BrowserLiveEvent]s until cancelled or closed.
   * Never throws; connection failures arrive as [BrowserLiveEvent.Error].
   */
  fun streamLive(
    threadId: String,
    fps: Int = 4,
    quality: Int = 60,
    maxWidth: Int = 1024,
    maxHeight: Int = 640
  ): Flow<BrowserLiveEvent> = flow {
    val tokenResult = ensureSessionToken(forceRefresh = false)
    val token = tokenResult.getOrElse { err ->
      emit(BrowserLiveEvent.Error(err.message ?: "Unable to connect to browser live view"))
      return@flow
    }
    val encodedId = URLEncoder.encode(threadId.ifBlank { "general" }, "UTF-8")
    val path = "/api/host/browser/live/stream?threadId=$encodedId&fps=$fps&quality=$quality&maxWidth=$maxWidth&maxHeight=$maxHeight"
    val conn = openConnection("GET", path, sessionToken = token)
    try {
      // SSE live streams may sit idle between frames; rely on coroutine cancellation rather than a 60s read timeout.
      conn.readTimeout = 0
      val status = conn.responseCode
      if (status == 401) {
        // Session token may have expired; clear cache so next reconnect mints a fresh one.
        cachedSessionToken = null
        emit(BrowserLiveEvent.Error("Live view session expired — tap retry"))
        return@flow
      }
      val stream = if (status in 200..299) conn.inputStream else conn.errorStream
      if (status !in 200..299 || stream == null) {
        val text = stream?.reader()?.buffered()?.use { it.readText() } ?: ""
        val err = runCatching { JSONObject(text).optString("error") }.getOrNull().orEmpty()
        emit(BrowserLiveEvent.Error(err.ifBlank { "Live stream unavailable (HTTP $status)" }))
        return@flow
      }
      val reader = BufferedReader(stream.reader().buffered())
      var currentEvent = "message"
      val dataBuf = StringBuilder()
      while (true) {
        val line = reader.readLine() ?: break
        when {
          line.startsWith("event:") -> {
            currentEvent = line.removePrefix("event:").trim()
          }
          line.startsWith("data:") -> {
            if (dataBuf.isNotEmpty()) dataBuf.append('\n')
            dataBuf.append(line.removePrefix("data:").trim())
          }
          line.isEmpty() -> {
            if (dataBuf.isNotEmpty()) {
              val parsed = parseBrowserLiveSseEvent(currentEvent, dataBuf.toString())
              if (parsed != null) emit(parsed)
              dataBuf.setLength(0)
            }
            currentEvent = "message"
          }
        }
      }
    } catch (err: Exception) {
      emit(BrowserLiveEvent.Error(err.message ?: "Live stream interrupted — tap retry"))
    } finally {
      conn.disconnect()
    }
  }.flowOn(Dispatchers.IO)

  /**
   * Sends a takeover/privacy control action to POST /api/host/browser/live/control.
   * [action] is `"start_takeover"`, `"end_takeover"`, or `"privacy"`.
   */
  suspend fun control(
    threadId: String,
    action: String,
    handoffId: String? = null,
    paused: Boolean? = null,
    reason: String? = null
  ): BrowserControlResult = withContext(Dispatchers.IO) {
    val token = ensureSessionToken(forceRefresh = false).getOrElse { err ->
      return@withContext BrowserControlResult.Failure(err.message ?: "Unable to authenticate live session")
    }
    runCatching {
      val body = JSONObject()
        .put("action", action)
        .put("threadId", threadId.ifBlank { "general" })
      if (!handoffId.isNullOrBlank()) body.put("handoffId", handoffId)
      if (paused != null) body.put("paused", paused)
      if (!reason.isNullOrBlank()) body.put("reason", reason)

      val conn = openConnection("POST", "/api/host/browser/live/control", sessionToken = token)
      try {
        conn.doOutput = true
        conn.getOutputStream().bufferedWriter().use { it.write(body.toString()) }
        val status = conn.responseCode
        val stream = if (status in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.reader()?.buffered()?.use { it.readText() } ?: ""
        val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
        if (status == 401) {
          cachedSessionToken = null
        }
        if (status !in 200..299) {
          val err = json.optString("error").ifBlank { "Control action failed (HTTP $status)" }
          return@runCatching BrowserControlResult.Failure(err)
        }
        val handoff = json.optJSONObject("handoff")?.let { h ->
          BrowserHandoff(
            id = h.optString("id"),
            code = h.optString("code", "OWNER_TAKEOVER"),
            reason = h.optString("reason"),
            url = h.optString("url").ifBlank { null },
            title = h.optString("title").ifBlank { null },
            headed = h.optBoolean("headed", true)
          )
        }
        val nextState = json.optString("sessionState").takeIf { it.isNotBlank() }?.let { parseBrowserSessionState(it) }
        val blurred = if (json.has("privacyBlurred")) json.optBoolean("privacyBlurred") else null
        val continuationId = json.optString("continuationId").ifBlank { null }
        BrowserControlResult.Success(
          handoff = handoff,
          sessionState = nextState,
          privacyBlurred = blurred,
          continuationId = continuationId
        )
      } finally {
        conn.disconnect()
      }
    }.getOrElse { BrowserControlResult.Failure(it.message ?: "Network error") }
  }

  /**
   * Dispatches a CDP input event (mouse, wheel, key, or text) to POST /api/host/browser/live/input.
   * Never logs keystrokes or text payloads.
   */
  suspend fun sendInput(
    threadId: String,
    event: BrowserInputEvent
  ): BrowserInputResult = withContext(Dispatchers.IO) {
    val token = ensureSessionToken(forceRefresh = false).getOrElse { err ->
      return@withContext BrowserInputResult.Failure(err.message ?: "Unable to authenticate live session")
    }
    runCatching {
      val body = JSONObject()
        .put("threadId", threadId.ifBlank { "general" })
        .put("event", event.toJson())
      val conn = openConnection("POST", "/api/host/browser/live/input", sessionToken = token)
      try {
        conn.doOutput = true
        conn.getOutputStream().bufferedWriter().use { it.write(body.toString()) }
        val status = conn.responseCode
        val stream = if (status in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.reader()?.buffered()?.use { it.readText() } ?: ""
        val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
        if (status == 401) {
          cachedSessionToken = null
        }
        if (status !in 200..299) {
          val err = json.optString("error").ifBlank { "Input dispatch failed (HTTP $status)" }
          return@runCatching BrowserInputResult.Failure(err)
        }
        BrowserInputResult.Ok(privacyBlurred = json.optBoolean("privacyBlurred", false))
      } finally {
        conn.disconnect()
      }
    }.getOrElse { BrowserInputResult.Failure(it.message ?: "Network error") }
  }

  private fun openConnection(method: String, path: String, sessionToken: String?): HttpURLConnection {
    val url = URI(settings.baseUrl + path).toURL()
    return (url.openConnection() as HttpURLConnection).apply {
      requestMethod = method
      connectTimeout = 15_000
      readTimeout = 30_000
      setRequestProperty("Accept", "text/event-stream, application/json")
      val apiToken = settings.apiToken.trim()
      if (apiToken.isNotEmpty()) {
        setRequestProperty("X-Operator-Token", apiToken)
        setRequestProperty("Authorization", "Bearer $apiToken")
      }
      if (!sessionToken.isNullOrBlank()) {
        setRequestProperty("X-Sandbox-UI-Session", sessionToken)
      }
      if (method == "POST") {
        setRequestProperty("Content-Type", "application/json")
      }
    }
  }
}
