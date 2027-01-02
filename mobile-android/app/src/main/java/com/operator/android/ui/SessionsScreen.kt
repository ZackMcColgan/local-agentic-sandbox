package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.operator.android.data.Session

/** Navigation destinations wired in OperatorShell. */
val DrawerNavItems = OperatorDestination.entries.map { it.label }

/** Recents filter pills; Temp mirrors the server temp-thread id prefix. */
enum class RecentsFilter { All, Running, Pinned, Temp }

/** True when the thread id marks a temporary (ephemeral) session. */
fun isTempSession(session: Session): Boolean = session.id.startsWith("temp-")

/** Returns the visible recents filter chips; Pinned and Temp stay hidden until backed by data. */
fun visibleRecentsFilters(sessions: List<Session>): List<RecentsFilter> = buildList {
  add(RecentsFilter.All)
  add(RecentsFilter.Running)
  if (sessions.any { it.pinned }) add(RecentsFilter.Pinned)
  if (sessions.any { isTempSession(it) }) add(RecentsFilter.Temp)
}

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
 * Drawer shell content: header, New chat button, wired nav rows (no
 * unbuilt no-op rows), then the recents list below. Applies both
 * [statusBarsPadding] and [navigationBarsPadding] for edge-to-edge safety.
 */
@Composable
fun OperatorDrawer(
  sessions: List<Session>,
  loading: Boolean,
  error: String?,
  onRefresh: () -> Unit,
  onOpen: (Session) -> Unit,
  modifier: Modifier = Modifier,
  onNewChat: () -> Unit = {},
  onTempChat: (() -> Unit)? = null,
  selectedDestination: OperatorDestination = OperatorDestination.Chat,
  onSelectDestination: ((OperatorDestination) -> Unit)? = null,
  navActions: Map<String, () -> Unit> = emptyMap(),
  nowMillis: Long = System.currentTimeMillis()
) {
  Column(
    modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .statusBarsPadding()
      .navigationBarsPadding()
  ) {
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
      Spacer(Modifier.width(8.dp))
      Box(
        Modifier
          .size(7.dp)
          .clip(CircleShape)
          .background(OperatorPalette.Accent)
      )
    }
    if (onTempChat != null) {
      Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp)
      ) {
        Surface(
          shape = RoundedCornerShape(12.dp),
          color = OperatorPalette.AccentSoft,
          border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
          modifier = Modifier
            .weight(1f)
            .defaultMinSize(minHeight = 44.dp)
            .clickable { onNewChat() }
        ) {
          Box(
            contentAlignment = Alignment.CenterStart,
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)
          ) {
            Text(
              "+ New chat",
              style = MaterialTheme.typography.labelLarge,
              fontWeight = FontWeight.SemiBold,
              color = OperatorPalette.Accent
            )
          }
        }
        Surface(
          shape = RoundedCornerShape(12.dp),
          color = OperatorPalette.SurfaceHigh,
          border = BorderStroke(1.dp, OperatorPalette.Hairline),
          modifier = Modifier
            .defaultMinSize(minHeight = 44.dp)
            .clickable { onTempChat() }
        ) {
          Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)
          ) {
            Text(
              "Temp",
              style = MaterialTheme.typography.labelLarge,
              fontWeight = FontWeight.SemiBold,
              color = OperatorPalette.Warn
            )
          }
        }
      }
    } else {
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = OperatorPalette.AccentSoft,
        border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 16.dp)
          .defaultMinSize(minHeight = 44.dp)
          .clickable { onNewChat() }
      ) {
        Box(
          contentAlignment = Alignment.CenterStart,
          modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)
        ) {
          Text(
            "+ New chat",
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.Accent
          )
        }
      }
    }
    Spacer(Modifier.height(4.dp))
    if (onSelectDestination != null) {
      OperatorDestination.entries.forEach { dest ->
        DrawerNavRow(
          label = dest.label,
          icon = drawerNavIcon(dest.label),
          selected = dest == selectedDestination,
          onClick = { onSelectDestination(dest) }
        )
      }
    } else {
      // Render only destinations backed by a real action (hide unbuilt / no-op rows).
      DrawerNavItems.forEach { label ->
        val action = navActions[label]
        if (action != null) {
          DrawerNavRow(
            label = label,
            icon = drawerNavIcon(label),
            selected = false,
            onClick = action
          )
        }
      }
    }
    HorizontalDivider(
      thickness = 0.5.dp,
      color = OperatorPalette.Hairline,
      modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
    )
    Box(Modifier.fillMaxWidth().weight(1f)) {
      RecentsScreen(
        sessions = sessions,
        loading = loading,
        error = error,
        onRefresh = onRefresh,
        onOpen = onOpen,
        nowMillis = nowMillis
      )
    }
  }
}

