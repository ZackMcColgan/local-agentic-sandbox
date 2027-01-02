package com.operator.android.ui

import android.Manifest
import android.content.pm.PackageManager
import android.provider.OpenableColumns
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import com.operator.android.data.BrowserLiveUiState
import com.operator.android.data.BrowserSpecialKey
import com.operator.android.data.CompactResult
import com.operator.android.data.CompactionInfo
import com.operator.android.data.ContextMeter
import com.operator.android.data.EngineStatus
import com.operator.android.data.ModelOption
import com.operator.android.data.OfflineOutboxItem
import com.operator.android.data.TokenEconomics
import com.operator.android.data.shouldShowBrowserDockPill
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/** Hard cap on the user-bubble preview before the expand toggle takes over. */
const val USER_BRIEF_MAX_CHARS = 60

/**
 * Truncated one-line preview of the user brief for the emerald bubble. The raw
 * TASK brief stays hidden until the bubble is expanded.
 */
fun briefPreview(content: String): String {
  val firstLine = content.lineSequence().firstOrNull().orEmpty().trim()
  if (firstLine.length <= USER_BRIEF_MAX_CHARS) return firstLine
  return firstLine.take(USER_BRIEF_MAX_CHARS).trimEnd() + "…"
}

/** One tool phase row in the phased transcript: tool, detail, completion state. */
data class ToolPhase(val tool: String, val detail: String, val done: Boolean)

/** Formats a raw model id into a concise header label (e.g. "swift-qwen4-35b-a3b-gsq-iq3_xxs" -> "Qwen4 35B"). */
fun compactModelLabel(modelId: String): String {
  val trimmed = modelId.trim()
  if (trimmed.isEmpty()) return "Auto"
  val lower = trimmed.lowercase()
  return when {
    lower.contains("qwen4") -> "Qwen4 35B"
    lower.startsWith("swift-1.5") || lower.startsWith("swift 1.5") -> "Swift 1.5"
    lower.startsWith("swift") -> "Swift"
    lower.startsWith("qwen3.8-flash") || lower.contains("flash-next") -> "Flash-Next"
    lower.startsWith("qwen3.8") -> "Qwen 3.8"
    lower.startsWith("gemma4") -> "Gemma 4"
    lower.startsWith("hermes3:70b") -> "Hermes 3 70B"
    lower.startsWith("hermes3") -> "Hermes 3"
    trimmed.length <= 14 -> trimmed
    else -> trimmed.substringBefore("-").substringBefore(":").take(14)
  }
}

/** Compact pill label combining model and thinking effort (e.g. "Swift · xhigh"). */
fun formatModelThinkingPill(modelId: String, reasoningEffort: String): String {
  val label = compactModelLabel(modelId)
  val effort = reasoningEffort.trim().lowercase().takeIf { it in REASONING_EFFORTS }
  return if (effort != null) "$label · $effort" else label
}

/**
 * True only when the transcript is genuinely scrolled up away from the bottom.
 * Returns false when the list is empty, [canScrollForward] is false, or the last
 * item is already within [bottomTolerancePx] of the viewport bottom.
 */
internal fun shouldShowLatestPill(
  canScrollForward: Boolean,
  totalItemsCount: Int,
  lastVisibleIndex: Int?,
  lastVisibleItemBottomPx: Int?,
  viewportEndPx: Int,
  bottomTolerancePx: Int = 24
): Boolean {
  if (totalItemsCount <= 0 || !canScrollForward) return false
  if (lastVisibleIndex == null || lastVisibleItemBottomPx == null) return canScrollForward
  if (lastVisibleIndex >= totalItemsCount - 1) {
    val remainingPx = lastVisibleItemBottomPx - viewportEndPx
    if (remainingPx <= bottomTolerancePx) return false
  }
  return true
}

/**
 * Live phased conversation state rendered by [PhasedChatContent]. Every field is
 * derived from [ChatUiState] and the streamed chat events - the screen itself
 * holds no scripted transcript; only the golden tests sample fixed data here.
 */
data class PhasedUiState(
  val messages: List<ChatBubble> = emptyList(),
  val thoughts: List<ChatBubble> = emptyList(),
  val toolPhases: List<ToolPhase> = emptyList(),
  val approvals: List<ApprovalUi> = emptyList(),
  val assistantReply: String = "",
  val contextTokens: Long? = null,
  val running: Boolean = false,
  val busy: Boolean = false,
  val model: String = "",
  val reasoningEffort: String = DEFAULT_REASONING_EFFORT,
  val availableModels: List<ModelOption> = DEFAULT_MODEL_OPTIONS,
  val tokenParts: List<String> = emptyList(),
  val error: String? = null,
  val browserActive: Boolean = false,
  val browserMessage: String? = null,
  val browserLive: BrowserLiveUiState = BrowserLiveUiState(),
  val isTemporary: Boolean = false,
  val attachedFiles: List<String> = emptyList(),
  val attachments: List<ChatAttachment> = emptyList(),
  val draft: String = "",
  val listening: Boolean = false,
  val voiceError: String? = null,
  val update: UpdateState? = null,
  val engineStatus: EngineStatus? = null,
  val engineActionInFlight: Boolean = false,
  val contextMeter: ContextMeter? = null,
  val tokenEconomics: TokenEconomics? = null,
  val compaction: CompactionInfo? = null,
  val compacting: Boolean = false,
  val compactResult: CompactResult? = null,
  val offlineQueue: List<OfflineOutboxItem> = emptyList(),
  val offlineFlushing: Boolean = false
)

/**
 * Derives the live phased state from the view-model state: user messages keep
 * the emerald bubble, streaming [ChatEvent.Thinking] payloads become the thought
 * chip, every assistant message renders rich markdown + fenced code cards, and
 * [ChatUiState.busy] alone decides Steer/Stop vs Send. Pure so the mapping is
 * unit-testable.
 */
