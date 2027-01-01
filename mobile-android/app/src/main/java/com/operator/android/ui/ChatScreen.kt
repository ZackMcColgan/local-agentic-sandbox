package com.operator.android.ui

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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.systemBars
import androidx.compose.ui.unit.dp

/** Primary chat surface wired to the sandbox API at 192.168.50.254. */
@Composable
fun ChatScreen(viewModel: ChatViewModel) {
  val state by viewModel.state.collectAsState()
  val listState = rememberLazyListState()
  var draft by remember { mutableStateOf("") }

  LaunchedEffect(Unit) {
    viewModel.refreshApprovals()
    viewModel.loadHistory()
  }
  LaunchedEffect(state.messages.size) {
    if (state.messages.isNotEmpty()) listState.animateScrollToItem(state.messages.lastIndex)
  }

  val insets = WindowInsets.systemBars.asPaddingValues()
  Scaffold(
    topBar = {
      // enableEdgeToEdge draws behind the status bar: pad the header by the
      // real status-bar inset so the title never sits under the clock/battery.
      Column(Modifier.fillMaxWidth().padding(top = insets.calculateTopPadding(), start = 12.dp, end = 12.dp, bottom = 4.dp)) {
        Text("Operator", style = MaterialTheme.typography.titleLarge)
        Text("Session ${viewModel.threadId.takeLast(10)}", style = MaterialTheme.typography.bodySmall)
      }
    },
    // Outer scaffold in OperatorApp reserves the bottom NavigationBar height;
    // consume system insets for the status bar only so nothing draws under it.
    contentWindowInsets = WindowInsets.systemBars.only(WindowInsetsSides.Top)
  ) { padding ->
    // Apply the outer scaffold insets (status bar + bottom NavigationBar) so the
    // composer row is never clipped behind the bottom nav.
    Column(Modifier.padding(padding).fillMaxSize()) {
      BrowserTakeoverWidget(
        browserActive = state.browserActive,
        browserMessage = state.browserMessage,
        onTakeOver = viewModel::takeOverBrowser,
        onResume = viewModel::resumeBrowser
      )
      if (state.approvals.isNotEmpty()) {
        Column(Modifier.padding(horizontal = 12.dp)) {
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
        contentPadding = PaddingValues(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)
      ) {
        items(state.messages, key = { it.id }) { message ->
          ChatBubbleCard(message)
        }
      }
      state.error?.let { error ->
        Text(
          error,
          color = MaterialTheme.colorScheme.error,
          style = MaterialTheme.typography.bodySmall,
          modifier = Modifier.padding(horizontal = 12.dp)
        )
      }
      Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
        // Weight-based row: the text field takes the remaining width and the
        // trailing actions stay fixed, so the row never overflows on narrow screens.
        OutlinedTextField(
          value = draft,
          onValueChange = { draft = it },
          placeholder = { Text("Message Operator") },
          modifier = Modifier.weight(1f)
        )
        Spacer(Modifier.width(8.dp))
        if (state.busy || state.listening) {
          CircularProgressIndicator()
        } else {
          Button(
            onClick = {
              viewModel.send(draft)
              draft = ""
            },
            enabled = draft.isNotBlank()
          ) { Text("Send") }
        }
        // Slice 3 mic: RECORD_AUDIO is a dangerous permission (revocable in
        // Settings), so check/request it at runtime before dictation.
        val micPermissionLauncher = rememberLauncherForActivityResult(
          ActivityResultContracts.RequestPermission()
        ) { granted ->
          if (granted) viewModel.listenAndSteer()
        }
        val context = LocalContext.current
        OutlinedButton(onClick = {
          if (androidx.core.content.ContextCompat.checkSelfPermission(
              context,
              Manifest.permission.RECORD_AUDIO
            ) == PackageManager.PERMISSION_GRANTED
          ) {
            viewModel.listenAndSteer()
          } else {
            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
          }
        }) {
          Text(if (state.listening) "Listening…" else "Mic")
        }
        Spacer(Modifier.width(8.dp))
        OutlinedButton(onClick = { viewModel.refreshApprovals() }) { Text("Sync") }
      }
    }
  }
}

@Composable
private fun ChatBubbleCard(message: ChatBubble) {
  Card(
    colors = if (message.role == "user") {
      CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer)
    } else {
      CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant)
    },
    modifier = Modifier.fillMaxWidth(0.92f)
  ) {
    Column(Modifier.padding(12.dp)) {
      Text(
        if (message.role == "user") "You" else "Operator",
        style = MaterialTheme.typography.labelMedium
      )
      Spacer(Modifier.height(4.dp))
      Text(message.content.ifEmpty { if (message.pending) "…" else "" })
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
  Card(
    modifier = modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.secondaryContainer)
  ) {
    Column(Modifier.padding(12.dp)) {
      Text(
        if (browserActive) "Browser: owner in control" else "Browser: agent in control",
        style = MaterialTheme.typography.titleSmall
      )
      browserMessage?.let {
        Text(it, style = MaterialTheme.typography.bodySmall)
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
  Card(
    modifier = modifier.fillMaxWidth(),
    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.tertiaryContainer)
  ) {
    Column(Modifier.padding(12.dp)) {
      Text("Approval: ${approval.tool}", style = MaterialTheme.typography.titleSmall)
      Text(approval.riskReason, style = MaterialTheme.typography.bodySmall)
      approval.targetDomain?.let {
        Text("Domain: $it", style = MaterialTheme.typography.bodySmall)
      }
      Spacer(Modifier.height(8.dp))
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(onClick = onApprove) { Text("Approve") }
        OutlinedButton(onClick = onReject) { Text("Reject") }
      }
    }
  }
}