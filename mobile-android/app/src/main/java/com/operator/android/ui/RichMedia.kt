package com.operator.android.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.util.Base64
import android.util.LruCache
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.caverock.androidsvg.SVG
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLDecoder
import kotlin.math.max
import kotlin.math.roundToInt

/** Uploaded or referenced attachment displayed as a thumbnail or file chip in chat. */
data class ChatAttachment(
  val name: String,
  val path: String,
  val mimeType: String = "",
  val previewBytes: ByteArray? = null,
  val url: String? = null
) {
  val isImage: Boolean get() = isImageMimeOrName(mimeType, name.ifBlank { path })
  val isSvg: Boolean get() = isSvgMimeOrName(mimeType, name.ifBlank { path })

  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is ChatAttachment) return false
    return name == other.name &&
      path == other.path &&
      mimeType == other.mimeType &&
      url == other.url &&
      (previewBytes?.contentEquals(other.previewBytes) ?: (other.previewBytes == null))
  }

  override fun hashCode(): Int {
    var result = name.hashCode()
    result = 31 * result + path.hashCode()
    result = 31 * result + mimeType.hashCode()
    result = 31 * result + (previewBytes?.contentHashCode() ?: 0)
    result = 31 * result + (url?.hashCode() ?: 0)
    return result
  }
}

/** Content displayed inside [FullscreenMediaDialog]. */
sealed class FullscreenMediaContent {
  data class Svg(val title: String, val svgXml: String) : FullscreenMediaContent()
  data class Image(val title: String, val bitmap: ImageBitmap?, val url: String?) : FullscreenMediaContent()
  data class Diagram(
    val title: String,
    val language: String,
    val code: String,
    val diagramType: String
  ) : FullscreenMediaContent()
}

/** Resolves relative server URLs and supplies auth headers only for same-origin requests. */
data class RichMediaResolver(
  val baseUrl: String = "",
  val authToken: String = ""
) {
  fun resolve(rawUrl: String): String {
    val trimmed = rawUrl.trim()
    if (trimmed.startsWith("http://", ignoreCase = true) ||
      trimmed.startsWith("https://", ignoreCase = true) ||
      trimmed.startsWith("data:", ignoreCase = true)
    ) {
      return trimmed
    }
    if (baseUrl.isBlank()) return trimmed
    val cleanBase = baseUrl.trimEnd('/')
    return if (trimmed.startsWith("/")) "$cleanBase$trimmed" else "$cleanBase/$trimmed"
  }

  fun isSameOrigin(resolvedUrl: String): Boolean {
    if (baseUrl.isBlank() || authToken.isBlank()) return false
    val baseUri = runCatching { URI(baseUrl) }.getOrNull() ?: return false
    val targetUri = runCatching { URI(resolvedUrl) }.getOrNull() ?: return false
    return baseUri.scheme.equals(targetUri.scheme, ignoreCase = true) &&
      baseUri.host.equals(targetUri.host, ignoreCase = true) &&
      baseUri.port == targetUri.port
  }
}

val LocalRichMediaResolver = compositionLocalOf { RichMediaResolver() }