fun phasedUiStateFrom(state: ChatUiState): PhasedUiState {
  return PhasedUiState(
    messages = state.messages,
    thoughts = state.thoughts,
    toolPhases = state.toolPhases,
    approvals = state.approvals,
    assistantReply = "",
    contextTokens = state.contextTokens,
    running = state.busy,
    busy = state.busy,
    model = state.model,
    reasoningEffort = state.reasoningEffort,
    availableModels = state.availableModels,
    tokenParts = state.tokenParts,
    error = state.error,
    browserActive = state.browserActive,
    browserMessage = state.browserMessage,
    browserLive = state.browserLive,
    isTemporary = state.isTemporary,
    attachedFiles = state.attachedFiles,
    attachments = state.attachments,
    draft = state.draft,
    listening = state.listening,
    voiceError = state.voiceError,
    update = if (state.updateDownloading) UpdateState.Downloading else state.update,
    engineStatus = state.engineStatus,
    engineActionInFlight = state.engineActionInFlight,
    contextMeter = state.contextMeter,
    tokenEconomics = state.tokenEconomics,
    compaction = state.compaction,
    compacting = state.compacting,
    compactResult = state.compactResult,
    offlineQueue = state.offlineQueue,
    offlineFlushing = state.offlineFlushing
  )
}

/** Renders assistant content with full rich markdown + copyable fenced [CodeBlockCard]s + rich media. */
@Composable
private fun AssistantMessageBody(
  content: String,
  modifier: Modifier = Modifier,
  onOpenFullscreen: ((FullscreenMediaContent) -> Unit)? = null
) {
  val sanitized = remember(content) { parseAndStripToolCallXml(content, markDone = true).cleanText }
  if (sanitized.isEmpty()) return
  SelectionContainer(modifier = modifier) {
    MarkdownMessage(content = sanitized, onOpenFullscreen = onOpenFullscreen)
  }
}

