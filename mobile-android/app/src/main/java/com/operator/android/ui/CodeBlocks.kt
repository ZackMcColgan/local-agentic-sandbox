package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.DisableSelection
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
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

/**
 * Mobile counterpart of the web user-bubble fenced code card (PR feat/md-codeblock-copy):
 * neutral dark surface with hairline border, compact header bar, and one-tap copy control.
 */
@Composable
fun CodeBlockCard(language: String?, code: String, modifier: Modifier = Modifier) {
  val clipboard = LocalClipboardManager.current
  val body = code.trimEnd('\n')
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
      DisableSelection {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.SpaceBetween,
          modifier = Modifier
            .fillMaxWidth()
            .background(OperatorPalette.CodeHeader)
            .defaultMinSize(minHeight = 48.dp)
            .clickable {
              clipboard.setText(AnnotatedString(body))
              copied = true
            }
            .padding(horizontal = 12.dp, vertical = 6.dp)
        ) {
          Text(
            language?.takeIf { it.isNotBlank() } ?: "code",
            style = MaterialTheme.typography.labelSmall,
            color = OperatorPalette.TextSecondary
          )
          Surface(
            shape = RoundedCornerShape(6.dp),
            color = if (copied) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
            border = BorderStroke(1.dp, if (copied) OperatorPalette.AccentBorder else OperatorPalette.Hairline)
          ) {
            Text(
              if (copied) "Copied" else "Copy",
              style = MaterialTheme.typography.labelSmall,
              color = if (copied) OperatorPalette.Accent else OperatorPalette.TextPrimary,
              modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
            )
          }
        }
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      val highlighted = remember(body, language) { highlightCode(body, language) }
      SelectionContainer {
        Text(
          text = highlighted,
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
