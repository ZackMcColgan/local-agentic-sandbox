package com.operator.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.operator.android.data.Session
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset

/** Hard cap on a derived row title before the UI ellipsis takes over. */
const val TITLE_MAX_CHARS = 60

/** True when the server status marks a thread as actively running. */
fun isRunningStatus(status: String): Boolean =
  status.lowercase() in RUNNING_STATUSES

private val RUNNING_STATUSES = setOf("running", "active", "streaming", "in_progress", "queued", "planning")

/**
 * Row title for a session: the first line of the stored title/prompt, truncated
 * to 60 characters when longer (the UI ellipses the remainder). Placeholder
 * titles fall back to a trimmed session id.
 */
fun sessionTitle(session: Session): String {
  val firstLine = session.title.lineSequence().firstOrNull()?.trim().orEmpty()
  val base = firstLine.ifBlank { session.id.trim() }
  if (base.length <= TITLE_MAX_CHARS) return base
  val boundary = base.lastIndexOf(' ', TITLE_MAX_CHARS)
  val cut = if (boundary > 0) base.take(boundary) else base.take(TITLE_MAX_CHARS)
  return cut.trim()
}

/**
 * Relative timestamp for a recents row ("now", "5m ago", "3h ago", "2d ago"),
 * anchored at [nowMillis] so tests and goldens stay deterministic. Unknown or
 * unparsable stamps fall back to the previous raw label.
 */
fun relativeTime(updatedAt: String?, nowMillis: Long): String {
  if (updatedAt.isNullOrBlank()) return updatedAt ?: "—"
  val instant = runCatching { Instant.parse(updatedAt) }.getOrNull()
    ?: runCatching {
      LocalDateTime.parse(updatedAt.replace("T", " ").substringBefore("."))
        .toInstant(ZoneOffset.UTC)
    }.getOrNull()
    ?: return updatedAt
  // Epoch-milli arithmetic instead of Duration: avoids java.time.Duration
  // methods that lint flags as API 31 (minSdk is 26, no desugaring).
  val seconds = (nowMillis - instant.toEpochMilli()) / 1000L
  return when {
    seconds < 60 -> "now"
    seconds < 3_600 -> "${seconds / 60}m ago"
    seconds < 86_400 -> "${seconds / 3_600}h ago"
    else -> "${seconds / 86_400}d ago"
  }
}

/**
 * Header pill showing the live context token count; rendered only when the backend
 * reports usage (null context tokens keeps the header clean).
 */
@Composable
fun ContextTokensPill(tokens: Long, modifier: Modifier = Modifier) {
  Surface(
    shape = RoundedCornerShape(percent = 50),
    color = OperatorPalette.SurfaceHigh,
    modifier = modifier
  ) {
    Text(
      "ctx ${tokens / 1000}k",
      style = MaterialTheme.typography.labelMedium,
      color = OperatorPalette.TextSecondary,
      modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
    )
  }
}

/**
 * Collapsible "Thought" chip: a one-line summary that expands to the reasoning
 * detail when tapped. [expanded] is owned by the caller.
 */
@Composable
fun ThoughtChip(
  summary: String,
  detail: String,
  expanded: Boolean,
  onToggle: () -> Unit,
  modifier: Modifier = Modifier
) {
  Column(modifier.fillMaxWidth()) {
    Surface(
      shape = RoundedCornerShape(percent = 50),
      color = OperatorPalette.SurfaceHigh,
      modifier = Modifier.clickable(onClick = onToggle)
    ) {
      Text(
        (if (expanded) "▾" else "▸") + " Thought: $summary",
        style = MaterialTheme.typography.labelMedium,
        color = OperatorPalette.TextSecondary,
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
      )
    }
    if (expanded) {
      Text(
        detail,
        style = MaterialTheme.typography.bodySmall,
        color = OperatorPalette.TextSecondary,
        modifier = Modifier.padding(top = 6.dp)
      )
    }
  }
}

/**
 * One tool phase row: status glyph (✓ done, • running), the tool name, and a
 * trailing detail such as a call count ("4 calls") or diff stat ("+12 -3").
 */
@Composable
fun ToolPhaseRow(
  tool: String,
  detail: String,
  done: Boolean,
  modifier: Modifier = Modifier
) {
  Row(modifier.fillMaxWidth().padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
    Text(
      if (done) "✓" else "•",
      style = MaterialTheme.typography.labelMedium,
      color = if (done) OperatorPalette.Accent else OperatorPalette.Warn
    )
    Spacer(Modifier.width(8.dp))
    Text(tool, style = MaterialTheme.typography.labelLarge, color = OperatorPalette.TextPrimary)
    Spacer(Modifier.width(8.dp))
    Text(detail, style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary)
  }
}

