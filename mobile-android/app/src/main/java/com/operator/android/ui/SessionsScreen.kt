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
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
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

/** Applies the active recents filter, text search, and stable pinned-first ordering. */
fun filterSessions(
  sessions: List<Session>,
  filter: RecentsFilter,
  query: String
): List<Session> {
  val needle = query.trim().lowercase()
  return sessions
    .filter { session ->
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
    .sortedByDescending { it.pinned }
}

/**
 * Drawer shell content: header (with compact top-right TempChat icon), full-width
 * New chat button, recents sessions list at the TOP, and compact 3-column menu
 * navigation grid at the BOTTOM. Applies both [statusBarsPadding] and
 * [navigationBarsPadding] for edge-to-edge safety.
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
  onPinSession: ((Session, Boolean) -> Unit)? = null,
  onRenameSession: ((Session, String) -> Unit)? = null,
  onDeleteSession: ((Session) -> Unit)? = null,
  selectedDestination: OperatorDestination = OperatorDestination.Chat,
  onSelectDestination: ((OperatorDestination) -> Unit)? = null,
  navActions: Map<String, () -> Unit> = emptyMap(),
  nowMillis: Long = System.currentTimeMillis()
) {
  val haptics = rememberOperatorHaptics()
  Column(
    modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .statusBarsPadding()
      .navigationBarsPadding()
  ) {
    Row(
      Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 10.dp, bottom = 8.dp),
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
      Spacer(Modifier.weight(1f))
      if (onTempChat != null) {
        IconButton(
          onClick = {
            haptics.tap()
            onTempChat()
          },
          modifier = Modifier.size(48.dp)
        ) {
          Icon(
            imageVector = OperatorIcons.TempChat,
            contentDescription = "Temporary chat",
            tint = OperatorPalette.TextSecondary,
            modifier = Modifier.size(20.dp)
          )
        }
      }
    }
    Surface(
      shape = RoundedCornerShape(12.dp),
      color = OperatorPalette.AccentSoft,
      border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 16.dp)
        .defaultMinSize(minHeight = 48.dp)
        .clickable {
          haptics.tap()
          onNewChat()
        }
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
    Spacer(Modifier.height(4.dp))
    Box(Modifier.fillMaxWidth().weight(1f)) {
      RecentsScreen(
        sessions = sessions,
        loading = loading,
        error = error,
        onRefresh = onRefresh,
        onOpen = onOpen,
        onPinSession = onPinSession,
        onRenameSession = onRenameSession,
        onDeleteSession = onDeleteSession,
        nowMillis = nowMillis
      )
    }
    val bottomItems: List<DrawerNavEntry> = if (onSelectDestination != null) {
      OperatorDestination.entries.map { dest ->
        DrawerNavEntry(
          label = dest.label,
          icon = drawerNavIcon(dest.label),
          selected = dest == selectedDestination,
          onClick = { onSelectDestination(dest) }
        )
      }
    } else {
      DrawerNavItems.mapNotNull { label ->
        val action = navActions[label] ?: return@mapNotNull null
        DrawerNavEntry(
          label = label,
          icon = drawerNavIcon(label),
          selected = false,
          onClick = action
        )
      }
    }
    if (bottomItems.isNotEmpty()) {
      HorizontalDivider(
        thickness = 0.5.dp,
        color = OperatorPalette.Hairline,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
      )
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)
      ) {
        bottomItems.chunked(3).forEach { rowItems ->
          Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp)
          ) {
            rowItems.forEach { entry ->
              DrawerNavTile(
                entry = entry,
                modifier = Modifier.weight(1f)
              )
            }
            repeat(3 - rowItems.size) {
              Spacer(Modifier.weight(1f))
            }
          }
        }
      }
    }
  }
}

private data class DrawerNavEntry(
  val label: String,
  val icon: ImageVector,
  val selected: Boolean,
  val onClick: () -> Unit
)

private fun drawerNavIcon(label: String): ImageVector = when (label.lowercase()) {
  "chat" -> OperatorIcons.NavChat
  "board" -> OperatorIcons.NavBoard
  "morning" -> OperatorIcons.NavMorning
  "projects" -> OperatorIcons.NavProjects
  "workspace" -> OperatorIcons.NavWorkspace
  "schedules" -> OperatorIcons.NavSchedules
  "skills" -> OperatorIcons.NavSkills
  "memory" -> OperatorIcons.NavMemory
  "tasks" -> Icons.AutoMirrored.Filled.List
  "traces" -> Icons.Default.PlayArrow
  else -> OperatorIcons.NavSettings
}

/** Compact bottom-grid navigation tile for the drawer footer. */
@Composable
private fun DrawerNavTile(
  entry: DrawerNavEntry,
  modifier: Modifier = Modifier
) {
  Surface(
    shape = RoundedCornerShape(10.dp),
    color = if (entry.selected) OperatorPalette.AccentSoft else OperatorPalette.Surface,
    border = BorderStroke(
      1.dp,
      if (entry.selected) OperatorPalette.AccentBorder else OperatorPalette.Hairline
    ),
    modifier = modifier
      .defaultMinSize(minHeight = 44.dp)
      .clickable(onClick = entry.onClick)
  ) {
    Column(
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.Center,
      modifier = Modifier.padding(horizontal = 4.dp, vertical = 6.dp)
    ) {
      Icon(
        imageVector = entry.icon,
        contentDescription = null,
        tint = if (entry.selected) OperatorPalette.Accent else OperatorPalette.TextSecondary,
        modifier = Modifier.size(16.dp)
      )
      Spacer(Modifier.height(3.dp))
      Text(
        entry.label,
        style = MaterialTheme.typography.labelSmall,
        fontWeight = if (entry.selected) FontWeight.SemiBold else FontWeight.Medium,
        color = if (entry.selected) OperatorPalette.Accent else OperatorPalette.TextPrimary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis
      )
    }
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
  onPinSession: ((Session, Boolean) -> Unit)? = null,
  onRenameSession: ((Session, String) -> Unit)? = null,
  onDeleteSession: ((Session) -> Unit)? = null,
  nowMillis: Long = System.currentTimeMillis()
) {
  var query by remember { mutableStateOf("") }
  var filter by remember { mutableStateOf(RecentsFilter.All) }
  var actionSession by remember { mutableStateOf<Session?>(null) }
  var renaming by remember { mutableStateOf(false) }
  var renameDraft by remember { mutableStateOf("") }
  val hasLongPressActions = onPinSession != null || onRenameSession != null || onDeleteSession != null
  val availableFilters = remember(sessions) { visibleRecentsFilters(sessions) }
  LaunchedEffect(availableFilters) {
    if (filter !in availableFilters) filter = RecentsFilter.All
  }
  val filtered = remember(sessions, query, filter) {
    filterSessions(sessions, filter, query)
  }

  actionSession?.let { target ->
    val dismissDialog = {
      actionSession = null
      renaming = false
    }
    AlertDialog(
      onDismissRequest = dismissDialog,
      properties = DialogProperties(usePlatformDefaultWidth = false),
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 24.dp),
      containerColor = OperatorPalette.Surface,
      titleContentColor = OperatorPalette.TextPrimary,
      textContentColor = OperatorPalette.TextSecondary,
      title = {
        Text(
          if (renaming) "Rename chat" else sessionTitle(target),
          style = MaterialTheme.typography.titleMedium,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis
        )
      },
      text = {
        if (renaming) {
          OutlinedTextField(
            value = renameDraft,
            onValueChange = { renameDraft = it },
            label = { Text("Title") },
            singleLine = true,
            colors = OutlinedTextFieldDefaults.colors(
              focusedTextColor = OperatorPalette.TextPrimary,
              unfocusedTextColor = OperatorPalette.TextPrimary,
              focusedBorderColor = OperatorPalette.Accent,
              unfocusedBorderColor = OperatorPalette.Hairline,
              focusedLabelColor = OperatorPalette.Accent,
              unfocusedLabelColor = OperatorPalette.TextSecondary,
              cursorColor = OperatorPalette.Accent
            ),
            modifier = Modifier
              .fillMaxWidth()
              .testTag("session_rename_input")
          )
        } else {
          Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(4.dp)
          ) {
            if (onPinSession != null) {
              SessionActionDialogRow(
                label = if (target.pinned) "Unpin" else "Pin",
                color = OperatorPalette.TextPrimary,
                onClick = {
                  onPinSession(target, !target.pinned)
                  dismissDialog()
                }
              )
            }
            if (onRenameSession != null) {
              SessionActionDialogRow(
                label = "Rename",
                color = OperatorPalette.TextPrimary,
                onClick = {
                  renameDraft = target.title
                  renaming = true
                }
              )
            }
            if (onDeleteSession != null) {
              SessionActionDialogRow(
                label = "Delete",
                color = OperatorPalette.Danger,
                onClick = {
                  onDeleteSession(target)
                  dismissDialog()
                }
              )
            }
          }
        }
      },
      confirmButton = {
        if (renaming) {
          TextButton(
            enabled = renameDraft.trim().isNotEmpty(),
            onClick = {
              onRenameSession?.invoke(target, renameDraft.trim())
              dismissDialog()
            }
          ) {
            Text("Save", color = OperatorPalette.Accent, fontWeight = FontWeight.SemiBold)
          }
        }
      },
      dismissButton = {
        TextButton(onClick = dismissDialog) {
          Text("Cancel", color = OperatorPalette.TextSecondary)
        }
      }
    )
  }

  val haptics = rememberOperatorHaptics()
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
        RecentsCard(
          session = session,
          onOpen = { onOpen(session) },
          nowMillis = nowMillis,
          onLongClick = if (hasLongPressActions) {
            { actionSession = session }
          } else null
        )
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

@Composable
private fun SessionActionDialogRow(
  label: String,
  color: Color,
  onClick: () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(10.dp),
    color = OperatorPalette.SurfaceHigh,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier
      .fillMaxWidth()
      .defaultMinSize(minHeight = 46.dp)
      .clickable(onClick = onClick)
  ) {
    Box(
      contentAlignment = Alignment.CenterStart,
      modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp)
    ) {
      Text(
        label,
        style = MaterialTheme.typography.bodyMedium,
        fontWeight = FontWeight.Medium,
        color = color
      )
    }
  }
}
