package com.operator.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.operator.android.data.Session

/**
 * Redesign: recents search list over GET /api/threads with client-side search.
 * Emerald cards, rounded search field, filtered by title/id.
 */
@Composable
fun RecentsScreen(
  sessions: List<Session>,
  loading: Boolean,
  error: String?,
  onRefresh: () -> Unit,
  onOpen: (Session) -> Unit,
  modifier: Modifier = Modifier
) {
  var query by remember { mutableStateOf("") }
  val filtered = remember(sessions, query) {
    val needle = query.trim().lowercase()
    sessions.filter {
      needle.isEmpty() ||
        it.title.lowercase().contains(needle) ||
        it.id.lowercase().contains(needle)
    }
  }

  Column(modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).padding(16.dp)) {
    Text(
      "Recents",
      style = MaterialTheme.typography.titleLarge,
      fontWeight = FontWeight.SemiBold,
      color = OperatorPalette.TextPrimary
    )
    Surface(
      shape = RoundedCornerShape(24.dp),
      color = OperatorPalette.Surface,
      modifier = Modifier.fillMaxWidth().padding(top = 12.dp)
    ) {
      SearchField(
        value = query,
        onValueChange = { query = it },
        placeholder = "Search sessions"
      )
    }
    error?.let {
      Text(
        it,
        color = MaterialTheme.colorScheme.error,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.padding(top = 8.dp)
      )
    }
    LazyColumn(
      modifier = Modifier.fillMaxWidth().weight(1f),
      contentPadding = PaddingValues(top = 12.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      items(filtered, key = { it.id }) { session ->
        RecentsCard(session = session, onOpen = { onOpen(session) })
      }
      if (loading) {
        item { Text("Loading…", style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary) }
      }
    }
  }
}

fun chatLabel(session: Session): String = session.updatedAt?.take(16)?.replace('T', ' ') ?: session.id