package com.operator.android.ui

import android.graphics.BitmapFactory
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.operator.android.data.BrowserLiveAction
import com.operator.android.data.BrowserLiveUiState
import com.operator.android.data.BrowserSessionState
import com.operator.android.data.BrowserSpecialKey
import com.operator.android.data.BrowserTouchMode
import com.operator.android.data.formatBrowserActionSummary
import com.operator.android.data.formatCompactUrl
import com.operator.android.data.mapTouchToViewport
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Compact dock pill mounted above the composer whenever the thread's browser session
 * is acting, in owner takeover, paused for handoff, or has pending browser_* approvals.
 */
@Composable
internal fun BrowserDockPill(
  liveState: BrowserLiveUiState,
  pendingBrowserApprovals: Int,
  onOpen: () -> Unit,
  modifier: Modifier = Modifier
) {
  val hasPending = pendingBrowserApprovals > 0
  val isTakeover = liveState.takeoverActive || liveState.sessionState == BrowserSessionState.OWNER_TAKEOVER
  val isPausedHandoff = !isTakeover && (liveState.handoff != null || liveState.sessionState == BrowserSessionState.HANDOFF)
  val host = remember(liveState.url, liveState.handoff?.url) {
    formatCompactUrl(liveState.url.ifBlank { liveState.handoff?.url }).host
  }

  val statusText = when {
    hasPending -> if (host.isNotEmpty()) "Needs your call · $host" else "Needs your call · paused"
    isTakeover -> if (host.isNotEmpty()) "You're in control · $host" else "You're in control"
    isPausedHandoff -> if (liveState.privacyBlurred) "Credential handoff · paused" else "Paused for you"
    else -> if (host.isNotEmpty()) "Browsing · $host" else "Browsing…"
  }
  val isWarning = hasPending || isPausedHandoff
  val dotColor = if (isWarning) OperatorPalette.Warn else OperatorPalette.Accent
  val borderColor = if (isWarning) OperatorPalette.WarnBorder else OperatorPalette.AccentBorder

  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, borderColor),
    modifier = modifier
      .fillMaxWidth()
      .defaultMinSize(minHeight = 48.dp)
      .clip(RoundedCornerShape(16.dp))
      .clickable(onClick = onOpen)
      .semantics { contentDescription = "Open browser live view: $statusText" }
  ) {
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 14.dp, vertical = 10.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp)
    ) {
      Box(
        modifier = Modifier
          .size(8.dp)
          .clip(CircleShape)
          .background(dotColor)
      )
      Text(
        text = statusText,
        style = MaterialTheme.typography.bodyMedium,
        fontWeight = FontWeight.Medium,
        color = OperatorPalette.TextPrimary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f)
      )
      if (hasPending) {
        Surface(
          shape = CircleShape,
          color = OperatorPalette.Warn
        ) {
          Text(
            text = pendingBrowserApprovals.toString(),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Bold,
            color = OperatorPalette.Background,
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp)
          )
        }
      }
      Text(
        text = "Open ›",
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.Accent
      )
    }
  }
}