/**
 * Phased chat surface: 48dp drawer button + header with server model pill
 * and optional context-token pill, error banner bound to [PhasedUiState.error],
 * emerald user bubbles with expand, segmented assistant replies with copyable
 * code cards, collapsible Thought chip per turn, live tool phase rows, approval
 * cards, live token footer, and a compact rounded composer.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PhasedChatContent(
  state: PhasedUiState,
  onApprove: (ApprovalUi) -> Unit,
  onDeny: (ApprovalUi) -> Unit,
  onAttach: () -> Unit,
  onMic: () -> Unit,
  onSend: (String) -> Unit,
  onSteer: (String) -> Unit,
  onStop: () -> Unit,
  onLatest: () -> Unit,
  modifier: Modifier = Modifier,
  onOpenDrawer: () -> Unit = {},
  onBrowserTakeover: () -> Unit = {},
  onBrowserResume: () -> Unit = {},
  onOpenBrowserLive: () -> Unit = {},
  onCloseBrowserLive: () -> Unit = {},
  onReconnectBrowserLive: () -> Unit = {},
  onStartBrowserLiveTakeover: () -> Unit = {},
  onEndBrowserLiveTakeover: () -> Unit = {},
  onToggleBrowserPrivacy: () -> Unit = {},
  onBrowserViewportTap: (Int, Int) -> Unit = { _, _ -> },
  onBrowserViewportScroll: (Int, Int, Int, Int) -> Unit = { _, _, _, _ -> },
  onBrowserSendText: (String) -> Unit = {},
  onBrowserSendSpecialKey: (BrowserSpecialKey) -> Unit = {},
  onInstallUpdate: () -> Unit = {},
  onDraftChange: ((String) -> Unit)? = null,
  onDismissError: () -> Unit = {},
  onDismissVoiceError: () -> Unit = {},
  onSelectModel: (String) -> Unit = {},
  onSelectReasoningEffort: (String) -> Unit = {},
  onRemoveAttachment: ((Int) -> Unit)? = null,
  onToggleEngine: () -> Unit = {},
  onCompactThread: () -> Unit = {},
  onToggleTempChat: () -> Unit = {},
  showLatest: Boolean = false,
  latestSignal: Long = 0L,
  toastMessage: String? = null,
  ttsController: MessageTtsController = rememberMessageTtsController(),
  onShareMessage: ((String) -> Unit)? = null,
  onRetryOfflineQueue: () -> Unit = {},
  onDismissOfflineItem: (String) -> Unit = {}
) {
  val listState = rememberLazyListState()
  val haptics = rememberOperatorHaptics()
  val bottomTolerancePx = with(LocalDensity.current) { 48.dp.roundToPx() }
  val isScrolledUp by remember(listState, bottomTolerancePx) {
    derivedStateOf {
      val layout = listState.layoutInfo
      val lastVisible = layout.visibleItemsInfo.lastOrNull()
      shouldShowLatestPill(
        canScrollForward = listState.canScrollForward,
        totalItemsCount = layout.totalItemsCount,
        lastVisibleIndex = lastVisible?.index,
        lastVisibleItemBottomPx = lastVisible?.let { it.offset + it.size },
        viewportEndPx = layout.viewportEndOffset,
        bottomTolerancePx = bottomTolerancePx
      )
    }
  }
  var briefExpandedIds by remember { mutableStateOf(emptySet<String>()) }
  var thoughtExpandedIds by remember { mutableStateOf(emptySet<String>()) }
  var showModelPicker by remember { mutableStateOf(false) }
  var showContextSheet by remember { mutableStateOf(false) }
  var fullscreenMedia by remember { mutableStateOf<FullscreenMediaContent?>(null) }
  var activeArtifact by remember { mutableStateOf<SheetArtifact?>(null) }
  var localDraft by remember { mutableStateOf(state.draft) }
  val draft = if (onDraftChange != null) state.draft else localDraft
  val updateDraft: (String) -> Unit = { next ->
    if (onDraftChange != null) onDraftChange(next) else localDraft = next
  }

  val firstMessageId = state.messages.firstOrNull()?.id
  val messageCount = state.messages.size
  val lastMessageLen = state.messages.lastOrNull()?.content?.length ?: 0

  // Land at the true bottom (scrollOffset = Int.MAX_VALUE) whenever a thread loads, switches, or
  // gains a new message so tall last messages don't leave canScrollForward = true at rest.
  LaunchedEffect(firstMessageId, messageCount) {
    val target = maxOf(listState.layoutInfo.totalItemsCount - 1, messageCount - 1)
    if (target >= 0) {
      listState.scrollToItem(target, scrollOffset = Int.MAX_VALUE)
    }
  }

  // Keep pinned to the true bottom while streaming tokens/phases if the user hasn't scrolled up.
  LaunchedEffect(lastMessageLen, state.toolPhases.size, state.thoughts.size) {
    val total = listState.layoutInfo.totalItemsCount
    if (total > 0 && state.running && !isScrolledUp) {
      listState.scrollToItem(total - 1, scrollOffset = Int.MAX_VALUE)
    }
  }

  LaunchedEffect(latestSignal) {
    if (latestSignal > 0 && listState.layoutInfo.totalItemsCount > 0) {
      listState.animateScrollToItem(listState.layoutInfo.totalItemsCount - 1, scrollOffset = Int.MAX_VALUE)
    }
  }

  fullscreenMedia?.let { media ->
    FullscreenMediaDialog(media = media, onDismiss = { fullscreenMedia = null })
  }

  activeArtifact?.let { artifact ->
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
      onDismissRequest = { activeArtifact = null },
      sheetState = sheetState,
      containerColor = OperatorPalette.Surface,
      contentColor = OperatorPalette.TextPrimary
    ) {
      ArtifactSheetContent(
        artifact = artifact,
        onDone = { activeArtifact = null }
      )
    }
  }

  Column(
    modifier
      .fillMaxSize()
      .background(MaterialTheme.colorScheme.background)
  ) {
    // Compact single-row header: 48dp drawer button + app title + compact "Swift · xhigh" picker pill + trailing badges.
    Row(
      Modifier
        .fillMaxWidth()
        .padding(start = 4.dp, end = 12.dp, top = 4.dp, bottom = 4.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      IconButton(
        onClick = onOpenDrawer,
        modifier = Modifier.size(48.dp)
      ) {
        Icon(
          imageVector = Icons.Default.Menu,
          contentDescription = "Open drawer",
          tint = OperatorPalette.TextPrimary
        )
      }
      Text(
        "Sandy",
        style = MaterialTheme.typography.titleMedium,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary
      )
      Spacer(Modifier.width(10.dp))
      Box(
        contentAlignment = Alignment.CenterStart,
        modifier = Modifier
          .weight(1f)
          .defaultMinSize(minHeight = 48.dp)
          .clickable { showModelPicker = true }
      ) {
        Surface(
          shape = RoundedCornerShape(percent = 50),
          color = OperatorPalette.AccentSoft,
          border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
        ) {
          Text(
            formatModelThinkingPill(state.model, state.reasoningEffort) + " ▾",
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Medium,
            color = OperatorPalette.Accent,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
          )
        }
      }
      // Hide duplicate ctx header pill when telemetry is shown in footer or at large fontScale where it squeezes the model pill.
      val isLargeFontScale = LocalDensity.current.fontScale >= 1.5f
      if (state.tokenParts.isEmpty() && !isLargeFontScale) {
        state.contextTokens?.takeIf { it > 0L }?.let { tokens ->
          Spacer(Modifier.width(6.dp))
          ContextTokensPill(tokens, onClick = { showContextSheet = true })
        }
      }
      IconButton(
        onClick = {
          haptics.tap()
          onToggleTempChat()
        },
        modifier = Modifier.size(48.dp)
      ) {
        Box(
          contentAlignment = Alignment.Center,
          modifier = Modifier
            .size(32.dp)
            .background(
              color = if (state.isTemporary) OperatorPalette.TempSurface else androidx.compose.ui.graphics.Color.Transparent,
              shape = CircleShape
            )
        ) {
          Icon(
            imageVector = OperatorIcons.TempChat,
            contentDescription = if (state.isTemporary) "Exit temporary chat" else "Temporary chat",
            tint = if (state.isTemporary) OperatorPalette.TempAccent else OperatorPalette.TextSecondary,
            modifier = Modifier.size(20.dp)
          )
        }
      }
    }

    if (showModelPicker) {
      val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
      ModalBottomSheet(
        onDismissRequest = { showModelPicker = false },
        sheetState = sheetState,
        containerColor = OperatorPalette.Surface,
        contentColor = OperatorPalette.TextPrimary
      ) {
        ModelThinkingPickerContent(
          selectedModel = state.model,
          selectedEffort = state.reasoningEffort,
          availableModels = state.availableModels,
          engineStatus = state.engineStatus,
          engineActionInFlight = state.engineActionInFlight,
          onSelectModel = { modelId ->
            onSelectModel(modelId)
          },
          onSelectEffort = { effort ->
            onSelectReasoningEffort(effort)
          },
          onToggleEngine = onToggleEngine,
          onOpenContext = {
            showModelPicker = false
            showContextSheet = true
          },
          onDone = { showModelPicker = false }
        )
      }
    }

    if (showContextSheet) {
      val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
      val effectiveMeter = resolveEffectiveContextMeter(
        serverMeter = state.contextMeter,
        liveContextTokens = state.contextTokens,
        engineStatus = state.engineStatus
      )
      ModalBottomSheet(
        onDismissRequest = { showContextSheet = false },
        sheetState = sheetState,
        containerColor = OperatorPalette.Surface,
        contentColor = OperatorPalette.TextPrimary
      ) {
        ContextSheetContent(
          meter = effectiveMeter,
          tokenEconomics = state.tokenEconomics,
          compaction = state.compaction,
          isStreaming = state.running,
          isTemporary = state.isTemporary,
          compacting = state.compacting,
          compactResult = state.compactResult,
          onCompact = onCompactThread,
          onDone = { showContextSheet = false }
        )
      }
    }

    if (state.browserLive.sheetOpen) {
      val browserApprovals = state.approvals.filter { it.tool.startsWith("browser_") }
      BrowserLiveModalSheet(
        liveState = state.browserLive,
        browserApprovals = browserApprovals,
        onDismiss = onCloseBrowserLive,
        onReconnect = onReconnectBrowserLive,
        onStartTakeover = onStartBrowserLiveTakeover,
        onEndTakeover = onEndBrowserLiveTakeover,
        onTogglePrivacy = onToggleBrowserPrivacy,
        onApprove = onApprove,
        onReject = onDeny,
        onViewportTap = onBrowserViewportTap,
        onViewportScroll = onBrowserViewportScroll,
        onSendText = onBrowserSendText,
        onSendSpecialKey = onBrowserSendSpecialKey
      )
    }

    // Browser takeover live control bar (legacy fallback when live sheet isn't active).
    val pendingBrowserApprovalCount = state.approvals.count { it.tool.startsWith("browser_") }
    if (!shouldShowBrowserDockPill(state.browserLive, pendingBrowserApprovalCount) &&
      (state.browserActive || !state.browserMessage.isNullOrBlank())
    ) {
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = OperatorPalette.Surface,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)
      ) {
        Row(
          Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            state.browserMessage ?: if (state.browserActive) "Browser takeover active" else "Browser idle",
            style = MaterialTheme.typography.bodySmall,
            color = OperatorPalette.TextPrimary,
            modifier = Modifier.weight(1f)
          )
          Spacer(Modifier.width(8.dp))
          OutlinedButton(onClick = if (state.browserActive) onBrowserResume else onBrowserTakeover) {
            Text(if (state.browserActive) "Resume" else "Take over")
          }
        }
      }
    }

    HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

    if (state.update != null) {
      UpdateBanner(
        state = state.update,
        onTap = onInstallUpdate,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
      )
    }

    // Dismissible error banner bound directly to state.error.
    state.error?.takeIf { it.isNotBlank() }?.let { err ->
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.errorContainer,
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 16.dp, vertical = 4.dp)
      ) {
        Row(
          modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            err,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onErrorContainer,
            modifier = Modifier.weight(1f).padding(vertical = 4.dp)
          )
          Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
              .size(48.dp)
              .clickable(onClick = onDismissError)
          ) {
            Text(
              "×",
              style = MaterialTheme.typography.titleMedium,
              color = MaterialTheme.colorScheme.onErrorContainer
            )
          }
        }
      }
    }

    if (toastMessage != null) {
      Text(
        toastMessage,
        style = MaterialTheme.typography.labelMedium,
        color = OperatorPalette.TextSecondary,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
      )
    }

    Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
      LazyColumn(
        modifier = Modifier.fillMaxSize(),
        state = listState,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
      ) {
      items(state.messages, key = { it.id }) { message ->
        if (message.role == "assistant") {
          val parsedInline = remember(message.content, message.toolPhases) {
            if (message.toolPhases.isNotEmpty()) {
              ParsedToolXml(message.content, message.toolPhases)
            } else {
              parseAndStripToolCallXml(message.content, markDone = !message.pending)
            }
          }
          Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            message.thought?.trim()?.takeIf { it.isNotEmpty() }?.let { thoughtText ->
              val expanded = thoughtExpandedIds.contains(message.id)
              ThoughtChip(
                summary = thoughtText.lineSequence().firstOrNull().orEmpty().trim(),
                detail = thoughtText,
                expanded = expanded,
                onToggle = { thoughtExpandedIds = thoughtExpandedIds.toggleId(message.id) }
              )
            }
            if (parsedInline.toolPhases.isNotEmpty()) {
              Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                parsedInline.toolPhases.forEach { phase ->
                  ToolPhaseRow(phase.tool, phase.detail, phase.done)
                }
              }
            }
            if (message.diffs.isNotEmpty()) {
              ArtifactDiffDoorCard(
                diffs = message.diffs,
                onOpen = { activeArtifact = SheetArtifact.Diff(title = "Changes", files = message.diffs) }
              )
            }
            if (parsedInline.cleanText.isNotBlank()) {
              AssistantMessageBody(
                content = parsedInline.cleanText,
                onOpenFullscreen = { fullscreenMedia = it }
              )
              if (!message.pending) {
                AssistantActionRow(
                  text = parsedInline.cleanText,
                  isSpeaking = ttsController.isSpeaking(message.id),
                  onToggleTts = { ttsController.toggle(message.id, parsedInline.cleanText) },
                  onShare = onShareMessage
                )
              }
            }
          }
        } else {
          val expanded = briefExpandedIds.contains(message.id)
          val (parsedMsgAttachments, displayBody) = remember(message.content, message.attachments) {
            if (message.attachments.isNotEmpty()) message.attachments to message.content
            else parseAttachedFileRefs(message.content)
          }
          val truncated = displayBody.length > USER_BRIEF_MAX_CHARS || displayBody.contains('\n')
          Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = Alignment.End,
            verticalArrangement = Arrangement.spacedBy(2.dp)
          ) {
            Surface(
              shape = RoundedCornerShape(
                topStart = 18.dp,
                topEnd = 18.dp,
                bottomStart = 18.dp,
                bottomEnd = 6.dp
              ),
              color = OperatorPalette.UserBubble,
              border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
              modifier = Modifier.widthIn(max = 300.dp)
            ) {
              Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                if (parsedMsgAttachments.isNotEmpty()) {
                  AttachmentThumbnailStrip(
                    attachments = parsedMsgAttachments,
                    onOpenFullscreen = { fullscreenMedia = it }
                  )
                  if (displayBody.isNotBlank()) {
                    Spacer(Modifier.height(8.dp))
                  }
                }
                if (displayBody.isNotBlank()) {
                  SelectionContainer {
                    Text(
                      if (expanded) displayBody else briefPreview(displayBody),
                      style = MaterialTheme.typography.bodyMedium,
                      color = OperatorPalette.TextPrimary
                    )
                  }
                  if (truncated) {
                    Box(
                      contentAlignment = Alignment.CenterStart,
                      modifier = Modifier
                        .defaultMinSize(minWidth = 48.dp, minHeight = 36.dp)
                        .clickable { briefExpandedIds = briefExpandedIds.toggleId(message.id) }
                    ) {
                      Text(
                        if (expanded) "Show less" else "Expand",
                        style = MaterialTheme.typography.labelSmall,
                        color = OperatorPalette.Accent
                      )
                    }
                  }
                }
              }
            }
            if (displayBody.isNotBlank()) {
              UserMessageActionRow(
                text = displayBody,
                onShare = onShareMessage
              )
            }
          }
        }
      }

      items(state.thoughts, key = { "t-" + it.id }) { thought ->
        val expanded = thoughtExpandedIds.contains(thought.id)
        ThoughtChip(
          summary = thought.content.lineSequence().firstOrNull().orEmpty().trim(),
          detail = thought.content,
          expanded = expanded,
          onToggle = { thoughtExpandedIds = thoughtExpandedIds.toggleId(thought.id) }
        )
      }

      if (state.toolPhases.isNotEmpty()) {
        item(key = "active-tool-phases") {
          Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            state.toolPhases.forEach { phase -> ToolPhaseRow(phase.tool, phase.detail, phase.done) }
          }
        }
      }

      items(state.approvals, key = { "a-" + it.id }) { approval ->
        ApprovalCard(
          approval = approval,
          onApprove = {
            haptics.confirm()
            onApprove(approval)
          },
          onReject = {
            haptics.warning()
            onDeny(approval)
          },
          modifier = Modifier.padding(vertical = 4.dp)
        )
      }

      if (state.assistantReply.isNotBlank()) {
        item(key = "assistant-reply-preview") {
          Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            AssistantMessageBody(
              content = state.assistantReply,
              onOpenFullscreen = { fullscreenMedia = it }
            )
            if (!state.running) {
              AssistantActionRow(
                text = state.assistantReply,
                isSpeaking = ttsController.isSpeaking("preview-assistant-reply"),
                onToggleTts = { ttsController.toggle("preview-assistant-reply", state.assistantReply) },
                onShare = onShareMessage
              )
            }
          }
        }
      }
      }

      if (showLatest || isScrolledUp) {
        LatestPill(
          onClick = {
            haptics.tap()
            onLatest()
          },
          modifier = Modifier
            .align(Alignment.BottomCenter)
            .padding(bottom = 8.dp)
        )
      }
    }

    TokenFooter(state.tokenParts, onClick = { showContextSheet = true })

    val queuedAttachments = remember(state.attachments, state.attachedFiles) {
      if (state.attachments.isNotEmpty()) state.attachments
      else state.attachedFiles.map { path ->
        ChatAttachment(
          name = path.substringAfterLast('/').substringAfterLast('\\').ifBlank { path },
          path = path
        )
      }
    }
    if (queuedAttachments.isNotEmpty()) {
      AttachmentThumbnailStrip(
        attachments = queuedAttachments,
        onOpenFullscreen = { fullscreenMedia = it },
        onRemove = onRemoveAttachment,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
      )
    }

    // Transient voice status or dismissible hint above the composer (never stuck in top banner).
    if (state.listening) {
      Text(
        "Listening… speak to draft, tap mic to stop",
        style = MaterialTheme.typography.labelSmall,
        color = OperatorPalette.Accent,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 2.dp)
      )
    } else if (!state.voiceError.isNullOrBlank()) {
      Surface(
        shape = RoundedCornerShape(10.dp),
        color = OperatorPalette.SurfaceHigh,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 16.dp, vertical = 4.dp)
      ) {
        Row(
          modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            state.voiceError,
            style = MaterialTheme.typography.labelSmall,
            color = OperatorPalette.TextSecondary,
            modifier = Modifier.weight(1f).padding(vertical = 8.dp)
          )
          Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
              .size(48.dp)
              .clickable(onClick = onDismissVoiceError)
          ) {
            Text(
              "×",
              style = MaterialTheme.typography.titleSmall,
              color = OperatorPalette.TextSecondary
            )
          }
        }
      }
    }

    // Offline outbox strip shown only when messages are queued locally after transport failure.
    if (state.offlineQueue.isNotEmpty()) {
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = OperatorPalette.WarnSurface,
        border = BorderStroke(1.dp, OperatorPalette.WarnBorder),
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 12.dp, vertical = 4.dp)
      ) {
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Column(modifier = Modifier.weight(1f)) {
            val count = state.offlineQueue.size
            Text(
              if (state.offlineFlushing) "Sending $count queued message${if (count == 1) "" else "s"}…"
              else "$count message${if (count == 1) "" else "s"} queued offline",
              style = MaterialTheme.typography.labelMedium,
              fontWeight = FontWeight.SemiBold,
              color = OperatorPalette.Warn
            )
            state.offlineQueue.firstOrNull()?.text?.let { preview ->
              Text(
                preview.lineSequence().firstOrNull().orEmpty(),
                style = MaterialTheme.typography.labelSmall,
                color = OperatorPalette.TextSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
              )
            }
          }
          TextButton(
            onClick = onRetryOfflineQueue,
            enabled = !state.offlineFlushing
          ) {
            Text("Retry", color = OperatorPalette.Accent, fontWeight = FontWeight.SemiBold)
          }
          TextButton(
            onClick = { state.offlineQueue.firstOrNull()?.let { onDismissOfflineItem(it.id) } },
            enabled = !state.offlineFlushing
          ) {
            Text("Drop", color = OperatorPalette.TextSecondary)
          }
        }
      }
    }

    // Phase 2: Browser Dock Pill mounted above the composer when browser is live/takeover/handoff/approval.
    if (shouldShowBrowserDockPill(state.browserLive, pendingBrowserApprovalCount)) {
      BrowserDockPill(
        liveState = state.browserLive,
        pendingBrowserApprovals = pendingBrowserApprovalCount,
        onOpen = onOpenBrowserLive,
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp)
      )
    }

    // Composer bottom bar per mocks: + attach left, growing multiline draft, mic icon, emerald send arrow right.
    // Under large fontScale while running, stack controls beneath the draft so text stays full-width and readable.
    val stackRunningComposer = state.running && LocalDensity.current.fontScale >= 1.3f
    Surface(
      shape = RoundedCornerShape(26.dp),
      color = OperatorPalette.Surface,
      border = BorderStroke(
        1.dp,
        if (state.listening) OperatorPalette.AccentBorder else OperatorPalette.Hairline
      ),
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp, vertical = 8.dp)
    ) {
      if (stackRunningComposer) {
        Column(
          Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          verticalArrangement = Arrangement.spacedBy(2.dp)
        ) {
          SearchField(
            value = draft,
            onValueChange = updateDraft,
            placeholder = if (state.listening) "Listening…" else "Steer mid-run…",
            maxLines = 5,
            modifier = Modifier.fillMaxWidth()
          )
          Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.End
          ) {
            if (draft.isNotBlank()) {
              ComposerCopyDraftButton(text = draft)
            }
            ComposerVectorIconButton(
              icon = OperatorIcons.Mic,
              contentDescription = if (state.listening) "Stop dictation" else "Voice input",
              highlighted = state.listening,
              onClick = onMic
            )
            Spacer(Modifier.width(2.dp))
            ComposerPillButton(
              label = "Steer",
              style = ComposerButtonStyle.SoftAccent,
              onClick = {
                haptics.tap()
                onSteer(draft)
                if (onDraftChange == null) localDraft = ""
              }
            )
            Spacer(Modifier.width(4.dp))
            ComposerPillButton(
              label = "Stop",
              style = ComposerButtonStyle.Danger,
              onClick = {
                haptics.warning()
                onStop()
              }
            )
          }
        }
      } else {
        Row(
          Modifier.padding(horizontal = 4.dp, vertical = 2.dp),
          verticalAlignment = Alignment.Bottom
        ) {
          if (!state.running) {
            ComposerVectorIconButton(
              icon = OperatorIcons.Add,
              contentDescription = "Attach",
              onClick = onAttach
            )
          }
          SearchField(
            value = draft,
            onValueChange = updateDraft,
            placeholder = when {
              state.listening -> "Listening…"
              state.running -> "Steer mid-run…"
              state.isTemporary -> "Temporary message…"
              else -> "Message Sandy…"
            },
            maxLines = 5,
            modifier = Modifier.weight(1f)
          )
          if (draft.isNotBlank()) {
            ComposerCopyDraftButton(
              text = draft,
              modifier = Modifier.padding(bottom = 6.dp)
            )
          }
          ComposerVectorIconButton(
            icon = OperatorIcons.Mic,
            contentDescription = if (state.listening) "Stop dictation" else "Voice input",
            highlighted = state.listening,
            onClick = onMic
          )
          if (state.running) {
            Spacer(Modifier.width(2.dp))
            ComposerPillButton(
              label = "Steer",
              style = ComposerButtonStyle.SoftAccent,
              onClick = {
                haptics.tap()
                onSteer(draft)
                if (onDraftChange == null) localDraft = ""
              }
            )
            Spacer(Modifier.width(4.dp))
            ComposerPillButton(
              label = "Stop",
              style = ComposerButtonStyle.Danger,
              onClick = {
                haptics.warning()
                onStop()
              }
            )
          } else {
            ComposerSendIconButton(
              active = draft.isNotBlank() || state.attachedFiles.isNotEmpty() || state.attachments.isNotEmpty(),
              onClick = {
                haptics.tap()
                onSend(draft)
                if (onDraftChange == null) localDraft = ""
              }
            )
          }
        }
      }
    }
  }
}

/** Toggle membership of [id] in a set of expanded row ids. */
private fun Set<String>.toggleId(id: String): Set<String> =
  if (contains(id)) filterNot { it == id }.toSet() else plus(id)