private val SVG_SCRIPT_REGEX = Regex("""<script\b[^>]*>[\s\S]*?</script>""", RegexOption.IGNORE_CASE)
private val SVG_FOREIGN_OBJ_REGEX = Regex("""<foreignObject\b[^>]*>[\s\S]*?</foreignObject>""", RegexOption.IGNORE_CASE)
private val SVG_DOCTYPE_REGEX = Regex("""<!DOCTYPE\b[^>\[]*(?:\[[\s\S]*?\])?\s*>""", RegexOption.IGNORE_CASE)
private val SVG_ENTITY_REGEX = Regex("""<!ENTITY\b[^>]*>""", RegexOption.IGNORE_CASE)
private val SVG_EVENT_ATTR_REGEX = Regex("""\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)""", RegexOption.IGNORE_CASE)
private val SVG_JS_URI_REGEX = Regex("""(?:xlink:)?href\s*=\s*["']\s*javascript:[^"']*["']""", RegexOption.IGNORE_CASE)
private val SVG_VIEWBOX_REGEX = Regex("""viewBox\s*=\s*["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val SVG_WIDTH_REGEX = Regex("""\bwidth\s*=\s*["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val SVG_HEIGHT_REGEX = Regex("""\bheight\s*=\s*["']([^"']+)["']""", RegexOption.IGNORE_CASE)
private val ATTACHED_FILE_LINE_REGEX = Regex("""^\[Attached file:\s*([^\]]+)\]$""")

internal val DIAGRAM_LANGUAGES = setOf(
  "mermaid",
  "mmd",
  "plantuml",
  "puml",
  "graphviz",
  "dot",
  "d2",
  "drawio",
  "diagram"
)

internal fun isSvgMimeOrName(mimeType: String, name: String): Boolean {
  val lowerMime = mimeType.lowercase()
  if (lowerMime.contains("svg")) return true
  val cleanPath = name.substringBefore('?').substringBefore('#').lowercase()
  if (cleanPath.endsWith(".svg")) return true
  val query = name.substringAfter('?', "").substringBefore('#')
  if (query.isNotEmpty()) {
    val pathParam = query.split('&')
      .firstOrNull { it.startsWith("path=", ignoreCase = true) }
      ?.substringAfter('=')
      ?.let { runCatching { java.net.URLDecoder.decode(it, "UTF-8") }.getOrDefault(it) }
      ?.lowercase()
    if (pathParam != null && pathParam.endsWith(".svg")) return true
  }
  return false
}

internal fun isImageMimeOrName(mimeType: String, name: String): Boolean {
  val lowerMime = mimeType.lowercase()
  if (lowerMime.startsWith("image/")) return true
  if (isSvgMimeOrName(mimeType, name)) return true
  fun hasRasterExt(candidate: String): Boolean =
    candidate.endsWith(".png") ||
      candidate.endsWith(".jpg") ||
      candidate.endsWith(".jpeg") ||
      candidate.endsWith(".webp") ||
      candidate.endsWith(".gif") ||
      candidate.endsWith(".bmp")
  val lowerName = name.substringBefore('?').substringBefore('#').lowercase()
  if (hasRasterExt(lowerName)) return true
  val query = name.substringAfter('?', "").substringBefore('#')
  if (query.isNotEmpty()) {
    val pathParam = query.split('&')
      .firstOrNull { it.startsWith("path=", ignoreCase = true) }
      ?.substringAfter('=')
      ?.let { runCatching { java.net.URLDecoder.decode(it, "UTF-8") }.getOrDefault(it) }
      ?.lowercase()
    if (pathParam != null && hasRasterExt(pathParam)) return true
  }
  return false
}

/** True when a fenced block's language/content is an SVG vector graphic. */
internal fun isSvgContent(code: String, language: String? = null): Boolean {
  val trimmed = code.trim()
  if (trimmed.isEmpty()) return false
  val lang = language?.trim()?.lowercase().orEmpty()
  val hasSvgRoot = trimmed.startsWith("<svg", ignoreCase = true) ||
    (trimmed.startsWith("<?xml", ignoreCase = true) && trimmed.contains("<svg", ignoreCase = true))
  if (!hasSvgRoot) return false
  return lang.isEmpty() || lang == "svg" || lang == "xml" || lang == "html" || lang == "image/svg+xml"
}

/** Strips active scripts, XXE declarations, foreignObject, and JS handlers before SVG parsing. */
internal fun sanitizeSvgXml(raw: String): String {
  var cleaned = raw.trim()
  cleaned = SVG_DOCTYPE_REGEX.replace(cleaned, "")
  cleaned = SVG_ENTITY_REGEX.replace(cleaned, "")
  cleaned = SVG_SCRIPT_REGEX.replace(cleaned, "")
  cleaned = SVG_FOREIGN_OBJ_REGEX.replace(cleaned, "")
  cleaned = SVG_EVENT_ATTR_REGEX.replace(cleaned, "")
  cleaned = SVG_JS_URI_REGEX.replace(cleaned, "")
  return cleaned.trim()
}

/** Extracts a concise "W×H" badge from an SVG's viewBox or width/height attributes. */
internal fun extractSvgDimensionsLabel(svgXml: String): String? {
  val vb = SVG_VIEWBOX_REGEX.find(svgXml)?.groupValues?.getOrNull(1)
  if (vb != null) {
    val parts = vb.trim().split(Regex("""[\s,]+"""))
    if (parts.size == 4) {
      val w = parts[2].toFloatOrNull()?.roundToInt()
      val h = parts[3].toFloatOrNull()?.roundToInt()
      if (w != null && h != null && w > 0 && h > 0) return "${w}×${h}"
    }
  }
  val w = SVG_WIDTH_REGEX.find(svgXml)?.groupValues?.getOrNull(1)?.replace("px", "")?.trim()
  val h = SVG_HEIGHT_REGEX.find(svgXml)?.groupValues?.getOrNull(1)?.replace("px", "")?.trim()
  if (!w.isNullOrBlank() && !h.isNullOrBlank()) return "${w}×${h}"
  return null
}

/** Renders sanitized SVG XML to an Android [Bitmap] via AndroidSVG (works on device & Robolectric). */
internal fun renderSvgToBitmap(svgXml: String, maxDimensionPx: Int = 960): Bitmap? {
  val sanitized = sanitizeSvgXml(svgXml)
  if (!sanitized.contains("<svg", ignoreCase = true)) return null
  return runCatching {
    val svg = SVG.getFromString(sanitized)
    val viewBox = svg.documentViewBox
    var srcW = svg.documentWidth
    var srcH = svg.documentHeight
    if (srcW <= 0f || srcH <= 0f) {
      if (viewBox != null && viewBox.width() > 0f && viewBox.height() > 0f) {
        srcW = viewBox.width()
        srcH = viewBox.height()
      } else {
        srcW = 320f
        srcH = 200f
      }
    }
    if (viewBox == null) {
      svg.setDocumentViewBox(0f, 0f, srcW, srcH)
    }
    // Scale up small icons for crisp rendering, and clamp large SVGs to prevent OOM.
    val targetScale = when {
      max(srcW, srcH) < 240f -> (360f / max(srcW, srcH)).coerceAtMost(4f)
      max(srcW, srcH) > maxDimensionPx -> maxDimensionPx / max(srcW, srcH)
      else -> 2f.coerceAtMost(maxDimensionPx / max(srcW, srcH))
    }
    val outW = (srcW * targetScale).roundToInt().coerceIn(32, maxDimensionPx)
    val outH = (srcH * targetScale).roundToInt().coerceIn(32, maxDimensionPx)
    svg.setDocumentWidth(outW.toFloat())
    svg.setDocumentHeight(outH.toFloat())
    val bitmap = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    svg.renderToCanvas(canvas)
    bitmap
  }.getOrNull()
}

/** True when a markdown image URL uses a permitted scheme (https, http, data:image/, or safe relative /path). */
internal fun isSafeImageUrl(url: String): Boolean {
  val trimmed = url.trim()
  if (trimmed.isEmpty()) return false
  val lower = trimmed.lowercase()
  if (lower.startsWith("https://") || lower.startsWith("http://")) return true
  if (lower.startsWith("data:image/")) return true
  if (trimmed.startsWith("/") && !trimmed.startsWith("//") && !trimmed.contains("..")) return true
  return false
}

/** Decodes an inline `data:image/...` URI (PNG/JPEG/WebP/GIF/SVG) into a [Bitmap]. */
internal fun decodeDataImageUri(dataUri: String, maxDimensionPx: Int = 1024): Bitmap? {
  val trimmed = dataUri.trim()
  if (!trimmed.startsWith("data:image/", ignoreCase = true)) return null
  val commaIdx = trimmed.indexOf(',')
  if (commaIdx <= 0) return null
  val meta = trimmed.substring(5, commaIdx).lowercase()
  val payload = trimmed.substring(commaIdx + 1)
  return runCatching {
    val isBase64 = meta.contains(";base64")
    if (meta.startsWith("image/svg+xml")) {
      val svgText = if (isBase64) {
        String(Base64.decode(payload, Base64.DEFAULT), Charsets.UTF_8)
      } else {
        URLDecoder.decode(payload, "UTF-8")
      }
      renderSvgToBitmap(svgText, maxDimensionPx)
    } else if (isBase64) {
      val bytes = Base64.decode(payload, Base64.DEFAULT)
      decodeRasterBytes(bytes, maxDimensionPx)
    } else {
      null
    }
  }.getOrNull()
}

/** Decodes raster or SVG image bytes with safe downsampling. */
internal fun decodeImageBytes(
  bytes: ByteArray,
  mimeType: String = "",
  filename: String = "",
  maxDimensionPx: Int = 1024
): Bitmap? {
  if (bytes.isEmpty()) return null
  if (isSvgMimeOrName(mimeType, filename)) {
    return renderSvgToBitmap(String(bytes, Charsets.UTF_8), maxDimensionPx)
  }
  return decodeRasterBytes(bytes, maxDimensionPx)
}

private fun decodeRasterBytes(bytes: ByteArray, maxDimensionPx: Int): Bitmap? {
  if (bytes.isEmpty()) return null
  return runCatching {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    var sampleSize = 1
    if (bounds.outWidth > 0 && bounds.outHeight > 0) {
      while (bounds.outWidth / sampleSize > maxDimensionPx || bounds.outHeight / sampleSize > maxDimensionPx) {
        sampleSize *= 2
      }
    }
    val opts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
  }.getOrNull()
}

internal fun isDiagramLanguage(language: String?): Boolean {
  val lang = language?.trim()?.lowercase() ?: return false
  return lang in DIAGRAM_LANGUAGES
}

/** Classifies a Mermaid or diagram fenced block into a human-readable diagram kind. */
internal fun detectDiagramType(language: String, code: String): String {
  val lang = language.trim().lowercase()
  if (lang == "plantuml" || lang == "puml") return "PlantUML"
  if (lang == "graphviz" || lang == "dot") return "Graphviz"
  if (lang == "d2") return "D2 Diagram"
  if (lang == "drawio") return "Draw.io"
  val firstMeaningful = code.lineSequence()
    .map { it.trim() }
    .firstOrNull { it.isNotEmpty() && !it.startsWith("%%") }
    .orEmpty()
    .lowercase()
  return when {
    firstMeaningful.startsWith("flowchart") || firstMeaningful.startsWith("graph ") -> "Flowchart"
    firstMeaningful.startsWith("sequencediagram") -> "Sequence Diagram"
    firstMeaningful.startsWith("statediagram") -> "State Diagram"
    firstMeaningful.startsWith("classdiagram") -> "Class Diagram"
    firstMeaningful.startsWith("erdiagram") -> "ER Diagram"
    firstMeaningful.startsWith("gantt") -> "Gantt Chart"
    firstMeaningful.startsWith("pie") -> "Pie Chart"
    firstMeaningful.startsWith("mindmap") -> "Mindmap"
    firstMeaningful.startsWith("journey") -> "User Journey"
    firstMeaningful.startsWith("gitgraph") -> "Git Graph"
    else -> "Diagram"
  }
}

internal data class DiagramSummary(
  val kind: String,
  val highlights: List<String>,
  val lineCount: Int
)

/** Extracts a concise structural preview (edges/participants/nodes) for diagram fallback cards. */
internal fun summarizeDiagram(language: String, code: String): DiagramSummary {
  val lines = code.lineSequence()
    .map { it.trim() }
    .filter { it.isNotEmpty() && !it.startsWith("%%") }
    .toList()
  val kind = detectDiagramType(language, code)
  val highlights = mutableListOf<String>()
  val arrowRegex = Regex("""([A-Za-z0-9_.\-\[\]()"' ]+?)\s*(?:-->|-.->|==>|->|->>|-->>)\s*(?:\|[^|]*\|\s*)?([A-Za-z0-9_.\-\[\]()"' ]+)""")
  val participantRegex = Regex("""^(?:participant|actor)\s+(.+)$""", RegexOption.IGNORE_CASE)

  val labelRegex = Regex("""^[A-Za-z0-9_.-]+\s*[\[\(\{]"?([^\]\)\}"]+)"?[\]\)\}]$""")
  fun cleanNodeLabel(raw: String): String {
    val trimmed = raw.trim()
    val m = labelRegex.matchEntire(trimmed)
    return (m?.groupValues?.getOrNull(1) ?: trimmed.replace(Regex("""[\[\]()"]"""), "")).trim().take(24)
  }

  for (line in lines.drop(1)) {
    val pm = participantRegex.matchEntire(line)
    if (pm != null) {
      highlights.add(pm.groupValues[1].trim().take(36))
    } else {
      val am = arrowRegex.find(line)
      if (am != null) {
        val left = cleanNodeLabel(am.groupValues[1])
        val right = cleanNodeLabel(am.groupValues[2])
        if (left.isNotEmpty() && right.isNotEmpty()) {
          highlights.add("$left → $right")
        }
      }
    }
    if (highlights.size >= 4) break
  }
  return DiagramSummary(
    kind = kind,
    highlights = highlights.distinct(),
    lineCount = lines.size
  )
}

/**
 * Extracts leading `[Attached file: path]` lines from stored user message content so
 * history bubbles render attachment chips/thumbnails instead of raw bracketed markers.
 */
internal fun parseAttachedFileRefs(content: String): Pair<List<ChatAttachment>, String> {
  val lines = content.split("\n")
  val attachments = mutableListOf<ChatAttachment>()
  var idx = 0
  while (idx < lines.size) {
    val trimmed = lines[idx].trim()
    val match = ATTACHED_FILE_LINE_REGEX.matchEntire(trimmed)
    if (match != null) {
      val path = match.groupValues[1].trim()
      val name = path.substringAfterLast('/').substringAfterLast('\\').ifBlank { path }
      val url = "/api/files?path=${java.net.URLEncoder.encode(path, "UTF-8")}"
      attachments.add(ChatAttachment(name = name, path = path, url = url))
      idx++
    } else if (trimmed.isEmpty() && attachments.isNotEmpty()) {
      idx++
      break
    } else {
      break
    }
  }
  if (attachments.isEmpty()) return emptyList<ChatAttachment>() to content
  val remainder = lines.drop(idx).joinToString("\n").trimStart('\n')
  return attachments to remainder
}

private val remoteImageCache = object : LruCache<String, ImageBitmap>(24) {}

internal suspend fun fetchRemoteImageBitmap(
  url: String,
  resolver: RichMediaResolver
): ImageBitmap? = withContext(Dispatchers.IO) {
  val resolved = resolver.resolve(url)
  remoteImageCache.get(resolved)?.let { return@withContext it }
  if (!resolved.startsWith("http://", ignoreCase = true) &&
    !resolved.startsWith("https://", ignoreCase = true)
  ) {
    return@withContext null
  }
  runCatching {
    val conn = (URI(resolved).toURL().openConnection() as HttpURLConnection).apply {
      requestMethod = "GET"
      connectTimeout = 10_000
      readTimeout = 15_000
      if (resolver.isSameOrigin(resolved)) {
        val token = resolver.authToken.trim()
        setRequestProperty("X-Operator-Token", token)
        setRequestProperty("Authorization", "Bearer $token")
      }
    }
    try {
      if (conn.responseCode !in 200..299) return@runCatching null
      val contentType = conn.contentType.orEmpty()
      val bytes = conn.inputStream.use { it.readBytes() }
      val bmp = decodeImageBytes(bytes, mimeType = contentType, filename = resolved)
      bmp?.asImageBitmap()?.also { remoteImageCache.put(resolved, it) }
    } finally {
      conn.disconnect()
    }
  }.getOrNull()
}

/**
 * Renders inline or fenced SVG XML as a crisp vector preview card with Preview/Code toggle,
 * Light/Dark canvas toggle, one-tap Copy, and fullscreen tap-to-zoom lightbox.
 */
@Composable
fun SvgRenderCard(
  svgXml: String,
  modifier: Modifier = Modifier,
  title: String = "SVG",
  onOpenFullscreen: ((FullscreenMediaContent) -> Unit)? = null
) {
  val clipboard = LocalClipboardManager.current
  val trimmed = svgXml.trim()
  val bitmap = remember(trimmed) { renderSvgToBitmap(trimmed)?.asImageBitmap() }
  val dimensions = remember(trimmed) { extractSvgDimensionsLabel(trimmed) }
  var showCode by remember(trimmed) { mutableStateOf(false) }
  var lightCanvas by remember(trimmed) { mutableStateOf(true) }
  var copied by remember(trimmed) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1500)
      copied = false
    }
  }

  if (bitmap == null) {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Text(
        "SVG preview unavailable — showing source",
        style = MaterialTheme.typography.labelSmall,
        color = OperatorPalette.Warn
      )
      CodeBlockCard(language = "svg", code = trimmed)
    }
    return
  }

  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier.fillMaxWidth()
  ) {
    Column {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
        modifier = Modifier
          .fillMaxWidth()
          .background(OperatorPalette.CodeHeader)
          .padding(horizontal = 10.dp, vertical = 6.dp)
      ) {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
          modifier = Modifier.weight(1f)
        ) {
          Surface(
            shape = RoundedCornerShape(6.dp),
            color = OperatorPalette.AccentSoft,
            border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
          ) {
            Text(
              title,
              style = MaterialTheme.typography.labelSmall,
              fontWeight = FontWeight.SemiBold,
              color = OperatorPalette.Accent,
              modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
            )
          }
          if (dimensions != null) {
            Text(
              dimensions,
              style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
              color = OperatorPalette.TextSecondary,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis
            )
          }
        }
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
          if (!showCode) {
            CompactChipButton(
              label = if (lightCanvas) "Light" else "Dark",
              active = false,
              onClick = { lightCanvas = !lightCanvas }
            )
          }
          CompactChipButton(
            label = if (showCode) "Preview" else "Code",
            active = showCode,
            onClick = { showCode = !showCode }
          )
          CompactChipButton(
            label = if (copied) "Copied" else "Copy",
            active = copied,
            onClick = {
              clipboard.setText(AnnotatedString(trimmed))
              copied = true
            }
          )
          if (onOpenFullscreen != null) {
            CompactChipButton(
              label = "⤢",
              active = false,
              onClick = { onOpenFullscreen(FullscreenMediaContent.Svg(title, trimmed)) }
            )
          }
        }
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      if (showCode) {
        SelectionContainer {
          Text(
            trimmed,
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
            color = OperatorPalette.TextPrimary,
            modifier = Modifier
              .fillMaxWidth()
              .horizontalScroll(rememberScrollState())
              .padding(12.dp)
          )
        }
      } else {
        Box(
          contentAlignment = Alignment.Center,
          modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 100.dp, max = 280.dp)
            .background(if (lightCanvas) Color(0xFFF8FAFC) else Color(0xFF0A0C0E))
            .clickable(enabled = onOpenFullscreen != null) {
              onOpenFullscreen?.invoke(FullscreenMediaContent.Svg(title, trimmed))
            }
            .padding(12.dp)
        ) {
          Image(
            bitmap = bitmap,
            contentDescription = title,
            contentScale = ContentScale.Fit,
            modifier = Modifier
              .fillMaxWidth()
              .heightIn(min = 76.dp, max = 256.dp)
          )
        }
      }
    }
  }
}

