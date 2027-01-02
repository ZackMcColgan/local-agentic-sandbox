package com.operator.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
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
import androidx.compose.ui.window.DialogProperties
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OvernightTaskSummary
import com.operator.android.data.TaskAmbiguityFlag
import com.operator.android.data.TraceSessionSummary
import com.operator.android.data.TraceSpanSummary
import com.operator.android.data.cancelOvernightTask
import com.operator.android.data.fetchTasks
import com.operator.android.data.fetchTraces
import com.operator.android.data.resolveTaskAmbiguity
import kotlinx.coroutines.launch

/** Filter pills for the Overnight Tasks screen. */
enum class TasksFilter(val label: String) {
  All("All"),
  Active("Active"),
  Parked("Parked"),
  Finished("Finished")
}

private fun isActiveTaskStatus(status: String): Boolean {
  val s = status.lowercase()
  return s in setOf("running", "active", "in_progress", "queued", "pending", "starting")
}

private fun isParkedTaskStatus(status: String): Boolean {
  val s = status.lowercase()
  return s == "parked" || s == "needs-evidence" || s == "paused" || s == "blocked"
}

internal fun filterOvernightTasks(
  tasks: List<OvernightTaskSummary>,
  filter: TasksFilter
): List<OvernightTaskSummary> = when (filter) {
  TasksFilter.All -> tasks
  TasksFilter.Active -> tasks.filter { isActiveTaskStatus(it.status) }
  TasksFilter.Parked -> tasks.filter { isParkedTaskStatus(it.status) }
  TasksFilter.Finished -> tasks.filter {
    !isActiveTaskStatus(it.status) && !isParkedTaskStatus(it.status)
  }
}

private fun formatDurationMs(ms: Long?): String {
  if (ms == null || ms < 0L) return "—"
  return when {
    ms < 1_000L -> "${ms}ms"
    ms < 60_000L -> "${"%.1f".format(ms / 1_000.0)}s"
    else -> "${ms / 60_000L}m ${(ms % 60_000L) / 1_000L}s"
  }
}

private fun compactIso(raw: String?): String {
  val trimmed = raw?.trim().orEmpty()
  if (trimmed.isEmpty()) return ""
  return if (trimmed.length >= 16 && trimmed.contains("T")) {
    trimmed.substring(0, 16).replace('T', ' ')
  } else trimmed
}

/** Live Overnight Tasks screen wired to GET/POST /api/tasks. */
@Composable
fun TasksScreen(
  repository: OperatorRepository,
  onOpenDrawer: () -> Unit,
  contentPadding: PaddingValues
) {
  var tasks by remember { mutableStateOf<List<OvernightTaskSummary>>(emptyList()) }
  var loading by remember { mutableStateOf(true) }
  var busy by remember { mutableStateOf(false) }
  var error by remember { mutableStateOf<String?>(null) }
  var statusMessage by remember { mutableStateOf<String?>(null) }
  var selectedFilter by remember { mutableStateOf(TasksFilter.All) }
  val scope = rememberCoroutineScope()

  fun reload() {
    loading = true
    error = null
    scope.launch {
      repository.fetchTasks()
        .onSuccess { tasks = it }
        .onFailure { error = it.message ?: "Failed to load tasks" }
      loading = false
    }
  }

  LaunchedEffect(Unit) { reload() }

  TasksScreenContent(
    tasks = tasks,
    loading = loading,
    busy = busy,
    error = error,
    statusMessage = statusMessage,
    selectedFilter = selectedFilter,
    onSelectFilter = { selectedFilter = it },
    onOpenDrawer = onOpenDrawer,
    onRefresh = ::reload,
    onCancelTask = { task ->
      busy = true
      error = null
      statusMessage = null
      scope.launch {
        repository.cancelOvernightTask(task.taskId)
          .onSuccess {
            statusMessage = "Cancelled ${task.taskId}"
            reload()
          }
          .onFailure { error = it.message ?: "Cancel failed" }
        busy = false
      }
    },
    onResolveAmbiguity = { task, flag, action, instruction ->
      busy = true
      error = null
      statusMessage = null
      scope.launch {
        repository.resolveTaskAmbiguity(task.taskId, flag.id, action, instruction)
          .onSuccess {
            statusMessage = "Applied $action to ${flag.id}"
            reload()
          }
          .onFailure { error = it.message ?: "Failed to resolve flag" }
        busy = false
      }
    },
    contentPadding = contentPadding
  )
}