/**
 * Primary chat surface rendering the live phased transcript from
 * [ChatViewModel.state]. Applies Scaffold [contentPadding] and [imePadding],
 * and forwards [onOpenDrawer] to the 48dp header hamburger button.
 */
@Composable
fun ChatScreen(viewModel: ChatViewModel, onOpenDrawer: () -> Unit, contentPadding: PaddingValues) {
  val state by viewModel.state.collectAsState()
  val context = LocalContext.current
  var latestSignal by remember { mutableLongStateOf(0L) }
  var attachToast by remember { mutableStateOf<String?>(null) }
  val filePicker =
    rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
      if (uri == null) return@rememberLauncherForActivityResult
      val resolver = context.contentResolver
      val mimeType = resolver.getType(uri) ?: "application/octet-stream"
      var displayName = "attachment"
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
          val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          if (idx >= 0) displayName = cursor.getString(idx) ?: displayName
        }
      }
      val bytes = runCatching { resolver.openInputStream(uri)?.use { it.readBytes() } }.getOrNull()
      if (bytes != null) {
        viewModel.uploadAttachment(displayName, mimeType, bytes)
        attachToast = "Uploading $displayName…"
      } else {
        attachToast = "Could not read selected file"
      }
    }
  val recordAudioPermission =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      if (granted) {
        viewModel.toggleVoiceDraft()
      } else {
        viewModel.reportVoiceError("Microphone permission is required for voice input")
      }
    }

  LaunchedEffect(attachToast) {
    val message = attachToast ?: return@LaunchedEffect
    Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
    kotlinx.coroutines.delay(2_200L)
    if (attachToast == message) attachToast = null
  }

  val mediaResolver = remember(viewModel) { viewModel.mediaResolver() }
  CompositionLocalProvider(LocalRichMediaResolver provides mediaResolver) {
    PhasedChatContent(
      state = phasedUiStateFrom(state),
      onApprove = { viewModel.decide(it, true) },
      onDeny = { viewModel.decide(it, false) },
      onAttach = { filePicker.launch("*/*") },
      onMic = {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
          PackageManager.PERMISSION_GRANTED
        ) {
          viewModel.toggleVoiceDraft()
        } else {
          recordAudioPermission.launch(Manifest.permission.RECORD_AUDIO)
        }
      },
      onSend = { viewModel.send(it) },
      onSteer = { viewModel.steerDraft(it) },
      onStop = { viewModel.stopTurn() },
      onLatest = { latestSignal += 1L },
      onOpenDrawer = onOpenDrawer,
      onBrowserTakeover = viewModel::takeOverBrowser,
      onBrowserResume = viewModel::resumeBrowser,
      onOpenBrowserLive = viewModel::openBrowserLive,
      onCloseBrowserLive = viewModel::closeBrowserLive,
      onReconnectBrowserLive = viewModel::reconnectBrowserLive,
      onStartBrowserLiveTakeover = viewModel::startBrowserTakeover,
      onEndBrowserLiveTakeover = viewModel::endBrowserTakeover,
      onToggleBrowserPrivacy = viewModel::toggleBrowserPrivacy,
      onBrowserViewportTap = viewModel::sendBrowserTap,
      onBrowserViewportScroll = viewModel::sendBrowserScroll,
      onBrowserSendText = viewModel::sendBrowserText,
      onBrowserSendSpecialKey = viewModel::sendBrowserSpecialKey,
      onInstallUpdate = viewModel::installUpdate,
      onDraftChange = viewModel::updateDraft,
      onDismissError = viewModel::dismissError,
      onDismissVoiceError = viewModel::dismissVoiceError,
      onSelectModel = viewModel::selectModel,
      onSelectReasoningEffort = viewModel::selectReasoningEffort,
      onRemoveAttachment = viewModel::removeAttachment,
      onToggleEngine = viewModel::toggleEngine,
      onCompactThread = viewModel::compactThread,
      onToggleTempChat = viewModel::toggleTemporaryChat,
      onRetryOfflineQueue = viewModel::flushOfflineQueue,
      onDismissOfflineItem = viewModel::removeOfflineItem,
      showLatest = false,
      latestSignal = latestSignal,
      toastMessage = attachToast,
      modifier = Modifier
        .fillMaxSize()
        .padding(contentPadding)
        .consumeWindowInsets(contentPadding)
        .imePadding()
    )
  }
}

