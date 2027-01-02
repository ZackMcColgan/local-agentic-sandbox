package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import java.net.URI
import kotlin.math.PI
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

// ============================================================================
// 1. TABLE CARDS (OLED card with header strip, zebra rows, card-stack & copy)
// ============================================================================

internal fun formatTableAsMarkdown(headers: List<String>, rows: List<List<String>>): String {
  if (headers.isEmpty()) return ""
  val sb = StringBuilder()
  sb.append("| ").append(headers.joinToString(" | ")).append(" |\n")
  sb.append("| ").append(headers.joinToString(" | ") { "---" }).append(" |")
  for (row in rows) {
    sb.append("\n| ")
    sb.append(headers.indices.joinToString(" | ") { idx -> row.getOrElse(idx) { "" } })
    sb.append(" |")
  }
  return sb.toString()
}

@Composable
fun RichTableCard(
  headers: List<String>,
  rows: List<List<String>>,
  modifier: Modifier = Modifier
) {
  val clipboard = LocalClipboardManager.current
  val canStack = headers.size == 2 && rows.isNotEmpty()
  var cardStackMode by remember(headers, rows) { mutableStateOf(false) }
  var copied by remember(headers, rows) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1500)
      copied = false
    }
  }

  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier.fillMaxWidth()
  ) {
    Column {
      // Card header strip with table pill + layout toggle + Copy button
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
          horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
          Surface(
            shape = RoundedCornerShape(6.dp),
            color = OperatorPalette.AccentSoft,
            border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
          ) {
            Text(
              "TABLE",
              style = MaterialTheme.typography.labelSmall,
              fontWeight = FontWeight.SemiBold,
              color = OperatorPalette.Accent,
              modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
            )
          }
          Text(
            "${rows.size}×${headers.size}",
            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
            color = OperatorPalette.TextSecondary
          )
        }
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
          if (canStack) {
            RichChipButton(
              label = if (cardStackMode) "Grid" else "Cards",
              active = cardStackMode,
              onClick = { cardStackMode = !cardStackMode }
            )
          }
          RichChipButton(
            label = if (copied) "Copied" else "Copy",
            active = copied,
            onClick = {
              clipboard.setText(AnnotatedString(formatTableAsMarkdown(headers, rows)))
              copied = true
            }
          )
        }
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

      if (cardStackMode && canStack) {
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .padding(10.dp),
          verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
          rows.forEachIndexed { idx, row ->
            val keyText = remember(row) { parseInlineMarkdown(row.getOrElse(0) { "" }) }
            val valText = remember(row) { parseInlineMarkdown(row.getOrElse(1) { "" }) }
            Surface(
              shape = RoundedCornerShape(8.dp),
              color = if (idx % 2 == 0) OperatorPalette.SurfaceHigh else OperatorPalette.Background,
              border = BorderStroke(0.5.dp, OperatorPalette.Hairline),
              modifier = Modifier.fillMaxWidth()
            ) {
              Column(
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp)
              ) {
                Text(
                  text = headers[0].uppercase(),
                  style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
                  color = OperatorPalette.TextSecondary
                )
                Text(
                  text = keyText,
                  style = MaterialTheme.typography.bodySmall,
                  fontWeight = FontWeight.SemiBold,
                  color = OperatorPalette.TextPrimary
                )
                HorizontalDivider(
                  thickness = 0.5.dp,
                  color = OperatorPalette.Hairline,
                  modifier = Modifier.padding(vertical = 2.dp)
                )
                Text(
                  text = headers[1].uppercase(),
                  style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
                  color = OperatorPalette.TextSecondary
                )
                Text(
                  text = valText,
                  style = MaterialTheme.typography.bodySmall,
                  color = OperatorPalette.Accent
                )
              }
            }
          }
        }
      } else {
        val scrollState = rememberScrollState()
        BoxWithConstraints(Modifier.fillMaxWidth()) {
          val minTableWidth = maxWidth
          Column(Modifier.horizontalScroll(scrollState)) {
            Row(
              modifier = Modifier
                .widthIn(min = minTableWidth)
                .background(OperatorPalette.SurfaceHigh)
                .padding(horizontal = 10.dp, vertical = 8.dp)
            ) {
              headers.forEach { header ->
                val annotated = remember(header) { parseInlineMarkdown(header) }
                Text(
                  text = annotated,
                  style = MaterialTheme.typography.labelMedium,
                  fontWeight = FontWeight.SemiBold,
                  color = OperatorPalette.TextPrimary,
                  modifier = Modifier
                    .widthIn(min = 96.dp, max = 180.dp)
                    .padding(end = 12.dp)
                )
              }
            }
            rows.forEachIndexed { rowIdx, row ->
              HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
              Row(
                modifier = Modifier
                  .widthIn(min = minTableWidth)
                  .background(
                    if (rowIdx % 2 == 1) OperatorPalette.SurfaceHigh.copy(alpha = 0.55f)
                    else Color.Transparent
                  )
                  .padding(horizontal = 10.dp, vertical = 7.dp)
              ) {
                row.forEach { cell ->
                  val annotated = remember(cell) { parseInlineMarkdown(cell) }
                  Text(
                    text = annotated,
                    style = MaterialTheme.typography.bodySmall,
                    color = OperatorPalette.TextPrimary,
                    modifier = Modifier
                      .widthIn(min = 96.dp, max = 180.dp)
                      .padding(end = 12.dp)
                  )
                }
              }
            }
          }
        }
      }
    }
  }
}

// ============================================================================
// 2. CHARTS (Bar, Line, Pie/Donut via native Jetpack Compose Canvas)
// ============================================================================

internal val CHART_LANGUAGES = setOf("chart", "json-chart", "xychart-beta", "chartjs")

internal enum class ChartType { BAR, LINE, PIE }

internal data class ChartDataset(
  val label: String,
  val values: List<Double>,
  val colorHex: String? = null
)

internal data class ChartSpec(
  val type: ChartType,
  val title: String?,
  val labels: List<String>,
  val datasets: List<ChartDataset>
)

internal fun isChartLanguage(language: String?, code: String = ""): Boolean {
  val lang = language?.trim()?.lowercase().orEmpty()
  if (lang in CHART_LANGUAGES) return true
  if (lang == "mermaid" || lang == "mmd") {
    val first = code.lineSequence().map { it.trim() }
      .firstOrNull { it.isNotEmpty() && !it.startsWith("%%") }.orEmpty().lowercase()
    if (first.startsWith("xychart-beta")) return true
  }
  return false
}

/** Lightweight zero-dependency JSON parser so chart specs parse identically on JVM and Android. */
private class MiniJsonParser(private val src: String) {
  private var pos = 0

  fun parse(): Any? {
    skipWs()
    if (pos >= src.length) return null
    return parseValue()
  }

  private fun skipWs() {
    while (pos < src.length && src[pos].isWhitespace()) pos++
  }

  private fun parseValue(): Any? {
    skipWs()
    if (pos >= src.length) return null
    return when (src[pos]) {
      '{' -> parseObject()
      '[' -> parseArray()
      '"' -> parseString()
      't', 'f' -> parseBoolean()
      'n' -> parseNull()
      '-', in '0'..'9' -> parseNumber()
      else -> null
    }
  }

  private fun parseObject(): Map<String, Any?>? {
    if (src[pos] != '{') return null
    pos++
    val map = LinkedHashMap<String, Any?>()
    skipWs()
    if (pos < src.length && src[pos] == '}') {
      pos++
      return map
    }
    while (pos < src.length) {
      skipWs()
      if (pos >= src.length || src[pos] != '"') return null
      val key = parseString() ?: return null
      skipWs()
      if (pos >= src.length || src[pos] != ':') return null
      pos++
      val value = parseValue()
      map[key] = value
      skipWs()
      if (pos < src.length && src[pos] == ',') {
        pos++
      } else if (pos < src.length && src[pos] == '}') {
        pos++
        return map
      } else {
        return null
      }
    }
    return null
  }

  private fun parseArray(): List<Any?>? {
    if (src[pos] != '[') return null
    pos++
    val list = mutableListOf<Any?>()
    skipWs()
    if (pos < src.length && src[pos] == ']') {
      pos++
      return list
    }
    while (pos < src.length) {
      list.add(parseValue())
      skipWs()
      if (pos < src.length && src[pos] == ',') {
        pos++
      } else if (pos < src.length && src[pos] == ']') {
        pos++
        return list
      } else {
        return null
      }
    }
    return null
  }

  private fun parseString(): String? {
    if (src[pos] != '"') return null
    pos++
    val sb = StringBuilder()
    while (pos < src.length) {
      val c = src[pos++]
      if (c == '"') return sb.toString()
      if (c == '\\' && pos < src.length) {
        when (val esc = src[pos++]) {
          '"', '\\', '/' -> sb.append(esc)
          'n' -> sb.append('\n')
          't' -> sb.append('\t')
          'r' -> sb.append('\r')
          'b' -> sb.append('\b')
          'u' -> {
            if (pos + 4 <= src.length) {
              val hex = src.substring(pos, pos + 4)
              hex.toIntOrNull(16)?.let { sb.append(it.toChar()) }
              pos += 4
            }
          }
          else -> sb.append(esc)
        }
      } else {
        sb.append(c)
      }
    }
    return null
  }

  private fun parseNumber(): Double? {
    val start = pos
    if (pos < src.length && src[pos] == '-') pos++
    while (pos < src.length && (src[pos].isDigit() || src[pos] in ".eE+-")) pos++
    return src.substring(start, pos).toDoubleOrNull()
  }

  private fun parseBoolean(): Boolean? {
    if (src.startsWith("true", pos)) {
      pos += 4
      return true
    }
    if (src.startsWith("false", pos)) {
      pos += 5
      return false
    }
    return null
  }

  private fun parseNull(): Any? {
    if (src.startsWith("null", pos)) pos += 4
    return null
  }
}

internal fun parseChartSpec(code: String, language: String? = null): ChartSpec? {
  val trimmed = code.trim()
  if (trimmed.isEmpty()) return null
  val lowerLang = language?.trim()?.lowercase().orEmpty()
  if (lowerLang == "xychart-beta" || trimmed.lowercase().startsWith("xychart-beta")) {
    return parseXyChartBeta(trimmed)
  }
  val root = MiniJsonParser(trimmed).parse() as? Map<*, *> ?: return null

  val typeRaw = (root["type"] as? String)?.trim()?.lowercase().orEmpty()
  val chartType = when (typeRaw) {
    "line", "area" -> ChartType.LINE
    "pie", "doughnut", "donut" -> ChartType.PIE
    else -> ChartType.BAR
  }

  // Support both flat {title, labels, values, datasets} and Chart.js {type, data: {labels, datasets}, options: {plugins: {title: {text}}}}
  val dataObj = (root["data"] as? Map<*, *>) ?: root
  val title = (root["title"] as? String)?.takeIf { it.isNotBlank() }
    ?: (((root["options"] as? Map<*, *>)?.get("plugins") as? Map<*, *>)
      ?.get("title") as? Map<*, *>)?.get("text") as? String

  val labelsRaw = dataObj["labels"] as? List<*>
  val labels = labelsRaw?.map { it?.toString().orEmpty() }.orEmpty()

  val datasets = mutableListOf<ChartDataset>()
  val rawDatasets = dataObj["datasets"] as? List<*>
  if (rawDatasets != null) {
    rawDatasets.forEachIndexed { idx, entry ->
      val ds = entry as? Map<*, *> ?: return@forEachIndexed
      val dsLabel = (ds["label"] as? String)?.takeIf { it.isNotBlank() } ?: "Series ${idx + 1}"
      val rawVals = (ds["data"] as? List<*>) ?: (ds["values"] as? List<*>)
      val nums = rawVals?.mapNotNull { (it as? Number)?.toDouble() ?: it?.toString()?.toDoubleOrNull() }.orEmpty()
      val color = (ds["color"] as? String) ?: (ds["borderColor"] as? String) ?: (ds["backgroundColor"] as? String)
      if (nums.isNotEmpty()) {
        datasets.add(ChartDataset(label = dsLabel, values = nums, colorHex = color))
      }
    }
  } else {
    val rawVals = (dataObj["values"] as? List<*>) ?: (dataObj["data"] as? List<*>)
    val nums = rawVals?.mapNotNull { (it as? Number)?.toDouble() ?: it?.toString()?.toDoubleOrNull() }.orEmpty()
    if (nums.isNotEmpty()) {
      datasets.add(ChartDataset(label = title ?: "Value", values = nums))
    }
  }

  if (datasets.isEmpty()) return null
  val maxLen = datasets.maxOf { it.values.size }
  val resolvedLabels = if (labels.size >= maxLen) {
    labels.take(maxLen)
  } else {
    List(maxLen) { idx -> labels.getOrElse(idx) { "${idx + 1}" } }
  }
  return ChartSpec(type = chartType, title = title, labels = resolvedLabels, datasets = datasets)
}

