package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.operator.android.data.MorningSummary
import com.operator.android.data.OperatorRepository
import com.operator.android.data.refreshMorningReport
import kotlinx.coroutines.launch

private const val MAX_MORNING_MARKDOWN_CHARS = 16_000
private val HTML_BR_REGEX = Regex("""<br\s*/?>""", RegexOption.IGNORE_CASE)

/** One heading-delimited section parsed from a Morning Report markdown document. */
internal data class MorningReportSection(
  val title: String,
  val level: Int,
  val blocks: List<MarkdownBlock>
)

/** Structured Morning Report representation separating the executive lead from section cards. */
internal data class ParsedMorningReport(
  val reportTitle: String?,
  val leadSummary: String?,
  val sections: List<MorningReportSection>
)

/**
 * Pure parser that splits Morning Report markdown into:
 * - an optional top-level [ParsedMorningReport.reportTitle] (`# ...` document title),
 * - an optional [ParsedMorningReport.leadSummary] (preamble prose pulled into the top Summary card
 *   so it is never duplicated in the body cards below), and
 * - structured [MorningReportSection] cards delimited by `#`, `##`, and `###` headings.
 */
internal fun parseMorningReportSections(markdown: String): ParsedMorningReport {
  val normalized = markdown.replace("\r\n", "\n").trim()
  if (normalized.isEmpty()) {
    return ParsedMorningReport(reportTitle = null, leadSummary = null, sections = emptyList())
  }

  val blocks = parseMarkdownBlocks(normalized)
  if (blocks.isEmpty()) {
    return ParsedMorningReport(reportTitle = null, leadSummary = null, sections = emptyList())
  }

  var reportTitle: String? = null
  val leadParagraphs = mutableListOf<String>()
  val sections = mutableListOf<MorningReportSection>()
  var currentTitle: String? = null
  var currentLevel = 2
  val currentBlocks = mutableListOf<MarkdownBlock>()

  fun flushSection() {
    val title = currentTitle ?: return
    sections.add(
      MorningReportSection(
        title = title,
        level = currentLevel,
        blocks = currentBlocks.toList()
      )
    )
    currentTitle = null
    currentBlocks.clear()
  }

  blocks.forEachIndexed { index, block ->
    when (block) {
      is MarkdownBlock.Heading -> {
        if (block.level <= 3) {
          val isLeadingDocTitle =
            index == 0 &&
              block.level == 1 &&
              reportTitle == null &&
              sections.isEmpty() &&
              currentTitle == null &&
              leadParagraphs.isEmpty() &&
              isDocumentTitleHeading(blocks)
          if (isLeadingDocTitle) {
            reportTitle = block.text
          } else {
            flushSection()
            currentTitle = block.text
            currentLevel = block.level
          }
        } else {
          if (currentTitle == null) {
            currentTitle = "Details"
            currentLevel = 2
          }
          currentBlocks.add(block)
        }
      }
      is MarkdownBlock.HorizontalRule -> {
        if (currentTitle != null) {
          currentBlocks.add(block)
        }
      }
      is MarkdownBlock.Paragraph -> {
        if (currentTitle == null && sections.isEmpty()) {
          leadParagraphs.add(block.text)
        } else {
          if (currentTitle == null) {
            currentTitle = "Details"
            currentLevel = 2
          }
          currentBlocks.add(block)
        }
      }
      else -> {
        if (currentTitle == null) {
          currentTitle = "Details"
          currentLevel = 2
        }
        currentBlocks.add(block)
      }
    }
  }
  flushSection()

  val lead = leadParagraphs
    .map { it.trim() }
    .filter { it.isNotEmpty() }
    .joinToString("\n\n")
    .ifBlank { null }

  return ParsedMorningReport(
    reportTitle = reportTitle,
    leadSummary = lead,
    sections = sections
  )
}

/**
 * Treats a leading `# Title` as the document title (shown in the Executive Summary card)
 * when either another section heading follows it or the remaining blocks are pure prose.
 */
private fun isDocumentTitleHeading(blocks: List<MarkdownBlock>): Boolean {
  val rest = blocks.drop(1)
  if (rest.isEmpty()) return true
  val hasSubHeading = rest.any { it is MarkdownBlock.Heading && it.level <= 3 }
  if (hasSubHeading) return true
  return rest.all { it is MarkdownBlock.Paragraph || it is MarkdownBlock.HorizontalRule }
}

