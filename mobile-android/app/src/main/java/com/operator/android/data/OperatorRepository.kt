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

/** One streamed chat event emitted by [OperatorRepository.streamChat]. */
sealed class ChatEvent {
  data class Token(val text: String) : ChatEvent()
  data class Thinking(val text: String) : ChatEvent()
  data class ApprovalRequired(val approval: Approval) : ChatEvent()
  data class Done(val content: String) : ChatEvent()
  data class Failure(val message: String) : ChatEvent()
}

/** Approval card payload served by GET /api/host/approvals. */
data class Approval(
  val id: String,
  val threadId: String,
  val tool: String,
  val riskReason: String,
  val targetDomain: String?
)

/** Chat session (thread) summary served by GET /api/threads. */
data class Session(
  val id: String,
  val title: String,
  val updatedAt: String?
)

/** HTTP client for the Operator sandbox API at 192.168.50.254. */
class OperatorRepository(private val settings: OperatorSettings) {

  suspend fun fetchSessions(limit: Int = 50): Result<List<Session>> = withContext(Dispatchers.IO) {
    runCatching {
      val json = openJson("GET", "/api/threads", null)
      val threads = json.optJSONArray("threads") ?: org.json.JSONArray()
      (0 until threads.length()).map { index ->
        val thread = threads.getJSONObject(index)
        Session(
          id = thread.optString("id"),
          title = thread.optString("title"),
          updatedAt = thread.optString("updatedAt").ifEmpty { null }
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

  /** Streams chat completion events over SSE. Never throws; failures arrive as [ChatEvent.Failure]. */
  fun streamChat(threadId: String, userMessage: String): Flow<ChatEvent> = flow {
    val connection = connect("POST", "/api/chat")
    val payload = JSONObject()
      .put("threadId", threadId)
      .put("messages", org.json.JSONArray().put(JSONObject().put("role", "user").put("content", userMessage)))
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
        val event = JSONObject(json)
        when (event.optString("type")) {
          "token" -> emit(ChatEvent.Token(event.optString("content")))
          "thinking" -> emit(ChatEvent.Thinking(event.optString("content")))
          "approval_required" -> {
            val approval = event.optJSONObject("approval")
            if (approval != null && approval.optString("id").isNotBlank()) {
              emit(
                ChatEvent.ApprovalRequired(
                  Approval(
                    id = approval.optString("id"),
                    threadId = approval.optString("threadId"),
                    tool = approval.optString("tool"),
                    riskReason = approval.optString("riskReason"),
                    targetDomain = approval.optString("targetDomain").ifEmpty { null }
                  )
                )
              )
            }
          }
          "done" -> {
            emit(ChatEvent.Done(event.optString("content")))
            return@flow
          }
          "error" -> {
            emit(ChatEvent.Failure(event.optString("error", "Unknown error")))
            return@flow
          }
          else -> Unit
        }
      }
      emit(ChatEvent.Failure("Connection closed before completion"))
    } catch (error: Exception) {
      emit(ChatEvent.Failure(error.message ?: "Network error"))
    } finally {
      connection.disconnect()
    }
  }.flowOn(Dispatchers.IO)

  private fun openJson(method: String, path: String, body: String?): JSONObject {
    val connection = connect(method, path)
    if (body != null) {
      connection.doOutput = true
      connection.getOutputStream().bufferedWriter().use { it.write(body) }
    }
    val status = connection.responseCode
    val stream = if (status in 200..299) connection.inputStream else connection.errorStream
    val text = stream?.reader()?.buffered()?.use { it.readText() } ?: ""
    if (status !in 200..299) {
      throw IllegalStateException("HTTP $status: ${JSONObject(text).optString("error", text.take(120))}")
    }
    return JSONObject(text)
  }

  private fun connect(method: String, path: String): HttpURLConnection {
    val url = URI(settings.baseUrl + path).toURL()
    return (url.openConnection() as HttpURLConnection).apply {
      requestMethod = method
      connectTimeout = 15_000
      readTimeout = 120_000
      setRequestProperty("Accept", "text/event-stream, application/json")
      if (method == "POST") setRequestProperty("Content-Type", "application/json")
    }
  }
}