/**
 * Renders markdown `![alt](url)` images (data URIs, remote HTTP/HTTPS, or server-relative `/api/...`)
 * with tap-to-open fullscreen viewer and graceful fallback on network/security failure.
 */
@Composable
fun MarkdownImageCard(
  alt: String,
  url: String,
  modifier: Modifier = Modifier,
  onOpenFullscreen: ((FullscreenMediaContent) -> Unit)? = null
) {
  val resolver = LocalRichMediaResolver.current
  val safe = remember(url) { isSafeImageUrl(url) }
  val dataBitmap = remember(url) {
    if (safe && url.trim().startsWith("data:image/", ignoreCase = true)) {
      decodeDataImageUri(url)?.asImageBitmap()
    } else {
      null
    }
  }
  var remoteBitmap by remember(url) { mutableStateOf<ImageBitmap?>(null) }
  var loading by remember(url) {
    mutableStateOf(safe && dataBitmap == null && !url.trim().startsWith("data:", ignoreCase = true))
  }
  var failed by remember(url) { mutableStateOf(!safe) }

  LaunchedEffect(url, safe) {
    if (!safe) {
      failed = true
      loading = false
      return@LaunchedEffect
    }
    if (dataBitmap != null) {
      loading = false
      failed = false
      return@LaunchedEffect
    }
    if (url.trim().startsWith("data:", ignoreCase = true)) {
      loading = false
      failed = true
      return@LaunchedEffect
    }
    loading = true
    failed = false
    val loaded = fetchRemoteImageBitmap(url, resolver)
    remoteBitmap = loaded
    loading = false
    failed = loaded == null
  }

  val resolvedBitmap = dataBitmap ?: remoteBitmap
  val caption = alt.ifBlank { url.substringAfterLast('/').substringBefore('?').ifBlank { "Image" } }

  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier.fillMaxWidth()
  ) {
    Column {
      when {
        resolvedBitmap != null -> {
          val isSvgImage = isSvgMimeOrName("", url)
          var lightCanvas by remember(url) { mutableStateOf(isSvgImage) }
          Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
              .fillMaxWidth()
              .heightIn(min = 96.dp, max = 260.dp)
              .background(if (lightCanvas) Color(0xFFF8FAFC) else Color(0xFF0A0C0E))
              .clickable(enabled = onOpenFullscreen != null) {
                onOpenFullscreen?.invoke(
                  FullscreenMediaContent.Image(
                    title = caption,
                    bitmap = resolvedBitmap,
                    url = url
                  )
                )
              }
          ) {
            Image(
              bitmap = resolvedBitmap,
              contentDescription = caption,
              contentScale = ContentScale.Fit,
              modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 96.dp, max = 260.dp)
            )
            if (isSvgImage) {
              Surface(
                shape = RoundedCornerShape(8.dp),
                color = OperatorPalette.Surface.copy(alpha = 0.85f),
                border = BorderStroke(1.dp, OperatorPalette.Hairline),
                modifier = Modifier
                  .align(Alignment.TopEnd)
                  .padding(6.dp)
                  .clickable { lightCanvas = !lightCanvas }
              ) {
                Text(
                  if (lightCanvas) "Dark" else "Light",
                  style = MaterialTheme.typography.labelSmall,
                  color = OperatorPalette.TextPrimary,
                  modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
                )
              }
            }
          }
        }
        loading -> {
          Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
              .fillMaxWidth()
              .height(120.dp)
              .background(OperatorPalette.SurfaceHigh)
          ) {
            Text(
              "Loading image…",
              style = MaterialTheme.typography.labelSmall,
              color = OperatorPalette.TextSecondary
            )
          }
        }
        else -> {
          Column(
            modifier = Modifier
              .fillMaxWidth()
              .background(OperatorPalette.SurfaceHigh)
              .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)
          ) {
            Text(
              if (!safe) "Blocked unsafe image URL" else "Image unavailable",
              style = MaterialTheme.typography.labelMedium,
              color = OperatorPalette.Warn
            )
            if (alt.isNotBlank()) {
              Text(
                alt,
                style = MaterialTheme.typography.bodySmall,
                color = OperatorPalette.TextPrimary
              )
            }
            Text(
              url.take(120),
              style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
              color = OperatorPalette.TextSecondary,
              maxLines = 2,
              overflow = TextOverflow.Ellipsis
            )
          }
        }
      }
      if (resolvedBitmap != null) {
        HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.SpaceBetween,
          modifier = Modifier
            .fillMaxWidth()
            .background(OperatorPalette.CodeHeader)
            .padding(horizontal = 10.dp, vertical = 6.dp)
        ) {
          Text(
            caption,
            style = MaterialTheme.typography.labelSmall,
            color = OperatorPalette.TextSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
          )
          if (onOpenFullscreen != null) {
            Spacer(Modifier.width(8.dp))
            Text(
              "Expand ⤢",
              style = MaterialTheme.typography.labelSmall,
              color = OperatorPalette.Accent,
              modifier = Modifier.clickable {
                onOpenFullscreen(
                  FullscreenMediaContent.Image(
                    title = caption,
                    bitmap = resolvedBitmap,
                    url = url
                  )
                )
              }
            )
          }
        }
      }
    }
  }
}

