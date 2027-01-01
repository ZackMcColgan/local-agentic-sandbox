package com.operator.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

val MODEL_OPTIONS = listOf("operator", "gpt-5.2", "claude-4.5", "llama-4-scout")

/**
 * Primary chat surface: emerald header with model pill, chat bubbles, rounded composer.
 * Navigation is handled by the app-level modal drawer ([onOpenDrawer]); the recents
 * list lives there, not in an inline sheet or a bottom bar. [contentPadding] is the
 * Scaffold-provided padding passed through by the app shell.
 */
@Composable
fun ChatScreen(viewModel: ChatViewModel, onOpenDrawer: () -> Unit, contentPadding: PaddingValues) {
  val state by viewModel.state.collectAsState()
  val listState = rememberLazyListState()
  var draft by remember { mutableStateOf("") }
  var modelPickerOpen by remember { mutableStateOf(false) }

  LaunchedEffect(Unit) { viewModel.refreshApprovals() }
  // In-app update check on entry: the banner appears only for a newer published build.
  LaunchedEffect(Unit) { viewModel.refreshUpdate() }
  LaunchedEffect(state.messages.size) {
    if (state.messages.isNotEmpty()) listState.animateScrollToItem(state.messages.lastIndex)
  }

  // enableEdgeToEdge draws behind the system bars, so pad the whole surface by the
  // Scaffold-provided content padding: status bar above the header, navigation bar
  // below the composer. (contentPadding carries the system-bars insets.)
  Column(
    Modifier
      .fillMaxSize()
      .background(MaterialTheme.colorScheme.background)
      .padding(contentPadding)
  ) {
    // Header: Operator wordmark + live model pill + session id.
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp)) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
          "Sandy",
          style = MaterialTheme.typography.titleLarge,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.TextPrimary
        )
        Spacer(Modifier.width(10.dp))
        Surface(
          shape = RoundedCornerShape(percent = 50),
          color = OperatorPalette.AccentSoft,
          modifier = Modifier.clickable { modelPickerOpen = !modelPickerOpen }
        ) {
          Row(
            Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically
          ) {
            Box(Modifier.size(7.dp).clip(CircleShape).background(OperatorPalette.Accent))
            Spacer(Modifier.width(6.dp))
            Text(state.model, style = MaterialTheme.typography.labelMedium, color = OperatorPalette.Accent)
          }
        }
      }
      // Drawer trigger: the recents list is drawer content, not an inline sheet.
      Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
          .padding(top = 2.dp)
          .clip(RoundedCornerShape(6.dp))
          .clickable {
            viewModel.loadSessions()
            onOpenDrawer()
          }
      ) {
        Text(
          "☰ Sessions",
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.Accent
        )
        Spacer(Modifier.width(6.dp))
        Text(
          viewModel.threadId.takeLast(10),
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextSecondary
        )
      }
    }

    // Model pill dropdown: pick the active model label.
    if (modelPickerOpen) {
      Surface(
        shape = RoundedCornerShape(16.dp),
        color = OperatorPalette.SurfaceHigh,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp)
      ) {
        Column(Modifier.padding(8.dp)) {
          MODEL_OPTIONS.forEach { model ->
            Text(
              model,
              style = MaterialTheme.typography.bodyMedium,
              color = if (model == state.model) OperatorPalette.Accent else OperatorPalette.TextPrimary,
              modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .clickable {
                  viewModel.setModel(model)
                  modelPickerOpen = false
                }
                .padding(horizontal = 10.dp, vertical = 10.dp)
            )
          }
        }
      }
    }

    // In-app update banner: only when GET /api/app-version publishes a newer build.
    state.update?.let { update ->
      UpdateBanner(
        state = update,
        onTap = viewModel::installUpdate
      )
    }

    BrowserTakeoverWidget(
      browserActive = state.browserActive,
      browserMessage = state.browserMessage,
      onTakeOver = viewModel::takeOverBrowser,
      onResume = viewModel::resumeBrowser
    )

    if (state.approvals.isNotEmpty()) {
      Column(Modifier.padding(horizontal = 16.dp)) {
        state.approvals.forEach { approval ->
          ApprovalCard(
            approval = approval,
            onApprove = { viewModel.decide(approval, true) },
            onReject = { viewModel.decide(approval, false) },
            modifier = Modifier.padding(bottom = 8.dp)
          )
        }
      }
    }

    LazyColumn(
      state = listState,
      modifier = Modifier.weight(1f).fillMaxWidth(),
      contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
      items(state.messages, key = { it.id }) { message ->
        ChatBubbleRow(message)
      }
    }

    state.error?.let { error ->
      Text(
        error,
        color = MaterialTheme.colorScheme.error,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.padding(horizontal = 16.dp)
      )
    }

    // Rounded composer: text field + circular mic + circular send.
    Surface(
      shape = RoundedCornerShape(28.dp),
      color = OperatorPalette.Surface,
      modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp)
    ) {
      Row(
        Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Box(Modifier.weight(1f).heightIn(min = 40.dp), contentAlignment = Alignment.CenterStart) {
          SearchField(value = draft, onValueChange = { draft = it }, placeholder = "Message Sandy")
        }
        Spacer(Modifier.width(8.dp))
        ComposerIconButton(
          label = if (state.listening) "…live" else "Mic",
          accentWhenActive = state.listening,
          onClick = viewModel::listenAndSteer
        )
        Spacer(Modifier.width(8.dp))
        if (state.busy) {
          CircularProgressIndicator(
            modifier = Modifier.size(24.dp),
            color = OperatorPalette.Accent,
            strokeWidth = 2.dp
          )
        } else {
          ComposerIconButton(
            label = "Send",
            accentWhenActive = draft.isNotBlank(),
            onClick = {
              viewModel.send(draft)
              draft = ""
            }
          )
        }
      }
    }
  }
}

