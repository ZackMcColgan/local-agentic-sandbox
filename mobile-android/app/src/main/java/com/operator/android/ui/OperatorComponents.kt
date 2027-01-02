package com.operator.android.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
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
 * reports positive usage (null or non-positive context tokens keeps the header clean).
 */
@Composable
fun ContextTokensPill(
  tokens: Long,
  modifier: Modifier = Modifier,
  onClick: (() -> Unit)? = null
) {
  if (tokens <= 0L) return
  val pillModifier = if (onClick != null) modifier.clickable(onClick = onClick) else modifier
  Surface(
    shape = RoundedCornerShape(percent = 50),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = pillModifier
  ) {
    Text(
      "ctx ${formatTokenCount(tokens)}",
      style = MaterialTheme.typography.labelSmall,
      color = OperatorPalette.TextSecondary,
      modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
    )
  }
}

/** Lightweight Material-style vector icons for the compact composer bar. */
object OperatorIcons {
  val Add: ImageVector by lazy {
    ImageVector.Builder(
      name = "Add",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(
        fill = SolidColor(Color.Black),
        pathFillType = PathFillType.NonZero
      ) {
        moveTo(19f, 13f)
        horizontalLineTo(13f)
        verticalLineTo(19f)
        horizontalLineTo(11f)
        verticalLineTo(13f)
        horizontalLineTo(5f)
        verticalLineTo(11f)
        horizontalLineTo(11f)
        verticalLineTo(5f)
        horizontalLineTo(13f)
        verticalLineTo(11f)
        horizontalLineTo(19f)
        verticalLineTo(13f)
        close()
      }
    }.build()
  }

  val Attach: ImageVector by lazy {
    ImageVector.Builder(
      name = "Attach",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(
        fill = SolidColor(Color.Black),
        pathFillType = PathFillType.NonZero
      ) {
        moveTo(16.5f, 6f)
        verticalLineTo(17.5f)
        curveTo(16.5f, 19.71f, 14.71f, 21.5f, 12.5f, 21.5f)
        reflectiveCurveTo(8.5f, 19.71f, 8.5f, 17.5f)
        verticalLineTo(5f)
        curveTo(8.5f, 3.62f, 9.62f, 2.5f, 11f, 2.5f)
        reflectiveCurveTo(13.5f, 3.62f, 13.5f, 5f)
        verticalLineTo(15.5f)
        curveTo(13.5f, 16.05f, 13.05f, 16.5f, 12.5f, 16.5f)
        reflectiveCurveTo(11.5f, 16.05f, 11.5f, 15.5f)
        verticalLineTo(6f)
        horizontalLineTo(10f)
        verticalLineTo(15.5f)
        curveTo(10f, 16.88f, 11.12f, 18f, 12.5f, 18f)
        reflectiveCurveTo(15f, 16.88f, 15f, 15.5f)
        verticalLineTo(5f)
        curveTo(15f, 2.79f, 13.21f, 1f, 11f, 1f)
        reflectiveCurveTo(7f, 2.79f, 7f, 5f)
        verticalLineTo(17.5f)
        curveTo(7f, 20.54f, 9.46f, 23f, 12.5f, 23f)
        reflectiveCurveTo(18f, 20.54f, 18f, 17.5f)
        verticalLineTo(6f)
        horizontalLineTo(16.5f)
        close()
      }
    }.build()
  }

  val Mic: ImageVector by lazy {
    ImageVector.Builder(
      name = "Mic",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(
        fill = SolidColor(Color.Black),
        pathFillType = PathFillType.NonZero
      ) {
        moveTo(12f, 14f)
        curveTo(13.66f, 14f, 15f, 12.66f, 15f, 11f)
        verticalLineTo(5f)
        curveTo(15f, 3.34f, 13.66f, 2f, 12f, 2f)
        reflectiveCurveTo(9f, 3.34f, 9f, 5f)
        verticalLineTo(11f)
        curveTo(9f, 12.66f, 10.34f, 14f, 12f, 14f)
        close()
        moveTo(17.3f, 11f)
        curveTo(17.3f, 14f, 14.76f, 16.1f, 12f, 16.1f)
        reflectiveCurveTo(6.7f, 14f, 6.7f, 11f)
        horizontalLineTo(5f)
        curveTo(5f, 14.41f, 7.72f, 17.23f, 11f, 17.72f)
        verticalLineTo(21f)
        horizontalLineTo(13f)
        verticalLineTo(17.72f)
        curveTo(16.28f, 17.23f, 19f, 14.41f, 19f, 11f)
        horizontalLineTo(17.3f)
        close()
      }
    }.build()
  }