private fun parseXyChartBeta(code: String): ChartSpec? {
  var title: String? = null
  var labels = emptyList<String>()
  val datasets = mutableListOf<ChartDataset>()
  var hasBar = false
  var hasLine = false

  val titleRegex = Regex("""^title\s+"?([^"\n]+)"?$""", RegexOption.IGNORE_CASE)
  val xAxisRegex = Regex("""^x-axis\s+\[([^\]]+)\]$""", RegexOption.IGNORE_CASE)
  val barRegex = Regex("""^bar\s+\[([^\]]+)\]$""", RegexOption.IGNORE_CASE)
  val lineRegex = Regex("""^line\s+\[([^\]]+)\]$""", RegexOption.IGNORE_CASE)

  for (rawLine in code.lineSequence()) {
    val line = rawLine.trim()
    if (line.isEmpty() || line.startsWith("%%") || line.lowercase().startsWith("xychart-beta")) continue
    titleRegex.matchEntire(line)?.let { title = it.groupValues[1].trim() }
    xAxisRegex.matchEntire(line)?.let { m ->
      labels = m.groupValues[1].split(",").map { it.trim().trim('"', '\'') }.filter { it.isNotEmpty() }
    }
    barRegex.matchEntire(line)?.let { m ->
      val vals = m.groupValues[1].split(",").mapNotNull { it.trim().toDoubleOrNull() }
      if (vals.isNotEmpty()) {
        hasBar = true
        datasets.add(ChartDataset("Bar", vals))
      }
    }
    lineRegex.matchEntire(line)?.let { m ->
      val vals = m.groupValues[1].split(",").mapNotNull { it.trim().toDoubleOrNull() }
      if (vals.isNotEmpty()) {
        hasLine = true
        datasets.add(ChartDataset("Line", vals))
      }
    }
  }
  if (datasets.isEmpty()) return null
  val maxLen = datasets.maxOf { it.values.size }
  val resolvedLabels = if (labels.size >= maxLen) labels.take(maxLen) else List(maxLen) { labels.getOrElse(it) { "${it + 1}" } }
  val type = if (hasLine && !hasBar) ChartType.LINE else ChartType.BAR
  return ChartSpec(type = type, title = title, labels = resolvedLabels, datasets = datasets)
}

private val CHART_PALETTE = listOf(
  Color(0xFF10B981), // Emerald
  Color(0xFF38BDF8), // Sky Cyan
  Color(0xFFA78BFA), // Violet
  Color(0xFFF59E0B), // Amber
  Color(0xFFF472B6), // Pink
  Color(0xFF34D399), // Mint
  Color(0xFF60A5FA), // Blue
  Color(0xFFFB7185)  // Rose
)

private fun parseHexColorOrDefault(hex: String?, fallback: Color): Color {
  val clean = hex?.trim()?.removePrefix("#") ?: return fallback
  val parsed = clean.toLongOrNull(16) ?: return fallback
  return when (clean.length) {
    6 -> Color((0xFF000000L or parsed).toInt())
    8 -> Color(parsed.toInt())
    else -> fallback
  }
}

private fun formatChartValue(v: Double): String {
  val rounded = v.roundToInt().toDouble()
  return if (kotlin.math.abs(v - rounded) < 0.005) {
    v.roundToInt().toString()
  } else {
    String.format(java.util.Locale.US, "%.1f", v)
  }
}

