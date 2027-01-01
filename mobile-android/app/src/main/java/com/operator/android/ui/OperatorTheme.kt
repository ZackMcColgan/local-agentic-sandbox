package com.operator.android.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/**
 * Operator brand palette: a neutral OLED dark theme with emerald accent.
 * Backgrounds are pure black (#000000) for OLED displays, surfaces are neutral
 * dark greys (#111111 / #181818), and the accent is emerald (#10B981).
 */
object OperatorPalette {
  val Background = Color(0xFF000000)
  val Surface = Color(0xFF111111)
  val SurfaceHigh = Color(0xFF181818)
  val Hairline = Color(0xFF262626)
  val Accent = Color(0xFF10B981)
  val AccentDeep = Color(0xFF065F46)
  val AccentSoft = Color(0xFF0F2922)
  val OnAccent = Color(0xFF000000)
  val TextPrimary = Color(0xFFF3F4F6)
  val TextSecondary = Color(0xFF9CA3AF)
  val Warn = Color(0xFFF59E0B)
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