/**
 * Near full-screen Material3 modal bottom sheet (Muse-style) hosting [BrowserLiveSheetContent].
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun BrowserLiveModalSheet(
  liveState: BrowserLiveUiState,
  browserApprovals: List<ApprovalUi>,
  onDismiss: () -> Unit,
  onReconnect: () -> Unit,
  onStartTakeover: () -> Unit,
  onEndTakeover: () -> Unit,
  onTogglePrivacy: () -> Unit,
  onApprove: (ApprovalUi) -> Unit,
  onReject: (ApprovalUi) -> Unit,
  onViewportTap: (Int, Int) -> Unit = { _, _ -> },
  onViewportScroll: (Int, Int, Int, Int) -> Unit = { _, _, _, _ -> },
  onSendText: (String) -> Unit = {},
  onSendSpecialKey: (BrowserSpecialKey) -> Unit = {}
) {
  var isFullscreen by remember { mutableStateOf(false) }

  if (isFullscreen) {
    Dialog(
      onDismissRequest = { isFullscreen = false },
      properties = DialogProperties(
        usePlatformDefaultWidth = false,
        decorFitsSystemWindows = false
      )
    ) {
      BrowserLiveSheetContent(
        liveState = liveState,
        browserApprovals = browserApprovals,
        onReconnect = onReconnect,
        onStartTakeover = onStartTakeover,
        onEndTakeover = onEndTakeover,
        onTogglePrivacy = onTogglePrivacy,
        onApprove = onApprove,
        onReject = onReject,
        onClose = onDismiss,
        modifier = Modifier.fillMaxSize(),
        onViewportTap = onViewportTap,
        onViewportScroll = onViewportScroll,
        onSendText = onSendText,
        onSendSpecialKey = onSendSpecialKey,
        fullscreen = true,
        onFullscreenChange = { isFullscreen = it }
      )
    }
    return
  }

  val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
  ModalBottomSheet(
    onDismissRequest = onDismiss,
    sheetState = sheetState,
    shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
    containerColor = OperatorPalette.Background,
    contentColor = OperatorPalette.TextPrimary,
    dragHandle = {
      Box(
        modifier = Modifier
          .fillMaxWidth()
          .padding(top = 8.dp, bottom = 4.dp),
        contentAlignment = Alignment.Center
      ) {
        Box(
          modifier = Modifier
            .width(36.dp)
            .height(4.dp)
            .clip(RoundedCornerShape(2.dp))
            .background(OperatorPalette.TextSecondary.copy(alpha = 0.45f))
        )
      }
    },
    modifier = Modifier.fillMaxHeight(0.96f)
  ) {
    BrowserLiveSheetContent(
      liveState = liveState,
      browserApprovals = browserApprovals,
      onReconnect = onReconnect,
      onStartTakeover = onStartTakeover,
      onEndTakeover = onEndTakeover,
      onTogglePrivacy = onTogglePrivacy,
      onApprove = onApprove,
      onReject = onReject,
      onClose = onDismiss,
      modifier = Modifier.fillMaxSize(),
      onViewportTap = onViewportTap,
      onViewportScroll = onViewportScroll,
      onSendText = onSendText,
      onSendSpecialKey = onSendSpecialKey,
      fullscreen = false,
      onFullscreenChange = { isFullscreen = it }
    )
  }
}

/** Verifies minimum length and JPEG SOI/marker magic bytes before bitmap decoding. */
internal fun isValidJpegFrame(bytes: ByteArray?): Boolean {
  if (bytes == null || bytes.size < 4) return false
  val b0 = bytes[0].toInt() and 0xFF
  val b1 = bytes[1].toInt() and 0xFF
  val b2 = bytes[2].toInt() and 0xFF
  return b0 == 0xFF && b1 == 0xD8 && b2 == 0xFF
}

/**
 * Stateless OLED dark Browser Live View content (reused by both the live ModalBottomSheet
 * and Roborazzi screenshot tests).
 */