@Composable
internal fun RichChartCard(
  spec: ChartSpec,
  rawCode: String,
  modifier: Modifier = Modifier
) {
  val clipboard = LocalClipboardManager.current
  var showCode by remember(rawCode) { mutableStateOf(false) }
  var copied by remember(rawCode) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1500)
      copied = false
    }
  }

  val typeBadge = when (spec.type) {
    ChartType.BAR -> "BAR CHART"
    ChartType.LINE -> "LINE CHART"
    ChartType.PIE -> "PIE CHART"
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
              typeBadge,
              style = MaterialTheme.typography.labelSmall,
              fontWeight = FontWeight.SemiBold,
              color = OperatorPalette.Accent,
              modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
            )
          }
          if (!spec.title.isNullOrBlank()) {
            Text(
              spec.title,
              style = MaterialTheme.typography.labelMedium,
              fontWeight = FontWeight.Medium,
              color = OperatorPalette.TextPrimary,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis
            )
          }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          RichChipButton(
            label = if (showCode) "Chart" else "Data",
            active = showCode,
            onClick = { showCode = !showCode }
          )
          RichChipButton(
            label = if (copied) "Copied" else "Copy",
            active = copied,
            onClick = {
              clipboard.setText(AnnotatedString(rawCode.trimEnd('\n')))
              copied = true
            }
          )
        }
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

      if (showCode) {
        val highlighted = remember(rawCode) { highlightCode(rawCode.trimEnd('\n'), "json") }
        Text(
          text = highlighted,
          style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
          modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(12.dp)
        )
      } else {
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .background(Color(0xFF080A0C))
            .padding(12.dp),
          verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
          when (spec.type) {
            ChartType.BAR -> BarChartCanvas(spec)
            ChartType.LINE -> LineChartCanvas(spec)
            ChartType.PIE -> PieChartContent(spec)
          }

          // Multi-series legend for bar/line charts
          if (spec.type != ChartType.PIE && spec.datasets.size > 1) {
            Row(
              modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
              horizontalArrangement = Arrangement.spacedBy(12.dp)
            ) {
              spec.datasets.forEachIndexed { idx, ds ->
                val color = parseHexColorOrDefault(ds.colorHex, CHART_PALETTE[idx % CHART_PALETTE.size])
                Row(
                  verticalAlignment = Alignment.CenterVertically,
                  horizontalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                  Box(
                    modifier = Modifier
                      .size(8.dp)
                      .clip(RoundedCornerShape(2.dp))
                      .background(color)
                  )
                  Text(
                    ds.label,
                    style = MaterialTheme.typography.labelSmall,
                    color = OperatorPalette.TextSecondary
                  )
                }
              }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun BarChartCanvas(spec: ChartSpec) {
  val allValues = spec.datasets.flatMap { it.values }
  val maxVal = (allValues.maxOrNull() ?: 1.0).coerceAtLeast(1e-6)
  val seriesCount = spec.datasets.size.coerceAtLeast(1)

  Canvas(
    modifier = Modifier
      .fillMaxWidth()
      .height(190.dp)
  ) {
    val leftPad = 36.dp.toPx()
    val rightPad = 12.dp.toPx()
    val topPad = 20.dp.toPx()
    val bottomPad = 28.dp.toPx()
    val plotW = (size.width - leftPad - rightPad).coerceAtLeast(1f)
    val plotH = (size.height - topPad - bottomPad).coerceAtLeast(1f)

    // Gridlines & Y labels
    val gridSteps = 4
    val labelPaint = android.graphics.Paint().apply {
      isAntiAlias = true
      color = android.graphics.Color.argb(190, 156, 163, 175)
      textSize = 10.sp.toPx()
      textAlign = android.graphics.Paint.Align.RIGHT
    }
    for (s in 0..gridSteps) {
      val frac = s.toFloat() / gridSteps
      val y = topPad + plotH * (1f - frac)
      drawLine(
        color = OperatorPalette.Hairline,
        start = Offset(leftPad, y),
        end = Offset(leftPad + plotW, y),
        strokeWidth = 1f
      )
      drawContext.canvas.nativeCanvas.drawText(
        formatChartValue(maxVal * frac),
        leftPad - 6.dp.toPx(),
        y + 3.dp.toPx(),
        labelPaint
      )
    }

    val count = spec.labels.size.coerceAtLeast(1)
    val groupW = plotW / count
    val groupInnerW = groupW * 0.72f
    val barGap = if (seriesCount > 1) 3.dp.toPx() else 0f
    val barW = ((groupInnerW - barGap * (seriesCount - 1)) / seriesCount).coerceAtLeast(4.dp.toPx())

    val valPaint = android.graphics.Paint().apply {
      isAntiAlias = true
      color = android.graphics.Color.argb(235, 243, 244, 246)
      textSize = 9.5.sp.toPx()
      textAlign = android.graphics.Paint.Align.CENTER
    }
    val xLabelPaint = android.graphics.Paint().apply {
      isAntiAlias = true
      color = android.graphics.Color.argb(210, 156, 163, 175)
      textSize = 10.sp.toPx()
      textAlign = android.graphics.Paint.Align.CENTER
    }

    for (i in 0 until count) {
      val groupStart = leftPad + i * groupW + (groupW - groupInnerW) / 2f
      spec.datasets.forEachIndexed { sIdx, ds ->
        val v = ds.values.getOrElse(i) { 0.0 }.coerceAtLeast(0.0)
        val frac = (v / maxVal).toFloat().coerceIn(0f, 1f)
        val barH = plotH * frac
        val bx = groupStart + sIdx * (barW + barGap)
        val by = topPad + plotH - barH
        val barColor = if (seriesCount == 1) {
          parseHexColorOrDefault(ds.colorHex, CHART_PALETTE[i % CHART_PALETTE.size])
        } else {
          parseHexColorOrDefault(ds.colorHex, CHART_PALETTE[sIdx % CHART_PALETTE.size])
        }
        drawRoundRect(
          color = barColor,
          topLeft = Offset(bx, by),
          size = Size(barW, barH.coerceAtLeast(2f)),
          cornerRadius = CornerRadius(4.dp.toPx(), 4.dp.toPx())
        )
        if (seriesCount == 1 || count <= 5) {
          drawContext.canvas.nativeCanvas.drawText(
            formatChartValue(v),
            bx + barW / 2f,
            (by - 4.dp.toPx()).coerceAtLeast(10.dp.toPx()),
            valPaint
          )
        }
      }
      val label = spec.labels[i].take(10)
      drawContext.canvas.nativeCanvas.drawText(
        label,
        leftPad + i * groupW + groupW / 2f,
        size.height - 6.dp.toPx(),
        xLabelPaint
      )
    }
  }
}

@Composable
private fun LineChartCanvas(spec: ChartSpec) {
  val allValues = spec.datasets.flatMap { it.values }
  val minVal = min(0.0, allValues.minOrNull() ?: 0.0)
  val maxVal = (allValues.maxOrNull() ?: 1.0).coerceAtLeast(minVal + 1e-6)
  val range = (maxVal - minVal).coerceAtLeast(1e-6)

  Canvas(
    modifier = Modifier
      .fillMaxWidth()
      .height(190.dp)
  ) {
    val leftPad = 36.dp.toPx()
    val rightPad = 14.dp.toPx()
    val topPad = 18.dp.toPx()
    val bottomPad = 28.dp.toPx()
    val plotW = (size.width - leftPad - rightPad).coerceAtLeast(1f)
    val plotH = (size.height - topPad - bottomPad).coerceAtLeast(1f)

    val gridSteps = 4
    val yLabelPaint = android.graphics.Paint().apply {
      isAntiAlias = true
      color = android.graphics.Color.argb(190, 156, 163, 175)
      textSize = 10.sp.toPx()
      textAlign = android.graphics.Paint.Align.RIGHT
    }
    for (s in 0..gridSteps) {
      val frac = s.toFloat() / gridSteps
      val y = topPad + plotH * (1f - frac)
      drawLine(
        color = OperatorPalette.Hairline,
        start = Offset(leftPad, y),
        end = Offset(leftPad + plotW, y),
        strokeWidth = 1f
      )
      drawContext.canvas.nativeCanvas.drawText(
        formatChartValue(minVal + range * frac),
        leftPad - 6.dp.toPx(),
        y + 3.dp.toPx(),
        yLabelPaint
      )
    }

    val count = spec.labels.size.coerceAtLeast(1)
    val stepX = if (count > 1) plotW / (count - 1) else 0f

    spec.datasets.forEachIndexed { sIdx, ds ->
      val lineColor = parseHexColorOrDefault(ds.colorHex, CHART_PALETTE[sIdx % CHART_PALETTE.size])
      val points = ds.values.mapIndexed { idx, v ->
        val x = if (count > 1) leftPad + idx * stepX else leftPad + plotW / 2f
        val y = topPad + plotH * (1f - ((v - minVal) / range).toFloat().coerceIn(0f, 1f))
        Offset(x, y)
      }
      if (points.size >= 2) {
        val fillPath = Path().apply {
          moveTo(points.first().x, topPad + plotH)
          points.forEach { lineTo(it.x, it.y) }
          lineTo(points.last().x, topPad + plotH)
          close()
        }
        drawPath(fillPath, color = lineColor.copy(alpha = 0.14f))

        val strokePath = Path().apply {
          moveTo(points.first().x, points.first().y)
          points.drop(1).forEach { lineTo(it.x, it.y) }
        }
        drawPath(
          path = strokePath,
          color = lineColor,
          style = Stroke(width = 2.4.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)
        )
      }
      points.forEach { pt ->
        drawCircle(color = Color(0xFF080A0C), radius = 4.2.dp.toPx(), center = pt)
        drawCircle(color = lineColor, radius = 3.dp.toPx(), center = pt)
      }
    }

    val xLabelPaint = android.graphics.Paint().apply {
      isAntiAlias = true
      color = android.graphics.Color.argb(210, 156, 163, 175)
      textSize = 10.sp.toPx()
      textAlign = android.graphics.Paint.Align.CENTER
    }
    val stride = max(1, (count + 5) / 6)
    for (i in 0 until count step stride) {
      val x = if (count > 1) leftPad + i * stepX else leftPad + plotW / 2f
      drawContext.canvas.nativeCanvas.drawText(
        spec.labels[i].take(9),
        x,
        size.height - 6.dp.toPx(),
        xLabelPaint
      )
    }
  }
}

@Composable
private fun PieChartContent(spec: ChartSpec) {
  val values = spec.datasets.firstOrNull()?.values.orEmpty().map { it.coerceAtLeast(0.0) }
  val total = values.sum().coerceAtLeast(1e-6)

  Row(
    modifier = Modifier.fillMaxWidth(),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(14.dp)
  ) {
    Canvas(modifier = Modifier.size(136.dp)) {
      val diameter = min(size.width, size.height) - 8.dp.toPx()
      val topLeft = Offset((size.width - diameter) / 2f, (size.height - diameter) / 2f)
      var startAngle = -90f
      values.forEachIndexed { idx, v ->
        val sweep = ((v / total) * 360.0).toFloat()
        if (sweep > 0f) {
          drawArc(
            color = CHART_PALETTE[idx % CHART_PALETTE.size],
            startAngle = startAngle,
            sweepAngle = sweep,
            useCenter = true,
            topLeft = topLeft,
            size = Size(diameter, diameter)
          )
          startAngle += sweep
        }
      }
      // Donut cutout for sleek OLED look
      drawCircle(
        color = Color(0xFF080A0C),
        radius = diameter * 0.28f,
        center = Offset(size.width / 2f, size.height / 2f)
      )
    }

    Column(
      modifier = Modifier.weight(1f),
      verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
      values.forEachIndexed { idx, v ->
        val pct = ((v / total) * 100.0).roundToInt()
        val label = spec.labels.getOrElse(idx) { "Slice ${idx + 1}" }
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
          modifier = Modifier.fillMaxWidth()
        ) {
          Box(
            modifier = Modifier
              .size(9.dp)
              .clip(RoundedCornerShape(2.dp))
              .background(CHART_PALETTE[idx % CHART_PALETTE.size])
          )
          Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            color = OperatorPalette.TextPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
          )
          Text(
            "$pct%",
            style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
            color = OperatorPalette.TextSecondary
          )
        }
      }
    }
  }
}

// ============================================================================
// 3. MERMAID NATIVE RENDERER (Flowchart, Sequence, State, Pie + Source Toggle)
// ============================================================================

internal enum class MermaidNodeShape { RECT, ROUNDED, DIAMOND, CIRCLE }

internal data class MermaidFlowNode(
  val id: String,
  val label: String,
  val shape: MermaidNodeShape = MermaidNodeShape.ROUNDED
)

internal data class MermaidFlowEdge(
  val from: String,
  val to: String,
  val label: String? = null,
  val dashed: Boolean = false
)

internal data class MermaidFlowchart(
  val horizontal: Boolean,
  val nodes: List<MermaidFlowNode>,
  val edges: List<MermaidFlowEdge>
)

internal data class MermaidSeqMessage(
  val from: String,
  val to: String,
  val label: String,
  val dashed: Boolean
)

internal data class MermaidSequence(
  val participants: List<Pair<String, String>>, // id -> display label
  val messages: List<MermaidSeqMessage>
)

internal data class MermaidStateDiagram(
  val states: List<Pair<String, String>>, // id -> display label
  val transitions: List<MermaidFlowEdge>
)

internal sealed class ParsedMermaid {
  data class Flowchart(val data: MermaidFlowchart) : ParsedMermaid()
  data class Sequence(val data: MermaidSequence) : ParsedMermaid()
  data class State(val data: MermaidStateDiagram) : ParsedMermaid()
  data class Pie(val spec: ChartSpec) : ParsedMermaid()
}

internal fun parseMermaidDiagram(code: String): ParsedMermaid? {
  val lines = code.lineSequence()
    .map { it.trim() }
    .filter { it.isNotEmpty() && !it.startsWith("%%") }
    .toList()
  if (lines.isEmpty()) return null
  val header = lines.first().lowercase()
  return when {
    header.startsWith("flowchart") || header.startsWith("graph ") -> parseMermaidFlowchart(lines)
    header.startsWith("sequencediagram") -> parseMermaidSequence(lines)
    header.startsWith("statediagram") -> parseMermaidState(lines)
    header.startsWith("pie") -> parseMermaidPie(lines)
    else -> null
  }
}

private val FLOW_EDGE_REGEX = Regex(
  """^(.+?)\s*(-->|-.->|==>|---|--)\s*(?:\|([^|]+)\|\s*)?(.+?)$"""
)
private val FLOW_LABELED_ARROW_REGEX = Regex(
  """^(.+?)\s*--\s+([^-][^>]*?)\s*-->\s*(.+?)$"""
)

private fun parseFlowNodeToken(raw: String): MermaidFlowNode {
  val t = raw.trim().trimEnd(';')
  // Match id((label)), id([label]), id{label}, id(label), id[label]
  Regex("""^([A-Za-z0-9_.-]+)\s*\(\("?([^"]+)"?\)\)$""").matchEntire(t)?.let {
    return MermaidFlowNode(it.groupValues[1], it.groupValues[2].trim(), MermaidNodeShape.CIRCLE)
  }
  Regex("""^([A-Za-z0-9_.-]+)\s*\(\["?([^"]+)"?\]\)$""").matchEntire(t)?.let {
    return MermaidFlowNode(it.groupValues[1], it.groupValues[2].trim(), MermaidNodeShape.ROUNDED)
  }
  Regex("""^([A-Za-z0-9_.-]+)\s*\{"?([^"}]+)"?\}$""").matchEntire(t)?.let {
    return MermaidFlowNode(it.groupValues[1], it.groupValues[2].trim(), MermaidNodeShape.DIAMOND)
  }
  Regex("""^([A-Za-z0-9_.-]+)\s*\("?([^")]+)"?\)$""").matchEntire(t)?.let {
    return MermaidFlowNode(it.groupValues[1], it.groupValues[2].trim(), MermaidNodeShape.ROUNDED)
  }
  Regex("""^([A-Za-z0-9_.-]+)\s*\["?([^"\]]+)"?\]$""").matchEntire(t)?.let {
    return MermaidFlowNode(it.groupValues[1], it.groupValues[2].trim(), MermaidNodeShape.RECT)
  }
  val cleanId = t.replace(Regex("""[^A-Za-z0-9_.-]"""), "").ifEmpty { t }
  return MermaidFlowNode(cleanId, t.trim('"'), MermaidNodeShape.ROUNDED)
}

private fun parseMermaidFlowchart(lines: List<String>): ParsedMermaid.Flowchart? {
  val headerTokens = lines.first().split(Regex("""\s+"""))
  val dir = headerTokens.getOrNull(1)?.uppercase().orEmpty()
  val horizontal = dir == "LR" || dir == "RL"
  val nodeMap = LinkedHashMap<String, MermaidFlowNode>()
  val edges = mutableListOf<MermaidFlowEdge>()

  fun registerNode(node: MermaidFlowNode) {
    val existing = nodeMap[node.id]
    if (existing == null || (existing.label == existing.id && node.label != node.id)) {
      nodeMap[node.id] = node
    }
  }

  for (line in lines.drop(1)) {
    val lower = line.lowercase()
    if (lower.startsWith("subgraph") || lower == "end" || lower.startsWith("style ") || lower.startsWith("classdef ")) {
      continue
    }
    val labeled = FLOW_LABELED_ARROW_REGEX.matchEntire(line)
    if (labeled != null) {
      val left = parseFlowNodeToken(labeled.groupValues[1])
      val edgeLabel = labeled.groupValues[2].trim()
      val right = parseFlowNodeToken(labeled.groupValues[3])
      registerNode(left)
      registerNode(right)
      edges.add(MermaidFlowEdge(left.id, right.id, label = edgeLabel))
      continue
    }
    val m = FLOW_EDGE_REGEX.matchEntire(line)
    if (m != null) {
      val left = parseFlowNodeToken(m.groupValues[1])
      val arrow = m.groupValues[2]
      val edgeLabel = m.groupValues[3].trim().takeIf { it.isNotEmpty() }
      val right = parseFlowNodeToken(m.groupValues[4])
      registerNode(left)
      registerNode(right)
      edges.add(MermaidFlowEdge(left.id, right.id, label = edgeLabel, dashed = arrow.contains(".")))
    }
  }
  if (nodeMap.isEmpty()) return null
  return ParsedMermaid.Flowchart(MermaidFlowchart(horizontal, nodeMap.values.toList(), edges))
}

private fun parseMermaidSequence(lines: List<String>): ParsedMermaid.Sequence? {
  val participants = LinkedHashMap<String, String>()
  val messages = mutableListOf<MermaidSeqMessage>()
  val participantRegex = Regex("""^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$""", RegexOption.IGNORE_CASE)
  val msgRegex = Regex("""^([A-Za-z0-9_.-]+?)\s*(-->>|->>|-->|->|--x|-x)\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$""")

  for (line in lines.drop(1)) {
    participantRegex.matchEntire(line)?.let { m ->
      val id = m.groupValues[1].trim()
      val label = m.groupValues[2].trim().ifEmpty { id }
      participants[id] = label
      return@let
    }
    msgRegex.matchEntire(line)?.let { m ->
      val from = m.groupValues[1].trim()
      val arrow = m.groupValues[2]
      val to = m.groupValues[3].trim()
      val text = m.groupValues[4].trim()
      participants.putIfAbsent(from, from)
      participants.putIfAbsent(to, to)
      messages.add(MermaidSeqMessage(from, to, text, dashed = arrow.startsWith("--")))
    }
  }
  if (participants.isEmpty() || messages.isEmpty()) return null
  return ParsedMermaid.Sequence(MermaidSequence(participants.entries.map { it.key to it.value }, messages))
}

private fun parseMermaidState(lines: List<String>): ParsedMermaid.State? {
  val states = LinkedHashMap<String, String>()
  val transitions = mutableListOf<MermaidFlowEdge>()
  val stateAliasRegex = Regex("""^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$""", RegexOption.IGNORE_CASE)
  val transRegex = Regex("""^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$""")

  for (line in lines.drop(1)) {
    stateAliasRegex.matchEntire(line)?.let { m ->
      states[m.groupValues[2].trim()] = m.groupValues[1].trim()
      return@let
    }
    transRegex.matchEntire(line)?.let { m ->
      val from = m.groupValues[1].trim()
      val to = m.groupValues[2].trim()
      val label = m.groupValues[3].trim().takeIf { it.isNotEmpty() }
      states.putIfAbsent(from, if (from == "[*]") "●" else from)
      states.putIfAbsent(to, if (to == "[*]") "◉" else to)
      transitions.add(MermaidFlowEdge(from, to, label = label))
    }
  }
  if (states.isEmpty() || transitions.isEmpty()) return null
  return ParsedMermaid.State(MermaidStateDiagram(states.entries.map { it.key to it.value }, transitions))
}

private fun parseMermaidPie(lines: List<String>): ParsedMermaid.Pie? {
  var title: String? = null
  val labels = mutableListOf<String>()
  val values = mutableListOf<Double>()
  val titleRegex = Regex("""^title\s+(.+)$""", RegexOption.IGNORE_CASE)
  val sliceRegex = Regex("""^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)$""")

  for (line in lines.drop(1)) {
    titleRegex.matchEntire(line)?.let { title = it.groupValues[1].trim() }
    sliceRegex.matchEntire(line)?.let { m ->
      val v = m.groupValues[2].toDoubleOrNull()
      if (v != null && v >= 0.0) {
        labels.add(m.groupValues[1].trim())
        values.add(v)
      }
    }
  }
  if (values.isEmpty()) return null
  return ParsedMermaid.Pie(
    ChartSpec(
      type = ChartType.PIE,
      title = title,
      labels = labels,
      datasets = listOf(ChartDataset(label = title ?: "Pie", values = values))
    )
  )
}

/**
 * Renders Mermaid diagrams natively on Compose Canvas when supported (flowchart, sequenceDiagram,
 * stateDiagram, pie), with Source/Diagram toggle, Copy, and Fullscreen support. Falls back cleanly
 * to [DiagramFallbackCard] for other diagram languages or unsupported Mermaid diagram types.
 */
@Composable
fun MermaidOrDiagramCard(
  language: String,
  code: String,
  diagramType: String,
  modifier: Modifier = Modifier,
  onOpenFullscreen: ((FullscreenMediaContent) -> Unit)? = null
) {
  val langLower = language.trim().lowercase()
  val parsed = remember(langLower, code) {
    if (langLower == "mermaid" || langLower == "mmd") parseMermaidDiagram(code) else null
  }
  if (parsed == null) {
    DiagramFallbackCard(
      language = language,
      code = code,
      diagramType = diagramType,
      modifier = modifier,
      onOpenFullscreen = onOpenFullscreen
    )
    return
  }

  val clipboard = LocalClipboardManager.current
  val body = code.trimEnd('\n')
  var showSource by remember(body) { mutableStateOf(false) }
  var copied by remember(body) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1500)
      copied = false
    }
  }

  val badgeLabel = "MERMAID · ${diagramType.uppercase()}"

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
          .padding(horizontal = 10.dp, vertical = 6.dp)
      ) {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
          modifier = Modifier.weight(1f)
        ) {
          Text("◇", style = MaterialTheme.typography.labelMedium, color = OperatorPalette.Accent)
          Text(
            badgeLabel,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.Accent,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
          )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          RichChipButton(
            label = if (showSource) "Diagram" else "Source",
            active = showSource,
            onClick = { showSource = !showSource }
          )
          RichChipButton(
            label = if (copied) "Copied" else "Copy",
            active = copied,
            onClick = {
              clipboard.setText(AnnotatedString(body))
              copied = true
            }
          )
          if (onOpenFullscreen != null) {
            RichChipButton(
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

      if (showSource) {
        SelectionContainer {
          Text(
            text = body,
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
          modifier = Modifier
            .fillMaxWidth()
            .background(Color(0xFF080A0C))
            .clickable(enabled = onOpenFullscreen != null) {
              onOpenFullscreen?.invoke(
                FullscreenMediaContent.Diagram(
                  title = badgeLabel,
                  language = language,
                  code = body,
                  diagramType = diagramType
                )
              )
            }
            .padding(12.dp)
        ) {
          when (parsed) {
            is ParsedMermaid.Flowchart -> MermaidFlowchartCanvas(parsed.data)
            is ParsedMermaid.Sequence -> MermaidSequenceCanvas(parsed.data)
            is ParsedMermaid.State -> MermaidStateCanvas(parsed.data)
            is ParsedMermaid.Pie -> PieChartContent(parsed.spec)
          }
        }
      }
    }
  }
}

private fun DrawScope.drawArrowHead(tip: Offset, from: Offset, color: Color, sizePx: Float) {
  val angle = atan2((tip.y - from.y).toDouble(), (tip.x - from.x).toDouble())
  val spread = PI / 7.0
  val p1 = Offset(
    (tip.x - sizePx * cos(angle - spread)).toFloat(),
    (tip.y - sizePx * sin(angle - spread)).toFloat()
  )
  val p2 = Offset(
    (tip.x - sizePx * cos(angle + spread)).toFloat(),
    (tip.y - sizePx * sin(angle + spread)).toFloat()
  )
  val path = Path().apply {
    moveTo(tip.x, tip.y)
    lineTo(p1.x, p1.y)
    lineTo(p2.x, p2.y)
    close()
  }
  drawPath(path, color = color)
}

@Composable
private fun MermaidFlowchartCanvas(chart: MermaidFlowchart) {
  // Compute BFS topological layers
  val inDegree = chart.nodes.associate { it.id to 0 }.toMutableMap()
  val adj = LinkedHashMap<String, MutableList<String>>()
  for (e in chart.edges) {
    adj.getOrPut(e.from) { mutableListOf() }.add(e.to)
    inDegree[e.to] = (inDegree[e.to] ?: 0) + 1
  }
  val layerOf = LinkedHashMap<String, Int>()
  val queue = ArrayDeque<String>()
  chart.nodes.forEach { n ->
    if ((inDegree[n.id] ?: 0) == 0) {
      layerOf[n.id] = 0
      queue.add(n.id)
    }
  }
  if (queue.isEmpty() && chart.nodes.isNotEmpty()) {
    layerOf[chart.nodes.first().id] = 0
    queue.add(chart.nodes.first().id)
  }
  while (queue.isNotEmpty()) {
    val u = queue.removeFirst()
    val uLayer = layerOf[u] ?: 0
    for (v in adj[u].orEmpty()) {
      if (!layerOf.containsKey(v)) {
        layerOf[v] = uLayer + 1
        queue.add(v)
      }
    }
  }
  chart.nodes.forEach { n -> layerOf.putIfAbsent(n.id, 0) }
  val maxLayer = layerOf.values.maxOrNull() ?: 0
  val layers = (0..maxLayer).map { l -> chart.nodes.filter { layerOf[it.id] == l } }
  val maxPerLayer = layers.maxOfOrNull { it.size }?.coerceAtLeast(1) ?: 1

  BoxWithConstraints(Modifier.fillMaxWidth()) {
    val availableWidth = maxWidth.coerceAtLeast(240.dp)
    val layerCount = layers.size.coerceAtLeast(1)
    val horizontalGapDp = 22.dp
    val sidePadDp = 8.dp
    val fittedNodeWDp = if (chart.horizontal && layerCount in 1..3) {
      val maxForFit = (availableWidth - sidePadDp * 2 - horizontalGapDp * (layerCount - 1)) / layerCount
      maxForFit.coerceIn(82.dp, 112.dp)
    } else {
      104.dp
    }
    val canvasWidth = if (chart.horizontal) {
      if (layerCount <= 3) availableWidth
      else maxOf(availableWidth, (layerCount * 130).dp)
    } else {
      maxOf(availableWidth, (maxPerLayer * 124).dp)
    }
    val canvasHeight = if (chart.horizontal) {
      max(120, maxPerLayer * 68).dp
    } else {
      max(150, layerCount * 76).dp
    }

    Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
      Canvas(modifier = Modifier.size(width = canvasWidth, height = canvasHeight)) {
        val nodeW = fittedNodeWDp.toPx()
        val nodeH = 38.dp.toPx()
        val padX = sidePadDp.toPx() + nodeW / 2f
        val padY = 14.dp.toPx() + nodeH / 2f
        val centers = HashMap<String, Offset>()

        layers.forEachIndexed { lIdx, layerNodes ->
          layerNodes.forEachIndexed { nIdx, node ->
            val cx = if (chart.horizontal) {
              if (layers.size <= 1) size.width / 2f
              else padX + (size.width - 2f * padX) * lIdx / (layers.size - 1)
            } else {
              if (layerNodes.size <= 1) size.width / 2f
              else padX + (size.width - 2f * padX) * nIdx / (layerNodes.size - 1)
            }
            val cy = if (chart.horizontal) {
              if (layerNodes.size <= 1) size.height / 2f
              else padY + (size.height - 2f * padY) * nIdx / (layerNodes.size - 1)
            } else {
              if (layers.size <= 1) size.height / 2f
              else padY + (size.height - 2f * padY) * lIdx / (layers.size - 1)
            }
            centers[node.id] = Offset(cx, cy)
          }
        }

      val edgeLabelPaint = android.graphics.Paint().apply {
        isAntiAlias = true
        color = android.graphics.Color.argb(230, 167, 243, 208)
        textSize = 9.5.sp.toPx()
        textAlign = android.graphics.Paint.Align.CENTER
      }

      // Draw edges
      for (edge in chart.edges) {
        val startC = centers[edge.from] ?: continue
        val endC = centers[edge.to] ?: continue
        val dx = endC.x - startC.x
        val dy = endC.y - startC.y
        val dist = kotlin.math.hypot(dx.toDouble(), dy.toDouble()).toFloat().coerceAtLeast(1f)
        val ux = dx / dist
        val uy = dy / dist
        val startOffset = Offset(startC.x + ux * (nodeW * 0.48f), startC.y + uy * (nodeH * 0.52f))
        val endOffset = Offset(endC.x - ux * (nodeW * 0.52f), endC.y - uy * (nodeH * 0.56f))

        drawLine(
          color = OperatorPalette.AccentBorder,
          start = startOffset,
          end = endOffset,
          strokeWidth = 2.dp.toPx(),
          pathEffect = if (edge.dashed) PathEffect.dashPathEffect(floatArrayOf(8f, 6f)) else null
        )
        drawArrowHead(endOffset, startOffset, OperatorPalette.Accent, 8.dp.toPx())

        if (!edge.label.isNullOrBlank()) {
          val mid = Offset((startOffset.x + endOffset.x) / 2f, (startOffset.y + endOffset.y) / 2f - 5.dp.toPx())
          drawContext.canvas.nativeCanvas.drawText(edge.label.take(16), mid.x, mid.y, edgeLabelPaint)
        }
      }

      val textPaint = android.graphics.Paint().apply {
        isAntiAlias = true
        color = android.graphics.Color.argb(245, 243, 244, 246)
        textSize = 11.sp.toPx()
        textAlign = android.graphics.Paint.Align.CENTER
      }

      // Draw nodes
      for (node in chart.nodes) {
        val c = centers[node.id] ?: continue
        val left = c.x - nodeW / 2f
        val top = c.y - nodeH / 2f
        when (node.shape) {
          MermaidNodeShape.DIAMOND -> {
            val diamond = Path().apply {
              moveTo(c.x, top - 6.dp.toPx())
              lineTo(left + nodeW + 4.dp.toPx(), c.y)
              lineTo(c.x, top + nodeH + 6.dp.toPx())
              lineTo(left - 4.dp.toPx(), c.y)
              close()
            }
            drawPath(diamond, color = Color(0xFF1A140A))
            drawPath(diamond, color = OperatorPalette.Warn, style = Stroke(width = 1.5.dp.toPx()))
          }
          MermaidNodeShape.CIRCLE -> {
            val r = (nodeH * 0.62f)
            drawCircle(color = OperatorPalette.AccentSoft, radius = r, center = c)
            drawCircle(color = OperatorPalette.Accent, radius = r, center = c, style = Stroke(width = 1.5.dp.toPx()))
          }
          MermaidNodeShape.RECT, MermaidNodeShape.ROUNDED -> {
            val radius = if (node.shape == MermaidNodeShape.ROUNDED) 10.dp.toPx() else 3.dp.toPx()
            drawRoundRect(
              color = OperatorPalette.SurfaceHigh,
              topLeft = Offset(left, top),
              size = Size(nodeW, nodeH),
              cornerRadius = CornerRadius(radius, radius)
            )
            drawRoundRect(
              color = OperatorPalette.Accent,
              topLeft = Offset(left, top),
              size = Size(nodeW, nodeH),
              cornerRadius = CornerRadius(radius, radius),
              style = Stroke(width = 1.4.dp.toPx())
            )
          }
        }
        drawContext.canvas.nativeCanvas.drawText(
          node.label.take(15),
          c.x,
          c.y + 4.dp.toPx(),
          textPaint
        )
      }
    }
  }
  }
}

