package com.operator.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.operator.android.data.AppVersion

/** Banner state derived from the installed vs published version codes. */
sealed class UpdateState {
  data class Available(val versionCode: Int) : UpdateState()
  object Downloading : UpdateState()
  data class Downloaded(val versionCode: Int) : UpdateState()
  data class Failed(val message: String) : UpdateState()
}

/**
 * Whether an update banner should be shown at all: an update exists only when the
 * server publishes a [AppVersion.versionCode] strictly greater than the installed one.
 * Pure so the banner trigger is unit-testable without Android.
 */
fun updateStateFor(published: AppVersion?, installedVersionCode: Int): UpdateState? {
  val version = published?.versionCode ?: return null
  if (published.apkUrl.isBlank()) return null
  if (version <= installedVersionCode) return null
  return UpdateState.Available(version)
}

/** Text shown on the update banner for a given download progress [UpdateState]. */
fun updateBannerMessage(state: UpdateState): String = when (state) {
  is UpdateState.Available -> "Update available: v${state.versionCode}. Tap to download."
  UpdateState.Downloading -> "Downloading update…"
  is UpdateState.Downloaded -> "Downloaded v${state.versionCode}. Tap to install."
  is UpdateState.Failed -> state.message
}

/** Label for the right-hand action pill; null hides the pill. */
fun updateBannerActionLabel(state: UpdateState): String? = when (state) {
  UpdateState.Downloading -> null
  else -> "Update"
}

/**
 * In-app update banner shown above the chat when GET /api/app-version publishes a
 * version newer than the installed build. Tapping the banner starts the download
 * ([onTap]); [UpdateState.Downloading] keeps the banner visible but inert so the
 * caller can show progress, and a failure renders its message in the warning colour.
 */
@Composable
fun UpdateBanner(
  state: UpdateState,
  onTap: () -> Unit,
  modifier: Modifier = Modifier
) {
  val busy = state is UpdateState.Downloading
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.AccentSoft,
    modifier = modifier
      .fillMaxWidth()
      .then(if (busy) Modifier else Modifier.clickable(onClick = onTap))
  ) {
    Row(
      Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      Column(Modifier.weight(1f)) {
        Text(
          "Update available",
          style = MaterialTheme.typography.titleSmall,
          color = OperatorPalette.Accent
        )
        Text(
          updateBannerMessage(state),
          style = MaterialTheme.typography.bodySmall,
          color = if (state is UpdateState.Failed) OperatorPalette.Warn else OperatorPalette.TextPrimary
        )
      }
      val action = updateBannerActionLabel(state)
      if (action != null) {
        Spacer(Modifier.width(8.dp))
        Text(
          action,
          style = MaterialTheme.typography.labelLarge,
          color = OperatorPalette.Accent
        )
      }
    }
  }
}