private fun drawerNavIcon(label: String): ImageVector = when (label.lowercase()) {
  "chat" -> OperatorIcons.NavChat
  "board" -> OperatorIcons.NavBoard
  "morning" -> OperatorIcons.NavMorning
  "projects" -> OperatorIcons.NavProjects
  "workspace" -> OperatorIcons.NavWorkspace
  "schedules" -> OperatorIcons.NavSchedules
  "skills" -> OperatorIcons.NavSkills
  "memory" -> OperatorIcons.NavMemory
  else -> OperatorIcons.NavSettings
}

/** A single compact (~44dp) wired drawer navigation row with a leading monochrome icon. */
@Composable
private fun DrawerNavRow(
  label: String,
  icon: ImageVector,
  selected: Boolean = false,
  onClick: () -> Unit
) {
  Row(
    Modifier
      .fillMaxWidth()
      .defaultMinSize(minHeight = 44.dp)
      .clickable(onClick = onClick)
      .padding(horizontal = 16.dp, vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically
  ) {
    Icon(
      imageVector = icon,
      contentDescription = null,
      tint = if (selected) OperatorPalette.Accent else OperatorPalette.TextSecondary,
      modifier = Modifier.size(18.dp)
    )
    Spacer(Modifier.width(12.dp))
    Text(
      label,
      style = MaterialTheme.typography.bodyMedium,
      fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
      color = if (selected) OperatorPalette.Accent else OperatorPalette.TextPrimary
    )
  }
}

/**
 * Flat hairline recents list over GET /api/threads: status dot, one-line
 * truncated title, and relative time per row; data-backed filter chips above
 * the list, a 48dp refresh control, and a live thread count. [nowMillis]
 * anchors the relative timestamps so goldens stay deterministic.
 */
@Composable
fun RecentsScreen(
  sessions: List<Session>,
  loading: Boolean,
  error: String?,
  onRefresh: () -> Unit,
  onOpen: (Session) -> Unit,
  modifier: Modifier = Modifier,
  nowMillis: Long = System.currentTimeMillis()
) {
  var query by remember { mutableStateOf("") }
  var filter by remember { mutableStateOf(RecentsFilter.All) }
  val availableFilters = remember(sessions) { visibleRecentsFilters(sessions) }
  LaunchedEffect(availableFilters) {
    if (filter !in availableFilters) filter = RecentsFilter.All
  }
  val filtered = remember(sessions, query, filter) {
    filterSessions(sessions, filter, query)
  }

  Column(
    modifier
      .fillMaxSize()
      .background(MaterialTheme.colorScheme.background)
      .padding(horizontal = 16.dp, vertical = 8.dp)
  ) {
    Row(
      Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically
    ) {
      Text(
        "Recents",
        style = MaterialTheme.typography.titleMedium,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary
      )
      Spacer(Modifier.width(8.dp))
      Text(
        "${filtered.size} threads",
        style = MaterialTheme.typography.bodySmall,
        color = OperatorPalette.TextSecondary
      )
      Spacer(Modifier.weight(1f))
      IconButton(
        onClick = onRefresh,
        modifier = Modifier.size(40.dp)
      ) {
        Icon(
          imageVector = Icons.Default.Refresh,
          contentDescription = "Refresh threads",
          tint = OperatorPalette.TextSecondary
        )
      }
    }
    Surface(
      shape = RoundedCornerShape(12.dp),
      color = OperatorPalette.Surface,
      border = BorderStroke(1.dp, OperatorPalette.Hairline),
      modifier = Modifier.fillMaxWidth().padding(top = 6.dp)
    ) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().padding(start = 12.dp)
      ) {
        Icon(
          imageVector = Icons.Default.Search,
          contentDescription = null,
          tint = OperatorPalette.TextSecondary,
          modifier = Modifier.size(18.dp)
        )
        SearchField(
          value = query,
          onValueChange = { query = it },
          placeholder = "Search threads",
          modifier = Modifier.weight(1f)
        )
      }
    }
    Row(
      Modifier.fillMaxWidth().padding(top = 4.dp),
      horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
      availableFilters.forEach { chip ->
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
        modifier = Modifier.padding(top = 6.dp)
      )
    }
    LazyColumn(
      modifier = Modifier.fillMaxWidth().weight(1f),
      contentPadding = PaddingValues(top = 6.dp),
      verticalArrangement = Arrangement.spacedBy(0.dp)
    ) {
      items(filtered, key = { it.id }) { session ->
        RecentsCard(session = session, onOpen = { onOpen(session) }, nowMillis = nowMillis)
      }
      if (loading) {
        item {
          Text(
            "Loading…",
            style = MaterialTheme.typography.bodySmall,
            color = OperatorPalette.TextSecondary,
            modifier = Modifier.padding(vertical = 8.dp)
          )
        }
      }
    }
  }
}