@Composable
private fun MermaidSequenceCanvas(seq: MermaidSequence) {
  val pCount = seq.participants.size.coerceAtLeast(2)
  val canvasWidth = max(320, pCount * 115).dp
  val canvasHeight = max(160, 72 + seq.messages.size * 44).dp

  Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
    Canvas(modifier = Modifier.size(width = canvasWidth, height = canvasHeight)) {
      val boxW = 88.dp.toPx()
      val boxH = 30.dp.toPx()
      val topY = 12.dp.toPx()
      val colW = size.width / pCount
      val xById = HashMap<String, Float>()

      val headerPaint = android.graphics.Paint().apply {
        isAntiAlias = true
        color = android.graphics.Color.argb(245, 243, 244, 246)
        textSize = 10.5.sp.toPx()
        textAlign = android.graphics.Paint.Align.CENTER
      }
      val msgPaint = android.graphics.Paint().apply {
        isAntiAlias = true
        color = android.graphics.Color.argb(230, 167, 243, 208)
        textSize = 10.sp.toPx()
        textAlign = android.graphics.Paint.Align.CENTER
      }

      seq.participants.forEachIndexed { idx, (id, label) ->
        val cx = colW * idx + colW / 2f
        xById[id] = cx
        // Vertical dashed lifeline
        drawLine(
          color = OperatorPalette.Hairline,
          start = Offset(cx, topY + boxH),
          end = Offset(cx, size.height - 10.dp.toPx()),
          strokeWidth = 1.4.dp.toPx(),
          pathEffect = PathEffect.dashPathEffect(floatArrayOf(8f, 6f))
        )
        // Participant box
        drawRoundRect(
          color = OperatorPalette.SurfaceHigh,
          topLeft = Offset(cx - boxW / 2f, topY),
          size = Size(boxW, boxH),
          cornerRadius = CornerRadius(6.dp.toPx(), 6.dp.toPx())
        )
        drawRoundRect(
          color = OperatorPalette.Accent,
          topLeft = Offset(cx - boxW / 2f, topY),
          size = Size(boxW, boxH),
          cornerRadius = CornerRadius(6.dp.toPx(), 6.dp.toPx()),
          style = Stroke(width = 1.3.dp.toPx())
        )
        drawContext.canvas.nativeCanvas.drawText(
          label.take(12),
          cx,
          topY + boxH / 2f + 4.dp.toPx(),
          headerPaint
        )
      }

      seq.messages.forEachIndexed { idx, msg ->
        val x1 = xById[msg.from] ?: return@forEachIndexed
        val x2 = xById[msg.to] ?: return@forEachIndexed
        val y = topY + boxH + 28.dp.toPx() + idx * 40.dp.toPx()
        val lineColor = if (msg.dashed) Color(0xFF38BDF8) else OperatorPalette.Accent
        if (x1 == x2) {
          // Self-message loop
          val loopW = 28.dp.toPx()
          val loopH = 16.dp.toPx()
          val p = Path().apply {
            moveTo(x1, y)
            lineTo(x1 + loopW, y)
            lineTo(x1 + loopW, y + loopH)
            lineTo(x1, y + loopH)
          }
          drawPath(p, color = lineColor, style = Stroke(width = 1.8.dp.toPx()))
          drawArrowHead(Offset(x1, y + loopH), Offset(x1 + loopW, y + loopH), lineColor, 7.dp.toPx())
          drawContext.canvas.nativeCanvas.drawText(msg.label.take(20), x1 + loopW + 4.dp.toPx(), y - 4.dp.toPx(), msgPaint)
        } else {
          drawLine(
            color = lineColor,
            start = Offset(x1, y),
            end = Offset(x2, y),
            strokeWidth = 1.8.dp.toPx(),
            pathEffect = if (msg.dashed) PathEffect.dashPathEffect(floatArrayOf(7f, 5f)) else null
          )
          drawArrowHead(Offset(x2, y), Offset(x1, y), lineColor, 7.dp.toPx())
          drawContext.canvas.nativeCanvas.drawText(
            msg.label.take(24),
            (x1 + x2) / 2f,
            y - 6.dp.toPx(),
            msgPaint
          )
        }
      }
    }
  }
}