  val Send: ImageVector by lazy {
    ImageVector.Builder(
      name = "Send",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(
        fill = SolidColor(Color.Black),
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round,
        pathFillType = PathFillType.NonZero
      ) {
        moveTo(2.01f, 21f)
        lineTo(23f, 12f)
        lineTo(2.01f, 3f)
        lineTo(2f, 10f)
        lineTo(17f, 12f)
        lineTo(2f, 14f)
        lineTo(2.01f, 21f)
        close()
      }
    }.build()
  }

  /** Monochrome drawer icon: Chat bubble. */
  val NavChat: ImageVector by lazy {
    ImageVector.Builder(
      name = "NavChat",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(20f, 2f)
        horizontalLineTo(4f)
        curveTo(2.9f, 2f, 2f, 2.9f, 2f, 4f)
        verticalLineTo(22f)
        lineTo(6f, 18f)
        horizontalLineTo(20f)
        curveTo(21.1f, 18f, 22f, 17.1f, 22f, 16f)
        verticalLineTo(4f)
        curveTo(22f, 2.9f, 21.1f, 2f, 20f, 2f)
        close()
        moveTo(20f, 16f)
        horizontalLineTo(5.17f)
        lineTo(4f, 17.17f)
        verticalLineTo(4f)
        horizontalLineTo(20f)
        verticalLineTo(16f)
        close()
      }
    }.build()
  }

  /** Monochrome drawer icon: Board columns. */
  val NavBoard: ImageVector by lazy {
    ImageVector.Builder(
      name = "NavBoard",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(4f, 4f)
        horizontalLineTo(9f)
        verticalLineTo(20f)
        horizontalLineTo(4f)
        close()
        moveTo(10.5f, 4f)
        horizontalLineTo(15.5f)
        verticalLineTo(15f)
        horizontalLineTo(10.5f)
        close()
        moveTo(17f, 4f)
        horizontalLineTo(20f)
        verticalLineTo(18f)
        horizontalLineTo(17f)
        close()
      }
    }.build()
  }

  /** Monochrome drawer icon: Morning sun. */
  val NavMorning: ImageVector by lazy {
    ImageVector.Builder(
      name = "NavMorning",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(12f, 7f)
        curveTo(9.24f, 7f, 7f, 9.24f, 7f, 12f)
        reflectiveCurveTo(9.24f, 17f, 12f, 17f)
        reflectiveCurveTo(17f, 14.76f, 17f, 12f)
        reflectiveCurveTo(14.76f, 7f, 12f, 7f)
        close()
        moveTo(11f, 2f)
        horizontalLineTo(13f)
        verticalLineTo(5f)
        horizontalLineTo(11f)
        close()
        moveTo(11f, 19f)
        horizontalLineTo(13f)
        verticalLineTo(22f)
        horizontalLineTo(11f)
        close()
        moveTo(2f, 11f)
        horizontalLineTo(5f)
        verticalLineTo(13f)
        horizontalLineTo(2f)
        close()
        moveTo(19f, 11f)
        horizontalLineTo(22f)
        verticalLineTo(13f)
        horizontalLineTo(19f)
        close()
      }
    }.build()
  }

  /** Monochrome drawer icon: Projects folder. */
  val NavProjects: ImageVector by lazy {
    ImageVector.Builder(
      name = "NavProjects",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(10f, 4f)
        horizontalLineTo(4f)
        curveTo(2.9f, 4f, 2f, 4.9f, 2f, 6f)
        verticalLineTo(18f)
        curveTo(2f, 19.1f, 2.9f, 20f, 4f, 20f)
        horizontalLineTo(20f)
        curveTo(21.1f, 20f, 22f, 19.1f, 22f, 18f)
        verticalLineTo(8f)
        curveTo(22f, 6.9f, 21.1f, 6f, 20f, 6f)
        horizontalLineTo(12f)
        lineTo(10f, 4f)
        close()
      }
    }.build()
  }

  /** Monochrome drawer icon: Workspace code/terminal. */
  val NavWorkspace: ImageVector by lazy {
    ImageVector.Builder(
      name = "NavWorkspace",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(9.4f, 16.6f)
        lineTo(4.8f, 12f)
        lineTo(9.4f, 7.4f)
        lineTo(8f, 6f)
        lineTo(2f, 12f)
        lineTo(8f, 18f)
        close()
        moveTo(14.6f, 16.6f)
        lineTo(19.2f, 12f)
        lineTo(14.6f, 7.4f)
        lineTo(16f, 6f)
        lineTo(22f, 12f)
        lineTo(16f, 18f)
        close()
      }
    }.build()
  }

  /** Monochrome drawer icon: Settings sliders. */
  val NavSettings: ImageVector by lazy {
    ImageVector.Builder(
      name = "NavSettings",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(3f, 17f)
        verticalLineTo(19f)
        horizontalLineTo(9f)
        verticalLineTo(17f)
        horizontalLineTo(3f)
        close()
        moveTo(3f, 5f)
        verticalLineTo(7f)
        horizontalLineTo(13f)
        verticalLineTo(5f)
        horizontalLineTo(3f)
        close()
        moveTo(13f, 21f)
        verticalLineTo(19f)
        horizontalLineTo(21f)
        verticalLineTo(17f)
        horizontalLineTo(13f)
        verticalLineTo(15f)
        horizontalLineTo(11f)
        verticalLineTo(21f)
        horizontalLineTo(13f)
        close()
        moveTo(7f, 9f)
        verticalLineTo(11f)
        horizontalLineTo(3f)
        verticalLineTo(13f)
        horizontalLineTo(7f)
        verticalLineTo(15f)
        horizontalLineTo(9f)
        verticalLineTo(9f)
        horizontalLineTo(7f)
        close()
        moveTo(21f, 13f)
        verticalLineTo(11f)
        horizontalLineTo(11f)
        verticalLineTo(13f)
        horizontalLineTo(21f)
        close()
        moveTo(15f, 9f)
        horizontalLineTo(17f)
        verticalLineTo(7f)
        horizontalLineTo(21f)
        verticalLineTo(5f)
        horizontalLineTo(17f)
        verticalLineTo(3f)
        horizontalLineTo(15f)
        verticalLineTo(9f)
        close()
      }
    }.build()
  }

  /** Monochrome drawer icon: Schedules clock. */
  val NavSchedules: ImageVector by lazy {
    ImageVector.Builder(
      name = "NavSchedules",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(11.99f, 2f)
        curveTo(6.47f, 2f, 2f, 6.48f, 2f, 12f)
        reflectiveCurveTo(6.47f, 22f, 11.99f, 22f)
        curveTo(17.52f, 22f, 22f, 17.52f, 22f, 12f)
        reflectiveCurveTo(17.52f, 2f, 11.99f, 2f)
        close()
        moveTo(12f, 20f)
        curveTo(7.58f, 20f, 4f, 16.42f, 4f, 12f)
        reflectiveCurveTo(7.58f, 4f, 12f, 4f)
        reflectiveCurveTo(20f, 7.58f, 20f, 12f)
        reflectiveCurveTo(16.42f, 20f, 12f, 20f)
        close()
        moveTo(12.5f, 7f)
        horizontalLineTo(11f)
        verticalLineTo(13f)
        lineTo(16.25f, 16.15f)
        lineTo(17f, 14.92f)
        lineTo(12.5f, 12.25f)
        verticalLineTo(7f)
        close()
      }
    }.build()
  }

  /** Monochrome drawer icon: Skills bolt. */
  val NavSkills: ImageVector by lazy {
    ImageVector.Builder(
      name = "NavSkills",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(7f, 2f)
        verticalLineTo(13f)
        horizontalLineTo(10f)
        verticalLineTo(22f)
        lineTo(17f, 10f)
        horizontalLineTo(13f)
        lineTo(17f, 2f)
        close()
      }
    }.build()
  }

  /** Monochrome drawer icon: Memory bookmark/stack. */
  val NavMemory: ImageVector by lazy {
    ImageVector.Builder(
      name = "NavMemory",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(17f, 3f)
        horizontalLineTo(7f)
        curveTo(5.9f, 3f, 5f, 3.9f, 5f, 5f)
        verticalLineTo(21f)
        lineTo(12f, 18f)
        lineTo(19f, 21f)
        verticalLineTo(5f)
        curveTo(19f, 3.9f, 18.1f, 3f, 17f, 3f)
        close()
        moveTo(17f, 18f)
        lineTo(12f, 15.82f)
        lineTo(7f, 18f)
        verticalLineTo(5f)
        horizontalLineTo(17f)
        verticalLineTo(18f)
        close()
      }
    }.build()
  }

  /** Gemini-style dashed/dotted speech bubble icon for temporary incognito chat. */
  val TempChat: ImageVector by lazy {
    ImageVector.Builder(
      name = "TempChat",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      // Top horizontal dash
      path(
        stroke = SolidColor(Color.Black),
        strokeLineWidth = 1.9f,
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round
      ) {
        moveTo(9f, 4f)
        horizontalLineTo(15f)
      }
      // Top-right curved dash
      path(
        stroke = SolidColor(Color.Black),
        strokeLineWidth = 1.9f,
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round
      ) {
        moveTo(18.2f, 4.9f)
        curveTo(19.3f, 5.7f, 20f, 7f, 20f, 8.5f)
      }
      // Right vertical dash
      path(
        stroke = SolidColor(Color.Black),
        strokeLineWidth = 1.9f,
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round
      ) {
        moveTo(20f, 11.5f)
        verticalLineTo(14.5f)
      }
      // Bottom-right curved dash
      path(
        stroke = SolidColor(Color.Black),
        strokeLineWidth = 1.9f,
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round
      ) {
        moveTo(18.8f, 17.2f)
        curveTo(17.9f, 17.7f, 16.8f, 18f, 15.5f, 18f)
      }
      // Bottom horizontal dash
      path(
        stroke = SolidColor(Color.Black),
        strokeLineWidth = 1.9f,
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round
      ) {
        moveTo(12.5f, 18f)
        horizontalLineTo(9.5f)
      }
      // Speech bubble tail (bottom-left)
      path(
        stroke = SolidColor(Color.Black),
        strokeLineWidth = 1.9f,
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round
      ) {
        moveTo(6.8f, 18f)
        lineTo(4f, 20.2f)
        lineTo(4.7f, 16.8f)
      }
      // Left vertical dash
      path(
        stroke = SolidColor(Color.Black),
        strokeLineWidth = 1.9f,
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round
      ) {
        moveTo(4f, 13.8f)
        verticalLineTo(10.8f)
      }
      // Top-left curved dash
      path(
        stroke = SolidColor(Color.Black),
        strokeLineWidth = 1.9f,
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round
      ) {
        moveTo(4.3f, 7.6f)
        curveTo(4.7f, 6.2f, 5.7f, 5.1f, 6.9f, 4.5f)
      }
    }.build()
  }

  /** Compact pin icon for pinned session rows. */
  val Pin: ImageVector by lazy {
    ImageVector.Builder(
      name = "Pin",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(16f, 12f)
        verticalLineTo(4f)
        horizontalLineTo(17f)
        verticalLineTo(2f)
        horizontalLineTo(7f)
        verticalLineTo(4f)
        horizontalLineTo(8f)
        verticalLineTo(12f)
        lineTo(6f, 14f)
        verticalLineTo(16f)
        horizontalLineTo(11.2f)
        verticalLineTo(22f)
        horizontalLineTo(12.8f)
        verticalLineTo(16f)
        horizontalLineTo(18f)
        verticalLineTo(14f)
        lineTo(16f, 12f)
        close()
      }
    }.build()
  }
}