/**
 * Structured fallback card for Mermaid and other text-based diagrams (PlantUML, Graphviz, D2):
 * surfaces diagram kind + parsed node/edge highlights alongside copyable, expandable source.
 */
@Composable
fun DiagramFallbackCard(
  language: String,
  code: String,
  diagramType: String,
  modifier: Modifier = Modifier,
  onOpenFullscreen: ((FullscreenMediaContent) -> Unit)? = null
) {
  val clipboard = LocalClipboardManager.current
  val body = code.trimEnd('\n')
  val summary = remember(language, body) { summarizeDiagram(language, body) }
  var copied by remember(body) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1500)
      copied = false
    }
  }

  val badgeLabel = buildString {
    append(language.uppercase())
    if (!diagramType.equals(language, ignoreCase = true)) {
      append(" · ")
      append(diagramType.uppercase())
    }
  }

  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
    modifier = modifier.fillMaxWidth()
  ) {
    Column {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
        modifier = Modifier
          .fillMaxWidth()
          .background(OperatorPalette.CodeHeader)
          .padding(horizontal = 10.dp, vertical = 7.dp)
      ) {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
          modifier = Modifier.weight(1f)
        ) {
          Text(
            "◇",
            style = MaterialTheme.typography.labelMedium,
            color = OperatorPalette.Accent
          )
          Text(
            badgeLabel,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.Accent,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
          )
        }
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
          CompactChipButton(
            label = if (copied) "Copied" else "Copy",
            active = copied,
            onClick = {
              clipboard.setText(AnnotatedString(body))
              copied = true
            }
          )
          if (onOpenFullscreen != null) {
            CompactChipButton(
              label = "⤢",
              active = false,
              onClick = {
                onOpenFullscreen(
                  FullscreenMediaContent.Diagram(
                    title = badgeLabel,
                    language = language,
                    code = body,
                    diagramType = diagramType
                  )
                )
              }
            )
          }
        }
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .background(OperatorPalette.AccentSoft.copy(alpha = 0.55f))
          .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)
      ) {
        Text(
          "Diagram fallback · ${summary.kind} (${summary.lineCount} lines)",
          style = MaterialTheme.typography.labelSmall,
          fontWeight = FontWeight.Medium,
          color = OperatorPalette.TextPrimary
        )
        if (summary.highlights.isNotEmpty()) {
          Row(
            modifier = Modifier.horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(6.dp)
          ) {
            summary.highlights.forEach { item ->
              Surface(
                shape = RoundedCornerShape(6.dp),
                color = OperatorPalette.Surface,
                border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
              ) {
                Text(
                  item,
                  style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp),
                  color = OperatorPalette.TextSecondary,
                  modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp)
                )
              }
            }
          }
        }
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      SelectionContainer {
        Text(
          body,
          style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
          color = OperatorPalette.TextPrimary,
          modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(12.dp)
        )
      }
    }
  }
}