/** Stateless Overnight Tasks UI used by [TasksScreen] and Roborazzi/Compose tests. */
@Composable
fun TasksScreenContent(
  tasks: List<OvernightTaskSummary>,
  loading: Boolean,
  error: String?,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp),
  busy: Boolean = false,
  statusMessage: String? = null,
  selectedFilter: TasksFilter = TasksFilter.All,
  onSelectFilter: (TasksFilter) -> Unit = {},
  onCancelTask: (OvernightTaskSummary) -> Unit = {},
  onResolveAmbiguity: (OvernightTaskSummary, TaskAmbiguityFlag, String, String?) -> Unit = { _, _, _, _ -> }
) {
  var adjustTarget by remember { mutableStateOf<Pair<OvernightTaskSummary, TaskAmbiguityFlag>?>(null) }
  var adjustInstruction by remember { mutableStateOf("") }
  val filtered = remember(tasks, selectedFilter) { filterOvernightTasks(tasks, selectedFilter) }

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
        "Tasks",
        style = MaterialTheme.typography.titleLarge,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.weight(1f)
      )
      Surface(
        shape = RoundedCornerShape(percent = 50),
        color = OperatorPalette.SurfaceHigh,
        border = BorderStroke(1.dp, OperatorPalette.Hairline)
      ) {
        Text(
          "${filtered.size}",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary,
          modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
        )
      }
      IconButton(onClick = onRefresh, modifier = Modifier.size(48.dp)) {
        Icon(Icons.Default.Refresh, contentDescription = "Refresh", tint = OperatorPalette.TextSecondary)
      }
    }

    Row(
      Modifier
        .fillMaxWidth()
        .horizontalScroll(rememberScrollState())
        .padding(horizontal = 16.dp, vertical = 4.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      TasksFilter.entries.forEach { chip ->
        FilterChip(
          label = chip.label,
          selected = chip == selectedFilter,
          onClick = { onSelectFilter(chip) }
        )
      }
    }

    statusMessage?.let {
      Text(
        it,
        style = MaterialTheme.typography.bodySmall,
        color = OperatorPalette.Accent,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
      )
    }
    error?.let {
      Text(
        it,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
      )
    }

    if (loading && tasks.isEmpty()) {
      Text(
        "Loading tasks…",
        style = MaterialTheme.typography.bodyMedium,
        color = OperatorPalette.TextSecondary,
        modifier = Modifier.padding(16.dp)
      )
    } else if (!loading && filtered.isEmpty()) {
      Surface(
        shape = RoundedCornerShape(16.dp),
        color = OperatorPalette.Surface,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier
          .fillMaxWidth()
          .padding(16.dp)
      ) {
        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
          Text(
            if (tasks.isEmpty()) "No overnight tasks yet" else "No ${selectedFilter.label.lowercase()} tasks",
            style = MaterialTheme.typography.titleSmall,
            color = OperatorPalette.TextPrimary
          )
          Text(
            "Background tasks launched from Board or chat appear here with cancellation and ambiguity review controls.",
            style = MaterialTheme.typography.bodySmall,
            color = OperatorPalette.TextSecondary
          )
        }
      }
    }

    LazyColumn(
      modifier = Modifier
        .weight(1f)
        .fillMaxWidth(),
      contentPadding = PaddingValues(16.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
      items(filtered, key = { it.taskId }) { task ->
        OvernightTaskCard(
          task = task,
          busy = busy,
          onCancel = { onCancelTask(task) },
          onRevertFlag = { flag -> onResolveAmbiguity(task, flag, "revert", null) },
          onAdjustFlag = { flag ->
            adjustInstruction = ""
            adjustTarget = task to flag
          }
        )
      }
    }
  }

  adjustTarget?.let { (task, flag) ->
    AlertDialog(
      onDismissRequest = { adjustTarget = null },
      properties = DialogProperties(usePlatformDefaultWidth = false),
      modifier = Modifier.padding(horizontal = 24.dp),
      containerColor = OperatorPalette.Surface,
      titleContentColor = OperatorPalette.TextPrimary,
      textContentColor = OperatorPalette.TextSecondary,
      title = { Text("Adjust Ambiguity Flag", fontWeight = FontWeight.SemiBold) },
      text = {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
          Text(flag.judgmentCall, style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary)
          OutlinedTextField(
            value = adjustInstruction,
            onValueChange = { adjustInstruction = it },
            label = { Text("Guidance instruction") },
            colors = OutlinedTextFieldDefaults.colors(
              focusedTextColor = OperatorPalette.TextPrimary,
              unfocusedTextColor = OperatorPalette.TextPrimary,
              focusedBorderColor = OperatorPalette.Accent,
              unfocusedBorderColor = OperatorPalette.Hairline,
              focusedLabelColor = OperatorPalette.Accent,
              unfocusedLabelColor = OperatorPalette.TextSecondary,
              cursorColor = OperatorPalette.Accent
            ),
            modifier = Modifier.fillMaxWidth()
          )
        }
      },
      confirmButton = {
        Button(
          onClick = {
            onResolveAmbiguity(task, flag, "adjust", adjustInstruction.trim())
            adjustTarget = null
          },
          enabled = adjustInstruction.isNotBlank() && !busy,
          colors = ButtonDefaults.buttonColors(
            containerColor = OperatorPalette.Accent,
            contentColor = OperatorPalette.OnAccent
          )
        ) {
          Text("Apply")
        }
      },
      dismissButton = {
        TextButton(onClick = { adjustTarget = null }) {
          Text("Cancel", color = OperatorPalette.TextSecondary)
        }
      }
    )
  }
}