/**
 * Collapsible "Thought" chip: a compact bordered pill that expands to the reasoning
 * detail when tapped, wrapped in a 48dp touch target. [expanded] is owned by the caller.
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
    Box(
      contentAlignment = Alignment.CenterStart,
      modifier = Modifier
        .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
        .clickable(onClick = onToggle)
    ) {
      Surface(
        shape = RoundedCornerShape(percent = 50),
        color = OperatorPalette.Surface,
        border = BorderStroke(1.dp, OperatorPalette.Hairline)
      ) {
        Text(
          (if (expanded) "▾" else "▸") + " Thought: $summary",
          style = MaterialTheme.typography.labelMedium,
          color = OperatorPalette.TextSecondary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp)
        )
      }
    }
    if (expanded) {
      Text(
        detail,
        style = MaterialTheme.typography.bodySmall,
        color = OperatorPalette.TextSecondary,
        modifier = Modifier.padding(top = 4.dp, start = 4.dp)
      )
    }
  }
}

/**
 * One tool phase card: subtle hairline-bordered surface with status glyph (✓ done, ● running),
 * tool name, middot separator, and trailing detail (e.g. "5 calls" or "+42 -17").
 */
@Composable
fun ToolPhaseRow(
  tool: String,
  detail: String,
  done: Boolean,
  modifier: Modifier = Modifier
) {
  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier.fillMaxWidth()
  ) {
    Row(
      Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      Text(
        if (done) "✓" else "●",
        style = MaterialTheme.typography.labelMedium,
        color = if (done) OperatorPalette.Accent else OperatorPalette.Warn
      )
      Spacer(Modifier.width(10.dp))
      Text(
        tool,
        style = MaterialTheme.typography.labelLarge,
        fontWeight = FontWeight.Medium,
        color = OperatorPalette.TextPrimary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis
      )
      if (detail.isNotBlank()) {
        Spacer(Modifier.width(6.dp))
        Text("·", style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary)
        Spacer(Modifier.width(6.dp))
        Text(
          detail,
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextSecondary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
      }
    }
  }
}

