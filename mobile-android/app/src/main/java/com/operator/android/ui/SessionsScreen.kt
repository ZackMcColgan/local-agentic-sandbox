package com.operator.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.operator.android.data.Session

/** Read-only session browser over GET /api/threads. */
@Composable
fun SessionsScreen(
  sessions: List<Session>,
  loading: Boolean,
  error: String?,
  onRefresh: () -> Unit,
  onOpen: (Session) -> Unit,
  modifier: Modifier = Modifier
) {
  Column(modifier.fillMaxSize().padding(12.dp)) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      Button(onClick = onRefresh, enabled = !loading) {
        Text(if (loading) "Loading…" else "Refresh sessions")
      }
    }
    error?.let {
      Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(top = 8.dp))
    }
    LazyColumn(
      modifier = Modifier.fillMaxWidth().weight(1f),
      contentPadding = PaddingValues(top = 12.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      items(sessions, key = { it.id }) { session ->
        Card(onClick = { onOpen(session) }, modifier = Modifier.fillMaxWidth()) {
          Column(Modifier.padding(12.dp)) {
            Text(session.title, style = MaterialTheme.typography.titleSmall)
            Text(chatLabel(session), style = MaterialTheme.typography.bodySmall)
          }
        }
      }
    }
  }
}

fun chatLabel(session: Session): String = session.updatedAt?.take(16)?.replace('T', ' ') ?: session.id