@Composable
private fun MermaidStateCanvas(stateDiagram: MermaidStateDiagram) {
  val nodes = stateDiagram.states.map { (id, label) ->
    MermaidFlowNode(
      id = id,
      label = label,
      shape = if (id == "[*]") MermaidNodeShape.CIRCLE else MermaidNodeShape.ROUNDED
    )
  }
  MermaidFlowchartCanvas(
    MermaidFlowchart(
      horizontal = false,
      nodes = nodes,
      edges = stateDiagram.transitions
    )
  )
}

// ============================================================================
// 4. CALLOUTS (> [!NOTE], > [!TIP], > [!IMPORTANT], > [!WARNING], > [!CAUTION])
// ============================================================================

internal enum class CalloutType(
  val label: String,
  val glyph: String,
  val accent: Color,
  val surfaceTint: Color,
  val border: Color
) {
  NOTE(
    label = "Note",
    glyph = "ℹ",
    accent = Color(0xFF38BDF8),
    surfaceTint = Color(0xFF0A1722),
    border = Color(0xFF16415C)
  ),
  TIP(
    label = "Tip",
    glyph = "✦",
    accent = OperatorPalette.Accent,
    surfaceTint = Color(0xFF0A1F18),
    border = OperatorPalette.AccentBorder
  ),
  IMPORTANT(
    label = "Important",
    glyph = "◈",
    accent = Color(0xFFA78BFA),
    surfaceTint = Color(0xFF18112B),
    border = Color(0xFF433075)
  ),
  WARNING(
    label = "Warning",
    glyph = "⚠",
    accent = OperatorPalette.Warn,
    surfaceTint = OperatorPalette.WarnSurface,
    border = OperatorPalette.WarnBorder
  ),
  CAUTION(
    label = "Caution",
    glyph = "⊘",
    accent = Color(0xFFF87171),
    surfaceTint = Color(0xFF240D0E),
    border = Color(0xFF6B1E22)
  )
}

private val CALLOUT_HEADER_REGEX = Regex(
  """^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$""",
  RegexOption.IGNORE_CASE
)

internal fun parseCalloutBlock(quoteLines: List<String>): MarkdownBlock.Callout? {
  if (quoteLines.isEmpty()) return null
  val firstMatch = CALLOUT_HEADER_REGEX.matchEntire(quoteLines.first().trim()) ?: return null
  val type = CalloutType.entries.firstOrNull {
    it.name.equals(firstMatch.groupValues[1], ignoreCase = true)
  } ?: return null
  val customTitle = firstMatch.groupValues[2].trim()
  val title = customTitle.ifEmpty { type.label }
  val body = quoteLines.drop(1).joinToString("\n").trim()
  return MarkdownBlock.Callout(type = type, title = title, body = body)
}

@Composable
internal fun CalloutCard(
  type: CalloutType,
  title: String,
  body: String,
  modifier: Modifier = Modifier
) {
  val annotatedBody = remember(body) { parseInlineMarkdown(body) }
  Surface(
    shape = RoundedCornerShape(10.dp),
    color = type.surfaceTint,
    border = BorderStroke(1.dp, type.border),
    modifier = modifier.fillMaxWidth()
  ) {
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .height(IntrinsicSize.Min)
    ) {
      Box(
        modifier = Modifier
          .width(4.dp)
          .fillMaxHeight()
          .background(type.accent)
      )
      Column(
        modifier = Modifier
          .weight(1f)
          .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)
      ) {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
          Text(
            text = type.glyph,
            style = MaterialTheme.typography.labelLarge,
            color = type.accent
          )
          Text(
            text = title,
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.SemiBold,
            color = type.accent
          )
        }
        if (body.isNotEmpty()) {
          Text(
            text = annotatedBody,
            style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 21.sp),
            color = OperatorPalette.TextPrimary
          )
        }
      }
    }
  }
}

// ============================================================================
// 5. CHECKLISTS (- [ ] / - [x])
// ============================================================================

internal val CHECKLIST_REGEX = Regex("""^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$""")

@Composable
internal fun ChecklistItemRow(
  indent: Int,
  checked: Boolean,
  text: String,
  modifier: Modifier = Modifier
) {
  var isChecked by remember(checked, text) { mutableStateOf(checked) }
  val annotated = remember(text) { parseInlineMarkdown(text) }

  Row(
    modifier = modifier
      .fillMaxWidth()
      .padding(start = (indent * 14).dp)
      .clickable { isChecked = !isChecked }
      .padding(vertical = 2.dp),
    verticalAlignment = Alignment.Top
  ) {
    Surface(
      shape = RoundedCornerShape(5.dp),
      color = if (isChecked) OperatorPalette.Accent else OperatorPalette.Surface,
      border = BorderStroke(
        1.dp,
        if (isChecked) OperatorPalette.Accent else OperatorPalette.Hairline
      ),
      modifier = Modifier
        .padding(top = 2.dp)
        .size(18.dp)
    ) {
      Box(contentAlignment = Alignment.Center) {
        if (isChecked) {
          Text(
            text = "✓",
            style = MaterialTheme.typography.labelSmall.copy(fontSize = 11.sp),
            fontWeight = FontWeight.Bold,
            color = OperatorPalette.OnAccent
          )
        }
      }
    }
    Spacer(Modifier.width(10.dp))
    Text(
      text = annotated,
      style = MaterialTheme.typography.bodyMedium.copy(
        lineHeight = 22.sp,
        textDecoration = if (isChecked) TextDecoration.LineThrough else TextDecoration.None
      ),
      color = if (isChecked) OperatorPalette.TextSecondary else OperatorPalette.TextPrimary,
      modifier = Modifier.weight(1f)
    )
  }
}

// ============================================================================
// 6. COLLAPSIBLES (<details><summary>...</summary>...</details>)
// ============================================================================

internal val DETAILS_OPEN_REGEX = Regex("""^<details(?:\s+open)?>""", RegexOption.IGNORE_CASE)
internal val DETAILS_CLOSE_REGEX = Regex("""</details\s*>""", RegexOption.IGNORE_CASE)
private val SUMMARY_REGEX = Regex("""<summary\s*>([\s\S]*?)</summary\s*>""", RegexOption.IGNORE_CASE)

internal fun parseDetailsBlock(rawHtml: String): MarkdownBlock.Collapsible {
  val initiallyOpen = Regex("""^<details\s+open\b""", RegexOption.IGNORE_CASE).containsMatchIn(rawHtml.trim())
  val inner = rawHtml.trim()
    .replaceFirst(Regex("""^<details[^>]*>""", RegexOption.IGNORE_CASE), "")
    .replace(Regex("""</details\s*>$""", RegexOption.IGNORE_CASE), "")
    .trim()
  val summaryMatch = SUMMARY_REGEX.find(inner)
  val summary = summaryMatch?.groupValues?.getOrNull(1)?.trim()?.ifEmpty { "Details" } ?: "Details"
  val body = if (summaryMatch != null) {
    (inner.substring(0, summaryMatch.range.first) + inner.substring(summaryMatch.range.last + 1)).trim()
  } else {
    inner
  }
  return MarkdownBlock.Collapsible(summary = summary, body = body, initiallyOpen = initiallyOpen)
}

@Composable
internal fun CollapsibleCard(
  summary: String,
  body: String,
  initiallyOpen: Boolean,
  modifier: Modifier = Modifier,
  onOpenFullscreen: ((FullscreenMediaContent) -> Unit)? = null
) {
  var expanded by remember(summary, body, initiallyOpen) { mutableStateOf(initiallyOpen) }
  val summaryAnnotated = remember(summary) { parseInlineMarkdown(summary) }

  Surface(
    shape = RoundedCornerShape(10.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, if (expanded) OperatorPalette.AccentBorder else OperatorPalette.Hairline),
    modifier = modifier.fillMaxWidth()
  ) {
    Column {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
          .fillMaxWidth()
          .background(OperatorPalette.CodeHeader)
          .defaultMinSize(minHeight = 44.dp)
          .clickable { expanded = !expanded }
          .padding(horizontal = 12.dp, vertical = 8.dp)
      ) {
        Text(
          text = if (expanded) "▾" else "▸",
          style = MaterialTheme.typography.labelLarge,
          color = OperatorPalette.Accent,
          modifier = Modifier.width(18.dp)
        )
        Text(
          text = summaryAnnotated,
          style = MaterialTheme.typography.labelLarge,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.TextPrimary,
          modifier = Modifier.weight(1f)
        )
      }
      if (expanded && body.isNotEmpty()) {
        HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
        Box(modifier = Modifier.padding(12.dp)) {
          MarkdownMessage(content = body, onOpenFullscreen = onOpenFullscreen)
        }
      }
    }
  }
}

// ============================================================================
// 7. OLED SYNTAX HIGHLIGHTER
// ============================================================================

internal object SyntaxColors {
  val Keyword = Color(0xFFC084FC)    // Violet
  val StringLit = Color(0xFF34D399)  // Mint Emerald
  val Comment = Color(0xFF6B7280)    // Slate Muted
  val Number = Color(0xFFFBBF24)     // Amber
  val TypeOrAnn = Color(0xFF38BDF8)  // Sky Cyan
  val Key = Color(0xFF60A5FA)        // Soft Blue
  val Tag = Color(0xFFF472B6)        // Pink
}

