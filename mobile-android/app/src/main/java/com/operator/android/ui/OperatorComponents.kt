package com.operator.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import com.operator.android.data.Session

/** Rounded transparent-filled text field used by the composer and recents search. */
@Composable
fun SearchField(value: String, onValueChange: (String) -> Unit, placeholder: String) {
  TextField(
    value = value,
    onValueChange = onValueChange,
    placeholder = { Text(placeholder, color = OperatorPalette.TextSecondary) },
    singleLine = true,
    modifier = Modifier.fillMaxWidth(),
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

/** Tappable emerald recents card for one session. */
@Composable
fun RecentsCard(session: Session, onOpen: () -> Unit) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.SurfaceHigh,
    modifier = Modifier
      .fillMaxWidth()
      .clickable(onClick = onOpen)
  ) {
    Column(Modifier.padding(12.dp)) {
      Text(session.title, style = MaterialTheme.typography.titleSmall, color = OperatorPalette.TextPrimary)
      Text(chatLabel(session), style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary)
    }
  }
}