private enum class ComposerButtonStyle { Neutral, SoftAccent, SolidAccent, Danger }

/** 48dp touch-target icon button for + Attach / Mic inside the composer pill. */
@Composable
private fun ComposerVectorIconButton(
  icon: ImageVector,
  contentDescription: String,
  highlighted: Boolean = false,
  onClick: () -> Unit
) {
  IconButton(
    onClick = onClick,
    modifier = Modifier.size(48.dp)
  ) {
    Box(
      contentAlignment = Alignment.Center,
      modifier = Modifier
        .size(34.dp)
        .background(
          color = if (highlighted) OperatorPalette.AccentSoft else OperatorPalette.Surface,
          shape = CircleShape
        )
    ) {
      Icon(
        imageVector = icon,
        contentDescription = contentDescription,
        tint = if (highlighted) OperatorPalette.Accent else OperatorPalette.TextSecondary,
        modifier = Modifier.size(20.dp)
      )
    }
  }
}

/** Circular emerald Send icon button matching the conversational chat mock. */
@Composable
private fun ComposerSendIconButton(
  active: Boolean,
  onClick: () -> Unit
) {
  Box(
    contentAlignment = Alignment.Center,
    modifier = Modifier
      .size(48.dp)
      .clickable(onClick = onClick)
  ) {
    Surface(
      shape = CircleShape,
      color = if (active) OperatorPalette.Accent else OperatorPalette.Accent,
      modifier = Modifier.size(34.dp)
    ) {
      Box(contentAlignment = Alignment.Center) {
        Icon(
          imageVector = OperatorIcons.Send,
          contentDescription = "Send",
          tint = OperatorPalette.OnAccent,
          modifier = Modifier.size(18.dp)
        )
      }
    }
  }
}