@Composable
internal fun BrowserLiveSheetContent(
  liveState: BrowserLiveUiState,
  browserApprovals: List<ApprovalUi>,
  onReconnect: () -> Unit,
  onStartTakeover: () -> Unit,
  onEndTakeover: () -> Unit,
  onTogglePrivacy: () -> Unit,
  onApprove: (ApprovalUi) -> Unit,
  onReject: (ApprovalUi) -> Unit,
  onClose: () -> Unit,
  modifier: Modifier = Modifier,
  onViewportTap: (Int, Int) -> Unit = { _, _ -> },
  onViewportScroll: (Int, Int, Int, Int) -> Unit = { _, _, _, _ -> },
  onSendText: (String) -> Unit = {},
  onSendSpecialKey: (BrowserSpecialKey) -> Unit = {},
  initialFullscreen: Boolean = false,
  fullscreen: Boolean? = null,
  onFullscreenChange: ((Boolean) -> Unit)? = null
) {
  val hasPendingApproval = browserApprovals.isNotEmpty()
  val isTakeover = liveState.takeoverActive || liveState.sessionState == BrowserSessionState.OWNER_TAKEOVER
  val isHandoff = !isTakeover && (liveState.handoff != null || liveState.sessionState == BrowserSessionState.HANDOFF)
  val canSendInput = liveState.sessionActive && (isTakeover || isHandoff) && !liveState.privacyBlurred
  var touchMode by remember { mutableStateOf(BrowserTouchMode.TAP) }
  var keyboardDraft by remember { mutableStateOf("") }
  var localFullscreen by remember(initialFullscreen) { mutableStateOf(initialFullscreen) }
  val isFullscreen = fullscreen ?: localFullscreen
  val setFullscreen: (Boolean) -> Unit = { next ->
    localFullscreen = next
    onFullscreenChange?.invoke(next)
  }

  val (statusTitle, dotColor, badgeLabel) = when {
    !liveState.error.isNullOrBlank() -> Triple("Connection interrupted", OperatorPalette.Danger, "ERROR")
    isTakeover -> Triple("Owner takeover", OperatorPalette.Accent, "LIVE")
    isHandoff -> Triple(
      if (liveState.privacyBlurred) "Credential handoff" else "Handoff paused",
      OperatorPalette.Warn,
      "PAUSED"
    )
    hasPendingApproval || liveState.sessionState == BrowserSessionState.WAITING_APPROVAL ->
      Triple("Waiting approval", OperatorPalette.Warn, "PAUSED")
    liveState.sessionState == BrowserSessionState.AGENT_ACTING || liveState.sessionActive ->
      Triple("Agent acting", OperatorPalette.Accent, "LIVE")
    else -> Triple("Browser idle", OperatorPalette.TextSecondary, null)
  }

  val compactUrl = remember(liveState.url, liveState.handoff?.url) {
    formatCompactUrl(liveState.url.ifBlank { liveState.handoff?.url })
  }

  val frameValid = remember(liveState.frameBytes, liveState.frameSeq) {
    isValidJpegFrame(liveState.frameBytes)
  }
  val frameBitmap = remember(liveState.frameBytes, liveState.frameSeq, frameValid) {
    if (!frameValid) null
    else liveState.frameBytes?.let { bytes ->
      runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap() }.getOrNull()
    }
  }
  val frameDecodeFailed = liveState.frameBytes != null && liveState.frameBytes.isNotEmpty() && frameBitmap == null

  Column(
    modifier = modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .padding(
        horizontal = if (isFullscreen) 0.dp else 10.dp,
        vertical = if (isFullscreen) 0.dp else 4.dp
      ),
    verticalArrangement = Arrangement.spacedBy(if (isFullscreen) 0.dp else 8.dp)
  ) {
    // Compact header row: status dot + title + fullscreen toggle + reconnect + close
    if (!isFullscreen) {
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 4.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      Box(
        modifier = Modifier
          .size(10.dp)
          .clip(CircleShape)
          .background(dotColor)
      )
      Column(modifier = Modifier.weight(1f)) {
        Text(
          text = statusTitle,
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.TextPrimary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
        if (liveState.title.isNotBlank()) {
          Text(
            text = liveState.title,
            style = MaterialTheme.typography.labelSmall,
            color = OperatorPalette.TextSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
          )
        }
      }
      TextButton(onClick = { setFullscreen(true) }) {
        Text("Full", color = OperatorPalette.TextSecondary)
      }
      TextButton(onClick = onReconnect) {
        Text("Retry", color = OperatorPalette.TextSecondary)
      }
      TextButton(onClick = onClose) {
        Text("Done", color = OperatorPalette.Accent, fontWeight = FontWeight.SemiBold)
      }
    }
    }

    // Live JPEG Viewport Frame — hero full-bleed area like Muse (interactive touch-to-CDP when takeover/handoff is active)
    val viewportInteractionModifier = if (canSendInput) {
      Modifier.pointerInput(touchMode, liveState.viewportWidth, liveState.viewportHeight) {
        if (touchMode == BrowserTouchMode.TAP) {
          detectTapGestures { offset ->
            val pt = mapTouchToViewport(
              touchX = offset.x,
              touchY = offset.y,
              boxWidth = size.width.toFloat(),
              boxHeight = size.height.toFloat(),
              viewportWidth = liveState.viewportWidth,
              viewportHeight = liveState.viewportHeight
            )
            onViewportTap(pt.x, pt.y)
          }
        } else {
          detectDragGestures { change, dragAmount ->
            change.consume()
            val deltaX = (-dragAmount.x * 2f).roundToInt()
            val deltaY = (-dragAmount.y * 2f).roundToInt()
            if (abs(deltaX) > 2 || abs(deltaY) > 2) {
              val pt = mapTouchToViewport(
                touchX = change.position.x,
                touchY = change.position.y,
                boxWidth = size.width.toFloat(),
                boxHeight = size.height.toFloat(),
                viewportWidth = liveState.viewportWidth,
                viewportHeight = liveState.viewportHeight
              )
              onViewportScroll(pt.x, pt.y, deltaX, deltaY)
            }
          }
        }
      }
    } else {
      Modifier
    }

    Surface(
      shape = RoundedCornerShape(if (isFullscreen) 0.dp else 16.dp),
      color = if (isFullscreen) Color.Black else OperatorPalette.Surface,
      border = if (isFullscreen) null else BorderStroke(
        width = 1.dp,
        color = if (isTakeover) OperatorPalette.Accent else OperatorPalette.Hairline
      ),
      modifier = Modifier
        .fillMaxWidth()
        .weight(1f, fill = true)
        .then(if (isFullscreen) Modifier else Modifier.defaultMinSize(minHeight = 320.dp))
    ) {
      Box(
        modifier = Modifier
          .fillMaxSize()
          .background(Color.Black)
          .then(viewportInteractionModifier),
        contentAlignment = Alignment.Center
      ) {
        when {
          liveState.privacyBlurred -> {
            Column(
              modifier = Modifier.padding(24.dp),
              horizontalAlignment = Alignment.CenterHorizontally,
              verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
              Text(
                text = "Privacy shield active",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = OperatorPalette.Warn
              )
              Text(
                text = liveState.privacyReason
                  ?: "Frame paused and blurred for credential entry.",
                style = MaterialTheme.typography.bodySmall,
                color = OperatorPalette.TextSecondary
              )
              OutlinedButton(
                onClick = onTogglePrivacy,
                enabled = !liveState.busyAction
              ) {
                Text("Resume frame preview")
              }
            }
          }
          frameBitmap != null -> {
            Image(
              bitmap = frameBitmap,
              contentDescription = "Live Chromium browser viewport",
              contentScale = ContentScale.Fit,
              modifier = Modifier.fillMaxSize()
            )
          }
          frameDecodeFailed -> {
            Column(
              modifier = Modifier.padding(20.dp),
              horizontalAlignment = Alignment.CenterHorizontally,
              verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
              Text(
                text = "Unable to decode live frame.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error
              )
              OutlinedButton(onClick = onReconnect) {
                Text("Reconnect")
              }
            }
          }
          liveState.connecting -> {
            Column(
              horizontalAlignment = Alignment.CenterHorizontally,
              verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
              CircularProgressIndicator(
                color = OperatorPalette.Accent,
                strokeWidth = 2.dp,
                modifier = Modifier.size(28.dp)
              )
              Text(
                text = "Connecting to live browser…",
                style = MaterialTheme.typography.bodySmall,
                color = OperatorPalette.TextSecondary
              )
            }
          }
          !liveState.error.isNullOrBlank() -> {
            Column(
              modifier = Modifier.padding(20.dp),
              horizontalAlignment = Alignment.CenterHorizontally,
              verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
              Text(
                text = liveState.error,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error
              )
              OutlinedButton(onClick = onReconnect) {
                Text("Reconnect")
              }
            }
          }
          else -> {
            Column(
              horizontalAlignment = Alignment.CenterHorizontally,
              verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
              if (liveState.sessionActive) {
                CircularProgressIndicator(
                  color = OperatorPalette.Accent,
                  strokeWidth = 2.dp,
                  modifier = Modifier.size(22.dp)
                )
              }
              Text(
                text = if (liveState.sessionActive) "Waiting for next frame…" else "No active browser session for this thread.",
                style = MaterialTheme.typography.bodySmall,
                color = OperatorPalette.TextSecondary
              )
            }
          }
        }

        // Floating compact URL bar overlaid at top inside the frame (Muse-style)
        if (compactUrl.display.isNotEmpty() && !liveState.privacyBlurred) {
          Surface(
            shape = RoundedCornerShape(12.dp),
            color = Color.Black.copy(alpha = 0.72f),
            border = BorderStroke(1.dp, Color.White.copy(alpha = 0.14f)),
            modifier = Modifier
              .align(Alignment.TopCenter)
              .fillMaxWidth()
              .then(if (isFullscreen) Modifier.statusBarsPadding() else Modifier)
              .padding(horizontal = 10.dp, vertical = 10.dp)
          ) {
            Row(
              modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
              verticalAlignment = Alignment.CenterVertically,
              horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
              Text(
                text = if (compactUrl.isHttps) "HTTPS" else "HTTP",
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = if (compactUrl.isHttps) OperatorPalette.Accent else OperatorPalette.TextSecondary,
                fontSize = 10.sp
              )
              Text(
                text = compactUrl.display,
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = OperatorPalette.TextPrimary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
              )
            }
          }
        }

        // Floating exit button when viewing browser frame full-screen
        if (isFullscreen) {
          Surface(
            shape = RoundedCornerShape(10.dp),
            color = Color.Black.copy(alpha = 0.78f),
            border = BorderStroke(1.dp, Color.White.copy(alpha = 0.2f)),
            modifier = Modifier
              .align(Alignment.BottomStart)
              .navigationBarsPadding()
              .padding(10.dp)
              .clip(RoundedCornerShape(10.dp))
              .clickable { setFullscreen(false) }
          ) {
            Text(
              text = "Exit full",
              style = MaterialTheme.typography.labelSmall,
              fontWeight = FontWeight.SemiBold,
              color = OperatorPalette.TextPrimary,
              modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
            )
          }
        }

        // Floating LIVE / PAUSED / ERROR badge bottom-right inside frame
        if (badgeLabel != null && !liveState.privacyBlurred) {
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = Color.Black.copy(alpha = 0.78f),
            border = BorderStroke(1.dp, dotColor.copy(alpha = 0.65f)),
            modifier = Modifier
              .align(Alignment.BottomEnd)
              .then(if (isFullscreen) Modifier.navigationBarsPadding() else Modifier)
              .padding(10.dp)
          ) {
            Row(
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
              verticalAlignment = Alignment.CenterVertically,
              horizontalArrangement = Arrangement.spacedBy(5.dp)
            ) {
              Box(
                modifier = Modifier
                  .size(6.dp)
                  .clip(CircleShape)
                  .background(dotColor)
              )
              Text(
                text = badgeLabel,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Bold,
                color = dotColor,
                fontSize = 10.sp
              )
            }
          }
        }
      }
    }

    // Compact scrollable bottom dock for controls, approvals & recent actions (hidden in full-screen frame mode)
    if (!isFullscreen) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .heightIn(max = 260.dp)
        .verticalScroll(rememberScrollState())
        .padding(horizontal = 4.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {

    // Interactive Mobile Takeover Controls (Tap/Scroll toggle, special keys, keyboard input)
    if (canSendInput) {
      MobileTakeoverToolbar(
        touchMode = touchMode,
        onSelectTouchMode = { touchMode = it },
        keyboardDraft = keyboardDraft,
        onKeyboardDraftChange = { keyboardDraft = it },
        onSendText = {
          if (keyboardDraft.isNotEmpty()) {
            onSendText(keyboardDraft)
            keyboardDraft = ""
          }
        },
        onSendSpecialKey = onSendSpecialKey
      )
    }

    // Primary Takeover & Privacy Controls
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(10.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      if (isTakeover || isHandoff) {
        Button(
          onClick = onEndTakeover,
          enabled = !liveState.busyAction,
          colors = ButtonDefaults.buttonColors(
            containerColor = OperatorPalette.Accent,
            contentColor = OperatorPalette.OnAccent
          ),
          modifier = Modifier
            .weight(1f)
            .defaultMinSize(minHeight = 46.dp)
        ) {
          Text(
            text = if (liveState.busyAction) "Resuming…" else "Resume agent",
            fontWeight = FontWeight.SemiBold
          )
        }
      } else {
        Button(
          onClick = onStartTakeover,
          enabled = !liveState.busyAction,
          colors = ButtonDefaults.buttonColors(
            containerColor = OperatorPalette.Accent,
            contentColor = OperatorPalette.OnAccent
          ),
          modifier = Modifier
            .weight(1f)
            .defaultMinSize(minHeight = 46.dp)
        ) {
          Text(
            text = if (liveState.busyAction) "Starting…" else "Take over",
            fontWeight = FontWeight.SemiBold
          )
        }
      }
      OutlinedButton(
        onClick = onTogglePrivacy,
        enabled = !liveState.busyAction,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier.defaultMinSize(minHeight = 46.dp)
      ) {
        Text(
          text = if (liveState.privacyBlurred) "Unblur" else "Blur",
          color = OperatorPalette.TextPrimary
        )
      }
    }

    // Pending browser_* approvals inline
    if (browserApprovals.isNotEmpty()) {
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
          text = "PENDING BROWSER APPROVALS",
          style = MaterialTheme.typography.labelSmall,
          fontWeight = FontWeight.Bold,
          color = OperatorPalette.Warn
        )
        browserApprovals.forEach { approval ->
          BrowserInlineApprovalCard(
            approval = approval,
            onApprove = { onApprove(approval) },
            onReject = { onReject(approval) }
          )
        }
      }
    }

    // Quiet recent browser actions feed
    val visibleActions = liveState.recentActions.takeLast(5).reversed()
    if (visibleActions.isNotEmpty()) {
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
          text = "RECENT ACTIONS",
          style = MaterialTheme.typography.labelSmall,
          fontWeight = FontWeight.Bold,
          color = OperatorPalette.TextSecondary
        )
        visibleActions.forEach { action ->
          BrowserActionRow(action = action)
        }
      }
    }

      Spacer(Modifier.height(4.dp))
    }
    }
  }
}