/**
 * Token footer under the transcript: throughput, context size, and cache-hit
 * stats. Rendered only when the backend supplies at least one stat ([parts] empty
 * hides the footer entirely).
 */
@Composable
fun TokenFooter(
  parts: List<String>,
  modifier: Modifier = Modifier,
  onClick: (() -> Unit)? = null
) {
  if (parts.isEmpty()) return
  val clickModifier = if (onClick != null) modifier.clickable(onClick = onClick) else modifier
  Text(
    parts.joinToString(" · "),
    style = MaterialTheme.typography.labelSmall,
    color = OperatorPalette.TextSecondary,
    modifier = clickModifier.padding(horizontal = 16.dp, vertical = 4.dp)
  )
}

/** "Latest" pill that jumps the feed back to the newest message. */
@Composable
fun LatestPill(onClick: () -> Unit, modifier: Modifier = Modifier) {
  Box(
    contentAlignment = Alignment.Center,
    modifier = modifier
      .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
      .clickable(onClick = onClick)
  ) {
    Surface(
      shape = RoundedCornerShape(percent = 50),
      color = OperatorPalette.AccentSoft,
      border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
    ) {
      Text(
        "↓ Latest",
        style = MaterialTheme.typography.labelSmall,
        fontWeight = FontWeight.Medium,
        color = OperatorPalette.Accent,
        modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp)
      )
    }
  }
}