/** Circular composer action button (mic / send) with emerald fill when active. */
@Composable
private fun ComposerIconButton(label: String, accentWhenActive: Boolean, onClick: () -> Unit) {
  Surface(
    shape = CircleShape,
    color = if (accentWhenActive) OperatorPalette.Accent else OperatorPalette.SurfaceHigh,
    modifier = Modifier.size(44.dp).clickable(onClick = onClick)
  ) {
    Box(contentAlignment = Alignment.Center) {
      Text(
        label,
        style = MaterialTheme.typography.labelSmall,
        color = if (accentWhenActive) OperatorPalette.OnAccent else OperatorPalette.Accent,
        textAlign = TextAlign.Center
      )
    }
  }
}

/** One chat bubble: user messages align right in emerald, assistant left in surface. */
@Composable
private fun ChatBubbleRow(message: ChatBubble) {
  val user = message.role == "user"
  Row(
    Modifier.fillMaxWidth(),
    horizontalArrangement = if (user) Arrangement.End else Arrangement.Start
  ) {
    Surface(
      shape = RoundedCornerShape(
        topStart = 18.dp,
        topEnd = 18.dp,
        bottomStart = if (user) 18.dp else 6.dp,
        bottomEnd = if (user) 6.dp else 18.dp
      ),
      color = if (user) OperatorPalette.AccentDeep else OperatorPalette.SurfaceHigh,
      modifier = Modifier.widthIn(max = 300.dp)
    ) {
      Column(Modifier.padding(12.dp)) {
        Text(
          if (user) "You" else "Sandy",
          style = MaterialTheme.typography.labelMedium,
          color = if (user) OperatorPalette.Accent else OperatorPalette.TextSecondary
        )
        Spacer(Modifier.height(4.dp))
        val content = message.content.ifEmpty { if (message.pending) "…" else "" }
        // Fenced blocks render as copyable code cards; prose keeps the plain style.
        parseBubbleSegments(content).forEach { segment ->
          when (segment) {
            is BubbleSegment.TextSegment -> Text(
              segment.text,
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.TextPrimary
            )
            is BubbleSegment.CodeSegment -> CodeBlockCard(
              language = segment.language,
              code = segment.code,
              modifier = Modifier.padding(vertical = 6.dp)
            )
          }
        }
      }
    }
  }
}

/**
 * Slice 3 browser takeover widget: shows the live browser handoff state for this
 * session with Take Over / Resume controls bound to POST /api/host/browser.
 */
@Composable
private fun BrowserTakeoverWidget(
  browserActive: Boolean,
  browserMessage: String?,
  onTakeOver: () -> Unit,
  onResume: () -> Unit,
  modifier: Modifier = Modifier
) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.SurfaceHigh,
    modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)
  ) {
    Column(Modifier.padding(12.dp)) {
      Text(
        if (browserActive) "Browser: owner in control" else "Browser: agent in control",
        style = MaterialTheme.typography.titleSmall,
        color = OperatorPalette.TextPrimary
      )
      browserMessage?.let {
        Text(it, style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary)
      }
      Spacer(Modifier.height(8.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(onClick = onTakeOver, enabled = !browserActive) { Text("Take Over") }
        OutlinedButton(onClick = onResume, enabled = browserActive) { Text("Resume Agent") }
      }
    }
  }
}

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
      approval.targetDomain?.let {
        Text("Domain: $it", style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary)
      }
      Spacer(Modifier.height(8.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(onClick = onApprove) { Text("Approve") }
        OutlinedButton(onClick = onReject) { Text("Reject") }
      }
    }
  }
}