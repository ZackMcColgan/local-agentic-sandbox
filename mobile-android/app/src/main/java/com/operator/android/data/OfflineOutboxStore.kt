package com.operator.android.data

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** Maximum queued offline messages retained locally. */
internal const val MAX_OUTBOX_ITEMS = 50

/** One outbound chat turn saved locally while the sandbox host is unreachable. */
data class OfflineOutboxItem(
  val id: String,
  val threadId: String,
  val text: String,
  val model: String? = null,
  val reasoningEffort: String? = null,
  val createdAtMs: Long = System.currentTimeMillis(),
  val attempts: Int = 0,
  val lastError: String? = null
)

/**
 * Classifies whether a chat failure is a transient transport/connectivity error worth
 * queueing for automatic retry (vs validation/auth errors like HTTP 400/401/403/404).
 */
internal fun isRetryableTransportFailure(message: String?): Boolean {
  val lower = message?.trim()?.lowercase().orEmpty()
  if (lower.isEmpty()) return false
  if (Regex("\\bhttp\\s+(400|401|403|404|413|422)\\b").containsMatchIn(lower)) return false
  return lower.contains("failed to connect") ||
    lower.contains("unable to resolve host") ||
    lower.contains("unknownhost") ||
    lower.contains("connection refused") ||
    lower.contains("connection reset") ||
    lower.contains("connection closed before completion") ||
    lower.contains("network error") ||
    lower.contains("network is unreachable") ||
    lower.contains("no route to host") ||
    lower.contains("timed out") ||
    lower.contains("timeout") ||
    lower.contains("socketexception") ||
    lower.contains("eof") ||
    Regex("\\bhttp\\s+(502|503|504)\\b").containsMatchIn(lower)
}

/** Serializes outbox items to JSON for durable local storage. */
internal fun encodeOutboxItems(items: List<OfflineOutboxItem>): String {
  val arr = JSONArray()
  for (item in items.takeLast(MAX_OUTBOX_ITEMS)) {
    val obj = JSONObject()
      .put("id", item.id)
      .put("threadId", item.threadId)
      .put("text", item.text)
      .put("createdAtMs", item.createdAtMs)
      .put("attempts", item.attempts)
    if (!item.model.isNullOrBlank()) obj.put("model", item.model)
    if (!item.reasoningEffort.isNullOrBlank()) obj.put("reasoningEffort", item.reasoningEffort)
    if (!item.lastError.isNullOrBlank()) obj.put("lastError", item.lastError.take(200))
    arr.put(obj)
  }
  return arr.toString()
}

/** Deserializes persisted outbox items; corrupt JSON yields an empty list safely. */
internal fun decodeOutboxItems(raw: String?): List<OfflineOutboxItem> {
  if (raw.isNullOrBlank()) return emptyList()
  return runCatching {
    val arr = JSONArray(raw)
    (0 until arr.length()).mapNotNull { idx ->
      val obj = arr.optJSONObject(idx) ?: return@mapNotNull null
      val id = obj.optString("id").trim()
      val threadId = obj.optString("threadId").trim()
      val text = obj.optString("text")
      if (id.isEmpty() || threadId.isEmpty() || text.isBlank()) return@mapNotNull null
      OfflineOutboxItem(
        id = id,
        threadId = threadId,
        text = text,
        model = obj.optString("model").trim().ifBlank { null },
        reasoningEffort = obj.optString("reasoningEffort").trim().ifBlank { null },
        createdAtMs = obj.optLong("createdAtMs", 0L),
        attempts = obj.optInt("attempts", 0).coerceAtLeast(0),
        lastError = obj.optString("lastError").trim().ifBlank { null }
      )
    }
  }.getOrDefault(emptyList())
}

/** Abstraction for durable local offline outbox storage (in-memory for JVM unit tests). */
interface OfflineOutboxStore {
  fun loadAll(): List<OfflineOutboxItem>
  fun enqueue(item: OfflineOutboxItem): List<OfflineOutboxItem>
  fun remove(id: String): List<OfflineOutboxItem>
  fun markAttemptFailed(id: String, error: String?): List<OfflineOutboxItem>
}

/** Pure in-memory outbox store for unit tests. */
class InMemoryOfflineOutboxStore : OfflineOutboxStore {
  private val items = mutableListOf<OfflineOutboxItem>()

  @Synchronized
  override fun loadAll(): List<OfflineOutboxItem> = items.toList()

  @Synchronized
  override fun enqueue(item: OfflineOutboxItem): List<OfflineOutboxItem> {
    if (items.none { it.id == item.id }) {
      items.add(item)
      while (items.size > MAX_OUTBOX_ITEMS) {
        items.removeAt(0)
      }
    }
    return items.toList()
  }

  @Synchronized
  override fun remove(id: String): List<OfflineOutboxItem> {
    items.removeAll { it.id == id }
    return items.toList()
  }

  @Synchronized
  override fun markAttemptFailed(id: String, error: String?): List<OfflineOutboxItem> {
    val idx = items.indexOfFirst { it.id == id }
    if (idx >= 0) {
      val prev = items[idx]
      items[idx] = prev.copy(attempts = prev.attempts + 1, lastError = error?.take(200))
    }
    return items.toList()
  }
}

/** SharedPreferences-backed durable offline outbox store. */
class SharedPrefsOfflineOutboxStore(context: Context) : OfflineOutboxStore {
  private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  @Synchronized
  override fun loadAll(): List<OfflineOutboxItem> =
    decodeOutboxItems(prefs.getString(KEY_ITEMS, null))

  @Synchronized
  override fun enqueue(item: OfflineOutboxItem): List<OfflineOutboxItem> {
    val current = loadAll().toMutableList()
    if (current.none { it.id == item.id }) {
      current.add(item)
    }
    val trimmed = current.takeLast(MAX_OUTBOX_ITEMS)
    prefs.edit().putString(KEY_ITEMS, encodeOutboxItems(trimmed)).apply()
    return trimmed
  }

  @Synchronized
  override fun remove(id: String): List<OfflineOutboxItem> {
    val next = loadAll().filterNot { it.id == id }
    prefs.edit().putString(KEY_ITEMS, encodeOutboxItems(next)).apply()
    return next
  }

  @Synchronized
  override fun markAttemptFailed(id: String, error: String?): List<OfflineOutboxItem> {
    val next = loadAll().map { item ->
      if (item.id == id) {
        item.copy(attempts = item.attempts + 1, lastError = error?.take(200))
      } else {
        item
      }
    }
    prefs.edit().putString(KEY_ITEMS, encodeOutboxItems(next)).apply()
    return next
  }

  companion object {
    private const val PREFS_NAME = "operator-offline-outbox"
    private const val KEY_ITEMS = "items_json"
  }
}