private val KOTLIN_KEYWORDS = setOf(
  "package", "import", "class", "interface", "object", "fun", "val", "var", "if", "else",
  "when", "for", "while", "do", "return", "break", "continue", "in", "is", "as", "try",
  "catch", "finally", "throw", "null", "true", "false", "this", "super", "private", "public",
  "internal", "protected", "override", "open", "sealed", "data", "enum", "companion", "suspend",
  "inline", "lateinit", "by", "init", "constructor", "typealias", "where", "const"
)

private val TS_JS_KEYWORDS = setOf(
  "import", "export", "from", "default", "function", "const", "let", "var", "class", "interface",
  "type", "enum", "extends", "implements", "return", "if", "else", "switch", "case", "for",
  "while", "do", "break", "continue", "try", "catch", "finally", "throw", "new", "async",
  "await", "typeof", "instanceof", "in", "of", "null", "undefined", "true", "false", "this",
  "super", "private", "public", "protected", "readonly", "as", "keyof", "void"
)

private val PYTHON_KEYWORDS = setOf(
  "def", "class", "import", "from", "as", "return", "if", "elif", "else", "for", "while",
  "break", "continue", "pass", "try", "except", "finally", "raise", "with", "yield", "lambda",
  "and", "or", "not", "in", "is", "None", "True", "False", "async", "await", "global", "nonlocal", "self"
)

private val BASH_KEYWORDS = setOf(
  "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case",
  "esac", "function", "return", "exit", "export", "local", "echo", "cd", "set", "unset",
  "true", "false", "sudo", "git", "curl", "docker", "npm", "npx", "gradle", "gradlew"
)

private val SQL_KEYWORDS = setOf(
  "SELECT", "FROM", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON", "AS", "GROUP",
  "BY", "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "INSERT", "INTO", "VALUES", "UPDATE", "SET",
  "DELETE", "CREATE", "TABLE", "ALTER", "DROP", "INDEX", "AND", "OR", "NOT", "NULL", "IS",
  "IN", "LIKE", "DISTINCT", "COUNT", "SUM", "AVG", "MIN", "MAX", "HAVING", "UNION", "CASE", "WHEN", "THEN", "ELSE", "END"
)

private val SYSTEMS_KEYWORDS = setOf(
  "func", "fn", "pub", "mut", "let", "const", "var", "struct", "enum", "trait", "impl", "type",
  "package", "import", "use", "mod", "crate", "match", "if", "else", "for", "while", "loop",
  "return", "break", "continue", "defer", "go", "chan", "select", "switch", "case", "default",
  "int", "long", "float", "double", "char", "void", "bool", "boolean", "string", "auto",
  "static", "extern", "typedef", "sizeof", "include", "define", "nullptr", "nil", "null",
  "true", "false", "async", "await", "unsafe", "ref", "where", "class", "public", "private", "final"
)

/**
 * Fast, lightweight OLED syntax highlighter supporting Kotlin, TypeScript/JS, Python, Bash/Sh,
 * JSON, YAML, SQL, XML/HTML, and Go/Rust/C/C++/Java.
 */
internal fun highlightCode(code: String, language: String?): AnnotatedString {
  if (code.isEmpty()) return AnnotatedString("")
  val lang = language?.trim()?.lowercase().orEmpty()
  if (lang.isEmpty() || lang == "text" || lang == "txt" || lang == "plain") {
    return AnnotatedString(code)
  }

  val isJson = lang == "json" || lang == "jsonc"
  val isYaml = lang == "yaml" || lang == "yml"
  val isXml = lang == "xml" || lang == "html" || lang == "htm" || lang == "svg"
  val isSql = lang == "sql"
  val isHashComment = lang in setOf("py", "python", "bash", "sh", "zsh", "shell", "yaml", "yml", "ps1", "powershell")
  val isSlashComment = lang in setOf("kt", "kotlin", "ts", "tsx", "typescript", "js", "jsx", "javascript", "go", "golang", "rust", "rs", "c", "cpp", "c++", "h", "hpp", "java", "jsonc")

  val keywords = when (lang) {
    "kt", "kotlin" -> KOTLIN_KEYWORDS
    "ts", "tsx", "typescript", "js", "jsx", "javascript" -> TS_JS_KEYWORDS
    "py", "python" -> PYTHON_KEYWORDS
    "bash", "sh", "zsh", "shell", "ps1", "powershell" -> BASH_KEYWORDS
    "sql" -> SQL_KEYWORDS
    "go", "golang", "rust", "rs", "c", "cpp", "c++", "h", "hpp", "java" -> SYSTEMS_KEYWORDS
    else -> emptySet()
  }

  return buildAnnotatedString {
    append(code)
    val n = code.length
    var i = 0

    while (i < n) {
      val c = code[i]

      // XML/HTML comments: <!-- ... -->
      if (isXml && code.startsWith("<!--", i)) {
        val end = code.indexOf("-->", i + 4).let { if (it < 0) n else it + 3 }
        addStyle(SpanStyle(color = SyntaxColors.Comment, fontStyle = FontStyle.Italic), i, end)
        i = end
        continue
      }

      // XML/HTML tags: <tagName ...> or </tagName>
      if (isXml && c == '<' && i + 1 < n && (code[i + 1].isLetter() || code[i + 1] == '/' || code[i + 1] == '?')) {
        var j = i + 1
        if (j < n && (code[j] == '/' || code[j] == '?')) j++
        while (j < n && (code[j].isLetterOrDigit() || code[j] in "-_:")) j++
        addStyle(SpanStyle(color = SyntaxColors.Tag, fontWeight = FontWeight.Medium), i, j)
        i = j
        continue
      }

      // Block comment: /* ... */
      if (isSlashComment && code.startsWith("/*", i)) {
        val end = code.indexOf("*/", i + 2).let { if (it < 0) n else it + 2 }
        addStyle(SpanStyle(color = SyntaxColors.Comment, fontStyle = FontStyle.Italic), i, end)
        i = end
        continue
      }

      // Line comment: // or # or -- (SQL)
      if ((isSlashComment && code.startsWith("//", i)) ||
        (isHashComment && c == '#') ||
        (isSql && code.startsWith("--", i))
      ) {
        val end = code.indexOf('\n', i).let { if (it < 0) n else it }
        addStyle(SpanStyle(color = SyntaxColors.Comment, fontStyle = FontStyle.Italic), i, end)
        i = end
        continue
      }

      // Strings: "...", '...', `...`
      if (c == '"' || c == '\'' || (c == '`' && (lang in setOf("ts", "tsx", "typescript", "js", "jsx", "javascript", "go")))) {
        val quote = c
        var j = i + 1
        while (j < n) {
          if (code[j] == '\\' && j + 1 < n) {
            j += 2
          } else if (code[j] == quote) {
            j++
            break
          } else if (code[j] == '\n' && quote != '`') {
            break
          } else {
            j++
          }
        }
        // In JSON, quoted keys followed by ':' get Key color instead of String color
        val isJsonKey = isJson && quote == '"' && run {
          var k = j
          while (k < n && code[k] in " \t") k++
          k < n && code[k] == ':'
        }
        addStyle(
          SpanStyle(color = if (isJsonKey) SyntaxColors.Key else SyntaxColors.StringLit),
          i,
          j
        )
        i = j
        continue
      }

      // YAML key at line start: `key:`
      if (isYaml && (i == 0 || code[i - 1] == '\n' || (code[i - 1] == ' ' && code.substring(code.lastIndexOf('\n', i - 1) + 1, i).all { it == ' ' || it == '-' }))) {
        val lineEnd = code.indexOf('\n', i).let { if (it < 0) n else it }
        val colonIdx = code.indexOf(':', i)
        if (colonIdx in (i + 1) until lineEnd && (colonIdx + 1 >= n || code[colonIdx + 1].isWhitespace())) {
          addStyle(SpanStyle(color = SyntaxColors.Key, fontWeight = FontWeight.Medium), i, colonIdx)
          i = colonIdx + 1
          continue
        }
      }

      // Annotations / decorators: @Composable, @Test, etc.
      if (c == '@' && i + 1 < n && code[i + 1].isLetter()) {
        var j = i + 1
        while (j < n && (code[j].isLetterOrDigit() || code[j] == '_')) j++
        addStyle(SpanStyle(color = SyntaxColors.TypeOrAnn), i, j)
        i = j
        continue
      }

      // Numbers: 123, 0xFF, 3.14
      if (c.isDigit() && (i == 0 || !code[i - 1].isLetterOrDigit() && code[i - 1] != '_')) {
        var j = i + 1
        if (c == '0' && j < n && (code[j] == 'x' || code[j] == 'X')) {
          j++
          while (j < n && (code[j].isDigit() || code[j] in 'a'..'f' || code[j] in 'A'..'F' || code[j] == '_')) j++
        } else {
          while (j < n && (code[j].isDigit() || code[j] in "._fFlL")) j++
        }
        addStyle(SpanStyle(color = SyntaxColors.Number), i, j)
        i = j
        continue
      }

      // Identifiers, keywords, JSON booleans/null, PascalCase types
      if (c.isLetter() || c == '_') {
        var j = i + 1
        while (j < n && (code[j].isLetterOrDigit() || code[j] == '_')) j++
        val word = code.substring(i, j)
        when {
          isJson && (word == "true" || word == "false" || word == "null") -> {
            addStyle(SpanStyle(color = SyntaxColors.Keyword), i, j)
          }
          isYaml && (word == "true" || word == "false" || word == "null") -> {
            addStyle(SpanStyle(color = SyntaxColors.Keyword), i, j)
          }
          isSql && word.uppercase() in SQL_KEYWORDS -> {
            addStyle(SpanStyle(color = SyntaxColors.Keyword, fontWeight = FontWeight.Medium), i, j)
          }
          word in keywords -> {
            addStyle(SpanStyle(color = SyntaxColors.Keyword, fontWeight = FontWeight.Medium), i, j)
          }
          word.length >= 2 && word[0].isUpperCase() && word.any { it.isLowerCase() } && !isSql && !isYaml -> {
            addStyle(SpanStyle(color = SyntaxColors.TypeOrAnn), i, j)
          }
        }
        i = j
        continue
      }

      i++
    }
  }
}

// ============================================================================
// 8. DIFF / PATCH RENDERING
// ============================================================================

internal fun isDiffLanguage(language: String?): Boolean {
  val lang = language?.trim()?.lowercase() ?: return false
  return lang == "diff" || lang == "patch"
}

internal data class DiffStats(val additions: Int, val deletions: Int)

internal fun computeDiffStats(code: String): DiffStats {
  var add = 0
  var del = 0
  for (line in code.lineSequence()) {
    when {
      line.startsWith("+++") || line.startsWith("---") -> Unit
      line.startsWith("+") -> add++
      line.startsWith("-") -> del++
    }
  }
  return DiffStats(add, del)
}

@Composable
fun DiffBlockCard(
  code: String,
  modifier: Modifier = Modifier
) {
  val clipboard = LocalClipboardManager.current
  val body = code.trimEnd('\n')
  val lines = remember(body) { body.split("\n") }
  val stats = remember(body) { computeDiffStats(body) }
  var copied by remember(body) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1500)
      copied = false
    }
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
          horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
          Text(
            "DIFF",
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.TextSecondary
          )
          if (stats.additions > 0) {
            Text(
              "+${stats.additions}",
              style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
              fontWeight = FontWeight.SemiBold,
              color = Color(0xFF4ADE80)
            )
          }
          if (stats.deletions > 0) {
            Text(
              "-${stats.deletions}",
              style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
              fontWeight = FontWeight.SemiBold,
              color = Color(0xFFF87171)
            )
          }
        }
        RichChipButton(
          label = if (copied) "Copied" else "Copy",
          active = copied,
          onClick = {
            clipboard.setText(AnnotatedString(body))
            copied = true
          }
        )
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

      BoxWithConstraints(Modifier.fillMaxWidth()) {
        val minW = maxWidth
        Column(
          modifier = Modifier
            .horizontalScroll(rememberScrollState())
            .padding(vertical = 6.dp)
        ) {
          lines.forEach { line ->
            val (bg, fg, weight) = when {
              line.startsWith("@@") -> Triple(Color(0xFF0C1D2E), Color(0xFF38BDF8), FontWeight.Medium)
              line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") ->
                Triple(OperatorPalette.SurfaceHigh, OperatorPalette.TextSecondary, FontWeight.SemiBold)
              line.startsWith("+") -> Triple(Color(0xFF0A2417), Color(0xFF4ADE80), FontWeight.Normal)
              line.startsWith("-") -> Triple(Color(0xFF280D11), Color(0xFFF87171), FontWeight.Normal)
              else -> Triple(Color.Transparent, OperatorPalette.TextPrimary, FontWeight.Normal)
            }
            Text(
              text = line.ifEmpty { " " },
              style = MaterialTheme.typography.bodySmall.copy(
                fontFamily = FontFamily.Monospace,
                fontWeight = weight
              ),
              color = fg,
              modifier = Modifier
                .widthIn(min = minW)
                .background(bg)
                .padding(horizontal = 10.dp, vertical = 1.5.dp)
            )
          }
        }
      }
    }
  }
}