internal fun isEmptyMorningReport(report: MorningSummary): Boolean {
  if (report.totalTasks > 0 || report.completed > 0 || report.active > 0 || report.failed > 0) {
    return false
  }
  val text = report.summaryText.trim()
  return text.isEmpty() || text.equals("No overnight tasks recorded yet.", ignoreCase = true)
}

internal fun synthesizeMorningSummary(report: MorningSummary): String {
  if (report.totalTasks == 0 && report.completed == 0 && report.active == 0 && report.failed == 0) {
    return "No overnight tasks recorded yet."
  }
  if (report.failed == 0 && report.active == 0 && report.completed > 0) {
    val noun = if (report.completed == 1) "task" else "tasks"
    return "All ${report.completed} overnight $noun completed cleanly with no failures."
  }
  val parts = mutableListOf<String>()
  parts.add("${report.completed} of ${report.totalTasks} tasks completed")
  if (report.active > 0) parts.add("${report.active} active")
  if (report.failed > 0) parts.add("${report.failed} failed")
  return parts.joinToString(" · ") + "."
}

private fun cleanTableCell(raw: String): String =
  raw.replace(HTML_BR_REGEX, " ").trim().ifEmpty { "—" }

/** Stateless Morning Report UI used by [MorningScreen] and Roborazzi screenshot tests. */
@Composable
fun MorningScreenContent(
  report: MorningSummary?,
  loading: Boolean,
  error: String?,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp),
  onDismissError: (() -> Unit)? = null
) {
  var errorDismissed by remember(error) { mutableStateOf(false) }
  var localFullscreen by remember { mutableStateOf<FullscreenMediaContent?>(null) }

  localFullscreen?.let { media ->
    FullscreenMediaDialog(media = media, onDismiss = { localFullscreen = null })
  }

  Column(
    Modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .padding(contentPadding)
  ) {
    MorningReportHeader(onOpenDrawer = onOpenDrawer, onRefresh = onRefresh)

    if (!error.isNullOrBlank() && !errorDismissed) {
      MorningErrorCard(
        message = error,
        onRetry = onRefresh,
        onDismiss = {
          errorDismissed = true
          onDismissError?.invoke()
        },
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
      )
    }

    when {
      loading && report == null -> {
        MorningLoadingCard(
          modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp)
        )
      }
      report != null && isEmptyMorningReport(report) -> {
        MorningEmptyCard(
          onRefresh = onRefresh,
          modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp)
        )
      }
      report != null -> {
        val displayMarkdown = remember(report.summaryText) {
          val raw = report.summaryText
          if (raw.length <= MAX_MORNING_MARKDOWN_CHARS) {
            raw
          } else {
            val kb = (raw.length / 1024).coerceAtLeast(1)
            raw.take(MAX_MORNING_MARKDOWN_CHARS).trimEnd() +
              "\n\n---\n*Report truncated (showing first 16 KB of ~${kb} KB).*"
          }
        }
        val parsed = remember(displayMarkdown) { parseMorningReportSections(displayMarkdown) }
        val executiveSummary = remember(parsed.leadSummary, report) {
          parsed.leadSummary ?: synthesizeMorningSummary(report)
        }

        Column(
          modifier = Modifier
            .weight(1f)
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 12.dp),
          verticalArrangement = Arrangement.spacedBy(14.dp)
        ) {
          ExecutiveSummaryCard(
            report = report,
            reportTitle = parsed.reportTitle,
            summaryMarkdown = executiveSummary
          )

          MorningStatChipsGrid(report = report)

          parsed.sections.forEach { section ->
            MorningSectionCard(
              section = section,
              onOpenFullscreen = { localFullscreen = it }
            )
          }
        }
      }
    }
  }
}

