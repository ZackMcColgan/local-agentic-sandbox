package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.operator.android.data.MessageDiff
import kotlinx.coroutines.delay

private val DiffAddBg = Color(0x2110B981)
private val DiffAddFg = Color(0xFF34D399)
private val DiffDelBg = Color(0x1FF87171)
private val DiffDelFg = Color(0xFFF87171)
private val DiffHunkBg = Color(0xFF1F2421)

/** Artifact payload opened inside the OLED bottom sheet. */
sealed class SheetArtifact {
  abstract val title: String

  data class Diff(
    override val title: String = "Changes",
    val files: List<MessageDiff>
  ) : SheetArtifact()

  data class Code(
    override val title: String,
    val language: String,
    val content: String
  ) : SheetArtifact()

  data class FilePreview(
    override val title: String,
    val path: String,
    val content: String
  ) : SheetArtifact()
}

internal enum class DiffRowKind { ADD, DEL, HUNK, META, CONTEXT }

internal data class DiffRow(
  val kind: DiffRowKind,
  val text: String,
  val lineNumber: Int? = null
)

/** Extracts basename from either POSIX or Windows paths (e.g. `D:\repo\foo.kt` -> `foo.kt`). */
internal fun diffBasename(path: String): String {
  val parts = path.split('/', '\\').filter { it.isNotBlank() }
  return parts.lastOrNull() ?: path.ifBlank { "file" }
}

/** Counts added (+) and removed (-) lines in a unified diff, excluding +++ / --- file headers. */
internal fun countDiffLines(diff: String): Pair<Int, Int> {
  var added = 0
  var removed = 0
  for (line in diff.lineSequence()) {
    when {
      line.startsWith("+++") || line.startsWith("---") -> Unit
      line.startsWith("+") -> added++
      line.startsWith("-") -> removed++
    }
  }
  return added to removed
}

/** Parses unified diff text into color-coded rows with line numbers. */
internal fun parseDiffRows(diff: String): List<DiffRow> {
  val rows = mutableListOf<DiffRow>()
  var oldLine = 0
  var newLine = 0
  val hunkRegex = Regex("""^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@""")

  for (raw in diff.lineSequence()) {
    val hunkMatch = hunkRegex.find(raw)
    when {
      hunkMatch != null -> {
        oldLine = hunkMatch.groupValues[1].toIntOrNull() ?: 0
        newLine = hunkMatch.groupValues[2].toIntOrNull() ?: 0
        rows.add(DiffRow(DiffRowKind.HUNK, raw, null))
      }
      raw.startsWith("diff --git") || raw.startsWith("index ") ||
        raw.startsWith("+++") || raw.startsWith("---") -> {
        rows.add(DiffRow(DiffRowKind.META, raw, null))
      }
      raw.startsWith("+") -> {
        val lineNo = if (newLine > 0) newLine++ else null
        rows.add(DiffRow(DiffRowKind.ADD, raw.drop(1), lineNo))
      }
      raw.startsWith("-") -> {
        val lineNo = if (oldLine > 0) oldLine++ else null
        rows.add(DiffRow(DiffRowKind.DEL, raw.drop(1), lineNo))
      }
      else -> {
        val lineNo = if (newLine > 0) {
          oldLine++
          newLine++
        } else null
        val display = if (raw.startsWith(" ")) raw.drop(1) else raw
        rows.add(DiffRow(DiffRowKind.CONTEXT, display, lineNo))
      }
    }
  }
  return rows
}

/** Resolves effective added/removed counts for a [MessageDiff]. */
internal fun effectiveDiffCounts(item: MessageDiff): Pair<Int, Int> {
  if (item.addedLines > 0 || item.removedLines > 0) return item.addedLines to item.removedLines
  return countDiffLines(item.diff)
}

/**
 * Compact inline door card rendered inside assistant bubbles that carry unified diffs:
 * "N files changed · +A −R" with a "View diff ›" action opening [ArtifactSheetContent].
 */
