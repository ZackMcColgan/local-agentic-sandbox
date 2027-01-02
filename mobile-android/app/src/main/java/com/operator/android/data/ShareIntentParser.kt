package com.operator.android.data

import android.content.Intent
import android.net.Uri
import android.os.Build

/** Parsed content from an incoming Android share sheet intent (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`). */
data class IncomingSharePayload(
  val text: String? = null,
  val streamUris: List<Uri> = emptyList(),
  val mimeType: String = "*/*"
) {
  val isEmpty: Boolean
    get() = text.isNullOrBlank() && streamUris.isEmpty()
}

/** Sanitizes a shared display name for multipart upload (strips path separators and control chars). */
internal fun sanitizeShareFilename(raw: String?, fallback: String = "shared-file"): String {
  val cleaned = raw
    ?.replace(Regex("[/\\\\\\u0000-\\u001F\\u007F]"), "_")
    ?.trim()
    ?.trim('.')
    .orEmpty()
  return cleaned.take(120).ifEmpty { fallback }
}

/** Combines optional subject + body text from a share intent into one clean composer draft. */
internal fun combineSharedText(subject: String?, body: String?, maxChars: Int = MAX_SHARED_TEXT_CHARS): String? {
  val cleanSubject = subject?.trim().orEmpty()
  val cleanBody = body?.trim().orEmpty()
  val merged = when {
    cleanSubject.isEmpty() && cleanBody.isEmpty() -> return null
    cleanSubject.isEmpty() -> cleanBody
    cleanBody.isEmpty() -> cleanSubject
    cleanBody.contains(cleanSubject) -> cleanBody
    else -> "$cleanSubject\n$cleanBody"
  }
  return merged.take(maxChars).ifBlank { null }
}

/** Caps shared stream URIs to prevent unbounded memory/upload bursts from multi-select shares. */
internal const val MAX_SHARED_STREAMS = 5
internal const val MAX_SHARED_TEXT_CHARS = 16_000
internal const val MAX_SHARED_FILE_BYTES = 20L * 1024L * 1024L // 20 MB per shared attachment

/** Extracts shared text and/or content URIs from [intent], or returns `null` if not a share intent. */
internal fun parseIncomingShareIntent(intent: Intent?): IncomingSharePayload? {
  if (intent == null) return null
  val action = intent.action ?: return null
  if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return null

  val mimeType = intent.type?.trim()?.ifBlank { "*/*" } ?: "*/*"
  val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
  val sharedText = combineSharedText(subject, intent.getStringExtra(Intent.EXTRA_TEXT))

  val uris: List<Uri> = when (action) {
    Intent.ACTION_SEND -> listOfNotNull(readSingleStreamUri(intent))
    Intent.ACTION_SEND_MULTIPLE -> readMultipleStreamUris(intent)
    else -> emptyList()
  }
    .filter { uri ->
      val scheme = uri.scheme?.lowercase()
      scheme == "content" || scheme == "file"
    }
    .distinct()
    .take(MAX_SHARED_STREAMS)

  val payload = IncomingSharePayload(
    text = sharedText,
    streamUris = uris,
    mimeType = mimeType
  )
  return if (payload.isEmpty) null else payload
}

@Suppress("DEPRECATION")
private fun readSingleStreamUri(intent: Intent): Uri? =
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
  } else {
    intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri
  }

@Suppress("DEPRECATION")
private fun readMultipleStreamUris(intent: Intent): List<Uri> =
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
  } else {
    intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
  }