/** Composer action pill (Steer / Stop) with 48dp minimum touch target and semantic mock styling. */
@Composable
private fun ComposerPillButton(
  label: String,
  style: ComposerButtonStyle = ComposerButtonStyle.Neutral,
  onClick: () -> Unit
) {
  val bg = when (style) {
    ComposerButtonStyle.Neutral -> OperatorPalette.SurfaceHigh
    ComposerButtonStyle.SoftAccent -> OperatorPalette.AccentSoft
    ComposerButtonStyle.SolidAccent -> OperatorPalette.Accent
    ComposerButtonStyle.Danger -> OperatorPalette.Danger
  }
  val fg = when (style) {
    ComposerButtonStyle.Neutral -> OperatorPalette.TextSecondary
    ComposerButtonStyle.SoftAccent -> OperatorPalette.Accent
    ComposerButtonStyle.SolidAccent -> OperatorPalette.OnAccent
    ComposerButtonStyle.Danger -> OperatorPalette.OnDanger
  }
  val border = when (style) {
    ComposerButtonStyle.SoftAccent -> BorderStroke(1.dp, OperatorPalette.AccentBorder)
    else -> null
  }
  Box(
    contentAlignment = Alignment.Center,
    modifier = Modifier
      .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
      .clickable(onClick = onClick)
  ) {
    Surface(
      shape = RoundedCornerShape(percent = 50),
      color = bg,
      border = border
    ) {
      Text(
        label,
        style = MaterialTheme.typography.labelSmall,
        fontWeight = if (style == ComposerButtonStyle.Danger || style == ComposerButtonStyle.SolidAccent) {
          FontWeight.SemiBold
        } else {
          FontWeight.Medium
        },
        color = fg,
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
      )
    }
  }
}

