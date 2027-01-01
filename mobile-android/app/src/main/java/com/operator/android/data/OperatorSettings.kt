package com.operator.android.data

import android.content.Context
import java.net.InetSocketAddress
import java.net.Socket

/** Persisted operator endpoint settings. Debug builds default to the LAN sandbox host. */
class OperatorSettings(context: Context) {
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

  companion object {
    const val DEFAULT_BASE_URL = "http://192.168.50.254:3000"
    private const val KEY_BASE_URL = "base_url"
    private const val KEY_API_TOKEN = "api_token"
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