/** Morning report screen wired to GET /api/morning-report. */
@Composable
fun MorningScreen(
  repository: OperatorRepository,
  onOpenDrawer: () -> Unit,
  contentPadding: PaddingValues
) {
  var report by remember { mutableStateOf<MorningSummary?>(null) }
  var loading by remember { mutableStateOf(true) }
  var error by remember { mutableStateOf<String?>(null) }
  val scope = rememberCoroutineScope()

  fun reload(recompile: Boolean = false) {
    loading = true
    error = null
    scope.launch {
      val result = if (recompile) repository.refreshMorningReport() else repository.fetchMorningReport()
      result
        .onSuccess { report = it }
        .onFailure { error = it.message ?: "Failed to load morning report" }
      loading = false
    }
  }

  LaunchedEffect(Unit) { reload(recompile = false) }

  MorningScreenContent(
    report = report,
    loading = loading,
    error = error,
    onOpenDrawer = onOpenDrawer,
    onRefresh = { reload(recompile = true) },
    contentPadding = contentPadding,
    onDismissError = { error = null }
  )
}

@Composable
private fun MorningReportHeader(
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit
) {
  Row(
    Modifier
      .fillMaxWidth()
      .padding(horizontal = 4.dp, vertical = 6.dp),
    verticalAlignment = Alignment.CenterVertically
  ) {
    IconButton(onClick = onOpenDrawer, modifier = Modifier.size(48.dp)) {
      Icon(
        Icons.Default.Menu,
        contentDescription = "Open drawer",
        tint = OperatorPalette.TextPrimary
      )
    }
    Text(
      "Morning Report",
      style = MaterialTheme.typography.titleLarge,
      fontWeight = FontWeight.SemiBold,
      color = OperatorPalette.TextPrimary,
      modifier = Modifier.weight(1f)
    )
    IconButton(onClick = onRefresh, modifier = Modifier.size(48.dp)) {
      Icon(
        Icons.Default.Refresh,
        contentDescription = "Refresh",
        tint = OperatorPalette.TextSecondary
      )
    }
  }
}

@Composable
private fun ExecutiveSummaryCard(
  report: MorningSummary,
  reportTitle: String?,
  summaryMarkdown: String
) {
  val (statusLabel, statusColor) = when {
    report.failed > 0 -> "Needs Attention" to MaterialTheme.colorScheme.error
    report.active > 0 -> "In Progress" to OperatorPalette.Warn
    else -> "All Clear" to OperatorPalette.Accent
  }
  val annotatedSummary = remember(summaryMarkdown) { parseInlineMarkdown(summaryMarkdown) }

  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.AccentSoft,
    border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
    modifier = Modifier
      .fillMaxWidth()
      .testTag("morning_summary_card")
  ) {
    Column(
      modifier = Modifier.padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween
      ) {
        Text(
          text = "SUMMARY",
          style = MaterialTheme.typography.labelMedium.copy(
            letterSpacing = 1.sp,
            fontWeight = FontWeight.SemiBold
          ),
          color = OperatorPalette.Accent
        )
        Surface(
          shape = RoundedCornerShape(percent = 50),
          color = OperatorPalette.Background.copy(alpha = 0.65f),
          border = BorderStroke(1.dp, statusColor.copy(alpha = 0.45f))
        ) {
          Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
          ) {
            Box(
              modifier = Modifier
                .size(6.dp)
                .clip(CircleShape)
                .background(statusColor)
            )
            Text(
              text = statusLabel,
              style = MaterialTheme.typography.labelSmall,
              fontWeight = FontWeight.Medium,
              color = statusColor
            )
          }
        }
      }

      if (!reportTitle.isNullOrBlank()) {
        val annotatedTitle = remember(reportTitle) { parseInlineMarkdown(reportTitle) }
        Text(
          text = annotatedTitle,
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.TextPrimary
        )
      }

      Text(
        text = annotatedSummary,
        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
        color = OperatorPalette.TextPrimary
      )
    }
  }
}