/**
 * Bottom sheet content for choosing the active model and reasoning effort
 * (low / medium / high / xhigh). Selections persist per thread and are sent to the server.
 */
@Composable
internal fun ModelThinkingPickerContent(
  selectedModel: String,
  selectedEffort: String,
  availableModels: List<ModelOption>,
  onSelectModel: (String) -> Unit,
  onSelectEffort: (String) -> Unit,
  onDone: () -> Unit,
  modifier: Modifier = Modifier,
  engineStatus: EngineStatus? = null,
  engineActionInFlight: Boolean = false,
  onToggleEngine: (() -> Unit)? = null,
  onOpenContext: (() -> Unit)? = null
) {
  val models = remember(selectedModel, availableModels) {
    val base = availableModels.ifEmpty { DEFAULT_MODEL_OPTIONS }
    val trimmed = selectedModel.trim()
    if (trimmed.isNotEmpty() && base.none { it.id.equals(trimmed, ignoreCase = true) }) {
      listOf(ModelOption(id = trimmed, name = trimmed, subtitle = "Active on engine", installed = true)) + base
    } else {
      base
    }
  }
  Column(
    modifier = modifier
      .fillMaxWidth()
      .padding(horizontal = 16.dp)
      .padding(bottom = 24.dp),
    verticalArrangement = Arrangement.spacedBy(12.dp)
  ) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically
    ) {
      Text(
        "Model & Thinking",
        style = MaterialTheme.typography.titleMedium,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.weight(1f)
      )
      TextButton(onClick = onDone) {
        Text("Done", color = OperatorPalette.Accent, fontWeight = FontWeight.SemiBold)
      }
    }

    Text(
      "Reasoning effort",
      style = MaterialTheme.typography.labelMedium,
      color = OperatorPalette.TextSecondary
    )
    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      REASONING_EFFORTS.forEach { effort ->
        val selected = selectedEffort.equals(effort, ignoreCase = true)
        Box(
          contentAlignment = Alignment.Center,
          modifier = Modifier
            .weight(1f)
            .defaultMinSize(minHeight = 48.dp)
            .clickable { onSelectEffort(effort) }
        ) {
          Surface(
            shape = RoundedCornerShape(10.dp),
            color = if (selected) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
            border = BorderStroke(
              1.dp,
              if (selected) OperatorPalette.AccentBorder else OperatorPalette.Hairline
            ),
            modifier = Modifier.fillMaxWidth()
          ) {
            Box(
              contentAlignment = Alignment.Center,
              modifier = Modifier.padding(vertical = 10.dp)
            ) {
              Text(
                effort,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (selected) OperatorPalette.Accent else OperatorPalette.TextSecondary
              )
            }
          }
        }
      }
    }

    HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

    Text(
      "Model",
      style = MaterialTheme.typography.labelMedium,
      color = OperatorPalette.TextSecondary
    )
    Column(
      modifier = Modifier.fillMaxWidth(),
      verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
      models.take(6).forEach { option ->
        val selected = selectedModel.equals(option.id, ignoreCase = true)
        Surface(
          onClick = { onSelectModel(option.id) },
          shape = RoundedCornerShape(12.dp),
          color = if (selected) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
          border = BorderStroke(
            1.dp,
            if (selected) OperatorPalette.AccentBorder else OperatorPalette.Hairline
          ),
          modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = 48.dp)
        ) {
          Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
          ) {
            Column(Modifier.weight(1f)) {
              Text(
                option.name,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                color = OperatorPalette.TextPrimary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
              )
              if (option.subtitle.isNotBlank()) {
                Text(
                  option.subtitle,
                  style = MaterialTheme.typography.labelSmall,
                  color = if (option.installed) OperatorPalette.Accent else OperatorPalette.TextSecondary,
                  maxLines = 1,
                  overflow = TextOverflow.Ellipsis
                )
              }
            }
            if (selected) {
              Spacer(Modifier.width(8.dp))
              Text(
                "✓",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold,
                color = OperatorPalette.Accent
              )
            }
          }
        }
      }
    }

    if (engineStatus != null || onOpenContext != null) {
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        if (engineStatus != null) {
          val running = engineStatus.status.equals("running", ignoreCase = true)
          val dotColor = if (running) OperatorPalette.Accent else OperatorPalette.Warn
          Surface(
            shape = RoundedCornerShape(12.dp),
            color = OperatorPalette.SurfaceHigh,
            border = BorderStroke(1.dp, OperatorPalette.Hairline),
            modifier = Modifier.weight(1f)
          ) {
            Row(
              modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
              verticalAlignment = Alignment.CenterVertically
            ) {
              Box(
                modifier = Modifier
                  .size(8.dp)
                  .background(dotColor, CircleShape)
              )
              Spacer(Modifier.width(8.dp))
              Column(Modifier.weight(1f)) {
                Text(
                  engineStatus.engine?.ifBlank { "Engine" } ?: "Engine",
                  style = MaterialTheme.typography.labelMedium,
                  fontWeight = FontWeight.Medium,
                  color = OperatorPalette.TextPrimary,
                  maxLines = 1,
                  overflow = TextOverflow.Ellipsis
                )
                val vramSuffix = engineStatus.vramMb?.let { " · ${it / 1024}GB" }.orEmpty()
                Text(
                  "${engineStatus.status}$vramSuffix",
                  style = MaterialTheme.typography.labelSmall,
                  color = OperatorPalette.TextSecondary,
                  maxLines = 1
                )
              }
              if (onToggleEngine != null && engineStatus.reachable) {
                TextButton(
                  onClick = onToggleEngine,
                  enabled = !engineActionInFlight
                ) {
                  Text(
                    if (engineActionInFlight) "…" else if (running) "Stop" else "Start",
                    color = if (running) OperatorPalette.Danger else OperatorPalette.Accent,
                    fontWeight = FontWeight.SemiBold
                  )
                }
              }
            }
          }
        }
        if (onOpenContext != null) {
          OutlinedButton(
            onClick = onOpenContext,
            shape = RoundedCornerShape(12.dp),
            border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
            modifier = Modifier.defaultMinSize(minHeight = 48.dp)
          ) {
            Text(
              "Context",
              style = MaterialTheme.typography.labelMedium,
              fontWeight = FontWeight.SemiBold,
              color = OperatorPalette.Accent
            )
          }
        }
      }
    }
  }
}