@Composable
internal fun ArtifactDiffDoorCard(
  diffs: List<MessageDiff>,
  onOpen: () -> Unit,
  modifier: Modifier = Modifier
) {
  if (diffs.isEmpty()) return
  val totals = remember(diffs) {
    var added = 0
    var removed = 0
    diffs.forEach { item ->
      val (a, r) = effectiveDiffCounts(item)
      added += a
      removed += r
    }
    added to removed
  }
  val fileLabel = if (diffs.size == 1) "1 file changed" else "${diffs.size} files changed"

  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier
      .fillMaxWidth()
      .clickable(onClick = onOpen)
  ) {
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .defaultMinSize(minHeight = 48.dp)
        .padding(horizontal = 12.dp, vertical = 10.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      Column(Modifier.weight(1f)) {
        Text(
          fileLabel,
          style = MaterialTheme.typography.labelLarge,
          fontFamily = FontFamily.Monospace,
          fontWeight = FontWeight.Medium,
          color = OperatorPalette.TextPrimary
        )
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          Text(
            "+${totals.first}",
            style = MaterialTheme.typography.labelSmall,
            fontFamily = FontFamily.Monospace,
            color = DiffAddFg
          )
          Text(
            "−${totals.second}",
            style = MaterialTheme.typography.labelSmall,
            fontFamily = FontFamily.Monospace,
            color = DiffDelFg
          )
        }
      }
      Text(
        "View diff ›",
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.Accent
      )
    }
  }
}

/**
 * OLED bottom sheet for inspecting diffs, code blocks, or generated workspace files
 * without leaving the chat transcript.
 */
@Composable
internal fun ArtifactSheetContent(
  artifact: SheetArtifact,
  onDone: () -> Unit,
  modifier: Modifier = Modifier
) {
  val clipboard = LocalClipboardManager.current
  var copied by remember(artifact) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1_500L)
      copied = false
    }
  }

  Column(
    modifier = modifier
      .fillMaxWidth()
      .padding(horizontal = 16.dp)
      .padding(bottom = 24.dp),
    verticalArrangement = Arrangement.spacedBy(10.dp)
  ) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically
    ) {
      Text(
        artifact.title,
        style = MaterialTheme.typography.titleMedium,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f)
      )
      TextButton(
        onClick = {
          val text = when (artifact) {
            is SheetArtifact.Diff -> artifact.files.joinToString("\n") { it.diff }
            is SheetArtifact.Code -> artifact.content
            is SheetArtifact.FilePreview -> artifact.content
          }
          clipboard.setText(AnnotatedString(text))
          copied = true
        }
      ) {
        Text(
          if (copied) "Copied" else "Copy",
          color = OperatorPalette.TextSecondary,
          fontWeight = FontWeight.Medium
        )
      }
      TextButton(onClick = onDone) {
        Text("Done", color = OperatorPalette.Accent, fontWeight = FontWeight.SemiBold)
      }
    }

    HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

    when (artifact) {
      is SheetArtifact.Diff -> DiffArtifactBody(artifact.files)
      is SheetArtifact.Code -> CodeArtifactBody(artifact.language, artifact.content)
      is SheetArtifact.FilePreview -> CodeArtifactBody(artifact.path, artifact.content)
    }
  }
}