/**
 * Horizontal strip of attachment thumbnails (for images/SVGs) and compact file chips.
 * Tapping any image/SVG thumbnail opens [FullscreenMediaDialog].
 */
@Composable
fun AttachmentThumbnailStrip(
  attachments: List<ChatAttachment>,
  onOpenFullscreen: (FullscreenMediaContent) -> Unit,
  modifier: Modifier = Modifier,
  onRemove: ((Int) -> Unit)? = null
) {
  if (attachments.isEmpty()) return
  Row(
    modifier = modifier
      .fillMaxWidth()
      .horizontalScroll(rememberScrollState()),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalAlignment = Alignment.CenterVertically
  ) {
    attachments.forEachIndexed { index, attachment ->
      AttachmentThumbnailItem(
        attachment = attachment,
        onOpenFullscreen = onOpenFullscreen,
        onRemove = onRemove?.let { removeFn -> { removeFn(index) } }
      )
    }
  }
}

@Composable
private fun AttachmentThumbnailItem(
  attachment: ChatAttachment,
  onOpenFullscreen: (FullscreenMediaContent) -> Unit,
  onRemove: (() -> Unit)?
) {
  val resolver = LocalRichMediaResolver.current
  val localBitmap = remember(attachment) {
    attachment.previewBytes?.let { bytes ->
      decodeImageBytes(bytes, attachment.mimeType, attachment.name, maxDimensionPx = 512)?.asImageBitmap()
    }
  }
  var remoteBitmap by remember(attachment.url) { mutableStateOf<ImageBitmap?>(null) }

  LaunchedEffect(attachment.url, attachment.isImage, localBitmap) {
    if (localBitmap == null && attachment.isImage && !attachment.url.isNullOrBlank()) {
      remoteBitmap = fetchRemoteImageBitmap(attachment.url, resolver)
    }
  }

  val thumbBitmap = localBitmap ?: remoteBitmap

  if (attachment.isImage) {
    Box {
      Surface(
        shape = RoundedCornerShape(10.dp),
        color = OperatorPalette.SurfaceHigh,
        border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
        modifier = Modifier
          .size(width = 76.dp, height = 76.dp)
          .clickable {
            val svgText = if (attachment.isSvg && attachment.previewBytes != null) {
              String(attachment.previewBytes, Charsets.UTF_8)
            } else {
              null
            }
            if (svgText != null) {
              onOpenFullscreen(FullscreenMediaContent.Svg(attachment.name, svgText))
            } else {
              onOpenFullscreen(
                FullscreenMediaContent.Image(
                  title = attachment.name,
                  bitmap = thumbBitmap,
                  url = attachment.url
                )
              )
            }
          }
      ) {
        Box(Modifier.fillMaxSize()) {
          if (thumbBitmap != null) {
            Image(
              bitmap = thumbBitmap,
              contentDescription = attachment.name,
              contentScale = if (attachment.isSvg) ContentScale.Fit else ContentScale.Crop,
              modifier = Modifier
                .fillMaxSize()
                .padding(if (attachment.isSvg) 6.dp else 0.dp)
            )
          } else {
            Box(
              contentAlignment = Alignment.Center,
              modifier = Modifier.fillMaxSize().padding(6.dp)
            ) {
              Text(
                attachment.name,
                style = MaterialTheme.typography.labelSmall,
                color = OperatorPalette.TextSecondary,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
              )
            }
          }
          Box(
            modifier = Modifier
              .align(Alignment.BottomCenter)
              .fillMaxWidth()
              .background(Color.Black.copy(alpha = 0.65f))
              .padding(horizontal = 4.dp, vertical = 2.dp)
          ) {
            Text(
              attachment.name,
              style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
              color = OperatorPalette.TextPrimary,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis
            )
          }
        }
      }
      if (onRemove != null) {
        Box(
          contentAlignment = Alignment.Center,
          modifier = Modifier
            .align(Alignment.TopEnd)
            .padding(2.dp)
            .size(20.dp)
            .clip(CircleShape)
            .background(Color.Black.copy(alpha = 0.8f))
            .clickable(onClick = onRemove)
        ) {
          Text("×", style = MaterialTheme.typography.labelSmall, color = OperatorPalette.TextPrimary)
        }
      }
    }
  } else {
    Surface(
      shape = RoundedCornerShape(10.dp),
      color = OperatorPalette.SurfaceHigh,
      border = BorderStroke(1.dp, OperatorPalette.Hairline)
    ) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
      ) {
        Text(
          attachment.name,
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextPrimary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.widthIn(max = 160.dp)
        )
        if (onRemove != null) {
          Spacer(Modifier.width(6.dp))
          Text(
            "×",
            style = MaterialTheme.typography.labelMedium,
            color = OperatorPalette.TextSecondary,
            modifier = Modifier.clickable(onClick = onRemove)
          )
        }
      }
    }
  }
}