// ============================================================================
// 9. MATH RENDERING ($$...$$ blocks, guarded $...$ inline, LaTeX-to-Unicode)
// ============================================================================

private val LATEX_SYMBOLS = listOf(
  // Multi-char commands sorted longest-first to avoid partial prefix matches
  "\\Longleftrightarrow" to "⟺",
  "\\leftrightarrow" to "↔",
  "\\Leftrightarrow" to "⇔",
  "\\Longrightarrow" to "⟹",
  "\\rightarrow" to "→",
  "\\Rightarrow" to "⇒",
  "\\leftarrow" to "←",
  "\\Leftarrow" to "⇐",
  "\\varepsilon" to "ε",
  "\\subseteq" to "⊆",
  "\\supseteq" to "⊇",
  "\\emptyset" to "∅",
  "\\upsilon" to "υ",
  "\\epsilon" to "ε",
  "\\partial" to "∂",
  "\\approx" to "≈",
  "\\forall" to "∀",
  "\\exists" to "∃",
  "\\lambda" to "λ",
  "\\Lambda" to "Λ",
  "\\subset" to "⊂",
  "\\supset" to "⊃",
  "\\varphi" to "φ",
  "\\degree" to "°",
  "\\propto" to "∝",
  "\\equiv" to "≡",
  "\\infty" to "∞",
  "\\times" to "×",
  "\\alpha" to "α",
  "\\gamma" to "γ",
  "\\Gamma" to "Γ",
  "\\delta" to "δ",
  "\\Delta" to "Δ",
  "\\theta" to "θ",
  "\\Theta" to "Θ",
  "\\kappa" to "κ",
  "\\sigma" to "σ",
  "\\Sigma" to "Σ",
  "\\omega" to "ω",
  "\\Omega" to "Ω",
  "\\nabla" to "∇",
  "\\notin" to "∉",
  "\\angle" to "∠",
  "\\cdots" to "…",
  "\\ldots" to "…",
  "\\beta" to "β",
  "\\zeta" to "ζ",
  "\\iota" to "ι",
  "\\prod" to "∏",
  "\\oint" to "∮",
  "\\cdot" to "·",
  "\\dots" to "…",
  "\\sum" to "∑",
  "\\int" to "∫",
  "\\leq" to "≤",
  "\\geq" to "≥",
  "\\neq" to "≠",
  "\\div" to "÷",
  "\\eta" to "η",
  "\\rho" to "ρ",
  "\\tau" to "τ",
  "\\phi" to "φ",
  "\\Phi" to "Φ",
  "\\chi" to "χ",
  "\\psi" to "ψ",
  "\\Psi" to "Ψ",
  "\\cup" to "∪",
  "\\cap" to "∩",
  "\\sim" to "∼",
  "\\le" to "≤",
  "\\ge" to "≥",
  "\\ne" to "≠",
  "\\pm" to "±",
  "\\mp" to "∓",
  "\\to" to "→",
  "\\mu" to "μ",
  "\\nu" to "ν",
  "\\xi" to "ξ",
  "\\Xi" to "Ξ",
  "\\pi" to "π",
  "\\Pi" to "Π",
  "\\in" to "∈"
)

private val SUPERSCRIPT_MAP = mapOf(
  '0' to '⁰', '1' to '¹', '2' to '²', '3' to '³', '4' to '⁴',
  '5' to '⁵', '6' to '⁶', '7' to '⁷', '8' to '⁸', '9' to '⁹',
  '+' to '⁺', '-' to '⁻', '=' to '⁼', '(' to '⁽', ')' to '⁾',
  'n' to 'ⁿ', 'i' to 'ⁱ', 'x' to 'ˣ', 'y' to 'ʸ', 'k' to 'ᵏ',
  'a' to 'ᵃ', 'b' to 'ᵇ', 'c' to 'ᶜ', 'd' to 'ᵈ', 'e' to 'ᵉ',
  'm' to 'ᵐ', 't' to 'ᵗ', 'T' to 'ᵀ'
)

private val SUBSCRIPT_MAP = mapOf(
  '0' to '₀', '1' to '₁', '2' to '₂', '3' to '₃', '4' to '₄',
  '5' to '₅', '6' to '₆', '7' to '₇', '8' to '₈', '9' to '₉',
  '+' to '₊', '-' to '₋', '=' to '₌', '(' to '₍', ')' to '₎',
  'a' to 'ₐ', 'e' to 'ₑ', 'h' to 'ₕ', 'i' to 'ᵢ', 'j' to 'ⱼ',
  'k' to 'ₖ', 'l' to 'ₗ', 'm' to 'ₘ', 'n' to 'ₙ', 'o' to 'ₒ',
  'p' to 'ₚ', 'r' to 'ᵣ', 's' to 'ₛ', 't' to 'ₜ', 'u' to 'ᵤ',
  'v' to 'ᵥ', 'x' to 'ₓ'
)

private fun readBracedGroup(src: String, openBraceIdx: Int): Pair<String, Int>? {
  if (openBraceIdx >= src.length || src[openBraceIdx] != '{') return null
  var depth = 0
  var idx = openBraceIdx
  while (idx < src.length) {
    when (src[idx]) {
      '{' -> depth++
      '}' -> {
        depth--
        if (depth == 0) {
          return src.substring(openBraceIdx + 1, idx) to (idx + 1)
        }
      }
    }
    idx++
  }
  return null
}

/** Converts LaTeX math syntax into crisp Unicode mathematical notation. */
internal fun formatLatexMath(latex: String): String {
  var s = latex.trim()
  if (s.isEmpty()) return ""

  // Strip sizing commands \left, \right
  s = s.replace(Regex("""\\(?:left|right)\b"""), "")

  // Unwrap \text{...}, \mathrm{...}, \mathbf{...}, \mathit{...}
  for (cmd in listOf("\\text", "\\mathrm", "\\mathbf", "\\mathit", "\\operatorname")) {
    var searchFrom = 0
    while (true) {
      val idx = s.indexOf(cmd, searchFrom)
      if (idx < 0) break
      val afterCmd = idx + cmd.length
      val group = readBracedGroup(s, afterCmd)
      if (group != null) {
        s = s.substring(0, idx) + group.first + s.substring(group.second)
        searchFrom = idx + group.first.length
      } else {
        searchFrom = afterCmd
      }
    }
  }

  // Convert \frac{a}{b} -> (a)/(b) or a/b
  run {
    var searchFrom = 0
    while (true) {
      val idx = s.indexOf("\\frac", searchFrom)
      if (idx < 0) break
      var cursor = idx + 5
      while (cursor < s.length && s[cursor] == ' ') cursor++
      val num = readBracedGroup(s, cursor)
      if (num != null) {
        var cursor2 = num.second
        while (cursor2 < s.length && s[cursor2] == ' ') cursor2++
        val den = readBracedGroup(s, cursor2)
        if (den != null) {
          val fn = formatLatexMath(num.first)
          val fd = formatLatexMath(den.first)
          val formatted = if (fn.length <= 2 && fd.length <= 2 && !fn.contains(' ') && !fd.contains(' ')) {
            "$fn/$fd"
          } else {
            "($fn)/($fd)"
          }
          s = s.substring(0, idx) + formatted + s.substring(den.second)
          searchFrom = idx + formatted.length
          continue
        }
      }
      searchFrom = idx + 5
    }
  }

  // Convert \sqrt{x} -> √(x) or √x
  run {
    var searchFrom = 0
    while (true) {
      val idx = s.indexOf("\\sqrt", searchFrom)
      if (idx < 0) break
      var cursor = idx + 5
      while (cursor < s.length && s[cursor] == ' ') cursor++
      val arg = readBracedGroup(s, cursor)
      if (arg != null) {
        val inner = formatLatexMath(arg.first)
        val formatted = if (inner.length <= 2 && !inner.contains(' ')) "√$inner" else "√($inner)"
        s = s.substring(0, idx) + formatted + s.substring(arg.second)
        searchFrom = idx + formatted.length
      } else {
        s = s.substring(0, idx) + "√" + s.substring(idx + 5)
        searchFrom = idx + 1
      }
    }
  }

  // Replace Greek letters and math operators (boundary-checked so \in doesn't match \infty)
  for ((cmd, sym) in LATEX_SYMBOLS) {
    val regex = Regex(Regex.escape(cmd) + """(?![A-Za-z])""")
    s = regex.replace(s, sym)
  }

  // Superscripts (^2, ^{n+1}) and subscripts (_0, _{i})
  val out = StringBuilder()
  var i = 0
  while (i < s.length) {
    val ch = s[i]
    if ((ch == '^' || ch == '_') && i + 1 < s.length) {
      val map = if (ch == '^') SUPERSCRIPT_MAP else SUBSCRIPT_MAP
      if (s[i + 1] == '{') {
        val group = readBracedGroup(s, i + 1)
        if (group != null) {
          val inner = group.first.trim()
          if (inner.isNotEmpty() && inner.all { it in map }) {
            inner.forEach { out.append(map[it]) }
          } else {
            out.append(ch).append('(').append(inner).append(')')
          }
          i = group.second
          continue
        }
      } else {
        val next = s[i + 1]
        val mapped = map[next]
        if (mapped != null) {
          out.append(mapped)
          i += 2
          continue
        }
      }
    }
    out.append(ch)
    i++
  }

  return out.toString()
    .replace(Regex("""\s{2,}"""), " ")
    .trim()
}

/**
 * Attempts to match an inline `$...$` math span at [startIndex] in [text].
 * Strictly guarded so currency amounts like `$5`, `$10.99`, or `costs $5 and $10` never trigger.
 * Returns Pair(rawLatex, endIndexExclusive) or null.
 */
internal fun matchInlineMath(text: String, startIndex: Int): Pair<String, Int>? {
  if (startIndex >= text.length || text[startIndex] != '$') return null
  if (startIndex + 1 >= text.length || text[startIndex + 1] == '$' || text[startIndex + 1].isWhitespace()) return null
  if (startIndex > 0 && (text[startIndex - 1] == '$' || text[startIndex - 1] == '\\' || text[startIndex - 1].isDigit())) return null

  var close = startIndex + 1
  while (close < text.length) {
    val c = text[close]
    if (c == '\n') return null
    if (c == '\\' && close + 1 < text.length) {
      close += 2
      continue
    }
    if (c == '$') {
      if (close == startIndex + 1) return null
      if (text[close - 1].isWhitespace()) return null
      // Guard: closing $ followed immediately by a digit (e.g. "$5 and $10" where second $ starts "$10")
      if (close + 1 < text.length && text[close + 1].isDigit()) return null
      val content = text.substring(startIndex + 1, close)
      // Guard: pure currency / prose span starting with a digit and containing words like "and"/"to"/"or"
      if (content.first().isDigit() && Regex("""\b(?:and|or|to|for|per|from|at|in|of|the|a|is|was)\b""", RegexOption.IGNORE_CASE).containsMatchIn(content)) {
        return null
      }
      return content to (close + 1)
    }
    close++
  }
  return null
}

@Composable
fun MathBlockCard(
  latex: String,
  modifier: Modifier = Modifier
) {
  val clipboard = LocalClipboardManager.current
  val formatted = remember(latex) { formatLatexMath(latex) }
  var showRaw by remember(latex) { mutableStateOf(false) }
  var copied by remember(latex) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1500)
      copied = false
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
          .padding(horizontal = 10.dp, vertical = 6.dp)
      ) {
        Surface(
          shape = RoundedCornerShape(6.dp),
          color = OperatorPalette.AccentSoft,
          border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
        ) {
          Text(
            "MATH",
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.Accent,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
          )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          RichChipButton(
            label = if (showRaw) "Rendered" else "LaTeX",
            active = showRaw,
            onClick = { showRaw = !showRaw }
          )
          RichChipButton(
            label = if (copied) "Copied" else "Copy",
            active = copied,
            onClick = {
              clipboard.setText(AnnotatedString(latex.trim()))
              copied = true
            }
          )
        }
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
          .fillMaxWidth()
          .background(Color(0xFF0A0D0C))
          .horizontalScroll(rememberScrollState())
          .padding(horizontal = 16.dp, vertical = 14.dp)
      ) {
        Text(
          text = if (showRaw) latex.trim() else formatted,
          style = if (showRaw) {
            MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace)
          } else {
            MaterialTheme.typography.titleMedium.copy(
              fontFamily = FontFamily.Serif,
              fontSize = 18.sp,
              lineHeight = 26.sp
            )
          },
          color = OperatorPalette.TextPrimary,
          textAlign = TextAlign.Center
        )
      }
    }
  }
}

