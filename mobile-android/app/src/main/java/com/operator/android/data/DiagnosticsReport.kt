package com.operator.android.data

import android.os.Build
import java.net.URI
import java.text.SimpleDateFormat
import java.util.ArrayDeque
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** Severity level recorded in [DiagnosticLogBuffer]. */
enum class DiagnosticLevel { INFO, WARN, ERROR }

/** One timestamped, already-redacted breadcrumb entry in [DiagnosticLogBuffer]. */
data class DiagnosticEntry(
  val timestampIso: String,
  val level: DiagnosticLevel,
  val category: String,
  val message: String
)

/** Privacy-safe device and display metadata included in exported diagnostics bundles. */
data class DiagnosticDeviceInfo(
  val manufacturer: String,
  val model: String,
  val androidRelease: String,
  val sdkInt: Int,
  val fontScale: Float,
  val densityDpi: Int
) {
  companion object {
    fun current(fontScale: Float = 1f, densityDpi: Int = 0): DiagnosticDeviceInfo =
      DiagnosticDeviceInfo(
        manufacturer = Build.MANUFACTURER.orEmpty().ifBlank { "unknown" },
        model = Build.MODEL.orEmpty().ifBlank { "unknown" },
        androidRelease = Build.VERSION.RELEASE.orEmpty().ifBlank { "unknown" },
        sdkInt = Build.VERSION.SDK_INT,
        fontScale = fontScale,
        densityDpi = densityDpi
      )
  }
}

/** Input snapshot consumed by [buildDiagnosticsReport]. Contains no raw tokens or message bodies. */
data class DiagnosticsSnapshot(
  val versionName: String,
  val versionCode: Int,
  val buildType: String,
  val device: DiagnosticDeviceInfo,
  val baseUrl: String,
  val hasApiToken: Boolean,
  val probeStatus: String?,
  val runnerState: String?,
  val runnerAvailable: Boolean?,
  val runnerShaDrift: Boolean?,
  val contractShaDrift: Boolean?,
  val activeModel: String,
  val voiceDraftEnabled: Boolean,
  val hapticsEnabled: Boolean,
  val pushEnabled: Boolean,
  val pushConnected: Boolean,
  val pushDistributor: String,
  val pushEndpoint: String,
  val locationEnabled: Boolean,
  val offlineQueueCount: Int,
  val entries: List<DiagnosticEntry> = emptyList(),
  val generatedAtIso: String = formatDiagnosticTimestamp(System.currentTimeMillis())
)

private val BEARER_PATTERN = Regex("(?i)(Bearer\\s+)[A-Za-z0-9._~+/=-]{6,}")
private val TOKEN_HEADER_PATTERN = Regex("(?i)((?:x-operator-token|authorization|cookie|set-cookie)\\s*[:=]\\s*)([^\\s,;]+)")
private val SECRET_KV_PATTERN = Regex("(?i)((?:api_?token|auth_?token|access_?token|push_?token|secret|password|apikey|api_key)\\s*[:=]\\s*)([^\\s&,;\"']+)")
private val QUERY_SECRET_PATTERN = Regex("([?&](?:token|key|secret|auth|sig|signature)=)([^&#\\s]+)", RegexOption.IGNORE_CASE)

/** Formats epoch milliseconds in UTC ISO-8601 (`yyyy-MM-dd'T'HH:mm:ss'Z'`). */
internal fun formatDiagnosticTimestamp(epochMs: Long): String {
  val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US)
  fmt.timeZone = TimeZone.getTimeZone("UTC")
  return fmt.format(Date(epochMs))
}

/**
 * Strips credentials, query strings, fragments, and non-origin paths from a URL
 * so exported diagnostics never leak tokens, signed URLs, or private topics.
 */
fun redactUrl(rawUrl: String): String {
  val trimmed = rawUrl.trim()
  if (trimmed.isEmpty()) return "(unset)"
  return runCatching {
    val uri = URI(trimmed)
    val scheme = uri.scheme?.lowercase() ?: return "(invalid)"
    val host = uri.host ?: return "(invalid)"
    val portSuffix = if (uri.port > 0 && !((scheme == "http" && uri.port == 80) || (scheme == "https" && uri.port == 443))) {
      ":${uri.port}"
    } else {
      ""
    }
    "$scheme://$host$portSuffix"
  }.getOrDefault("(invalid)")
}

/** Masks bearer tokens, operator tokens, secrets, and query credentials in log text. */
fun sanitizeDiagnosticText(raw: String, maxChars: Int = 240): String {
  if (raw.isBlank()) return ""
  var clean = raw.replace('\n', ' ').replace('\r', ' ').trim()
  clean = BEARER_PATTERN.replace(clean) { "${it.groupValues[1]}[REDACTED]" }
  clean = TOKEN_HEADER_PATTERN.replace(clean) { "${it.groupValues[1]}[REDACTED]" }
  clean = SECRET_KV_PATTERN.replace(clean) { "${it.groupValues[1]}[REDACTED]" }
  clean = QUERY_SECRET_PATTERN.replace(clean) { "${it.groupValues[1]}[REDACTED]" }
  return if (clean.length <= maxChars) clean else clean.take(maxChars - 1) + "…"
}

