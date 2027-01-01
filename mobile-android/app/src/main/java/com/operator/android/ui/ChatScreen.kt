package com.operator.android.ui

import android.Manifest
import android.content.pm.PackageManager
import android.provider.OpenableColumns
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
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
  val tokenParts: List<String> = emptyList(),
  val error: String? = null,
  val browserActive: Boolean = false,
  val browserMessage: String? = null,
  val isTemporary: Boolean = false,
  val attachedFiles: List<String> = emptyList()
)

/**
 * Derives the live phased state from the view-model state: user messages keep
 * the emerald bubble, streaming [ChatEvent.Thinking] payloads become the thought
 * chip, every assistant message renders prose + fenced code cards, and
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
    tokenParts = state.tokenParts,
    error = state.error,
    browserActive = state.browserActive,
    browserMessage = state.browserMessage,
    isTemporary = state.isTemporary,
    attachedFiles = state.attachedFiles
  )
}

/** Renders assistant content split into prose and copyable fenced [CodeBlockCard]s. */
@Composable
private fun AssistantMessageBody(content: String, modifier: Modifier = Modifier) {
  val segments = remember(content) { parseBubbleSegments(content) }
  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    segments.forEach { segment ->
      when (segment) {
        is BubbleSegment.TextSegment -> {
          if (segment.text.isNotEmpty()) {
            Text(
              segment.text,
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.TextPrimary,
              modifier = Modifier.fillMaxWidth()
            )
          }
        }
        is BubbleSegment.CodeSegment -> {
          CodeBlockCard(language = segment.language, code = segment.code)
        }
      }
    }
  }
}

