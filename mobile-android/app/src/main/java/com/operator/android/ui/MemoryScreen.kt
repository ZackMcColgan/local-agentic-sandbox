package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.operator.android.data.MemoryItem
import com.operator.android.data.MemorySettingsSummary
import com.operator.android.data.OperatorRepository
import com.operator.android.data.addMemory
import com.operator.android.data.deleteMemory
import com.operator.android.data.fetchMemories
import com.operator.android.data.fetchMemorySettings
import com.operator.android.data.updateMemorySettings
import kotlinx.coroutines.launch

/** Filters memory items client-side by key, value, or category. */
internal fun filterMemories(memories: List<MemoryItem>, query: String): List<MemoryItem> {
  val needle = query.trim().lowercase()
  if (needle.isEmpty()) return memories
  return memories.filter { item ->
    item.key.lowercase().contains(needle) ||
      item.value.lowercase().contains(needle) ||
      item.category.lowercase().contains(needle)
  }
}

/** Stateless Memory UI used by [MemoryScreen] and Roborazzi screenshot tests. */
@Composable
fun MemoryScreenContent(
  memories: List<MemoryItem>,
  memorySettings: MemorySettingsSummary?,
  loading: Boolean,
  error: String?,
  feedback: String?,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  onToggleMemoryEnabled: (Boolean) -> Unit,
  onSaveOwnerMemory: (String) -> Unit,
  onAddMemory: (key: String, value: String) -> Unit,
  onDeleteMemory: (MemoryItem) -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp),
  initialQuery: String = ""
) {
  var query by remember(initialQuery) { mutableStateOf(initialQuery) }
  var showAddDialog by remember { mutableStateOf(false) }
  var showEditOwnerDialog by remember { mutableStateOf(false) }
  val filtered = remember(memories, query) { filterMemories(memories, query) }

  Column(
    Modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .padding(contentPadding)
  ) {
    Row(
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 4.dp, vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      IconButton(onClick = onOpenDrawer, modifier = Modifier.size(48.dp)) {
        Icon(Icons.Default.Menu, contentDescription = "Open drawer", tint = OperatorPalette.TextPrimary)
      }
      Text(
        "Memory",
        style = MaterialTheme.typography.titleLarge,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.weight(1f)
      )
      Surface(
        onClick = { showAddDialog = true },
        shape = RoundedCornerShape(percent = 50),
        color = OperatorPalette.AccentSoft,
        border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            "+ Memory",
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.Accent
          )
        }
      }
      IconButton(onClick = onRefresh, modifier = Modifier.size(48.dp)) {
        Icon(Icons.Default.Refresh, contentDescription = "Refresh", tint = OperatorPalette.TextSecondary)
      }
    }

    feedback?.let { msg ->
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = OperatorPalette.AccentSoft,
        border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 16.dp, vertical = 4.dp)
      ) {
        Text(
          msg,
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.Accent,
          modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
        )
      }
    }

    error?.let {
      Text(
        it,
        color = MaterialTheme.colorScheme.error,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
      )
    }

    LazyColumn(
      modifier = Modifier
        .weight(1f)
        .fillMaxWidth(),
      contentPadding = PaddingValues(16.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
      memorySettings?.let { settings ->
        item(key = "memory-settings-card") {
          MemorySettingsCard(
            settings = settings,
            onToggleEnabled = onToggleMemoryEnabled,
            onEditOwnerMemory = { showEditOwnerDialog = true }
          )
        }
      }

      item(key = "memory-search-bar") {
        Surface(
          shape = RoundedCornerShape(12.dp),
          color = OperatorPalette.Surface,
          border = BorderStroke(1.dp, OperatorPalette.Hairline),
          modifier = Modifier.fillMaxWidth()
        ) {
          Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
              .fillMaxWidth()
              .padding(start = 12.dp)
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
              placeholder = "Search standing facts",
              modifier = Modifier.weight(1f)
            )
          }
        }
      }

      if (loading && memories.isEmpty()) {
        item(key = "memory-loading") {
          Text(
            "Loading memories…",
            color = OperatorPalette.TextSecondary,
            style = MaterialTheme.typography.bodyMedium
          )
        }
      } else if (!loading && filtered.isEmpty()) {
        item(key = "memory-empty") {
          Text(
            if (query.isBlank()) "No standing facts saved yet." else "No memories match \"$query\".",
            color = OperatorPalette.TextSecondary,
            style = MaterialTheme.typography.bodyMedium
          )
        }
      }

      items(filtered, key = { it.id }) { item ->
        MemoryFactCard(
          item = item,
          onDelete = { onDeleteMemory(item) }
        )
      }
    }
  }

  if (showAddDialog) {
    AddMemoryDialog(
      onDismiss = { showAddDialog = false },
      onAdd = { key, value ->
        showAddDialog = false
        onAddMemory(key, value)
      }
    )
  }

  if (showEditOwnerDialog && memorySettings != null) {
    EditOwnerMemoryDialog(
      initialText = memorySettings.text,
      maxChars = memorySettings.maxChars,
      onDismiss = { showEditOwnerDialog = false },
      onSave = { nextText ->
        showEditOwnerDialog = false
        onSaveOwnerMemory(nextText)
      }
    )
  }
}