/**
 * Thread-safe bounded in-memory ring buffer storing recent sanitized diagnostic breadcrumbs.
 * Zero disk persistence and zero message content / token retention by design.
 */
class DiagnosticLogBuffer(private val maxEntries: Int = DEFAULT_MAX_ENTRIES) {
  private val lock = Any()
  private val ring = ArrayDeque<DiagnosticEntry>(maxEntries.coerceAtLeast(1))

  fun record(
    category: String,
    message: String,
    level: DiagnosticLevel = DiagnosticLevel.INFO,
    nowMs: Long = System.currentTimeMillis()
  ) {
    val entry = DiagnosticEntry(
      timestampIso = formatDiagnosticTimestamp(nowMs),
      level = level,
      category = sanitizeDiagnosticText(category, maxChars = 32).ifBlank { "app" },
      message = sanitizeDiagnosticText(message)
    )
    if (entry.message.isEmpty()) return
    synchronized(lock) {
      while (ring.size >= maxEntries.coerceAtLeast(1)) {
        ring.removeFirst()
      }
      ring.addLast(entry)
    }
  }

  fun info(category: String, message: String) = record(category, message, DiagnosticLevel.INFO)
  fun warn(category: String, message: String) = record(category, message, DiagnosticLevel.WARN)
  fun error(category: String, message: String) = record(category, message, DiagnosticLevel.ERROR)

  fun snapshot(): List<DiagnosticEntry> = synchronized(lock) { ring.toList() }

  fun size(): Int = synchronized(lock) { ring.size }

  fun clear() = synchronized(lock) { ring.clear() }

  companion object {
    const val DEFAULT_MAX_ENTRIES = 120
  }
}

/** Process-wide shared breadcrumb buffer used by Application, ViewModel, and Settings export. */
object AppDiagnostics {
  val logBuffer: DiagnosticLogBuffer = DiagnosticLogBuffer()
}

/** Formats a privacy-safe plain-text diagnostics bundle suitable for clipboard copy or share sheet export. */
fun buildDiagnosticsReport(snapshot: DiagnosticsSnapshot): String {
  val sb = StringBuilder(1024)
  sb.appendLine("Operator Android Diagnostics")
  sb.appendLine("Generated: ${snapshot.generatedAtIso}")
  sb.appendLine("App: ${snapshot.versionName} (build ${snapshot.versionCode}, ${snapshot.buildType})")
  sb.appendLine(
    "Device: ${snapshot.device.manufacturer} ${snapshot.device.model} | " +
      "Android ${snapshot.device.androidRelease} (API ${snapshot.device.sdkInt}) | " +
      "fontScale=${"%.2f".format(Locale.US, snapshot.device.fontScale)} | " +
      "dpi=${snapshot.device.densityDpi}"
  )
  sb.appendLine()
  sb.appendLine("[Connection]")
  sb.appendLine("Server: ${redactUrl(snapshot.baseUrl)}")
  sb.appendLine("API token configured: ${if (snapshot.hasApiToken) "yes" else "no"}")
  sb.appendLine("Probe status: ${snapshot.probeStatus ?: "not checked"}")
  sb.appendLine("Runner state: ${snapshot.runnerState ?: "unknown"}")
  snapshot.runnerAvailable?.let { sb.appendLine("Runner available: $it") }
  if (snapshot.runnerShaDrift == true) sb.appendLine("Runner SHA drift: YES")
  if (snapshot.contractShaDrift == true) sb.appendLine("Contract SHA drift: YES")
  sb.appendLine()
  sb.appendLine("[Preferences]")
  sb.appendLine("Active model: ${snapshot.activeModel.ifBlank { "(default)" }}")
  sb.appendLine("Voice draft: ${if (snapshot.voiceDraftEnabled) "on" else "off"}")
  sb.appendLine("Haptic feedback: ${if (snapshot.hapticsEnabled) "on" else "off"}")
  sb.appendLine("Coarse location sharing: ${if (snapshot.locationEnabled) "on" else "off"}")
  sb.appendLine("Offline queue items: ${snapshot.offlineQueueCount}")
  sb.appendLine()
  sb.appendLine("[Push]")
  sb.appendLine("Enabled: ${if (snapshot.pushEnabled) "yes" else "no"}")
  sb.appendLine("Connected: ${if (snapshot.pushConnected) "yes" else "no"}")
  sb.appendLine("Distributor: ${snapshot.pushDistributor.ifBlank { "(none)" }}")
  sb.appendLine("Endpoint origin: ${if (snapshot.pushEndpoint.isBlank()) "(none)" else redactUrl(snapshot.pushEndpoint)}")
  sb.appendLine()
  sb.appendLine("[Recent Events (${snapshot.entries.size})]")
  if (snapshot.entries.isEmpty()) {
    sb.appendLine("(no events recorded)")
  } else {
    snapshot.entries.forEach { entry ->
      sb.appendLine("${entry.timestampIso} [${entry.level}] ${entry.category}: ${entry.message}")
    }
  }
  return sb.toString().trimEnd()
}