@Composable
private fun DiffArtifactBody(files: List<MessageDiff>) {
  if (files.isEmpty()) {
    Text(
      "No diff lines available.",
      style = MaterialTheme.typography.bodySmall,
      color = OperatorPalette.TextSecondary
    )
    return
  }
  var selectedIndex by remember(files) { mutableIntStateOf(0) }
  val safeIndex = selectedIndex.coerceIn(0, files.lastIndex)
  val activeFile = files[safeIndex]
  val rows = remember(activeFile) { parseDiffRows(activeFile.diff) }

  // Multi-file selector strip
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .horizontalScroll(rememberScrollState()),
    horizontalArrangement = Arrangement.spacedBy(8.dp)
  ) {
    files.forEachIndexed { idx, file ->
      val selected = idx == safeIndex
      val (added, removed) = effectiveDiffCounts(file)
      Surface(
        shape = RoundedCornerShape(10.dp),
        color = if (selected) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
        border = BorderStroke(
          1.dp,
          if (selected) OperatorPalette.AccentBorder else OperatorPalette.Hairline
        ),
        modifier = Modifier
          .defaultMinSize(minHeight = 40.dp)
          .clickable { selectedIndex = idx }
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
          Text(
            diffBasename(file.path),
            style = MaterialTheme.typography.labelMedium,
            fontFamily = FontFamily.Monospace,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = if (selected) OperatorPalette.TextPrimary else OperatorPalette.TextSecondary
          )
          Text(
            "+$added −$removed",
            style = MaterialTheme.typography.labelSmall,
            fontFamily = FontFamily.Monospace,
            color = OperatorPalette.TextSecondary
          )
        }
      }
    }
  }

  Text(
    activeFile.path,
    style = MaterialTheme.typography.labelSmall,
    fontFamily = FontFamily.Monospace,
    color = OperatorPalette.TextSecondary,
    maxLines = 1,
    overflow = TextOverflow.Ellipsis
  )

  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.Background,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier
      .fillMaxWidth()
      .heightIn(min = 120.dp, max = 420.dp)
  ) {
    Column(
      modifier = Modifier
        .verticalScroll(rememberScrollState())
        .horizontalScroll(rememberScrollState())
        .padding(vertical = 6.dp)
    ) {
      rows.forEach { row ->
        val bg = when (row.kind) {
          DiffRowKind.ADD -> DiffAddBg
          DiffRowKind.DEL -> DiffDelBg
          DiffRowKind.HUNK -> DiffHunkBg
          else -> Color.Transparent
        }
        val sign = when (row.kind) {
          DiffRowKind.ADD -> "+"
          DiffRowKind.DEL -> "−"
          else -> " "
        }
        val signColor = when (row.kind) {
          DiffRowKind.ADD -> DiffAddFg
          DiffRowKind.DEL -> DiffDelFg
          else -> OperatorPalette.TextSecondary
        }
        val textColor = when (row.kind) {
          DiffRowKind.META -> OperatorPalette.TextSecondary
          DiffRowKind.HUNK -> OperatorPalette.Accent
          else -> OperatorPalette.TextPrimary
        }
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .background(bg)
            .padding(horizontal = 8.dp, vertical = 1.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            row.lineNumber?.toString()?.padStart(4) ?: "    ",
            fontFamily = FontFamily.Monospace,
            fontSize = 11.sp,
            color = OperatorPalette.TextSecondary
          )
          Spacer(Modifier.width(6.dp))
          Text(
            sign,
            fontFamily = FontFamily.Monospace,
            fontSize = 11.sp,
            fontWeight = FontWeight.Bold,
            color = signColor
          )
          Spacer(Modifier.width(6.dp))
          Text(
            row.text,
            fontFamily = FontFamily.Monospace,
            fontSize = 11.sp,
            color = textColor,
            softWrap = false
          )
        }
      }
    }
  }
}

@Composable
private fun CodeArtifactBody(subtitle: String, content: String) {
  if (subtitle.isNotBlank()) {
    Text(
      subtitle,
      style = MaterialTheme.typography.labelSmall,
      fontFamily = FontFamily.Monospace,
      color = OperatorPalette.TextSecondary
    )
  }
  val lines = remember(content) { content.lines() }
  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.Background,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier
      .fillMaxWidth()
      .heightIn(min = 120.dp, max = 420.dp)
  ) {
    Column(
      modifier = Modifier
        .verticalScroll(rememberScrollState())
        .horizontalScroll(rememberScrollState())
        .padding(vertical = 8.dp, horizontal = 10.dp)
    ) {
      lines.forEachIndexed { idx, line ->
        Row(verticalAlignment = Alignment.CenterVertically) {
          Text(
            (idx + 1).toString().padStart(4),
            fontFamily = FontFamily.Monospace,
            fontSize = 11.sp,
            color = OperatorPalette.TextSecondary
          )
          Spacer(Modifier.width(10.dp))
          Text(
            line,
            fontFamily = FontFamily.Monospace,
            fontSize = 11.sp,
            color = OperatorPalette.TextPrimary,
            softWrap = false
          )
        }
      }
    }
  }
  Spacer(Modifier.height(4.dp))
}
