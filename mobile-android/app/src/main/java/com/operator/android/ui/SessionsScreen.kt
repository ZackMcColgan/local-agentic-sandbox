package com.operator.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.operator.android.data.Session

/** Mock destinations shown under the drawer header; clicks are no-ops for now. */
val DrawerNavItems = listOf("Chat", "Board", "Morning Workspace", "Settings")

/**
 * Drawer shell content: Sandy header, New chat button, mock nav rows, then the
 * recents list below. [statusBarsPadding] keeps the title clear of the clock when
 * edge-to-edge draws behind the system bars; the background is OLED black so the
 * sheet paints nothing above true black.
 */
@Composable
fun OperatorDrawer(
  sessions: List<Session>,
  loading: Boolean,
  error: String?,
  onRefresh: () -> Unit,
  onOpen: (Session) -> Unit,
  onNewChat: () -> Unit = {},
  modifier: Modifier = Modifier
) {
  Column(
    modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .statusBarsPadding()
  ) {
    Text(
      "Sandy",
      style = MaterialTheme.typography.titleLarge,
      fontWeight = FontWeight.SemiBold,
      color = OperatorPalette.TextPrimary,
      modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 16.dp)
    )
    Surface(
      shape = RoundedCornerShape(24.dp),
      color = OperatorPalette.AccentSoft,
      modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).clickable { onNewChat() }
    ) {
      Text(
        "+ New chat",
        style = MaterialTheme.typography.labelLarge,
        color = OperatorPalette.Accent,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp)
      )
    }
    DrawerNavItems.forEach { label -> DrawerNavRow(label) }
    Box(Modifier.fillMaxWidth().weight(1f)) {
      RecentsScreen(
        sessions = sessions,
        loading = loading,
        error = error,
        onRefresh = onRefresh,
        onOpen = onOpen
      )
    }
  }
}

/** A single drawer navigation row; the click is a deliberate no-op mock. */
@Composable
private fun DrawerNavRow(label: String) {
  Row(
    Modifier
      .fillMaxWidth()
      .clickable { }
      .padding(horizontal = 20.dp, vertical = 12.dp),
    verticalAlignment = Alignment.CenterVertically
  ) {
    Text(label, style = MaterialTheme.typography.bodyLarge, color = OperatorPalette.TextPrimary)
  }
}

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