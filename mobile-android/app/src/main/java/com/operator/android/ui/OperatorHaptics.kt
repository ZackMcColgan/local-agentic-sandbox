package com.operator.android.ui

import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalView

/** CompositionLocal toggling app-level haptic feedback (defaults to true; always respects OS settings). */
val LocalHapticsEnabled = compositionLocalOf { true }

/** Semantic haptic feedback wrapper backed by Android View constants so system settings are honored. */
interface OperatorHaptics {
  /** Subtle tick for sends, chip selections, toggles, copy/share, and navigation actions. */
  fun tap()

  /** Positive confirmation pulse for approvals, saves, and completed state changes. */
  fun confirm()

  /** Distinct warning/reject pulse for deny, stop, delete, or error outcomes. */
  fun warning()
}

private class ViewOperatorHaptics(
  private val view: View,
  private val enabled: Boolean
) : OperatorHaptics {
  private fun perform(constant: Int) {
    if (!enabled) return
    runCatching { view.performHapticFeedback(constant) }
  }

  override fun tap() {
    perform(
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
        HapticFeedbackConstants.TEXT_HANDLE_MOVE
      } else {
        HapticFeedbackConstants.KEYBOARD_TAP
      }
    )
  }

  override fun confirm() {
    perform(
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        HapticFeedbackConstants.CONFIRM
      } else {
        HapticFeedbackConstants.VIRTUAL_KEY
      }
    )
  }

  override fun warning() {
    perform(
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        HapticFeedbackConstants.REJECT
      } else {
        HapticFeedbackConstants.LONG_PRESS
      }
    )
  }
}

/** Returns a remembered [OperatorHaptics] bound to the current Compose [LocalView] and [LocalHapticsEnabled]. */
@Composable
fun rememberOperatorHaptics(): OperatorHaptics {
  val view = LocalView.current
  val enabled = LocalHapticsEnabled.current
  return remember(view, enabled) { ViewOperatorHaptics(view, enabled) }
}