/**
 * Token footer under the transcript: throughput, context size, and cache-hit
 * stats. Rendered only when the backend supplies at least one stat ([parts] empty
 * hides the footer entirely).
 */
@Composable
fun TokenFooter(parts: List<String>, modifier: Modifier = Modifier) {
  if (parts.isEmpty()) return
  Text(
    parts.joinToString(" · "),
    style = MaterialTheme.typography.labelSmall,
    color = OperatorPalette.TextSecondary,
    modifier = modifier.padding(horizontal = 16.dp, vertical = 4.dp)
  )
}

/** "Latest" pill that jumps the feed back to the newest message. */
@Composable
fun LatestPill(onClick: () -> Unit, modifier: Modifier = Modifier) {
  Surface(
    shape = RoundedCornerShape(percent = 50),
    color = OperatorPalette.AccentSoft,
    modifier = modifier.clickable(onClick = onClick)
  ) {
    Text(
      "↓ Latest",
      style = MaterialTheme.typography.labelSmall,
      color = OperatorPalette.Accent,
      modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
    )
  }
}

/**
 * Text input row. [compact] pins the field to a single line at [compactHeight]
 * (composer use); the default Material3 sizing is kept for search use so existing
 * callers render unchanged. [compact] also caps the field at one line so no
 * multi-line growth is possible.
 */
@Composable
fun SearchField(
  value: String,
  onValueChange: (String) -> Unit,
  placeholder: String,
  compact: Boolean = false,
  compactHeight: Dp = 40.dp,
  modifier: Modifier = Modifier
) {
  TextField(
    value = value,
    onValueChange = onValueChange,
    placeholder = { Text(placeholder, color = OperatorPalette.TextSecondary) },
    singleLine = true,
    modifier = if (compact) {
      modifier.fillMaxWidth().height(compactHeight)
    } else {
      modifier.fillMaxWidth()
    },
    textStyle = MaterialTheme.typography.bodyMedium.copy(color = OperatorPalette.TextPrimary),
    colors = TextFieldDefaults.colors(
      focusedContainerColor = Color.Transparent,
      unfocusedContainerColor = Color.Transparent,
      disabledContainerColor = Color.Transparent,
      focusedTextColor = OperatorPalette.TextPrimary,
      unfocusedTextColor = OperatorPalette.TextPrimary,
      cursorColor = OperatorPalette.Accent,
      focusedIndicatorColor = Color.Transparent,
      unfocusedIndicatorColor = Color.Transparent
    )
  )
}

/** Colour for a recents status dot: green running, amber needs input, red failed. */
@Composable
fun statusDotColor(status: String): Color = when {
  status.equals("failed", ignoreCase = true) -> MaterialTheme.colorScheme.error
  status.equals("needs_input", ignoreCase = true) ||
    status.equals("blocked", ignoreCase = true) ||
    status.equals("paused", ignoreCase = true) -> OperatorPalette.Warn
  isRunningStatus(status) -> OperatorPalette.Accent
  else -> OperatorPalette.TextSecondary
}

/** The small round status dot that prefixes a recents row. */
@Composable
fun StatusDot(status: String, modifier: Modifier = Modifier) {
  Box(
    modifier
      .size(8.dp)
      .clip(CircleShape)
      .background(statusDotColor(status))
  )
}

/** Selectable recents filter pill; the selected pill takes the emerald accent. */
@Composable
fun FilterChip(label: String, selected: Boolean, onClick: () -> Unit) {
  Surface(
    shape = RoundedCornerShape(percent = 50),
    color = if (selected) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
    modifier = Modifier.clickable(onClick = onClick)
  ) {
    Text(
      label,
      style = MaterialTheme.typography.labelMedium,
      color = if (selected) OperatorPalette.Accent else OperatorPalette.TextSecondary,
      modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
    )
  }
}

/**
 * Tappable recents row: status dot, one-line truncated title, relative-time
 * subtitle, and a pin badge for pinned threads. [nowMillis] anchors the
 * relative timestamp so tests and goldens stay deterministic.
 */
@Composable
fun RecentsCard(
  session: Session,
  onOpen: () -> Unit,
  nowMillis: Long = System.currentTimeMillis()
) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.SurfaceHigh,
    modifier = Modifier
      .fillMaxWidth()
      .clickable(onClick = onOpen)
  ) {
    Row(
      Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      StatusDot(session.status)
      Spacer(Modifier.width(10.dp))
      Column(Modifier.weight(1f)) {
        Text(
          sessionTitle(session),
          style = MaterialTheme.typography.titleSmall,
          color = OperatorPalette.TextPrimary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
        Text(
          relativeTime(session.updatedAt, nowMillis),
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextSecondary
        )
      }
      if (session.pinned) {
        Text(
          "Pinned",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.Accent,
          modifier = Modifier.padding(start = 8.dp)
        )
      }
    }
  }
}