@Composable
private fun MemorySettingsCard(
  settings: MemorySettingsSummary,
  onToggleEnabled: (Boolean) -> Unit,
  onEditOwnerMemory: () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier.fillMaxWidth()
  ) {
    Column(
      modifier = Modifier.padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Column(Modifier.weight(1f)) {
          Text(
            "Owner Memory",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.TextPrimary
          )
          Text(
            "Inject standing context into chat system prompts",
            style = MaterialTheme.typography.bodySmall,
            color = OperatorPalette.TextSecondary
          )
        }
        Spacer(Modifier.width(8.dp))
        Switch(
          checked = settings.memoryEnabled,
          onCheckedChange = onToggleEnabled
        )
      }

      if (settings.text.isNotBlank()) {
        Text(
          settings.text,
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextPrimary,
          maxLines = 3,
          overflow = TextOverflow.Ellipsis
        )
      }

      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Text(
          "${settings.text.length} / ${settings.maxChars} chars",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary,
          modifier = Modifier.weight(1f)
        )
        OutlinedButton(onClick = onEditOwnerMemory) {
          Text("Edit note")
        }
      }
    }
  }
}

@Composable
private fun MemoryFactCard(
  item: MemoryItem,
  onDelete: () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier.fillMaxWidth()
  ) {
    Column(
      modifier = Modifier.padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Surface(
          shape = RoundedCornerShape(percent = 50),
          color = OperatorPalette.AccentSoft,
          border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
        ) {
          Text(
            item.key,
            style = MaterialTheme.typography.labelSmall,
            color = OperatorPalette.Accent,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
          )
        }
        Spacer(Modifier.width(8.dp))
        Text(
          item.category,
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary,
          modifier = Modifier.weight(1f)
        )
        IconButton(onClick = onDelete, modifier = Modifier.size(40.dp)) {
          Icon(
            Icons.Default.Delete,
            contentDescription = "Delete memory ${item.key}",
            tint = OperatorPalette.TextSecondary
          )
        }
      }

      Text(
        item.value,
        style = MaterialTheme.typography.bodyMedium,
        color = OperatorPalette.TextPrimary
      )

      item.updatedAt?.let { stamp ->
        Text(
          "Updated $stamp",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary
        )
      }
    }
  }
}

@Composable
private fun AddMemoryDialog(
  onDismiss: () -> Unit,
  onAdd: (key: String, value: String) -> Unit
) {
  var key by remember { mutableStateOf("") }
  var value by remember { mutableStateOf("") }
  val canSave = key.isNotBlank() && value.isNotBlank()

  AlertDialog(
    onDismissRequest = onDismiss,
    containerColor = OperatorPalette.Surface,
    title = { Text("Add Memory", color = OperatorPalette.TextPrimary) },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedTextField(
          value = key,
          onValueChange = { key = it },
          label = { Text("Key / Scope") },
          placeholder = { Text("preferred_branch") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth()
        )
        OutlinedTextField(
          value = value,
          onValueChange = { value = it },
          label = { Text("Memory content") },
          placeholder = { Text("Always target develop for Android PRs") },
          minLines = 3,
          maxLines = 5,
          modifier = Modifier.fillMaxWidth()
        )
      }
    },
    confirmButton = {
      TextButton(
        enabled = canSave,
        onClick = { onAdd(key.trim(), value.trim()) }
      ) {
        Text("Save", color = if (canSave) OperatorPalette.Accent else OperatorPalette.TextSecondary)
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) {
        Text("Cancel", color = OperatorPalette.TextSecondary)
      }
    }
  )
}

