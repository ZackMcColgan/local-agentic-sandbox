package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.operator.android.data.OperatorRepository
import com.operator.android.data.ScheduleItem
import com.operator.android.data.SchedulerHealth
import com.operator.android.data.createSchedule
import com.operator.android.data.deleteSchedule
import com.operator.android.data.fetchSchedulerHealth
import com.operator.android.data.fetchSchedules
import com.operator.android.data.toggleSchedule
import com.operator.android.data.triggerSchedule
import kotlinx.coroutines.launch

/** Stateless Schedules UI used by [SchedulesScreen] and Roborazzi screenshot tests. */
@Composable
fun SchedulesScreenContent(
  schedules: List<ScheduleItem>,
  health: SchedulerHealth?,
  loading: Boolean,
  error: String?,
  feedback: String?,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  onCreateSchedule: (cronExpression: String, taskDescription: String) -> Unit,
  onToggleSchedule: (ScheduleItem, Boolean) -> Unit,
  onRunNow: (ScheduleItem) -> Unit,
  onDeleteSchedule: (ScheduleItem) -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp)
) {
  var showCreateDialog by remember { mutableStateOf(false) }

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
        "Schedules",
        style = MaterialTheme.typography.titleLarge,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.weight(1f)
      )
      Surface(
        onClick = { showCreateDialog = true },
        shape = RoundedCornerShape(percent = 50),
        color = OperatorPalette.AccentSoft,
        border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            "+ Schedule",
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

    health?.let { h ->
      SchedulerHealthBanner(
        health = h,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
      )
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

    if (loading && schedules.isEmpty()) {
      Text(
        "Loading schedules…",
        color = OperatorPalette.TextSecondary,
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.padding(16.dp)
      )
    } else if (!loading && schedules.isEmpty()) {
      Text(
        "No schedules configured yet.",
        color = OperatorPalette.TextSecondary,
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.padding(16.dp)
      )
    }

    LazyColumn(
      modifier = Modifier
        .weight(1f)
        .fillMaxWidth(),
      contentPadding = PaddingValues(16.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
      items(schedules, key = { it.id }) { item ->
        ScheduleCard(
          item = item,
          onToggle = { enabled -> onToggleSchedule(item, enabled) },
          onRunNow = { onRunNow(item) },
          onDelete = { onDeleteSchedule(item) }
        )
      }
    }
  }

  if (showCreateDialog) {
    CreateScheduleDialog(
      onDismiss = { showCreateDialog = false },
      onCreate = { cron, description ->
        showCreateDialog = false
        onCreateSchedule(cron, description)
      }
    )
  }
}

@Composable
private fun SchedulerHealthBanner(
  health: SchedulerHealth,
  modifier: Modifier = Modifier
) {
  val isHealthy = health.status.equals("healthy", ignoreCase = true)
  val isDegraded = health.status.equals("degraded", ignoreCase = true)
  val dotColor = when {
    isHealthy -> OperatorPalette.Accent
    isDegraded -> OperatorPalette.Warn
    else -> MaterialTheme.colorScheme.error
  }
  val label = when {
    isHealthy -> "Healthy"
    isDegraded -> "Degraded"
    else -> "Not running"
  }
  Surface(
    shape = RoundedCornerShape(14.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier.fillMaxWidth()
  ) {
    Row(
      modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      Surface(
        shape = RoundedCornerShape(percent = 50),
        color = OperatorPalette.SurfaceHigh,
        border = BorderStroke(1.dp, OperatorPalette.Hairline)
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Box(
            Modifier
              .size(7.dp)
              .clip(CircleShape)
              .background(dotColor)
          )
          Spacer(Modifier.width(6.dp))
          Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            color = if (isHealthy) OperatorPalette.Accent else OperatorPalette.TextPrimary
          )
        }
      }
      Spacer(Modifier.width(12.dp))
      Column(Modifier.weight(1f)) {
        Text(
          "${health.enabledSchedules} active / ${health.totalSchedules} total jobs",
          style = MaterialTheme.typography.labelLarge,
          color = OperatorPalette.TextPrimary
        )
        val subText = when {
          health.schedulerActive && !health.activeScheduleId.isNullOrBlank() ->
            "Running ${health.activeScheduleId}"
          !health.nextRun.isNullOrBlank() -> "Next run: ${health.nextRun}"
          else -> "Scheduler daemon ${health.status}"
        }
        Text(
          subText,
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
      }
    }
  }
}

@Composable
private fun ScheduleCard(
  item: ScheduleItem,
  onToggle: (Boolean) -> Unit,
  onRunNow: () -> Unit,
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
        Column(Modifier.weight(1f)) {
          Text(
            item.name,
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.TextPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
          )
          Spacer(Modifier.height(4.dp))
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = OperatorPalette.SurfaceHigh,
            border = BorderStroke(1.dp, OperatorPalette.Hairline)
          ) {
            Text(
              item.cronExpression.ifBlank { "* * * * *" },
              style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
              color = OperatorPalette.Accent,
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
            )
          }
        }
        Spacer(Modifier.width(8.dp))
        Switch(
          checked = item.enabled,
          onCheckedChange = onToggle
        )
      }

      if (item.taskDescription.isNotBlank()) {
        Text(
          item.taskDescription,
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextSecondary,
          maxLines = 3,
          overflow = TextOverflow.Ellipsis
        )
      }

      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(12.dp)
      ) {
        Text(
          "Last: ${item.lastRun ?: "Never"}",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f)
        )
        Text(
          "Next: ${item.nextRun ?: "—"}",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f)
        )
      }

      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
      ) {
        OutlinedButton(
          onClick = onRunNow,
          enabled = item.enabled,
          border = BorderStroke(
            1.dp,
            if (item.enabled) OperatorPalette.AccentBorder else OperatorPalette.Hairline
          )
        ) {
          Icon(
            Icons.Default.PlayArrow,
            contentDescription = null,
            tint = if (item.enabled) OperatorPalette.Accent else OperatorPalette.TextSecondary,
            modifier = Modifier.size(16.dp)
          )
          Spacer(Modifier.width(4.dp))
          Text(
            "Run now",
            color = if (item.enabled) OperatorPalette.Accent else OperatorPalette.TextSecondary
          )
        }
        Spacer(Modifier.weight(1f))
        IconButton(onClick = onDelete, modifier = Modifier.size(44.dp)) {
          Icon(
            Icons.Default.Delete,
            contentDescription = "Delete schedule ${item.name}",
            tint = OperatorPalette.TextSecondary
          )
        }
      }
    }
  }
}