@Composable
private fun MobileTakeoverToolbar(
  touchMode: BrowserTouchMode,
  onSelectTouchMode: (BrowserTouchMode) -> Unit,
  keyboardDraft: String,
  onKeyboardDraftChange: (String) -> Unit,
  onSendText: () -> Unit,
  onSendSpecialKey: (BrowserSpecialKey) -> Unit
) {
  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.Background,
    border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
    modifier = Modifier.fillMaxWidth()
  ) {
    Column(
      modifier = Modifier.padding(10.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      // Tap / Scroll mode toggle + Special Keys row
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        TouchModeChip(
          label = "Tap",
          selected = touchMode == BrowserTouchMode.TAP,
          onClick = { onSelectTouchMode(BrowserTouchMode.TAP) }
        )
        TouchModeChip(
          label = "Scroll",
          selected = touchMode == BrowserTouchMode.SCROLL,
          onClick = { onSelectTouchMode(BrowserTouchMode.SCROLL) }
        )
        Spacer(Modifier.width(4.dp))
        BrowserSpecialKey.entries.forEach { specialKey ->
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = OperatorPalette.SurfaceHigh,
            border = BorderStroke(1.dp, OperatorPalette.Hairline),
            modifier = Modifier
              .clip(RoundedCornerShape(8.dp))
              .clickable { onSendSpecialKey(specialKey) }
          ) {
            Text(
              text = specialKey.label,
              style = MaterialTheme.typography.labelSmall,
              fontFamily = FontFamily.Monospace,
              color = OperatorPalette.TextPrimary,
              modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp)
            )
          }
        }
      }

      // Mobile keyboard text dispatch row
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        OutlinedTextField(
          value = keyboardDraft,
          onValueChange = onKeyboardDraftChange,
          placeholder = {
            Text(
              text = "Type into browser…",
              style = MaterialTheme.typography.bodySmall,
              color = OperatorPalette.TextSecondary
            )
          },
          singleLine = true,
          colors = OutlinedTextFieldDefaults.colors(
            focusedBorderColor = OperatorPalette.Accent,
            unfocusedBorderColor = OperatorPalette.Hairline,
            focusedTextColor = OperatorPalette.TextPrimary,
            unfocusedTextColor = OperatorPalette.TextPrimary,
            cursorColor = OperatorPalette.Accent
          ),
          modifier = Modifier.weight(1f)
        )
        Button(
          onClick = onSendText,
          enabled = keyboardDraft.isNotEmpty(),
          colors = ButtonDefaults.buttonColors(
            containerColor = OperatorPalette.Accent,
            contentColor = OperatorPalette.OnAccent
          ),
          modifier = Modifier.defaultMinSize(minHeight = 48.dp)
        ) {
          Text("Send", fontWeight = FontWeight.SemiBold)
        }
      }
    }
  }
}