/**
 * Phased chat surface: 48dp drawer button + header with server model pill
 * and optional context-token pill, error banner bound to [PhasedUiState.error],
 * emerald user bubbles with expand, segmented assistant replies with copyable
 * code cards, collapsible Thought chip per turn, live tool phase rows, approval
 * cards, live token footer, and a compact rounded composer.
 */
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
  showLatest: Boolean = false,
  latestSignal: Long = 0L,
  toastMessage: String? = null
) {
  val listState = rememberLazyListState()
  var briefExpandedIds by remember { mutableStateOf(emptySet<String>()) }
  var thoughtExpandedIds by remember { mutableStateOf(emptySet<String>()) }
  var draft by remember { mutableStateOf("") }

  LaunchedEffect(latestSignal) {
    if (latestSignal > 0 && listState.layoutInfo.totalItemsCount > 0) {
      listState.animateScrollToItem(listState.layoutInfo.totalItemsCount - 1)
    }
  }

  Column(
    modifier
      .fillMaxSize()
      .background(MaterialTheme.colorScheme.background)
  ) {
    // Header: 48dp drawer hamburger + app wordmark + server model pill + context-tokens pill.
    Row(
      Modifier
        .fillMaxWidth()
        .padding(start = 4.dp, end = 16.dp, top = 6.dp, bottom = 6.dp),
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
        style = MaterialTheme.typography.titleLarge,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary
      )
      if (state.model.isNotBlank()) {
        Spacer(Modifier.width(10.dp))
        Surface(shape = RoundedCornerShape(percent = 50), color = OperatorPalette.AccentSoft) {
          Row(
            Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically
          ) {
            Text(
              state.model,
              style = MaterialTheme.typography.labelMedium,
              color = OperatorPalette.Accent,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis
            )
          }
        }
      }
      state.contextTokens?.let { tokens ->
        Spacer(Modifier.width(8.dp))
        ContextTokensPill(tokens)
      }
      if (state.isTemporary) {
        Spacer(Modifier.width(8.dp))
        Surface(shape = RoundedCornerShape(percent = 50), color = OperatorPalette.SurfaceHigh) {
          Text(
            "Temp",
            style = MaterialTheme.typography.labelSmall,
            color = OperatorPalette.Warn,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
          )
        }
      }
    }

    // Browser takeover live control bar.
    if (state.browserActive || !state.browserMessage.isNullOrBlank()) {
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

    if (state.attachedFiles.isNotEmpty()) {
      Text(
        "Attached: " + state.attachedFiles.joinToString(", "),
        style = MaterialTheme.typography.labelSmall,
        color = OperatorPalette.Accent,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
      )
    }

    // Error banner bound directly to state.error.
    state.error?.takeIf { it.isNotBlank() }?.let { err ->
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.errorContainer,
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 16.dp, vertical = 4.dp)
      ) {
        Text(
          err,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onErrorContainer,
          modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
        )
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

    if (showLatest) {
      Row(Modifier.fillMaxWidth().padding(end = 16.dp), horizontalArrangement = Arrangement.End) {
        LatestPill(onClick = onLatest)
      }
    }

    LazyColumn(
      modifier = Modifier.weight(1f).fillMaxWidth(),
      state = listState,
      contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
      items(state.messages, key = { it.id }) { message ->
        if (message.role == "assistant") {
          AssistantMessageBody(content = message.content)
        } else {
          val expanded = briefExpandedIds.contains(message.id)
          Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            Surface(
              shape = RoundedCornerShape(
                topStart = 18.dp,
                topEnd = 18.dp,
                bottomStart = 18.dp,
                bottomEnd = 6.dp
              ),
              color = OperatorPalette.AccentDeep,
              modifier = Modifier.widthIn(max = 300.dp)
            ) {
              Column(Modifier.padding(12.dp)) {
                Text("You", style = MaterialTheme.typography.labelMedium, color = OperatorPalette.Accent)
                Spacer(Modifier.height(4.dp))
                Text(
                  if (expanded) message.content else briefPreview(message.content),
                  style = MaterialTheme.typography.bodyMedium,
                  color = OperatorPalette.TextPrimary
                )
                Box(
                  contentAlignment = Alignment.CenterStart,
                  modifier = Modifier
                    .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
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
        item {
          Column(Modifier.fillMaxWidth()) {
            state.toolPhases.forEach { phase -> ToolPhaseRow(phase.tool, phase.detail, phase.done) }
          }
        }
      }

      items(state.approvals, key = { "a-" + it.id }) { approval ->
        ApprovalCard(
          approval = approval,
          onApprove = { onApprove(approval) },
          onReject = { onDeny(approval) },
          modifier = Modifier.padding(vertical = 6.dp)
        )
      }

      if (state.assistantReply.isNotBlank()) {
        item {
          AssistantMessageBody(content = state.assistantReply)
        }
      }
    }

    TokenFooter(state.tokenParts)

    // Compact rounded composer pill: weighted SearchField + 48dp action buttons.
    Surface(
      shape = RoundedCornerShape(24.dp),
      color = OperatorPalette.Surface,
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp, vertical = 8.dp)
    ) {
      Row(
        Modifier.padding(horizontal = 6.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        SearchField(
          value = draft,
          onValueChange = { draft = it },
          placeholder = "Message Sandy",
          modifier = Modifier.weight(1f)
        )
        Spacer(Modifier.width(4.dp))
        ComposerIconButton(label = "Attach", onClick = onAttach)
        Spacer(Modifier.width(4.dp))
        ComposerIconButton(label = "Mic", accentWhenActive = false, onClick = onMic)
        Spacer(Modifier.width(4.dp))
        if (state.running) {
          ComposerIconButton(
            label = "Steer",
            accentWhenActive = false,
            onClick = { onSteer(draft); draft = "" }
          )
          Spacer(Modifier.width(4.dp))
          ComposerIconButton(label = "Stop", accentWhenActive = true, onClick = onStop)
        } else {
          ComposerIconButton(label = "Send", accentWhenActive = draft.isNotBlank()) {
            onSend(draft)
            draft = ""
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
        viewModel.listenAndSteer()
      } else {
        attachToast = "Microphone permission required for voice steering"
      }
    }

  LaunchedEffect(attachToast) {
    val message = attachToast ?: return@LaunchedEffect
    Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
  }

  PhasedChatContent(
    state = phasedUiStateFrom(state),
    onApprove = { viewModel.decide(it, true) },
    onDeny = { viewModel.decide(it, false) },
    onAttach = { filePicker.launch("*/*") },
    onMic = {
      if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
        PackageManager.PERMISSION_GRANTED
      ) {
        viewModel.listenAndSteer()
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
    showLatest = state.messages.size > 1,
    latestSignal = latestSignal,
    toastMessage = attachToast,
    modifier = Modifier
      .padding(contentPadding)
      .imePadding()
  )
}

/** Composer action pill with 48dp minimum touch target and emerald fill when active. */
@Composable
private fun ComposerIconButton(
  label: String,
  accentWhenActive: Boolean = false,
  onClick: () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(percent = 50),
    color = if (accentWhenActive) OperatorPalette.Accent else OperatorPalette.SurfaceHigh,
    modifier = Modifier
      .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
      .clickable(onClick = onClick)
  ) {
    Box(
      contentAlignment = Alignment.Center,
      modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp)
    ) {
      Text(
        label,
        style = MaterialTheme.typography.labelSmall,
        color = if (accentWhenActive) OperatorPalette.OnAccent else OperatorPalette.Accent
      )
    }
  }
}

/** Approval card with "Approve once" / "Deny" actions. */
@Composable
private fun ApprovalCard(
  approval: ApprovalUi,
  onApprove: () -> Unit,
  onReject: () -> Unit,
  modifier: Modifier = Modifier
) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.AccentSoft,
    modifier = modifier.fillMaxWidth()
  ) {
    Column(Modifier.padding(12.dp)) {
      Text("Approval: ${approval.tool}", style = MaterialTheme.typography.titleSmall, color = OperatorPalette.Warn)
      Text(approval.riskReason, style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextPrimary)
      Spacer(Modifier.height(8.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(onClick = onApprove) { Text("Approve once") }
        OutlinedButton(onClick = onReject) { Text("Deny") }
      }
    }
  }
}
