package com.operator.android.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/**
 * Operator brand palette: a dark emerald theme used app-wide.
 * Backgrounds are pure black (0xFF0000) for OLED displays, where an unlit pixel
 * costs no power and no visible glow around text; surfaces are deep emerald
 * containers, and the accent is a bright emerald green for user bubbles and
 * primary actions.
 */
object OperatorPalette {
  val Background = Color(0xFF000000)
  val Surface = Color(0xFF0A1C14)
  val SurfaceHigh = Color(0xFF10291E)
  val Accent = Color(0xFF00C878)
  val AccentDeep = Color(0xFF0B6E4F)
  val AccentSoft = Color(0xFF1B4332)
  val OnAccent = Color(0xFF04130C)
  val TextPrimary = Color(0xFFE7F5EE)
  val TextSecondary = Color(0xFF9CBFAF)
  val Warn = Color(0xFFFFB454)
}

/** Applies the Operator dark emerald color scheme over the Material theme. */
@Composable
fun OperatorTheme(content: @Composable () -> Unit) {
  MaterialTheme(
    colorScheme = darkColorScheme(
      primary = OperatorPalette.Accent,
      onPrimary = OperatorPalette.OnAccent,
      primaryContainer = OperatorPalette.AccentSoft,
      onPrimaryContainer = OperatorPalette.TextPrimary,
      secondary = OperatorPalette.AccentDeep,
      onSecondary = OperatorPalette.TextPrimary,
      secondaryContainer = OperatorPalette.SurfaceHigh,
      onSecondaryContainer = OperatorPalette.TextPrimary,
      tertiary = OperatorPalette.Warn,
      onTertiary = OperatorPalette.Background,
      tertiaryContainer = OperatorPalette.AccentSoft,
      onTertiaryContainer = OperatorPalette.TextPrimary,
      background = OperatorPalette.Background,
      onBackground = OperatorPalette.TextPrimary,
      surface = OperatorPalette.Surface,
      onSurface = OperatorPalette.TextPrimary,
      surfaceVariant = OperatorPalette.SurfaceHigh,
      onSurfaceVariant = OperatorPalette.TextSecondary,
      outline = OperatorPalette.AccentDeep,
      error = Color(0xFFFF6B6B),
      onError = OperatorPalette.Background,
      errorContainer = Color(0xFF4A1F1F),
      onErrorContainer = Color(0xFFFFD6D6)
    ),
    content = content
  )
}