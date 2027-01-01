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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

/** Primary chat surface wired to the sandbox API at 192.168.50.254. */
@Composable
fun ChatScreen(viewModel: ChatViewModel) {
  val state by viewModel.state.collectAsState()
  val listState = rememberLazyListState()
  var draft by remember { mutableStateOf("") }

  LaunchedEffect(Unit) { viewModel.refreshApprovals() }
  LaunchedEffect(state.messages.size) {
    if (state.messages.isNotEmpty()) listState.animateScrollToItem(state.messages.lastIndex)
  }

  Scaffold(
    topBar = {
      Column(Modifier.fillMaxWidth().padding(12.dp)) {
        Text("Operator", style = MaterialTheme.typography.titleLarge)
        Text("Session ${viewModel.threadId.takeLast(10)}", style = MaterialTheme.typography.bodySmall)
      }
    }
  ) { padding ->
    Column(Modifier.padding(padding).fillMaxSize()) {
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
        OutlinedTextField(
          value = draft,
          onValueChange = { draft = it },
          placeholder = { Text("Message Operator") },
          modifier = Modifier.weight(1f)
        )
        Spacer(Modifier.width(8.dp))
        if (state.busy) {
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