/**
 * Fullscreen OLED black lightbox for inspecting SVGs, markdown images, attachment thumbnails,
 * and diagram fallback blocks with pinch-to-zoom, pan, zoom controls, and dismiss button.
 */
@Composable
fun FullscreenMediaDialog(
  media: FullscreenMediaContent,
  onDismiss: () -> Unit
) {
  Dialog(
    onDismissRequest = onDismiss,
    properties = DialogProperties(usePlatformDefaultWidth = false)
  ) {
    FullscreenMediaViewerBody(media = media, onDismiss = onDismiss)
  }
}

/** Stateless body of [FullscreenMediaDialog] (also directly testable in Roborazzi goldens). */
@Composable
internal fun FullscreenMediaViewerBody(
  media: FullscreenMediaContent,
  onDismiss: () -> Unit,
  modifier: Modifier = Modifier
) {
  var scale by remember(media) { mutableFloatStateOf(1f) }
  var offset by remember(media) { mutableStateOf(Offset.Zero) }
  var lightSvgBg by remember(media) { mutableStateOf(true) }

  val title = when (media) {
    is FullscreenMediaContent.Svg -> media.title
    is FullscreenMediaContent.Image -> media.title
    is FullscreenMediaContent.Diagram -> media.title
  }

  Column(
    modifier = modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
  ) {
    Row(
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.SpaceBetween,
      modifier = Modifier
        .fillMaxWidth()
        .background(OperatorPalette.Surface)
        .padding(horizontal = 12.dp, vertical = 8.dp)
    ) {
      Text(
        title,
        style = MaterialTheme.typography.titleSmall,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f)
      )
      Spacer(Modifier.width(8.dp))
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)
      ) {
        if (media is FullscreenMediaContent.Svg) {
          CompactChipButton(
            label = if (lightSvgBg) "Light" else "Dark",
            active = false,
            onClick = { lightSvgBg = !lightSvgBg }
          )
        }
        if (media !is FullscreenMediaContent.Diagram) {
          CompactChipButton(
            label = "−",
            active = false,
            onClick = {
              scale = (scale - 0.5f).coerceAtLeast(1f)
              if (scale == 1f) offset = Offset.Zero
            }
          )
          CompactChipButton(
            label = "${(scale * 100).roundToInt()}%",
            active = scale != 1f,
            onClick = {
              scale = 1f
              offset = Offset.Zero
            }
          )
          CompactChipButton(
            label = "+",
            active = false,
            onClick = { scale = (scale + 0.5f).coerceAtMost(4f) }
          )
        }
        Box(
          contentAlignment = Alignment.Center,
          modifier = Modifier
            .defaultMinSize(minWidth = 40.dp, minHeight = 40.dp)
            .clip(CircleShape)
            .background(OperatorPalette.SurfaceHigh)
            .clickable(onClick = onDismiss)
        ) {
          Text(
            "×",
            style = MaterialTheme.typography.titleMedium,
            color = OperatorPalette.TextPrimary
          )
        }
      }
    }
    HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

    when (media) {
      is FullscreenMediaContent.Svg -> {
        val hiRes = remember(media.svgXml) {
          renderSvgToBitmap(media.svgXml, maxDimensionPx = 1440)?.asImageBitmap()
        }
        Box(
          contentAlignment = Alignment.Center,
          modifier = Modifier
            .weight(1f)
            .fillMaxWidth()
            .background(if (lightSvgBg) Color(0xFFF8FAFC) else OperatorPalette.Background)
            .pointerInput(media) {
              detectTransformGestures { _, pan, zoom, _ ->
                scale = (scale * zoom).coerceIn(1f, 5f)
                offset = if (scale > 1f) offset + pan else Offset.Zero
              }
            }
            .padding(16.dp)
        ) {
          if (hiRes != null) {
            Image(
              bitmap = hiRes,
              contentDescription = media.title,
              contentScale = ContentScale.Fit,
              modifier = Modifier
                .fillMaxSize()
                .graphicsLayer(
                  scaleX = scale,
                  scaleY = scale,
                  translationX = offset.x,
                  translationY = offset.y
                )
            )
          } else {
            Text(
              "Unable to render SVG",
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.Warn
            )
          }
        }
      }
      is FullscreenMediaContent.Image -> {
        val resolver = LocalRichMediaResolver.current
        var loadedBitmap by remember(media) { mutableStateOf(media.bitmap) }
        LaunchedEffect(media.url, media.bitmap) {
          if (loadedBitmap == null && !media.url.isNullOrBlank()) {
            loadedBitmap = fetchRemoteImageBitmap(media.url, resolver)
          }
        }
        Box(
          contentAlignment = Alignment.Center,
          modifier = Modifier
            .weight(1f)
            .fillMaxWidth()
            .pointerInput(media) {
              detectTransformGestures { _, pan, zoom, _ ->
                scale = (scale * zoom).coerceIn(1f, 5f)
                offset = if (scale > 1f) offset + pan else Offset.Zero
              }
            }
            .padding(12.dp)
        ) {
          val bmp = loadedBitmap
          if (bmp != null) {
            Image(
              bitmap = bmp,
              contentDescription = media.title,
              contentScale = ContentScale.Fit,
              modifier = Modifier
                .fillMaxSize()
                .graphicsLayer(
                  scaleX = scale,
                  scaleY = scale,
                  translationX = offset.x,
                  translationY = offset.y
                )
            )
          } else {
            Text(
              "Image unavailable",
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.TextSecondary
            )
          }
        }
      }
      is FullscreenMediaContent.Diagram -> {
        Column(
          modifier = Modifier
            .weight(1f)
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
          verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
          MermaidOrDiagramCard(
            language = media.language,
            code = media.code,
            diagramType = media.diagramType
          )
        }
      }
    }
  }
}

@Composable
private fun CompactChipButton(
  label: String,
  active: Boolean,
  onClick: () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(6.dp),
    color = if (active) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
    border = BorderStroke(1.dp, if (active) OperatorPalette.AccentBorder else OperatorPalette.Hairline),
    modifier = Modifier
      .defaultMinSize(minWidth = 36.dp, minHeight = 32.dp)
      .clickable(onClick = onClick)
  ) {
    Box(
      contentAlignment = Alignment.Center,
      modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp)
    ) {
      Text(
        label,
        style = MaterialTheme.typography.labelSmall,
        color = if (active) OperatorPalette.Accent else OperatorPalette.TextPrimary
      )
    }
  }
}