@Composable
private fun MorningStatChipsGrid(report: MorningSummary) {
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .testTag("morning_stat_chips"),
    verticalArrangement = Arrangement.spacedBy(10.dp)
  ) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(10.dp)
    ) {
      MorningStatChip(
        label = "Total",
        count = report.totalTasks,
        accentColor = OperatorPalette.TextPrimary,
        modifier = Modifier
          .weight(1f)
          .testTag("morning_stat_total")
      )
      MorningStatChip(
        label = "Done",
        count = report.completed,
        accentColor = OperatorPalette.Accent,
        modifier = Modifier
          .weight(1f)
          .testTag("morning_stat_done")
      )
    }
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(10.dp)
    ) {
      MorningStatChip(
        label = "Active",
        count = report.active,
        accentColor = OperatorPalette.Warn,
        modifier = Modifier
          .weight(1f)
          .testTag("morning_stat_active")
      )
      MorningStatChip(
        label = "Failed",
        count = report.failed,
        accentColor = MaterialTheme.colorScheme.error,
        modifier = Modifier
          .weight(1f)
          .testTag("morning_stat_failed")
      )
    }
  }
}

@Composable
private fun MorningStatChip(
  label: String,
  count: Int,
  accentColor: Color,
  modifier: Modifier = Modifier
) {
  Surface(
    shape = RoundedCornerShape(14.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier
  ) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 14.dp, vertical = 12.dp),
      verticalArrangement = Arrangement.spacedBy(4.dp)
    ) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)
      ) {
        Box(
          modifier = Modifier
            .size(6.dp)
            .clip(CircleShape)
            .background(accentColor)
        )
        Text(
          text = label.uppercase(),
          style = MaterialTheme.typography.labelSmall.copy(
            letterSpacing = 0.8.sp,
            fontWeight = FontWeight.Medium
          ),
          color = OperatorPalette.TextSecondary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
      }
      Text(
        text = count.toString(),
        style = MaterialTheme.typography.headlineMedium.copy(
          fontWeight = FontWeight.Bold,
          fontFeatureSettings = "tnum"
        ),
        color = accentColor
      )
    }
  }
}

@Composable
private fun MorningSectionCard(
  section: MorningReportSection,
  onOpenFullscreen: (FullscreenMediaContent) -> Unit
) {
  val annotatedTitle = remember(section.title) { parseInlineMarkdown(section.title) }
  val titleStyle = when (section.level) {
    1 -> MaterialTheme.typography.titleMedium
    2 -> MaterialTheme.typography.titleSmall
    else -> MaterialTheme.typography.bodyLarge
  }

  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier
      .fillMaxWidth()
      .testTag("morning_section_card")
  ) {
    Column(modifier = Modifier.fillMaxWidth()) {
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .background(OperatorPalette.CodeHeader)
          .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
      ) {
        Box(
          modifier = Modifier
            .width(3.dp)
            .height(16.dp)
            .clip(RoundedCornerShape(2.dp))
            .background(OperatorPalette.Accent)
        )
        Text(
          text = annotatedTitle,
          style = titleStyle.copy(fontWeight = FontWeight.SemiBold),
          color = OperatorPalette.TextPrimary,
          modifier = Modifier.weight(1f)
        )
      }

      if (section.blocks.isNotEmpty()) {
        HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .padding(16.dp),
          verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
          section.blocks.forEach { block ->
            MorningSectionBlock(
              block = block,
              onOpenFullscreen = onOpenFullscreen
            )
          }
        }
      }
    }
  }
}