/**
 * Compact transparent-filled text field used by the composer and recents search.
 * Accepts [modifier] so callers can size it with [Modifier.weight] inside a Row
 * or [Modifier.fillMaxWidth] inside a search pill.
 */
@Composable
fun SearchField(
  value: String,
  onValueChange: (String) -> Unit,
  placeholder: String,
  modifier: Modifier = Modifier,
  maxLines: Int = 1,
  visualTransformation: VisualTransformation = VisualTransformation.None
) {
  BasicTextField(
    value = value,
    onValueChange = onValueChange,
    singleLine = maxLines == 1,
    maxLines = maxLines,
    visualTransformation = visualTransformation,
    textStyle = MaterialTheme.typography.bodyMedium.copy(color = OperatorPalette.TextPrimary),
    cursorBrush = SolidColor(OperatorPalette.Accent),
    modifier = modifier.heightIn(min = 48.dp),
    decorationBox = { innerTextField ->
      Box(
        contentAlignment = Alignment.CenterStart,
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 12.dp)
      ) {
        if (value.isEmpty()) {
          Text(
            placeholder,
            style = MaterialTheme.typography.bodyMedium,
            color = OperatorPalette.TextSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
          )
        }
        innerTextField()
      }
    }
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

/** Pulsing emerald indicator shown exclusively on actively running threads. */
@Composable
fun PulsingEmeraldDot(modifier: Modifier = Modifier) {
  val transition = rememberInfiniteTransition(label = "runningDot")
  val pulseAlpha by transition.animateFloat(
    initialValue = 1.0f,
    targetValue = 0.35f,
    animationSpec = infiniteRepeatable(
      animation = tween(durationMillis = 900),
      repeatMode = RepeatMode.Reverse
    ),
    label = "runningDotAlpha"
  )
  Box(
    modifier
      .size(8.dp)
      .alpha(pulseAlpha)
      .clip(CircleShape)
      .background(OperatorPalette.Accent)
  )
}

/** Selectable recents filter pill; selected takes emerald accent (or violet for Temp). */
@Composable
fun FilterChip(label: String, selected: Boolean, onClick: () -> Unit) {
  val isTemp = label.equals("Temp", ignoreCase = true)
  val containerColor = when {
    selected && isTemp -> OperatorPalette.TempSurface
    selected -> OperatorPalette.AccentSoft
    else -> OperatorPalette.Surface
  }
  val borderColor = when {
    selected && isTemp -> OperatorPalette.TempAccent
    selected -> OperatorPalette.AccentBorder
    else -> OperatorPalette.Hairline
  }
  val textColor = when {
    selected && isTemp -> OperatorPalette.TempAccent
    selected -> OperatorPalette.Accent
    isTemp -> OperatorPalette.TempAccent
    else -> OperatorPalette.TextSecondary
  }
  Box(
    contentAlignment = Alignment.Center,
    modifier = Modifier
      .defaultMinSize(minWidth = 44.dp, minHeight = 40.dp)
      .clickable(onClick = onClick)
  ) {
    Surface(
      shape = RoundedCornerShape(percent = 50),
      color = containerColor,
      border = BorderStroke(1.dp, borderColor)
    ) {
      Text(
        label,
        style = MaterialTheme.typography.labelMedium,
        color = textColor,
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp)
      )
    }
  }
}

