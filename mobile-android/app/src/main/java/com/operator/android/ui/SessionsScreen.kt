package com.operator.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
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
import com.operator.android.data.Session

/** Navigation destinations wired in OperatorShell. */
val DrawerNavItems = OperatorDestination.entries.map { it.label }

/** Recents filter pills; Temp mirrors the server temp-thread id prefix. */
enum class RecentsFilter { All, Running, Pinned, Temp }

/** True when the thread id marks a temporary (ephemeral) session. */
fun isTempSession(session: Session): Boolean = session.id.startsWith("temp-")

/** Applies the active recents filter and the client-side text search. */
fun filterSessions(
  sessions: List<Session>,
  filter: RecentsFilter,
  query: String
): List<Session> {
  val needle = query.trim().lowercase()
  return sessions.filter { session ->
    val passesFilter = when (filter) {
      RecentsFilter.All -> true
      RecentsFilter.Running -> isRunningStatus(session.status)
      RecentsFilter.Pinned -> session.pinned
      RecentsFilter.Temp -> isTempSession(session)
    }
    passesFilter &&
      (needle.isEmpty() ||
        session.title.lowercase().contains(needle) ||
        session.id.lowercase().contains(needle))
  }
}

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
  onTempChat: () -> Unit = {},
  selectedDestination: OperatorDestination = OperatorDestination.Chat,
  onSelectDestination: (OperatorDestination) -> Unit = {},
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
    Row(
      Modifier.fillMaxWidth().padding(horizontal = 16.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      Surface(
        shape = RoundedCornerShape(24.dp),
        color = OperatorPalette.AccentSoft,
        modifier = Modifier.weight(1f).clickable { onNewChat() }
      ) {
        Text(
          "+ New chat",
          style = MaterialTheme.typography.labelLarge,
          color = OperatorPalette.Accent,
          modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp)
        )
      }
      Surface(
        shape = RoundedCornerShape(24.dp),
        color = OperatorPalette.SurfaceHigh,
        modifier = Modifier.clickable { onTempChat() }
      ) {
        Text(
          "Temp",
          style = MaterialTheme.typography.labelLarge,
          color = OperatorPalette.Warn,
          modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp)
        )
      }
    }
    OperatorDestination.entries.forEach { dest ->
      DrawerNavRow(
        label = dest.label,
        selected = dest == selectedDestination,
        onClick = { onSelectDestination(dest) }
      )
    }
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

/** A single wired drawer navigation row. */
@Composable
private fun DrawerNavRow(label: String, selected: Boolean, onClick: () -> Unit) {
  Row(
    Modifier
      .fillMaxWidth()
      .clickable(onClick = onClick)
      .padding(horizontal = 20.dp, vertical = 12.dp),
    verticalAlignment = Alignment.CenterVertically
  ) {
    Text(
      label,
      style = MaterialTheme.typography.bodyLarge,
      color = if (selected) OperatorPalette.Accent else OperatorPalette.TextPrimary
    )
  }
}

/**
 * Flat recents list over GET /api/threads: status dot, one-line truncated title,
 * and relative time per row; All/Running/Pinned/Temp filter chips above the list
 * and a live thread count beside the search field. [nowMillis] anchors the
 * relative timestamps so goldens stay deterministic.
 */
@Composable
fun RecentsScreen(
  sessions: List<Session>,
  loading: Boolean,
  error: String?,
  onRefresh: () -> Unit,
  onOpen: (Session) -> Unit,
  nowMillis: Long = System.currentTimeMillis(),
  modifier: Modifier = Modifier
) {
  var query by remember { mutableStateOf("") }
  var filter by remember { mutableStateOf(RecentsFilter.All) }
  val filtered = remember(sessions, query, filter) {
    filterSessions(sessions, filter, query)
  }

  Column(modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).padding(16.dp)) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(
        "Recents",
        style = MaterialTheme.typography.titleLarge,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary
      )
      Spacer(Modifier.width(8.dp))
      Text(
        "${filtered.size} threads",
        style = MaterialTheme.typography.bodySmall,
        color = OperatorPalette.TextSecondary
      )
    }
    Surface(
      shape = RoundedCornerShape(24.dp),
      color = OperatorPalette.Surface,
      modifier = Modifier.fillMaxWidth().padding(top = 12.dp)
    ) {
      SearchField(
        value = query,
        onValueChange = { query = it },
        placeholder = "Search threads"
      )
    }
    Row(
      Modifier.fillMaxWidth().padding(top = 10.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      RecentsFilter.entries.forEach { chip ->
        FilterChip(
          label = chip.name,
          selected = chip == filter,
          onClick = { filter = chip }
        )
      }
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
        RecentsCard(session = session, onOpen = { onOpen(session) }, nowMillis = nowMillis)
      }
      if (loading) {
        item { Text("Loading…", style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary) }
      }
    }
  }
}