@Composable
private fun MorningSectionBlock(
  block: MarkdownBlock,
  onOpenFullscreen: (FullscreenMediaContent) -> Unit
) {
  when (block) {
    is MarkdownBlock.Heading -> {
      val annotated = remember(block.text) { parseInlineMarkdown(block.text) }
      Text(
        text = annotated,
        style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold),
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.fillMaxWidth()
      )
    }
    is MarkdownBlock.Paragraph -> {
      val annotated = remember(block.text) { parseInlineMarkdown(block.text) }
      Text(
        text = annotated,
        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.fillMaxWidth()
      )
    }
    is MarkdownBlock.BulletItem -> {
      val annotated = remember(block.text) { parseInlineMarkdown(block.text) }
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .padding(start = (block.indent * 14).dp),
        verticalAlignment = Alignment.Top
      ) {
        Text(
          text = "•",
          style = MaterialTheme.typography.bodyMedium,
          color = OperatorPalette.Accent,
          modifier = Modifier.width(16.dp)
        )
        Text(
          text = annotated,
          style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
          color = OperatorPalette.TextPrimary,
          modifier = Modifier.weight(1f)
        )
      }
    }
    is MarkdownBlock.OrderedItem -> {
      val annotated = remember(block.text) { parseInlineMarkdown(block.text) }
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .padding(start = (block.indent * 14).dp),
        verticalAlignment = Alignment.Top
      ) {
        Text(
          text = "${block.number}.",
          style = MaterialTheme.typography.bodyMedium,
          color = OperatorPalette.TextSecondary,
          modifier = Modifier.widthIn(min = 22.dp)
        )
        Spacer(Modifier.width(4.dp))
        Text(
          text = annotated,
          style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
          color = OperatorPalette.TextPrimary,
          modifier = Modifier.weight(1f)
        )
      }
    }
    is MarkdownBlock.BlockQuote -> {
      val annotated = remember(block.text) { parseInlineMarkdown(block.text) }
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .height(IntrinsicSize.Min)
      ) {
        Box(
          modifier = Modifier
            .width(3.dp)
            .fillMaxHeight()
            .background(OperatorPalette.AccentBorder, RoundedCornerShape(2.dp))
        )
        Spacer(Modifier.width(10.dp))
        Text(
          text = annotated,
          style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 21.sp),
          color = OperatorPalette.TextSecondary,
          modifier = Modifier
            .weight(1f)
            .padding(vertical = 2.dp)
        )
      }
    }
    is MarkdownBlock.Table -> {
      MorningTableRowCards(headers = block.headers, rows = block.rows)
    }
    is MarkdownBlock.CodeBlock -> {
      CodeBlockCard(language = block.language, code = block.code)
    }
    is MarkdownBlock.SvgBlock -> {
      SvgRenderCard(
        svgXml = block.svgXml,
        title = if (block.language.isNullOrBlank()) "SVG" else block.language.uppercase(),
        onOpenFullscreen = onOpenFullscreen
      )
    }
    is MarkdownBlock.ImageBlock -> {
      MarkdownImageCard(
        alt = block.alt,
        url = block.url,
        onOpenFullscreen = onOpenFullscreen
      )
    }
    is MarkdownBlock.DiagramBlock -> {
      MermaidOrDiagramCard(
        language = block.language,
        code = block.code,
        diagramType = block.diagramType,
        onOpenFullscreen = onOpenFullscreen
      )
    }
    is MarkdownBlock.Callout -> {
      CalloutCard(type = block.type, title = block.title, body = block.body)
    }
    is MarkdownBlock.ChecklistItem -> {
      ChecklistItemRow(indent = block.indent, checked = block.checked, text = block.text)
    }
    is MarkdownBlock.Collapsible -> {
      CollapsibleCard(
        summary = block.summary,
        body = block.body,
        initiallyOpen = block.initiallyOpen,
        onOpenFullscreen = onOpenFullscreen
      )
    }
    is MarkdownBlock.ChartBlock -> {
      RichChartCard(spec = block.spec, rawCode = block.code)
    }
    is MarkdownBlock.DiffBlock -> {
      DiffBlockCard(code = block.code)
    }
    is MarkdownBlock.MathBlock -> {
      MathBlockCard(latex = block.latex)
    }
    is MarkdownBlock.LinkPreview -> {
      LinkPreviewCard(title = block.title, url = block.url, domain = block.domain)
    }
    is MarkdownBlock.ImageGallery -> {
      ImageGalleryCard(images = block.images, onOpenFullscreen = onOpenFullscreen)
    }
    MarkdownBlock.HorizontalRule -> {
      HorizontalDivider(
        thickness = 0.5.dp,
        color = OperatorPalette.Hairline,
        modifier = Modifier.padding(vertical = 2.dp)
      )
    }
  }
}

/**
 * Renders a markdown table as stacked, mobile-friendly OLED row cards
 * (`Header` -> `Value` pairs per row) rather than raw pipe syntax.
 */
