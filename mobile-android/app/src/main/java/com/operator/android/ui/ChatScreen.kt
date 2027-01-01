package com.operator.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

val MODEL_OPTIONS = listOf("Pi Qwen4 35B", "operator", "gpt-5.2", "claude-4.5", "llama-4-scout")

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
 * Mocked phased conversation state rendered by [PhasedChatContent]. This is the
 * design-review mock: the transcript (brief, thought, tool phases, approval,
 * assistant reply) is scripted so the goldens stay deterministic.
 */
data class PhasedMockState(
  val brief: String,
  val assistantReply: String,
  val thoughtSummary: String,
  val thoughtDetail: String,
  val phases: List<ToolPhase>,
  val approval: ApprovalUi,
  val tokenParts: List<String>,
  val contextTokens: Long?,
  val running: Boolean,
  val showLatest: Boolean,
  val briefExpanded: Boolean = false,
  val thoughtExpanded: Boolean = false
)

/** The scripted mock conversation used by [ChatScreen] and the goldens. */
fun phasedMockState(): PhasedMockState = PhasedMockState(
  brief = "TASK: refactor the drawer truncation, add status dots, and verify the " +
    "chat feed goldens end to end across the whole pipeline.",
  assistantReply = "Done. The drawer rows truncate cleanly, status dots are live, " +
    "and both goldens are recorded.",
  thoughtSummary = "checking the recents truncation fix",
  thoughtDetail = "Read RecentsScreen, compared sessionTitle against the stored " +
    "titles, confirmed the ellipsis path before touching the feed.",
  phases = listOf(
    ToolPhase("Explore", "5 calls", true),
    ToolPhase("Edit ChatScreen.kt", "+42 -17", true),
    ToolPhase("Run tests", "streaming…", false)
  ),
  approval = ApprovalUi(id = "a1", tool = "shell", riskReason = "git push origin develop", targetDomain = null),
  tokenParts = listOf("48 tok/s", "ctx 48k", "cache 71%"),
  contextTokens = 48_000L,
  running = false,
  showLatest = false
)

/**
 * Phased chat surface: Sandy header with model pill and optional context-token
 * pill, emerald user bubble with expand, plain-text assistant reply, collapsible
 * Thought chip, tool phase rows, approval card wired to the approvals API, token
 * footer, and a rounded composer (attach/mic/send; Steer/Stop while running).
 */