// ============================================================================
// 10. EMOJI SHORTCODES (65+ common shortcodes)
// ============================================================================

internal val EMOJI_SHORTCODES: Map<String, String> = mapOf(
  "rocket" to "🚀",
  "white_check_mark" to "✅",
  "heavy_check_mark" to "✔️",
  "check" to "✅",
  "x" to "❌",
  "warning" to "⚠️",
  "fire" to "🔥",
  "sparkles" to "✨",
  "bug" to "🐛",
  "bulb" to "💡",
  "thumbsup" to "👍",
  "+1" to "👍",
  "thumbsdown" to "👎",
  "-1" to "👎",
  "tada" to "🎉",
  "lock" to "🔒",
  "unlock" to "🔓",
  "wrench" to "🔧",
  "hammer" to "🔨",
  "gear" to "⚙️",
  "memo" to "📝",
  "pencil" to "📝",
  "pencil2" to "✏️",
  "chart_with_upwards_trend" to "📈",
  "chart_with_downwards_trend" to "📉",
  "bar_chart" to "📊",
  "star" to "⭐",
  "heart" to "❤️",
  "zap" to "⚡",
  "boom" to "💥",
  "eyes" to "👀",
  "wave" to "👋",
  "clap" to "👏",
  "100" to "💯",
  "package" to "📦",
  "mag" to "🔍",
  "link" to "🔗",
  "bookmark" to "🔖",
  "bell" to "🔔",
  "clock" to "🕒",
  "hourglass" to "⏳",
  "calendar" to "📅",
  "folder" to "📁",
  "file_folder" to "📁",
  "page_facing_up" to "📄",
  "clipboard" to "📋",
  "wastebasket" to "🗑️",
  "trash" to "🗑️",
  "shield" to "🛡️",
  "key" to "🔑",
  "globe_with_meridians" to "🌐",
  "computer" to "💻",
  "iphone" to "📱",
  "robot" to "🤖",
  "brain" to "🧠",
  "test_tube" to "🧪",
  "microscope" to "🔬",
  "stopwatch" to "⏱️",
  "dart" to "🎯",
  "trophy" to "🏆",
  "coffee" to "☕",
  "thinking" to "🤔",
  "smile" to "😄",
  "grin" to "😁",
  "sunglasses" to "😎",
  "pray" to "🙏",
  "muscle" to "💪",
  "point_right" to "👉",
  "arrow_right" to "➡️",
  "info" to "ℹ️",
  "question" to "❓",
  "exclamation" to "❗",
  "red_circle" to "🔴",
  "green_circle" to "🟢",
  "yellow_circle" to "🟡",
  "blue_circle" to "🔵",
  "white_circle" to "⚪"
)

private val EMOJI_SHORTCODE_REGEX = Regex(""":([a-z0-9_+-]+):""")

/** Replaces `:shortcode:` tokens with Unicode emoji while leaving unknown codes intact. */
internal fun replaceEmojiShortcodes(text: String): String {
  if (!text.contains(':')) return text
  return EMOJI_SHORTCODE_REGEX.replace(text) { m ->
    EMOJI_SHORTCODES[m.groupValues[1]] ?: m.value
  }
}

/** Matches a `:shortcode:` at [startIndex] in [text], returning Pair(emoji, endIndexExclusive) or null. */
internal fun matchEmojiShortcodeAt(text: String, startIndex: Int): Pair<String, Int>? {
  if (startIndex >= text.length || text[startIndex] != ':') return null
  val close = text.indexOf(':', startIndex + 1)
  if (close <= startIndex + 1 || close - startIndex > 36) return null
  val key = text.substring(startIndex + 1, close)
  val emoji = EMOJI_SHORTCODES[key] ?: return null
  return emoji to (close + 1)
}

// ============================================================================
// 11. LINK PREVIEWS (Standalone URL or [title](https://...) lines)
// ============================================================================

private val STANDALONE_URL_REGEX = Regex("""^(https?://[^\s<>()]+)$""", RegexOption.IGNORE_CASE)
private val STANDALONE_MD_LINK_REGEX = Regex("""^\[([^\]\n]+)\]\((https?://[^)\s]+)\)$""", RegexOption.IGNORE_CASE)

internal fun extractDomain(url: String): String {
  val host = runCatching { URI(url.trim()).host }.getOrNull().orEmpty()
  return host.removePrefix("www.").ifBlank { url.removePrefix("https://").removePrefix("http://").substringBefore('/') }
}

internal fun parseStandaloneLinkPreview(trimmedLine: String): MarkdownBlock.LinkPreview? {
  STANDALONE_MD_LINK_REGEX.matchEntire(trimmedLine)?.let { m ->
    val title = m.groupValues[1].trim()
    val url = m.groupValues[2].trim()
    return MarkdownBlock.LinkPreview(title = title, url = url, domain = extractDomain(url))
  }
  STANDALONE_URL_REGEX.matchEntire(trimmedLine)?.let { m ->
    val url = m.groupValues[1].trim().trimEnd('.', ',', ';')
    val domain = extractDomain(url)
    val pathHint = runCatching { URI(url).path }.getOrNull()?.trim('/')?.takeIf { it.isNotEmpty() }
    val title = if (pathHint != null) "$domain / $pathHint" else domain
    return MarkdownBlock.LinkPreview(title = title, url = url, domain = domain)
  }
  return null
}

@Composable
fun LinkPreviewCard(
  title: String,
  url: String,
  domain: String,
  modifier: Modifier = Modifier
) {
  val uriHandler = LocalUriHandler.current
  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier
      .fillMaxWidth()
      .clickable { runCatching { uriHandler.openUri(url) } }
  ) {
    Row(
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp, vertical = 10.dp)
    ) {
      Surface(
        shape = RoundedCornerShape(8.dp),
        color = OperatorPalette.AccentSoft,
        border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
        modifier = Modifier.size(34.dp)
      ) {
        Box(contentAlignment = Alignment.Center) {
          Text(
            "↗",
            style = MaterialTheme.typography.titleSmall,
            color = OperatorPalette.Accent
          )
        }
      }
      Column(
        modifier = Modifier.weight(1f),
        verticalArrangement = Arrangement.spacedBy(3.dp)
      ) {
        Surface(
          shape = RoundedCornerShape(4.dp),
          color = OperatorPalette.SurfaceHigh,
          border = BorderStroke(0.5.dp, OperatorPalette.Hairline)
        ) {
          Text(
            text = domain,
            style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
            color = OperatorPalette.Accent,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp)
          )
        }
        Text(
          text = title,
          style = MaterialTheme.typography.bodyMedium,
          fontWeight = FontWeight.Medium,
          color = OperatorPalette.TextPrimary,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis
        )
        Text(
          text = url,
          style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
          color = OperatorPalette.TextSecondary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
      }
    }
  }
}

// ============================================================================
// 12. IMAGE GALLERIES (2+ consecutive ImageBlocks -> horizontal gallery strip)
// ============================================================================

internal fun groupConsecutiveImages(blocks: List<MarkdownBlock>): List<MarkdownBlock> {
  if (blocks.size < 2) return blocks
  val out = ArrayList<MarkdownBlock>(blocks.size)
  var i = 0
  while (i < blocks.size) {
    if (blocks[i] is MarkdownBlock.ImageBlock) {
      val run = mutableListOf<MarkdownBlock.ImageBlock>()
      while (i < blocks.size && blocks[i] is MarkdownBlock.ImageBlock) {
        run.add(blocks[i] as MarkdownBlock.ImageBlock)
        i++
      }
      if (run.size >= 2) {
        out.add(MarkdownBlock.ImageGallery(run))
      } else {
        out.add(run.first())
      }
    } else {
      out.add(blocks[i])
      i++
    }
  }
  return out
}

@Composable
internal fun ImageGalleryCard(
  images: List<MarkdownBlock.ImageBlock>,
  modifier: Modifier = Modifier,
  onOpenFullscreen: ((FullscreenMediaContent) -> Unit)? = null
) {
  if (images.isEmpty()) return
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
        Surface(
          shape = RoundedCornerShape(6.dp),
          color = OperatorPalette.AccentSoft,
          border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
        ) {
          Text(
            "GALLERY · ${images.size}",
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.Accent,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
          )
        }
        Text(
          "${images.size} images",
          style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
          color = OperatorPalette.TextSecondary
        )
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .horizontalScroll(rememberScrollState())
          .padding(10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp)
      ) {
        images.forEachIndexed { idx, img ->
          GalleryTile(
            image = img,
            indexLabel = "${idx + 1}/${images.size}",
            onOpenFullscreen = onOpenFullscreen
          )
        }
      }
    }
  }
}

@Composable
private fun GalleryTile(
  image: MarkdownBlock.ImageBlock,
  indexLabel: String,
  onOpenFullscreen: ((FullscreenMediaContent) -> Unit)?
) {
  val resolver = LocalRichMediaResolver.current
  val safe = remember(image.url) { isSafeImageUrl(image.url) }
  val dataBitmap = remember(image.url) {
    if (safe && image.url.trim().startsWith("data:image/", ignoreCase = true)) {
      decodeDataImageUri(image.url)?.asImageBitmap()
    } else null
  }
  var remoteBitmap by remember(image.url) { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }

  LaunchedEffect(image.url, safe) {
    if (safe && dataBitmap == null && !image.url.trim().startsWith("data:", ignoreCase = true)) {
      remoteBitmap = fetchRemoteImageBitmap(image.url, resolver)
    }
  }

  val bmp = dataBitmap ?: remoteBitmap
  val caption = image.alt.ifBlank { image.url.substringAfterLast('/').substringBefore('?').ifBlank { "Image" } }

  Surface(
    shape = RoundedCornerShape(10.dp),
    color = OperatorPalette.SurfaceHigh,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier
      .size(width = 188.dp, height = 148.dp)
      .clickable(enabled = onOpenFullscreen != null && safe) {
        onOpenFullscreen?.invoke(
          FullscreenMediaContent.Image(
            title = "$caption ($indexLabel)",
            bitmap = bmp,
            url = image.url
          )
        )
      }
  ) {
    Box(Modifier.fillMaxSize()) {
      if (bmp != null) {
        Image(
          bitmap = bmp,
          contentDescription = caption,
          contentScale = ContentScale.Crop,
          modifier = Modifier.fillMaxSize()
        )
      } else {
        Box(
          contentAlignment = Alignment.Center,
          modifier = Modifier.fillMaxSize().padding(10.dp)
        ) {
          Text(
            if (safe) caption else "Blocked URL",
            style = MaterialTheme.typography.labelSmall,
            color = if (safe) OperatorPalette.TextSecondary else OperatorPalette.Warn,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.Center
          )
        }
      }
      Surface(
        shape = RoundedCornerShape(6.dp),
        color = Color.Black.copy(alpha = 0.72f),
        modifier = Modifier
          .align(Alignment.TopEnd)
          .padding(6.dp)
      ) {
        Text(
          indexLabel,
          style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp, fontFamily = FontFamily.Monospace),
          color = OperatorPalette.TextPrimary,
          modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
        )
      }
      Box(
        modifier = Modifier
          .align(Alignment.BottomCenter)
          .fillMaxWidth()
          .background(Color.Black.copy(alpha = 0.7f))
          .padding(horizontal = 8.dp, vertical = 4.dp)
      ) {
        Text(
          caption,
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextPrimary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
      }
    }
  }
}

// ============================================================================
// SHARED COMPACT CHIP BUTTON
// ============================================================================

@Composable
private fun RichChipButton(
  label: String,
  active: Boolean,
  onClick: () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(6.dp),
    color = if (active) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
    border = BorderStroke(1.dp, if (active) OperatorPalette.AccentBorder else OperatorPalette.Hairline),
    modifier = Modifier
      .defaultMinSize(minWidth = 36.dp, minHeight = 28.dp)
      .clickable(onClick = onClick)
  ) {
    Box(
      contentAlignment = Alignment.Center,
      modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
    ) {
      Text(
        label,
        style = MaterialTheme.typography.labelSmall,
        color = if (active) OperatorPalette.Accent else OperatorPalette.TextPrimary
      )
    }
  }
}