@Composable
private fun CreateScheduleDialog(
  onDismiss: () -> Unit,
  onCreate: (cronExpression: String, taskDescription: String) -> Unit
) {
  var cron by remember { mutableStateOf("0 8 * * *") }
  var taskDescription by remember { mutableStateOf("") }
  val canSubmit = cron.trim().split(Regex("\\s+")).size == 5 && taskDescription.isNotBlank()

  AlertDialog(
    onDismissRequest = onDismiss,
    containerColor = OperatorPalette.Surface,
    title = { Text("New Schedule", color = OperatorPalette.TextPrimary) },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedTextField(
          value = cron,
          onValueChange = { cron = it },
          label = { Text("Cron expression (5 fields)") },
          placeholder = { Text("0 8 * * *") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth()
        )
        OutlinedTextField(
          value = taskDescription,
          onValueChange = { taskDescription = it },
          label = { Text("Task prompt") },
          placeholder = { Text("Summarize overnight PRs and build status") },
          minLines = 3,
          maxLines = 5,
          modifier = Modifier.fillMaxWidth()
        )
      }
    },
    confirmButton = {
      TextButton(
        enabled = canSubmit,
        onClick = { onCreate(cron.trim(), taskDescription.trim()) }
      ) {
        Text("Create", color = if (canSubmit) OperatorPalette.Accent else OperatorPalette.TextSecondary)
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) {
        Text("Cancel", color = OperatorPalette.TextSecondary)
      }
    }
  )
}

/** Schedules screen wired to /api/schedules* and /api/scheduler/health. */
@Composable
fun SchedulesScreen(
  repository: OperatorRepository,
  onOpenDrawer: () -> Unit,
  contentPadding: PaddingValues
) {
  var schedules by remember { mutableStateOf<List<ScheduleItem>>(emptyList()) }
  var health by remember { mutableStateOf<SchedulerHealth?>(null) }
  var loading by remember { mutableStateOf(true) }
  var error by remember { mutableStateOf<String?>(null) }
  var feedback by remember { mutableStateOf<String?>(null) }
  val scope = rememberCoroutineScope()

  fun reload() {
    loading = true
    error = null
    scope.launch {
      repository.fetchSchedules()
        .onSuccess { schedules = it }
        .onFailure { error = it.message ?: "Failed to load schedules" }
      repository.fetchSchedulerHealth()
        .onSuccess { health = it }
      loading = false
    }
  }

  LaunchedEffect(Unit) { reload() }

  SchedulesScreenContent(
    schedules = schedules,
    health = health,
    loading = loading,
    error = error,
    feedback = feedback,
    onOpenDrawer = onOpenDrawer,
    onRefresh = ::reload,
    onCreateSchedule = { cron, description ->
      error = null
      feedback = null
      scope.launch {
        repository.createSchedule(cron, description)
          .onSuccess {
            feedback = "Created schedule (${it.cronExpression})"
            reload()
          }
          .onFailure { error = it.message ?: "Failed to create schedule" }
      }
    },
    onToggleSchedule = { item, enabled ->
      error = null
      scope.launch {
        repository.toggleSchedule(item.id, enabled)
          .onSuccess { updated ->
            schedules = schedules.map { if (it.id == item.id) updated.copy(name = item.name) else it }
            repository.fetchSchedulerHealth().onSuccess { health = it }
          }
          .onFailure { error = it.message ?: "Failed to update schedule" }
      }
    },
    onRunNow = { item ->
      error = null
      feedback = null
      scope.launch {
        repository.triggerSchedule(item.id)
          .onSuccess { res ->
            feedback = "Triggered ${item.name} (${res.runId})"
          }
          .onFailure { error = it.message ?: "Failed to trigger schedule" }
      }
    },
    onDeleteSchedule = { item ->
      error = null
      feedback = null
      scope.launch {
        repository.deleteSchedule(item.id)
          .onSuccess {
            schedules = schedules.filterNot { it.id == item.id }
            feedback = "Deleted ${item.name}"
            repository.fetchSchedulerHealth().onSuccess { health = it }
          }
          .onFailure { error = it.message ?: "Failed to delete schedule" }
      }
    },
    contentPadding = contentPadding
  )
}