@Composable
private fun MorningTableRowCards(
  headers: List<String>,
  rows: List<List<String>>
) {
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .testTag("morning_table_cards"),
    verticalArrangement = Arrangement.spacedBy(8.dp)
  ) {
    if (rows.isEmpty()) {
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = OperatorPalette.SurfaceHigh,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier.fillMaxWidth()
      ) {
        Text(
          text = "No entries recorded.",
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextSecondary,
          modifier = Modifier.padding(12.dp)
        )
      }
      return
    }

    rows.forEach { row ->
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = OperatorPalette.SurfaceHigh,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier
          .fillMaxWidth()
          .testTag("morning_table_row_card")
      ) {
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .padding(12.dp),
          verticalArrangement = Arrangement.spacedBy(6.dp)
        ) {
          headers.forEachIndexed { colIndex, header ->
            val rawCell = row.getOrElse(colIndex) { "" }
            val cleanedCell = remember(rawCell) { cleanTableCell(rawCell) }
            val annotatedValue = remember(cleanedCell) { parseInlineMarkdown(cleanedCell) }
            val labelText = remember(header) { header.trim().ifEmpty { "Field ${colIndex + 1}" } }

            if (colIndex > 0) {
              HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline.copy(alpha = 0.6f))
            }
            Row(
              modifier = Modifier.fillMaxWidth(),
              verticalAlignment = Alignment.Top,
              horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
              Text(
                text = labelText,
                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                color = OperatorPalette.TextSecondary,
                modifier = Modifier.widthIn(min = 74.dp, max = 104.dp)
              )
              Text(
                text = annotatedValue,
                style = MaterialTheme.typography.bodySmall.copy(lineHeight = 19.sp),
                color = OperatorPalette.TextPrimary,
                modifier = Modifier.weight(1f)
              )
            }
          }
        }
      }
    }
  }
}

@Composable
private fun MorningLoadingCard(modifier: Modifier = Modifier) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier
      .fillMaxWidth()
      .testTag("morning_loading_card")
  ) {
    Row(
      modifier = Modifier.padding(18.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(14.dp)
    ) {
      CircularProgressIndicator(
        modifier = Modifier.size(20.dp),
        strokeWidth = 2.dp,
        color = OperatorPalette.Accent
      )
      Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
          text = "Loading morning report…",
          style = MaterialTheme.typography.titleSmall,
          color = OperatorPalette.TextPrimary
        )
        Text(
          text = "Fetching overnight summary and task metrics.",
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextSecondary
        )
      }
    }
  }
}

@Composable
private fun MorningErrorCard(
  message: String,
  onRetry: () -> Unit,
  onDismiss: () -> Unit,
  modifier: Modifier = Modifier
) {
  Surface(
    shape = RoundedCornerShape(14.dp),
    color = MaterialTheme.colorScheme.errorContainer,
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.5f)),
    modifier = modifier
      .fillMaxWidth()
      .testTag("morning_error_card")
  ) {
    Column(
      modifier = Modifier.padding(14.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      Text(
        text = "Unable to load report",
        style = MaterialTheme.typography.titleSmall,
        fontWeight = FontWeight.SemiBold,
        color = MaterialTheme.colorScheme.onErrorContainer
      )
      Text(
        text = message,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onErrorContainer
      )
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.End
      ) {
        TextButton(onClick = onDismiss) {
          Text("Dismiss", color = MaterialTheme.colorScheme.onErrorContainer)
        }
        Spacer(Modifier.width(4.dp))
        OutlinedButton(
          onClick = onRetry,
          border = BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.6f))
        ) {
          Text("Retry", color = MaterialTheme.colorScheme.onErrorContainer)
        }
      }
    }
  }
}

@Composable
private fun MorningEmptyCard(
  onRefresh: () -> Unit,
  modifier: Modifier = Modifier
) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier
      .fillMaxWidth()
      .testTag("morning_empty_card")
  ) {
    Column(
      modifier = Modifier.padding(20.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      Text(
        text = "No overnight tasks yet",
        style = MaterialTheme.typography.titleMedium,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary
      )
      Text(
        text = "When overnight runs finish, your executive summary, task metrics, and artifacts will appear here.",
        style = MaterialTheme.typography.bodySmall.copy(lineHeight = 20.sp),
        color = OperatorPalette.TextSecondary
      )
      Spacer(Modifier.height(4.dp))
      OutlinedButton(
        onClick = onRefresh,
        border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
      ) {
        Text("Refresh", color = OperatorPalette.Accent)
      }
    }
  }
}