@Composable
private fun TouchModeChip(
  label: String,
  selected: Boolean,
  onClick: () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(8.dp),
    color = if (selected) OperatorPalette.AccentSoft else OperatorPalette.Surface,
    border = BorderStroke(1.dp, if (selected) OperatorPalette.Accent else OperatorPalette.Hairline),
    modifier = Modifier
      .clip(RoundedCornerShape(8.dp))
      .clickable(onClick = onClick)
  ) {
    Text(
      text = label,
      style = MaterialTheme.typography.labelSmall,
      fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
      color = if (selected) OperatorPalette.Accent else OperatorPalette.TextSecondary,
      modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp)
    )
  }
}

@Composable
private fun BrowserInlineApprovalCard(
  approval: ApprovalUi,
  onApprove: () -> Unit,
  onReject: () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(12.dp),
    color = OperatorPalette.WarnSurface,
    border = BorderStroke(1.dp, OperatorPalette.WarnBorder),
    modifier = Modifier.fillMaxWidth()
  ) {
    Column(
      modifier = Modifier.padding(12.dp),
      verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Text(
          text = approval.tool,
          style = MaterialTheme.typography.labelMedium,
          fontFamily = FontFamily.Monospace,
          fontWeight = FontWeight.Bold,
          color = OperatorPalette.Warn,
          modifier = Modifier.weight(1f)
        )
        approval.targetDomain?.let { domain ->
          Text(
            text = domain,
            style = MaterialTheme.typography.labelSmall,
            fontFamily = FontFamily.Monospace,
            color = OperatorPalette.TextSecondary
          )
        }
      }
      if (approval.riskReason.isNotBlank()) {
        Text(
          text = approval.riskReason,
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextPrimary
        )
      }
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp)
      ) {
        Button(
          onClick = onApprove,
          colors = ButtonDefaults.buttonColors(
            containerColor = OperatorPalette.Accent,
            contentColor = OperatorPalette.OnAccent
          ),
          modifier = Modifier.weight(1f)
        ) {
          Text("Approve", fontWeight = FontWeight.SemiBold)
        }
        OutlinedButton(
          onClick = onReject,
          border = BorderStroke(1.dp, OperatorPalette.Danger),
          modifier = Modifier.weight(1f)
        ) {
          Text("Deny", color = OperatorPalette.Danger)
        }
      }
    }
  }
}

@Composable
private fun BrowserActionRow(action: BrowserLiveAction) {
  val summary = remember(action) { formatBrowserActionSummary(action) }
  val outcomeColor = when (action.outcome?.lowercase()) {
    "error", "blocked" -> OperatorPalette.Danger
    else -> OperatorPalette.TextSecondary
  }
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .padding(vertical = 2.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp)
  ) {
    Box(
      modifier = Modifier
        .size(6.dp)
        .clip(CircleShape)
        .background(if (action.outcome == "error" || action.outcome == "blocked") OperatorPalette.Danger else OperatorPalette.Accent)
    )
    Text(
      text = summary,
      style = MaterialTheme.typography.bodySmall,
      fontFamily = FontFamily.Monospace,
      color = outcomeColor,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.weight(1f)
    )
  }
}