@Composable
private fun EditOwnerMemoryDialog(
  initialText: String,
  maxChars: Int,
  onDismiss: () -> Unit,
  onSave: (String) -> Unit
) {
  var text by remember(initialText) { mutableStateOf(initialText) }
  val overCap = text.length > maxChars

  AlertDialog(
    onDismissRequest = onDismiss,
    containerColor = OperatorPalette.Surface,
    title = { Text("Owner Memory Note", color = OperatorPalette.TextPrimary) },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
          value = text,
          onValueChange = { text = it },
          label = { Text("Standing instructions") },
          minLines = 4,
          maxLines = 8,
          modifier = Modifier.fillMaxWidth()
        )
        Text(
          "${text.length} / $maxChars chars",
          style = MaterialTheme.typography.labelSmall,
          color = if (overCap) MaterialTheme.colorScheme.error else OperatorPalette.TextSecondary
        )
      }
    },
    confirmButton = {
      TextButton(
        enabled = !overCap,
        onClick = { onSave(text) }
      ) {
        Text("Save", color = if (!overCap) OperatorPalette.Accent else OperatorPalette.TextSecondary)
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) {
        Text("Cancel", color = OperatorPalette.TextSecondary)
      }
    }
  )
}

/** Memory screen wired to /api/memory and /api/settings/memory. */
@Composable
fun MemoryScreen(
  repository: OperatorRepository,
  onOpenDrawer: () -> Unit,
  contentPadding: PaddingValues
) {
  var memories by remember { mutableStateOf<List<MemoryItem>>(emptyList()) }
  var memorySettings by remember { mutableStateOf<MemorySettingsSummary?>(null) }
  var cachedOwnerText by remember { mutableStateOf("") }
  var loading by remember { mutableStateOf(true) }
  var error by remember { mutableStateOf<String?>(null) }
  var feedback by remember { mutableStateOf<String?>(null) }
  val scope = rememberCoroutineScope()

  fun reload() {
    loading = true
    error = null
    scope.launch {
      repository.fetchMemories()
        .onSuccess { memories = it }
        .onFailure { error = it.message ?: "Failed to load memories" }
      repository.fetchMemorySettings()
        .onSuccess {
          memorySettings = it
          if (it.text.isNotBlank()) cachedOwnerText = it.text
        }
      loading = false
    }
  }

  LaunchedEffect(Unit) { reload() }

  MemoryScreenContent(
    memories = memories,
    memorySettings = memorySettings,
    loading = loading,
    error = error,
    feedback = feedback,
    onOpenDrawer = onOpenDrawer,
    onRefresh = ::reload,
    onToggleMemoryEnabled = { enabled ->
      error = null
      feedback = null
      val nextText = if (enabled) cachedOwnerText else ""
      scope.launch {
        repository.updateMemorySettings(nextText)
          .onSuccess { updated ->
            memorySettings = updated.copy(memoryEnabled = enabled)
            feedback = if (enabled) "Owner memory enabled" else "Owner memory paused"
          }
          .onFailure { error = it.message ?: "Failed to update memory settings" }
      }
    },
    onSaveOwnerMemory = { text ->
      error = null
      feedback = null
      scope.launch {
        repository.updateMemorySettings(text)
          .onSuccess { updated ->
            memorySettings = updated
            if (updated.text.isNotBlank()) cachedOwnerText = updated.text
            feedback = "Saved owner memory"
          }
          .onFailure { error = it.message ?: "Failed to save owner memory" }
      }
    },
    onAddMemory = { key, value ->
      error = null
      feedback = null
      scope.launch {
        repository.addMemory(key, value)
          .onSuccess { updated ->
            memories = updated
            feedback = "Saved \"$key\""
          }
          .onFailure { error = it.message ?: "Failed to add memory" }
      }
    },
    onDeleteMemory = { item ->
      error = null
      feedback = null
      scope.launch {
        repository.deleteMemory(item.key)
          .onSuccess { updated ->
            memories = updated
            feedback = "Deleted \"${item.key}\""
          }
          .onFailure { error = it.message ?: "Failed to delete memory" }
      }
    },
    contentPadding = contentPadding
  )
}
