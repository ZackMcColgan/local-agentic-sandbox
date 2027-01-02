package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp

/**
 * Mobile counterpart of the web user-bubble fenced code card (PR feat/md-codeblock-copy):
 * neutral dark surface with hairline border, compact header bar, and one-tap copy control.
 */
@Composable
fun CodeBlockCard(language: String?, code: String, modifier: Modifier = Modifier) {
  val clipboard = LocalClipboardManager.current
  val body = code.trimEnd('\n')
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
          .defaultMinSize(minHeight = 48.dp)
          .clickable { clipboard.setText(AnnotatedString(body)) }
          .padding(horizontal = 12.dp, vertical = 6.dp)
      ) {
        Text(
          language?.takeIf { it.isNotBlank() } ?: "code",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary
        )
        Surface(
          shape = RoundedCornerShape(6.dp),
          color = OperatorPalette.SurfaceHigh,
          border = BorderStroke(1.dp, OperatorPalette.Hairline)
        ) {
          Text(
            "Copy",
            style = MaterialTheme.typography.labelSmall,
            color = OperatorPalette.TextPrimary,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
          )
        }
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Text(
        body,
        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.fillMaxWidth().padding(12.dp)
      )
    }
  }
}
