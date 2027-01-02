package com.operator.android.data

import org.json.JSONObject

private val HTML_TAG_REGEX = Regex("<[^>]+>")
private val WHITESPACE_REGEX = Regex("\\s+")
private val HTML_DOCUMENT_REGEX = Regex("(?i)^\\s*(?:<!doctype\\s+html|<html|<head|<body|<title|<h1)")

/**
 * Formats HTTP upload error responses from POST /api/files into concise, user-friendly
 * messages, stripping raw HTML proxy pages (e.g. nginx 413/502) and extracting JSON errors.
 */
fun formatUploadError(statusCode: Int, responseBody: String): String {
  if (statusCode == 413) {
    return "Image or file is too large to upload (50 MB server limit). Try a smaller file."
  }
  if (statusCode == 401 || statusCode == 403) {
    return "Authentication required. Check your operator token in Settings."
  }
  if (statusCode == 415) {
    return "Unsupported file type. Please choose an image, text, or code file."
  }

  val trimmed = responseBody.trim()
  val jsonError = extractJsonError(trimmed)

  if (statusCode in 500..599) {
    return if (!jsonError.isNullOrBlank()) {
      "Server error (HTTP $statusCode): $jsonError"
    } else {
      "Server error (HTTP $statusCode). Please try again in a moment."
    }
  }

  if (!jsonError.isNullOrBlank()) {
    return jsonError
  }

  if (trimmed.isNotEmpty() && !looksLikeHtml(trimmed)) {
    val cleaned = stripHtmlAndNormalize(trimmed)
    if (cleaned.isNotBlank()) {
      return cleaned.take(160)
    }
  }

  return "Upload failed (HTTP $statusCode)."
}

private fun extractJsonError(trimmedBody: String): String? {
  if (!trimmedBody.startsWith("{") || looksLikeHtml(trimmedBody)) return null
  val raw = runCatching { JSONObject(trimmedBody).optString("error").trim() }.getOrNull()
  if (raw.isNullOrBlank()) return null
  val cleaned = stripHtmlAndNormalize(raw)
  return cleaned.takeIf { it.isNotBlank() }?.take(160)
}

private fun looksLikeHtml(body: String): Boolean {
  return HTML_DOCUMENT_REGEX.containsMatchIn(body) ||
    (body.contains("<html", ignoreCase = true) && body.contains("</html>", ignoreCase = true))
}

private fun stripHtmlAndNormalize(text: String): String {
  return text
    .replace(HTML_TAG_REGEX, " ")
    .replace(WHITESPACE_REGEX, " ")
    .trim()
}