@Composable
private fun OvernightTaskCard(
  task: OvernightTaskSummary,
  busy: Boolean,
  onCancel: () -> Unit,
  onRevertFlag: (TaskAmbiguityFlag) -> Unit,
  onAdjustFlag: (TaskAmbiguityFlag) -> Unit
) {
  val active = isActiveTaskStatus(task.status)
  val parked = isParkedTaskStatus(task.status)
  val badgeColor = when {
    active -> OperatorPalette.Accent
    parked -> OperatorPalette.Warn
    task.status.equals("failed", ignoreCase = true) || task.status.equals("cancelled", ignoreCase = true) ->
      OperatorPalette.Danger
    else -> OperatorPalette.TextSecondary
  }

  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier.fillMaxWidth()
  ) {
    Column(
      modifier = Modifier.padding(14.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
      ) {
        Box(
          Modifier
            .size(8.dp)
            .clip(CircleShape)
            .background(badgeColor)
        )
        Text(
          task.status,
          style = MaterialTheme.typography.labelMedium,
          fontWeight = FontWeight.SemiBold,
          color = badgeColor,
          modifier = Modifier.weight(1f)
        )
        val ts = compactIso(task.updatedAt)
        if (ts.isNotEmpty()) {
          Text(ts, style = MaterialTheme.typography.labelSmall, color = OperatorPalette.TextSecondary)
        }
      }

      Text(
        task.goal,
        style = MaterialTheme.typography.bodyMedium,
        color = OperatorPalette.TextPrimary,
        maxLines = 3,
        overflow = TextOverflow.Ellipsis
      )

      Row(
        modifier = Modifier
          .fillMaxWidth()
          .horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        if (task.branch.isNotBlank()) {
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = OperatorPalette.SurfaceHigh,
            border = BorderStroke(1.dp, OperatorPalette.Hairline)
          ) {
            Text(
              task.branch,
              style = MaterialTheme.typography.labelSmall,
              fontFamily = FontFamily.Monospace,
              color = OperatorPalette.TextSecondary,
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
            )
          }
        }
        if (task.toolchain.isNotBlank()) {
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = OperatorPalette.SurfaceHigh,
            border = BorderStroke(1.dp, OperatorPalette.Hairline)
          ) {
            Text(
              task.toolchain,
              style = MaterialTheme.typography.labelSmall,
              fontFamily = FontFamily.Monospace,
              color = OperatorPalette.TextSecondary,
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
            )
          }
        }
      }

      task.parkedReason?.takeIf { it.isNotBlank() }?.let { reason ->
        Surface(
          shape = RoundedCornerShape(10.dp),
          color = OperatorPalette.WarnSurface,
          border = BorderStroke(1.dp, OperatorPalette.WarnBorder),
          modifier = Modifier.fillMaxWidth()
        ) {
          Text(
            reason,
            style = MaterialTheme.typography.bodySmall,
            color = OperatorPalette.Warn,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
          )
        }
      }

      if (active) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
          OutlinedButton(
            onClick = onCancel,
            enabled = !busy,
            border = BorderStroke(1.dp, OperatorPalette.Danger)
          ) {
            Text("Cancel Task", color = OperatorPalette.Danger)
          }
        }
      }

      val unreviewedFlags = task.ambiguityFlags.filter { !it.reviewed }
      if (unreviewedFlags.isNotEmpty()) {
        HorizontalDivider(color = OperatorPalette.Hairline)
        Text(
          "AMBIGUITY FLAGS (${unreviewedFlags.size})",
          style = MaterialTheme.typography.labelSmall,
          fontWeight = FontWeight.Bold,
          color = OperatorPalette.Warn
        )
        unreviewedFlags.forEach { flag ->
          Surface(
            shape = RoundedCornerShape(10.dp),
            color = OperatorPalette.SurfaceHigh,
            border = BorderStroke(1.dp, OperatorPalette.Hairline),
            modifier = Modifier.fillMaxWidth()
          ) {
            Column(
              modifier = Modifier.padding(10.dp),
              verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
              Text(
                flag.judgmentCall,
                style = MaterialTheme.typography.bodySmall,
                color = OperatorPalette.TextPrimary
              )
              Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { onRevertFlag(flag) }, enabled = !busy) {
                  Text("Revert", color = OperatorPalette.TextPrimary)
                }
                Button(
                  onClick = { onAdjustFlag(flag) },
                  enabled = !busy,
                  colors = ButtonDefaults.buttonColors(
                    containerColor = OperatorPalette.Accent,
                    contentColor = OperatorPalette.OnAccent
                  )
                ) {
                  Text("Adjust")
                }
              }
            }
          }
        }
      }
    }
  }
}

