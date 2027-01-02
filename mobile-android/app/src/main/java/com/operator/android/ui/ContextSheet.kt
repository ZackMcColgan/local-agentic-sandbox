package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.operator.android.data.CompactResult
import com.operator.android.data.CompactionInfo
import com.operator.android.data.ContextMeter
import com.operator.android.data.EngineStatus
import com.operator.android.data.TokenEconomics
import kotlin.math.roundToInt

private val TriggerTickRose = Color(0xFFF87171)

/** Formats a token count compactly for the context sheet (e.g. 42100 -> "42.1K", 131072 -> "131K"). */
internal fun formatContextK(tokens: Long): String {
  if (tokens <= 0L) return "0"
  return when {
    tokens >= 100_000L -> "${(tokens.toDouble() / 1_000.0).roundToInt()}K"
    tokens >= 1_000L -> {
      val tenths = ((tokens.toDouble() / 100.0).roundToInt()) / 10.0
      if (tenths % 1.0 == 0.0) "${tenths.toInt()}K" else "${tenths}K"
    }
    else -> tokens.toString()
  }
}

/**
 * Resolves the effective [ContextMeter] to display, falling back cleanly to live SSE
 * [contextTokens] + [engineStatus] window/trigger values when the server hasn't sent
 * a full [ContextMeter] yet.
 */
internal fun resolveEffectiveContextMeter(
  serverMeter: ContextMeter?,
  liveContextTokens: Long?,
  engineStatus: EngineStatus?
): ContextMeter {
  val window = serverMeter?.windowTokens?.takeIf { it > 0L }
    ?: engineStatus?.maxContext?.takeIf { it > 0L }
    ?: 131_072L
  val used = maxOf(liveContextTokens ?: 0L, serverMeter?.usedTokens ?: 0L).coerceAtLeast(0L)
  val trigger = serverMeter?.triggerTokens ?: engineStatus?.triggerTokens
  val fillPercent = ((used.toDouble() / window.toDouble()) * 100.0).roundToInt().coerceIn(0, 100)
  val tickPercent = serverMeter?.tickPercent
    ?: trigger?.let { ((it.toDouble() / window.toDouble()) * 100.0).roundToInt().coerceIn(0, 100) }
  return ContextMeter(
    usedTokens = used,
    windowTokens = window,
    triggerTokens = trigger,
    fillPercent = fillPercent,
    tickPercent = tickPercent,
    usedLabel = serverMeter?.usedLabel?.takeIf { it.isNotBlank() && used == serverMeter.usedTokens }
      ?: formatContextK(used),
    windowLabel = serverMeter?.windowLabel?.takeIf { it.isNotBlank() && window == serverMeter.windowTokens }
      ?: formatContextK(window)
  )
}