@Composable
fun PhasedChatContent(
  state: PhasedMockState,
  onApprove: () -> Unit,
  onDeny: () -> Unit,
  onAttach: () -> Unit,
  onMic: () -> Unit,
  onSend: (String) -> Unit,
  onSteer: (String) -> Unit,
  onStop: () -> Unit,
  onLatest: () -> Unit
) {
  var briefExpanded by remember { mutableStateOf(state.briefExpanded) }
  var thoughtExpanded by remember { mutableStateOf(state.thoughtExpanded) }
  var draft by remember { mutableStateOf("") }

  Column(
    Modifier
      .fillMaxSize()
      .background(MaterialTheme.colorScheme.background)
  ) {
    // Header: Sandy wordmark + model pill + context-tokens pill (only with data).
    Row(
      Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      Text(
        "Sandy",
        style = MaterialTheme.typography.titleLarge,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary
      )
      Spacer(Modifier.width(10.dp))
      Surface(shape = RoundedCornerShape(percent = 50), color = OperatorPalette.AccentSoft) {
        Row(
          Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text("Pi Qwen4 35B", style = MaterialTheme.typography.labelMedium, color = OperatorPalette.Accent)
        }
      }
      state.contextTokens?.let { tokens ->
        Spacer(Modifier.width(8.dp))
        ContextTokensPill(tokens)
      }
    }

    if (state.showLatest) {
      Row(Modifier.fillMaxWidth().padding(end = 16.dp), horizontalArrangement = Arrangement.End) {
        LatestPill(onClick = onLatest)
      }
    }

    LazyColumn(
      modifier = Modifier.weight(1f).fillMaxWidth(),
      contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
      // User brief: emerald bubble, truncated preview, raw TASK behind expand.
      item {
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
                if (briefExpanded) state.brief else briefPreview(state.brief),
                style = MaterialTheme.typography.bodyMedium,
                color = OperatorPalette.TextPrimary
              )
              Text(
                if (briefExpanded) "Show less" else "Expand",
                style = MaterialTheme.typography.labelSmall,
                color = OperatorPalette.Accent,
                modifier = Modifier
                  .padding(top = 6.dp)
                  .clickable { briefExpanded = !briefExpanded }
              )
            }
          }
        }
      }

      item { ThoughtChip(summary = state.thoughtSummary, detail = state.thoughtDetail, expanded = thoughtExpanded, onToggle = { thoughtExpanded = !thoughtExpanded }) }

      item {
        Column(Modifier.fillMaxWidth()) {
          state.phases.forEach { phase -> ToolPhaseRow(phase.tool, phase.detail, phase.done) }
        }
      }

      item {
        ApprovalCard(
          approval = state.approval,
          onApprove = onApprove,
          onReject = onDeny,
          modifier = Modifier.padding(vertical = 6.dp)
        )
      }

      // Assistant: plain text, no bubble.
      item {
        Text(
          state.assistantReply,
          style = MaterialTheme.typography.bodyMedium,
          color = OperatorPalette.TextPrimary,
          modifier = Modifier.fillMaxWidth()
        )
      }
    }

    TokenFooter(state.tokenParts)

    // Rounded composer: attach + mic + send, or Steer/Stop while running.
    Surface(
      shape = RoundedCornerShape(28.dp),
      color = OperatorPalette.Surface,
      modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp)
    ) {
      Row(
        Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        SearchField(value = draft, onValueChange = { draft = it }, placeholder = "Message Sandy")
        Spacer(Modifier.width(8.dp))
        ComposerIconButton(label = "Attach", onClick = onAttach)
        Spacer(Modifier.width(8.dp))
        ComposerIconButton(label = "Mic", accentWhenActive = false, onClick = onMic)
        Spacer(Modifier.width(8.dp))
        if (state.running) {
          ComposerIconButton(label = "Steer", accentWhenActive = false, onClick = { onSteer(draft); draft = "" })
          Spacer(Modifier.width(8.dp))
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

/**
 * Primary chat surface rendering the mocked phased transcript. Approval buttons
 * wire to the existing approvals API via [ChatViewModel.decide].
 */
@Composable
fun ChatScreen(viewModel: ChatViewModel, onOpenDrawer: () -> Unit, contentPadding: PaddingValues) {
  val approval = ApprovalUi(id = "a1", tool = "shell", riskReason = "git push origin develop", targetDomain = null)
  PhasedChatContent(
    state = phasedMockState(),
    onApprove = { viewModel.decide(approval, true) },
    onDeny = { viewModel.decide(approval, false) },
    onAttach = {},
    onMic = viewModel::listenAndSteer,
    onSend = { viewModel.send(it) },
    onSteer = { viewModel.steerDraft(it) },
    onStop = { viewModel.stopTurn() },
    onLatest = {}
  )
}

/** Circular composer action button (mic / send) with emerald fill when active. */
@Composable
private fun ComposerIconButton(
  label: String,
  accentWhenActive: Boolean = false,
  onClick: () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(percent = 50),
    color = if (accentWhenActive) OperatorPalette.Accent else OperatorPalette.SurfaceHigh,
    modifier = Modifier.clickable(onClick = onClick)
  ) {
    Text(
      label,
      style = MaterialTheme.typography.labelSmall,
      color = if (accentWhenActive) OperatorPalette.OnAccent else OperatorPalette.Accent,
      modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp)
    )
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