package com.operator.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp

/**
 * Mobile counterpart of the web user-bubble fenced code card (PR feat/md-codeblock-copy):
 * each fenced block renders monospace with a one-tap copy control. On Android the
 * primary affordance is the header row - tapping it copies the block to the system
 * clipboard (LocalClipboardManager), which is what a long block needs after a
 * long-press select elsewhere. When the block carries a language fence, the header
 * shows the language and a Copy label; plain blocks show a compact Copy label.
 */
@Composable
fun CodeBlockCard(language: String?, code: String, modifier: Modifier = Modifier) {
  val clipboard = LocalClipboardManager.current
  val body = code.trimEnd('\n')
  Surface(
    shape = RoundedCornerShape(10.dp),
    color = OperatorPalette.AccentSoft,
    modifier = modifier.fillMaxWidth()
  ) {
    Column(Modifier.padding(10.dp)) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
        modifier = Modifier
          .fillMaxWidth()
          .defaultMinSize(minHeight = 48.dp)
          .clip(RoundedCornerShape(6.dp))
          .clickable { clipboard.setText(AnnotatedString(body)) }
          .padding(horizontal = 4.dp, vertical = 2.dp)
      ) {
        Text(
          language?.takeIf { it.isNotBlank() }?.uppercase() ?: "code",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.Accent
        )
        Text(
          "Copy",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.Accent
        )
      }
      Spacer(Modifier.height(4.dp))
      HorizontalDivider(color = OperatorPalette.AccentDeep)
      Spacer(Modifier.height(6.dp))
      Text(
        body,
        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
        color = OperatorPalette.TextPrimary
      )
    }
  }
}