/**
 * OLED dark Context & Compaction bottom sheet matching web-ui's ContextSheet:
 * - Used / window readout with % used and free tokens
 * - Progress bar with emerald fill + rose auto-compact trigger tick
 * - Cumulative run totals pills (Rounds / Prompt / Output / Compactions)
 * - Last compaction summary boundary card
 * - Compact result verdict banner + primary Compact action button
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ContextSheetContent(
  meter: ContextMeter,
  tokenEconomics: TokenEconomics?,
  compaction: CompactionInfo?,
  isStreaming: Boolean,
  isTemporary: Boolean,
  compacting: Boolean,
  compactResult: CompactResult?,
  onCompact: () -> Unit,
  onDone: () -> Unit,
  modifier: Modifier = Modifier
) {
  val freeTokens = (meter.windowTokens - meter.usedTokens).coerceAtLeast(0L)
  val compactEnabled = !isStreaming && !compacting && !isTemporary

  Column(
    modifier = modifier
      .fillMaxWidth()
      .verticalScroll(rememberScrollState())
      .padding(horizontal = 16.dp)
      .padding(bottom = 24.dp),
    verticalArrangement = Arrangement.spacedBy(12.dp)
  ) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically
    ) {
      Text(
        "Context",
        style = MaterialTheme.typography.titleMedium,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.weight(1f)
      )
      TextButton(onClick = onDone) {
        Text("Done", color = OperatorPalette.Accent, fontWeight = FontWeight.SemiBold)
      }
    }

    HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

    // Big monospace used / window readout (wraps gracefully under large fontScale)
    FlowRow(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalArrangement = Arrangement.spacedBy(2.dp)
    ) {
      Text(
        meter.usedLabel.ifBlank { formatContextK(meter.usedTokens) },
        style = MaterialTheme.typography.headlineSmall,
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.align(Alignment.Bottom)
      )
      Text(
        "/ ${meter.windowLabel.ifBlank { formatContextK(meter.windowTokens) }} · ${meter.fillPercent}% · ${formatContextK(freeTokens)} free",
        style = MaterialTheme.typography.bodySmall,
        fontFamily = FontFamily.Monospace,
        color = OperatorPalette.TextSecondary,
        modifier = Modifier.align(Alignment.Bottom)
      )
    }

    // Progress bar with optional rose auto-compact trigger tick
    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
      val barWidth = maxWidth
      val fillFraction = (meter.fillPercent / 100f).coerceIn(0f, 1f)
      Column(modifier = Modifier.fillMaxWidth()) {
        Box(
          modifier = Modifier
            .fillMaxWidth()
            .height(14.dp),
          contentAlignment = Alignment.CenterStart
        ) {
          Box(
            modifier = Modifier
              .fillMaxWidth()
              .height(8.dp)
              .background(OperatorPalette.SurfaceHigh, RoundedCornerShape(4.dp))
          ) {
            if (meter.usedTokens > 0L) {
              Box(
                modifier = Modifier
                  .fillMaxWidth(fillFraction.coerceAtLeast(0.02f))
                  .fillMaxHeight()
                  .background(OperatorPalette.Accent, RoundedCornerShape(4.dp))
              )
            }
          }
          meter.tickPercent?.let { tickPct ->
            val clamped = tickPct.coerceIn(2, 98)
            val tickOffset = barWidth * (clamped / 100f)
            Box(
              modifier = Modifier
                .offset(x = tickOffset)
                .width(2.dp)
                .height(14.dp)
                .background(TriggerTickRose)
            )
          }
        }
        meter.triggerTokens?.let { trigger ->
          Text(
            "Auto-compact trigger at ${formatContextK(trigger)}",
            style = MaterialTheme.typography.labelSmall,
            fontFamily = FontFamily.Monospace,
            color = TriggerTickRose,
            modifier = Modifier.padding(top = 2.dp)
          )
        }
      }
    }

    // Cumulative run totals pills
    if (tokenEconomics != null) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp)
      ) {
        StatPill("Rounds", tokenEconomics.rounds.toString(), Modifier.weight(1f))
        StatPill("Prompt", formatContextK(tokenEconomics.promptTokens), Modifier.weight(1f))
        StatPill("Output", formatContextK(tokenEconomics.outputTokens), Modifier.weight(1f))
      }
    }

    // Last compaction boundary card
    if (compaction != null) {
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = OperatorPalette.SurfaceHigh,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier.fillMaxWidth()
      ) {
        Column(
          modifier = Modifier.padding(12.dp),
          verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
          Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
          ) {
            Text(
              "Last compaction",
              style = MaterialTheme.typography.labelMedium,
              fontWeight = FontWeight.SemiBold,
              color = OperatorPalette.TextPrimary
            )
            if (compaction.tokensBefore > 0L || compaction.tokensAfter > 0L) {
              Text(
                "${formatContextK(compaction.tokensBefore)} → ${formatContextK(compaction.tokensAfter)}",
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = OperatorPalette.Accent
              )
            }
          }
          if (compaction.summary.isNotBlank()) {
            Text(
              compaction.summary,
              style = MaterialTheme.typography.bodySmall,
              color = OperatorPalette.TextSecondary,
              maxLines = 3,
              overflow = TextOverflow.Ellipsis
            )
          }
        }
      }
    }

    // In-place compaction outcome banner
    if (compactResult != null) {
      val bannerBg = if (compactResult.ok) OperatorPalette.AccentSoft else MaterialTheme.colorScheme.errorContainer
      val bannerFg = if (compactResult.ok) OperatorPalette.Accent else MaterialTheme.colorScheme.onErrorContainer
      val bannerText = when {
        !compactResult.ok -> compactResult.message ?: "Compaction failed"
        !compactResult.compacted -> compactResult.message ?: "Context is already compact"
        compactResult.tokensBefore != null && compactResult.tokensAfter != null ->
          "Compacted ${formatContextK(compactResult.tokensBefore)} → ${formatContextK(compactResult.tokensAfter)}"
        else -> compactResult.message ?: "Context compacted"
      }
      Surface(
        shape = RoundedCornerShape(10.dp),
        color = bannerBg,
        border = BorderStroke(1.dp, if (compactResult.ok) OperatorPalette.AccentBorder else OperatorPalette.Hairline),
        modifier = Modifier.fillMaxWidth()
      ) {
        Text(
          bannerText,
          style = MaterialTheme.typography.labelMedium,
          color = bannerFg,
          modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
        )
      }
    }

    // Primary Compact button
    val reasonHint = when {
      isTemporary -> "Temporary chats are not persisted and cannot be compacted."
      isStreaming -> "Wait for the current turn to finish before compacting."
      compacting -> "Compacting thread history…"
      else -> null
    }
    if (reasonHint != null) {
      Text(
        reasonHint,
        style = MaterialTheme.typography.labelSmall,
        color = OperatorPalette.TextSecondary
      )
    }

    Button(
      onClick = onCompact,
      enabled = compactEnabled,
      shape = RoundedCornerShape(12.dp),
      colors = ButtonDefaults.buttonColors(
        containerColor = OperatorPalette.Accent,
        contentColor = OperatorPalette.OnAccent,
        disabledContainerColor = OperatorPalette.SurfaceHigh,
        disabledContentColor = OperatorPalette.TextSecondary
      ),
      modifier = Modifier
        .fillMaxWidth()
        .defaultMinSize(minHeight = 48.dp)
    ) {
      Text(
        if (compacting) "Compacting…" else "Compact context",
        style = MaterialTheme.typography.labelLarge,
        fontWeight = FontWeight.SemiBold
      )
    }
  }
}

@Composable
private fun StatPill(label: String, value: String, modifier: Modifier = Modifier) {
  Surface(
    shape = RoundedCornerShape(10.dp),
    color = OperatorPalette.SurfaceHigh,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier
  ) {
    Column(
      modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
      verticalArrangement = Arrangement.spacedBy(2.dp)
    ) {
      Text(
        label,
        style = MaterialTheme.typography.labelSmall,
        color = OperatorPalette.TextSecondary
      )
      Text(
        value,
        style = MaterialTheme.typography.labelLarge,
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary
      )
    }
  }
}