/**
 * Flat hairline recents row: pulsing emerald dot for running threads only
 * (no idle grey dot clutter), one-line truncated title, and trailing relative
 * timestamp (plus optional Pinned badge), separated by a subtle hairline
 * divider. [nowMillis] anchors the relative timestamp so tests and goldens stay
 * deterministic.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun RecentsCard(
  session: Session,
  onOpen: () -> Unit,
  nowMillis: Long = System.currentTimeMillis(),
  onLongClick: (() -> Unit)? = null
) {
  val running = isRunningStatus(session.status)
  Column(Modifier.fillMaxWidth()) {
    Row(
      Modifier
        .fillMaxWidth()
        .defaultMinSize(minHeight = 44.dp)
        .combinedClickable(
          onClick = onOpen,
          onLongClick = onLongClick
        )
        .padding(horizontal = 4.dp, vertical = 10.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      if (running) {
        PulsingEmeraldDot()
        Spacer(Modifier.width(10.dp))
      }
      Text(
        sessionTitle(session),
        style = MaterialTheme.typography.bodyMedium,
        fontWeight = FontWeight.Medium,
        color = OperatorPalette.TextPrimary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f)
      )
      if (session.pinned) {
        Spacer(Modifier.width(6.dp))
        Icon(
          imageVector = OperatorIcons.Pin,
          contentDescription = "Pinned",
          tint = OperatorPalette.Accent,
          modifier = Modifier.size(13.dp)
        )
        Spacer(Modifier.width(3.dp))
        Text(
          "Pinned",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.Accent
        )
      }
      Spacer(Modifier.width(10.dp))
      Text(
        relativeTime(session.updatedAt, nowMillis),
        style = MaterialTheme.typography.labelSmall,
        color = OperatorPalette.TextSecondary
      )
    }
    HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
  }
}