/** Live Telemetry Traces screen wired to GET /api/traces. */
@Composable
fun TracesScreen(
  repository: OperatorRepository,
  onOpenDrawer: () -> Unit,
  contentPadding: PaddingValues
) {
  var sessions by remember { mutableStateOf<List<TraceSessionSummary>>(emptyList()) }
  var selectedDetail by remember { mutableStateOf<TraceSessionSummary?>(null) }
  var loading by remember { mutableStateOf(true) }
  var error by remember { mutableStateOf<String?>(null) }
  val scope = rememberCoroutineScope()

  fun reload() {
    loading = true
    error = null
    scope.launch {
      repository.fetchTraces()
        .onSuccess { sessions = it }
        .onFailure { error = it.message ?: "Failed to load traces" }
      loading = false
    }
  }

  LaunchedEffect(Unit) { reload() }

  TracesScreenContent(
    sessions = sessions,
    loading = loading,
    error = error,
    selectedSession = selectedDetail,
    onOpenDrawer = onOpenDrawer,
    onRefresh = ::reload,
    onSelectSession = { session ->
      selectedDetail = session
      scope.launch {
        repository.fetchTraces(session.sessionId)
          .onSuccess { list ->
            list.firstOrNull()?.let { selectedDetail = it }
          }
      }
    },
    onDismissSession = { selectedDetail = null },
    contentPadding = contentPadding
  )
}

