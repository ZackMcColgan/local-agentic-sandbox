package com.operator.android.data

import android.content.Context
import java.net.InetSocketAddress
import java.net.Socket

/** Per-thread persisted model & reasoning effort store. */
interface ThreadModelPreferences {
  fun getThreadModel(threadId: String): String?
  fun setThreadModel(threadId: String, model: String)
  fun getThreadReasoningEffort(threadId: String): String?
  fun setThreadReasoningEffort(threadId: String, effort: String)
}

/** In-memory implementation used by unit tests when Android SharedPreferences are absent. */
class InMemoryThreadModelPreferences : ThreadModelPreferences {
  private val models = mutableMapOf<String, String>()
  private val efforts = mutableMapOf<String, String>()

  override fun getThreadModel(threadId: String): String? = models[threadId]
  override fun setThreadModel(threadId: String, model: String) {
    models[threadId] = model
  }
  override fun getThreadReasoningEffort(threadId: String): String? = efforts[threadId]
  override fun setThreadReasoningEffort(threadId: String, effort: String) {
    efforts[threadId] = effort
  }
}

/** Persisted operator endpoint settings. Debug builds default to the LAN sandbox host. */
class OperatorSettings(context: Context) : ThreadModelPreferences {
  private val prefs = context.getSharedPreferences("operator-settings", Context.MODE_PRIVATE)

  var baseUrl: String
    get() = prefs.getString(KEY_BASE_URL, DEFAULT_BASE_URL)!!
    set(value) {
      prefs.edit().putString(KEY_BASE_URL, value.trim().trimEnd('/')).apply()
    }

  /** Optional API token sent via X-Operator-Token / Authorization: Bearer for host routes. */
  var apiToken: String
    get() = prefs.getString(KEY_API_TOKEN, "")!!
    set(value) {
      prefs.edit().putString(KEY_API_TOKEN, value.trim()).apply()
    }

  /** When true, mic dictation populates the composer draft before sending. */
  var voiceDraftEnabled: Boolean
    get() = prefs.getBoolean(KEY_VOICE_DRAFT_ENABLED, true)
    set(value) {
      prefs.edit().putBoolean(KEY_VOICE_DRAFT_ENABLED, value).apply()
    }

  /** When true, key interactions emit tactile haptic feedback (also honors Android OS settings). */
  var hapticsEnabled: Boolean
    get() = prefs.getBoolean(KEY_HAPTICS_ENABLED, true)
    set(value) {
      prefs.edit().putBoolean(KEY_HAPTICS_ENABLED, value).apply()
    }

  /** When true, the app registers with an installed UnifiedPush distributor (e.g. ntfy). */
  var pushEnabled: Boolean
    get() = prefs.getBoolean(KEY_PUSH_ENABLED, true)
    set(value) {
      prefs.edit().putBoolean(KEY_PUSH_ENABLED, value).apply()
    }

  /** Stable UnifiedPush registration token for this device install. */
  var pushToken: String
    get() = prefs.getString(KEY_PUSH_TOKEN, "")!!
    set(value) {
      prefs.edit().putString(KEY_PUSH_TOKEN, value.trim()).apply()
    }

  /** Returns existing [pushToken] or generates and persists a new UUID token. */
  fun ensurePushToken(): String {
    val current = pushToken.trim()
    if (current.isNotEmpty()) return current
    val generated = java.util.UUID.randomUUID().toString()
    pushToken = generated
    return generated
  }

  /** UnifiedPush endpoint URL assigned by the distributor. */
  var pushEndpoint: String
    get() = prefs.getString(KEY_PUSH_ENDPOINT, "")!!
    set(value) {
      prefs.edit().putString(KEY_PUSH_ENDPOINT, value.trim()).apply()
    }

  /** Package name of the selected UnifiedPush distributor (e.g. `io.heckel.ntfy`). */
  var pushDistributor: String
    get() = prefs.getString(KEY_PUSH_DISTRIBUTOR, "")!!
    set(value) {
      prefs.edit().putString(KEY_PUSH_DISTRIBUTOR, value.trim()).apply()
    }

  /** Opt-in flag to attach coarse location (city/rounded coords) to chat requests for local weather. */
  var locationEnabled: Boolean
    get() = prefs.getBoolean(KEY_LOCATION_ENABLED, false)
    set(value) {
      prefs.edit().putBoolean(KEY_LOCATION_ENABLED, value).apply()
    }

  /** Cached reverse-geocoded or manual city/region label used when [locationEnabled] is true. */
  var locationLabel: String
    get() = prefs.getString(KEY_LOCATION_LABEL, "")!!
    set(value) {
      prefs.edit().putString(KEY_LOCATION_LABEL, value.trim()).apply()
    }

  /** Resets the sandbox endpoint back to [DEFAULT_BASE_URL]. */
  fun resetBaseUrl() {
    baseUrl = DEFAULT_BASE_URL
  }

  override fun getThreadModel(threadId: String): String? =
    prefs.getString("$KEY_THREAD_MODEL_PREFIX$threadId", null)?.trim()?.ifBlank { null }

  override fun setThreadModel(threadId: String, model: String) {
    val trimmed = model.trim()
    if (trimmed.isEmpty()) return
    prefs.edit().putString("$KEY_THREAD_MODEL_PREFIX$threadId", trimmed).apply()
  }

  override fun getThreadReasoningEffort(threadId: String): String? =
    prefs.getString("$KEY_THREAD_EFFORT_PREFIX$threadId", null)?.trim()?.ifBlank { null }

  override fun setThreadReasoningEffort(threadId: String, effort: String) {
    val trimmed = effort.trim().lowercase()
    if (trimmed.isEmpty()) return
    prefs.edit().putString("$KEY_THREAD_EFFORT_PREFIX$threadId", trimmed).apply()
  }

  companion object {
    const val DEFAULT_BASE_URL = "http://192.168.50.254:3000"
    private const val KEY_BASE_URL = "base_url"
    private const val KEY_API_TOKEN = "api_token"
    private const val KEY_VOICE_DRAFT_ENABLED = "voice_draft_enabled"
    private const val KEY_HAPTICS_ENABLED = "haptics_enabled"
    private const val KEY_PUSH_ENABLED = "push_enabled"
    private const val KEY_PUSH_TOKEN = "push_token"
    private const val KEY_PUSH_ENDPOINT = "push_endpoint"
    private const val KEY_PUSH_DISTRIBUTOR = "push_distributor"
    private const val KEY_LOCATION_ENABLED = "location_enabled"
    private const val KEY_LOCATION_LABEL = "location_label"
    private const val KEY_THREAD_MODEL_PREFIX = "thread_model_"
    private const val KEY_THREAD_EFFORT_PREFIX = "thread_effort_"
  }
}

/** Lightweight reachability probe used by the connection banner. */
fun probeHost(baseUrl: String, timeoutMs: Int = 2500): Boolean {
  return try {
    val uri = java.net.URI(baseUrl)
    val port = if (uri.port > 0) uri.port else 80
    Socket().use { socket ->
      socket.connect(InetSocketAddress(uri.host, port), timeoutMs)
      true
    }
  } catch (_: Exception) {
    false
  }
}