/** Approval card with warm amber border, solid amber "Approve once", and neutral "Deny". */
@Composable
private fun ApprovalCard(
  approval: ApprovalUi,
  onApprove: () -> Unit,
  onReject: () -> Unit,
  modifier: Modifier = Modifier
) {
  Surface(
    shape = RoundedCornerShape(14.dp),
    color = OperatorPalette.WarnSurface,
    border = BorderStroke(1.dp, OperatorPalette.WarnBorder),
    modifier = modifier.fillMaxWidth()
  ) {
    Column(Modifier.padding(14.dp)) {
      Text(
        "Approval: ${approval.tool}",
        style = MaterialTheme.typography.titleSmall,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.Warn
      )
      Spacer(Modifier.height(4.dp))
      Text(
        approval.riskReason,
        style = MaterialTheme.typography.bodySmall,
        color = OperatorPalette.TextPrimary
      )
      Spacer(Modifier.height(12.dp))
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(
          onClick = onApprove,
          shape = RoundedCornerShape(10.dp),
          colors = ButtonDefaults.buttonColors(
            containerColor = OperatorPalette.Warn,
            contentColor = OperatorPalette.Background
          ),
          modifier = Modifier.weight(1f)
        ) {
          Text("Approve once", fontWeight = FontWeight.SemiBold)
        }
        OutlinedButton(
          onClick = onReject,
          shape = RoundedCornerShape(10.dp),
          border = BorderStroke(1.dp, OperatorPalette.Hairline),
          colors = ButtonDefaults.outlinedButtonColors(
            containerColor = OperatorPalette.SurfaceHigh,
            contentColor = OperatorPalette.TextPrimary
          ),
          modifier = Modifier.weight(1f)
        ) {
          Text("Deny")
        }
      }
    }
  }
}