/** Stateless Traces UI used by [TracesScreen] and Roborazzi/Compose tests. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TracesScreenContent(
  sessions: List<TraceSessionSummary>,
  loading: Boolean,
  error: String?,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp),
  selectedSession: TraceSessionSummary? = null,
  onSelectSession: (TraceSessionSummary) -> Unit = {},
  onDismissSession: () -> Unit = {}
) {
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
        "Traces",
        style = MaterialTheme.typography.titleLarge,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        modifier = Modifier.weight(1f)
      )
      Surface(
        shape = RoundedCornerShape(percent = 50),
        color = OperatorPalette.SurfaceHigh,
        border = BorderStroke(1.dp, OperatorPalette.Hairline)
      ) {
        Text(
          "${sessions.size} ${if (sessions.size == 1) "session" else "sessions"}",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary,
          modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
        )
      }
      IconButton(onClick = onRefresh, modifier = Modifier.size(48.dp)) {
        Icon(Icons.Default.Refresh, contentDescription = "Refresh", tint = OperatorPalette.TextSecondary)
      }
    }

    error?.let {
      Text(
        it,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
      )
    }

    if (loading && sessions.isEmpty()) {
      Text(
        "Loading traces…",
        style = MaterialTheme.typography.bodyMedium,
        color = OperatorPalette.TextSecondary,
        modifier = Modifier.padding(16.dp)
      )
    } else if (!loading && sessions.isEmpty()) {
      Surface(
        shape = RoundedCornerShape(16.dp),
        color = OperatorPalette.Surface,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier
          .fillMaxWidth()
          .padding(16.dp)
      ) {
        Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
          Text("No trace sessions recorded", style = MaterialTheme.typography.titleSmall, color = OperatorPalette.TextPrimary)
          Text(
            "Agent turns emit OpenTelemetry spans here automatically. Ephemeral temporary chats are excluded.",
            style = MaterialTheme.typography.bodySmall,
            color = OperatorPalette.TextSecondary
          )
        }
      }
    }

    LazyColumn(
      modifier = Modifier
        .weight(1f)
        .fillMaxWidth(),
      contentPadding = PaddingValues(16.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
      items(sessions, key = { it.sessionId }) { session ->
        TraceSessionCard(session = session, onClick = { onSelectSession(session) })
      }
    }
  }

  selectedSession?.let { session ->
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
      onDismissRequest = onDismissSession,
      sheetState = sheetState,
      containerColor = OperatorPalette.Surface,
      contentColor = OperatorPalette.TextPrimary
    ) {
      TraceDetailSheet(session = session, onClose = onDismissSession)
    }
  }
}

@Composable
private fun TraceSessionCard(
  session: TraceSessionSummary,
  onClick: () -> Unit
) {
  val isError = session.status.equals("error", ignoreCase = true)
  val dotColor = if (isError) OperatorPalette.Danger else OperatorPalette.Accent

  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier
      .fillMaxWidth()
      .defaultMinSize(minHeight = 56.dp)
      .clickable(onClick = onClick)
  ) {
    Column(
      modifier = Modifier.padding(14.dp),
      verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
      ) {
        Box(
          Modifier
            .size(8.dp)
            .clip(CircleShape)
            .background(dotColor)
        )
        Text(
          session.sessionId,
          style = MaterialTheme.typography.titleSmall,
          fontFamily = FontFamily.Monospace,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.TextPrimary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f)
        )
        Text(
          formatDurationMs(session.durationMs),
          style = MaterialTheme.typography.labelMedium,
          fontFamily = FontFamily.Monospace,
          color = OperatorPalette.Accent
        )
      }
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Text(
          "${session.spanCount} spans",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary
        )
        session.threadId?.let { tid ->
          Text(
            tid,
            style = MaterialTheme.typography.labelSmall,
            fontFamily = FontFamily.Monospace,
            color = OperatorPalette.TextSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
          )
        } ?: Spacer(Modifier.weight(1f))
        val ts = compactIso(session.startedAt)
        if (ts.isNotEmpty()) {
          Text(ts, style = MaterialTheme.typography.labelSmall, color = OperatorPalette.TextSecondary)
        }
      }
    }
  }
}

@Composable
private fun TraceDetailSheet(
  session: TraceSessionSummary,
  onClose: () -> Unit
) {
  val maxDuration = remember(session.spans) {
    (session.spans.mapNotNull { it.durationMs }.maxOrNull() ?: 1L).coerceAtLeast(1L)
  }

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .verticalScroll(rememberScrollState())
      .padding(horizontal = 20.dp, vertical = 12.dp),
    verticalArrangement = Arrangement.spacedBy(10.dp)
  ) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Column(Modifier.weight(1f)) {
        Text(
          session.sessionId,
          style = MaterialTheme.typography.titleMedium,
          fontFamily = FontFamily.Monospace,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.TextPrimary
        )
        Text(
          "Total: ${formatDurationMs(session.durationMs)} · ${session.spanCount} spans",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary
        )
      }
      TextButton(onClick = onClose) {
        Text("Close", color = OperatorPalette.Accent)
      }
    }
    session.traceId?.let { tid ->
      Text(
        "traceId: $tid",
        style = MaterialTheme.typography.labelSmall,
        fontFamily = FontFamily.Monospace,
        color = OperatorPalette.TextSecondary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis
      )
    }
    HorizontalDivider(color = OperatorPalette.Hairline)
    if (session.spans.isEmpty()) {
      Text(
        "No spans recorded for this trace session.",
        style = MaterialTheme.typography.bodySmall,
        color = OperatorPalette.TextSecondary
      )
    } else {
      session.spans.forEach { span ->
        TraceSpanRow(span = span, maxDurationMs = maxDuration)
      }
    }
    Spacer(Modifier.height(16.dp))
  }
}

@Composable
private fun TraceSpanRow(
  span: TraceSpanSummary,
  maxDurationMs: Long
) {
  val isError = span.status.equals("error", ignoreCase = true)
  val barColor = if (isError) OperatorPalette.Danger else OperatorPalette.Accent
  val fraction = ((span.durationMs ?: 0L).toFloat() / maxDurationMs.toFloat()).coerceIn(0.06f, 1f)

  Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Text(
        span.name,
        style = MaterialTheme.typography.bodySmall,
        fontFamily = FontFamily.Monospace,
        color = OperatorPalette.TextPrimary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f)
      )
      Text(
        formatDurationMs(span.durationMs),
        style = MaterialTheme.typography.labelSmall,
        fontFamily = FontFamily.Monospace,
        color = if (isError) OperatorPalette.Danger else OperatorPalette.TextSecondary
      )
    }
    Box(
      modifier = Modifier
        .fillMaxWidth()
        .height(6.dp)
        .clip(RoundedCornerShape(3.dp))
        .background(OperatorPalette.SurfaceHigh)
    ) {
      Box(
        modifier = Modifier
          .fillMaxWidth(fraction)
          .height(6.dp)
          .clip(RoundedCornerShape(3.dp))
          .background(barColor)
      )
    }
  }
}
