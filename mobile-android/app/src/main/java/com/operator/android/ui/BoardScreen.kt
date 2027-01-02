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
import androidx.compose.material.icons.filled.Add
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import com.operator.android.data.BoardControlState
import com.operator.android.data.BoardCounts
import com.operator.android.data.BoardFilter
import com.operator.android.data.BoardItem
import com.operator.android.data.BoardOverview
import com.operator.android.data.BoardTask
import com.operator.android.data.OperatorRepository
import com.operator.android.data.controlBoard
import com.operator.android.data.deleteBoardItem
import com.operator.android.data.drainBoard
import com.operator.android.data.fetchBoardOverview
import com.operator.android.data.submitBoardIntake
import com.operator.android.data.toBoardTask
import kotlinx.coroutines.launch

/** Backwards-compatible BoardScreenContent overload used by existing OperatorScreensTest. */
@Composable
fun BoardScreenContent(
  items: List<BoardItem>,
  loading: Boolean,
  error: String?,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp)
) {
  BoardScreenBody(
    overview = BoardOverview(
      tasks = items.map { it.toBoardTask() },
      control = BoardControlState(state = "running")
    ),
    loading = loading,
    error = error,
    statusMessage = null,
    selectedFilter = BoardFilter.All,
    onSelectFilter = {},
    onOpenDrawer = onOpenDrawer,
    onRefresh = onRefresh,
    onTogglePauseResume = {},
    onDrain = {},
    onSubmitIntake = { _, _, _ -> },
    onTaskAction = { _, _ -> },
    contentPadding = contentPadding
  )
}

/** Live Board screen wired to /api/board, /api/board/control, /api/board/drain, and /api/board/intake. */
@Composable
fun BoardScreen(
  repository: OperatorRepository,
  onOpenDrawer: () -> Unit,
  contentPadding: PaddingValues
) {
  var overview by remember { mutableStateOf(BoardOverview()) }
  var loading by remember { mutableStateOf(true) }
  var busy by remember { mutableStateOf(false) }
  var error by remember { mutableStateOf<String?>(null) }
  var statusMessage by remember { mutableStateOf<String?>(null) }
  var selectedFilter by remember { mutableStateOf(BoardFilter.All) }
  val scope = rememberCoroutineScope()

  fun reload() {
    loading = true
    error = null
    scope.launch {
      repository.fetchBoardOverview()
        .onSuccess { overview = it }
        .onFailure { error = it.message ?: "Failed to load board" }
      loading = false
    }
  }

  LaunchedEffect(Unit) { reload() }

  BoardScreenBody(
    overview = overview,
    loading = loading,
    busy = busy,
    error = error,
    statusMessage = statusMessage,
    selectedFilter = selectedFilter,
    onSelectFilter = { selectedFilter = it },
    onOpenDrawer = onOpenDrawer,
    onRefresh = ::reload,
    onTogglePauseResume = {
      val action = if (overview.control.isRunning) "pause" else "start"
      busy = true
      error = null
      statusMessage = null
      scope.launch {
        repository.controlBoard(action = action)
          .onSuccess {
            statusMessage = if (action == "pause") "Board paused" else "Board resumed"
            reload()
          }
          .onFailure { error = it.message ?: "Control action failed" }
        busy = false
      }
    },
    onDrain = {
      busy = true
      error = null
      statusMessage = null
      scope.launch {
        repository.drainBoard()
          .onSuccess {
            statusMessage = "Board drain triggered"
            reload()
          }
          .onFailure { error = it.message ?: "Drain failed" }
        busy = false
      }
    },
    onSubmitIntake = { title, brief, priority ->
      busy = true
      error = null
      statusMessage = null
      scope.launch {
        repository.submitBoardIntake(title = title, brief = brief, priority = priority)
          .onSuccess {
            statusMessage = "Task queued on board"
            reload()
          }
          .onFailure { error = it.message ?: "Failed to submit task" }
        busy = false
      }
    },
    onTaskAction = { task, action ->
      busy = true
      error = null
      statusMessage = null
      scope.launch {
        if (action == "delete") {
          repository.deleteBoardItem(task.id)
            .onSuccess {
              statusMessage = "Deleted ${task.key.ifBlank { task.id }}"
              reload()
            }
            .onFailure { error = it.message ?: "Delete failed" }
        } else {
          repository.controlBoard(action = action, taskId = task.id)
            .onSuccess {
              statusMessage = "Sent $action for ${task.key.ifBlank { task.id }}"
              reload()
            }
            .onFailure { error = it.message ?: "Task action failed" }
        }
        busy = false
      }
    },
    contentPadding = contentPadding
  )
}

/** Stateless Phase 3 OLED Board UI used by [BoardScreen] and Compose / Roborazzi tests. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BoardScreenBody(
  overview: BoardOverview,
  loading: Boolean,
  error: String?,
  statusMessage: String? = null,
  busy: Boolean = false,
  selectedFilter: BoardFilter = BoardFilter.All,
  onSelectFilter: (BoardFilter) -> Unit,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  onTogglePauseResume: () -> Unit,
  onDrain: () -> Unit,
  onSubmitIntake: (title: String, brief: String, priority: String) -> Unit,
  onTaskAction: (task: BoardTask, action: String) -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp),
  initialSelectedTask: BoardTask? = null,
  initialShowIntakeDialog: Boolean = false
) {
  var selectedTask by remember(initialSelectedTask) { mutableStateOf(initialSelectedTask) }
  var showIntakeDialog by remember(initialShowIntakeDialog) { mutableStateOf(initialShowIntakeDialog) }
  val haptics = rememberOperatorHaptics()

  val counts = overview.counts
  val filteredTasks = remember(overview.tasks, selectedFilter) {
    if (selectedFilter == BoardFilter.All) overview.tasks
    else overview.tasks.filter { it.category() == selectedFilter }
  }

  Column(
    Modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .padding(contentPadding)
  ) {
    BoardHeader(
      onOpenDrawer = onOpenDrawer,
      onNewTask = { showIntakeDialog = true },
      onRefresh = onRefresh
    )

    BoardControlBar(
      counts = counts,
      control = overview.control,
      busy = busy,
      onTogglePauseResume = {
        haptics.confirm()
        onTogglePauseResume()
      },
      onDrain = {
        haptics.confirm()
        onDrain()
      },
      modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp)
    )

    BoardFilterChips(
      selected = selectedFilter,
      counts = counts,
      onSelect = {
        haptics.tap()
        onSelectFilter(it)
      },
      modifier = Modifier.padding(top = 10.dp, bottom = 6.dp)
    )

    statusMessage?.let { msg ->
      Surface(
        shape = RoundedCornerShape(10.dp),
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

    error?.let { err ->
      Surface(
        shape = RoundedCornerShape(10.dp),
        color = MaterialTheme.colorScheme.errorContainer,
        border = BorderStroke(1.dp, OperatorPalette.Danger),
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 16.dp, vertical = 4.dp)
      ) {
        Text(
          err,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onErrorContainer,
          modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)
        )
      }
    }

    when {
      loading && overview.tasks.isEmpty() -> {
        Box(
          Modifier
            .weight(1f)
            .fillMaxWidth()
            .padding(24.dp),
          contentAlignment = Alignment.TopCenter
        ) {
          Text(
            "Loading board…",
            style = MaterialTheme.typography.bodyMedium,
            color = OperatorPalette.TextSecondary
          )
        }
      }
      filteredTasks.isEmpty() -> {
        Box(
          Modifier
            .weight(1f)
            .fillMaxWidth()
            .padding(16.dp),
          contentAlignment = Alignment.TopCenter
        ) {
          Surface(
            shape = RoundedCornerShape(16.dp),
            color = OperatorPalette.Surface,
            border = BorderStroke(1.dp, OperatorPalette.Hairline),
            modifier = Modifier.fillMaxWidth()
          ) {
            Column(
              Modifier.padding(20.dp),
              horizontalAlignment = Alignment.CenterHorizontally,
              verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
              Text(
                if (overview.tasks.isEmpty()) "No tasks on the board" else "No ${selectedFilter.label.lowercase()} tasks",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.Medium,
                color = OperatorPalette.TextPrimary
              )
              Text(
                if (overview.tasks.isEmpty()) "Tap + Task to queue work for the board dispatcher."
                else "Switch filter chips to view other tasks.",
                style = MaterialTheme.typography.bodySmall,
                color = OperatorPalette.TextSecondary
              )
            }
          }
        }
      }
      else -> {
        LazyColumn(
          modifier = Modifier
            .weight(1f)
            .fillMaxWidth(),
          contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
          verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
          items(filteredTasks, key = { it.id }) { task ->
            BoardTaskCard(
              task = task,
              onClick = { selectedTask = task }
            )
          }
        }
      }
    }
  }

  selectedTask?.let { task ->
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
      onDismissRequest = { selectedTask = null },
      sheetState = sheetState,
      containerColor = OperatorPalette.Surface,
      contentColor = OperatorPalette.TextPrimary
    ) {
      BoardTaskDetailContent(
        task = task,
        busy = busy,
        onAction = { action ->
          onTaskAction(task, action)
          selectedTask = null
        },
        onClose = { selectedTask = null }
      )
    }
  }

  if (showIntakeDialog) {
    BoardIntakeDialog(
      busy = busy,
      onDismiss = { showIntakeDialog = false },
      onSubmit = { title, brief, priority ->
        onSubmitIntake(title, brief, priority)
        showIntakeDialog = false
      }
    )
  }
}

@Composable
private fun BoardHeader(
  onOpenDrawer: () -> Unit,
  onNewTask: () -> Unit,
  onRefresh: () -> Unit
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
      "Board",
      style = MaterialTheme.typography.titleLarge,
      fontWeight = FontWeight.SemiBold,
      color = OperatorPalette.TextPrimary,
      modifier = Modifier.weight(1f)
    )
    Surface(
      shape = RoundedCornerShape(percent = 50),
      color = OperatorPalette.AccentSoft,
      border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
      modifier = Modifier
        .testTag("board_new_task_btn")
        .clip(RoundedCornerShape(percent = 50))
        .clickable(onClick = onNewTask)
    ) {
      Row(
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Icon(
          Icons.Default.Add,
          contentDescription = null,
          tint = OperatorPalette.Accent,
          modifier = Modifier.size(16.dp)
        )
        Spacer(Modifier.width(4.dp))
        Text(
          "Task",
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
}

@Composable
private fun BoardControlBar(
  counts: BoardCounts,
  control: BoardControlState,
  busy: Boolean,
  onTogglePauseResume: () -> Unit,
  onDrain: () -> Unit,
  modifier: Modifier = Modifier
) {
  val controlDotColor = when {
    control.isRunning -> OperatorPalette.Accent
    control.isPaused -> OperatorPalette.Warn
    else -> OperatorPalette.TextSecondary
  }

  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier.fillMaxWidth()
  ) {
    Column(
      modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
      verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween
      ) {
        SummaryMetric(label = "Active", count = counts.active, valueColor = OperatorPalette.Accent)
        SummaryMetric(label = "Queued", count = counts.queued, valueColor = OperatorPalette.TextPrimary)
        SummaryMetric(label = "Done", count = counts.done, valueColor = OperatorPalette.Accent)
        SummaryMetric(
          label = "Failed",
          count = counts.failed,
          valueColor = if (counts.failed > 0) MaterialTheme.colorScheme.error else OperatorPalette.TextSecondary
        )
      }
      HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
      ) {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          modifier = Modifier.weight(1f)
        ) {
          Box(
            Modifier
              .size(8.dp)
              .clip(CircleShape)
              .background(controlDotColor)
          )
          Spacer(Modifier.width(6.dp))
          Text(
            control.displayLabel(),
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.Medium,
            color = OperatorPalette.TextPrimary
          )
        }
        OutlinedButton(
          onClick = onTogglePauseResume,
          enabled = !busy,
          contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
          border = BorderStroke(1.dp, OperatorPalette.Hairline),
          shape = RoundedCornerShape(10.dp)
        ) {
          Text(
            if (control.isRunning) "Pause" else "Resume",
            style = MaterialTheme.typography.labelMedium,
            color = OperatorPalette.TextPrimary
          )
        }
        Button(
          onClick = onDrain,
          enabled = !busy,
          contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
          colors = ButtonDefaults.buttonColors(
            containerColor = OperatorPalette.AccentSoft,
            contentColor = OperatorPalette.Accent
          ),
          border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
          shape = RoundedCornerShape(10.dp)
        ) {
          Text(
            "Drain",
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.SemiBold
          )
        }
      }
    }
  }
}

@Composable
private fun SummaryMetric(
  label: String,
  count: Int,
  valueColor: Color
) {
  Column(horizontalAlignment = Alignment.CenterHorizontally) {
    Text(
      count.toString(),
      style = MaterialTheme.typography.titleMedium,
      fontWeight = FontWeight.SemiBold,
      color = valueColor
    )
    Text(
      label,
      style = MaterialTheme.typography.labelSmall,
      color = OperatorPalette.TextSecondary
    )
  }
}

@Composable
private fun BoardFilterChips(
  selected: BoardFilter,
  counts: BoardCounts,
  onSelect: (BoardFilter) -> Unit,
  modifier: Modifier = Modifier
) {
  Row(
    modifier = modifier
      .fillMaxWidth()
      .horizontalScroll(rememberScrollState())
      .padding(horizontal = 16.dp),
    horizontalArrangement = Arrangement.spacedBy(6.dp)
  ) {
    for (filter in BoardFilter.entries) {
      val isSelected = filter == selected
      val count = when (filter) {
        BoardFilter.All -> counts.total
        BoardFilter.Active -> counts.active
        BoardFilter.Queued -> counts.queued
        BoardFilter.Done -> counts.done
        BoardFilter.Failed -> counts.failed
      }
      Surface(
        shape = RoundedCornerShape(percent = 50),
        color = if (isSelected) OperatorPalette.AccentSoft else OperatorPalette.Surface,
        border = BorderStroke(
          width = 1.dp,
          color = if (isSelected) OperatorPalette.AccentBorder else OperatorPalette.Hairline
        ),
        modifier = Modifier
          .testTag("board_filter_${filter.name.lowercase()}")
          .clip(RoundedCornerShape(percent = 50))
          .clickable { onSelect(filter) }
      ) {
        Text(
          "${filter.label} ($count)",
          style = MaterialTheme.typography.labelSmall,
          fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
          color = if (isSelected) OperatorPalette.Accent else OperatorPalette.TextSecondary,
          maxLines = 1,
          softWrap = false,
          modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
        )
      }
    }
  }
}

@Composable
private fun BoardTaskCard(
  task: BoardTask,
  onClick: () -> Unit
) {
  val pillColors = statusPillColors(task.category())

  Surface(
    shape = RoundedCornerShape(14.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(14.dp))
      .clickable(onClick = onClick)
  ) {
    Column(
      modifier = Modifier.padding(14.dp),
      verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
      ) {
        StatusDot(task.status)
        Spacer(Modifier.width(8.dp))
        Text(
          task.key.ifBlank { task.id },
          style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace),
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.Accent,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f)
        )
        Spacer(Modifier.width(8.dp))
        Surface(
          shape = RoundedCornerShape(percent = 50),
          color = pillColors.first,
          border = BorderStroke(1.dp, pillColors.second)
        ) {
          Text(
            task.statusLabel(),
            style = MaterialTheme.typography.labelSmall,
            color = pillColors.third,
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp)
          )
        }
      }

      Text(
        task.title,
        style = MaterialTheme.typography.titleSmall,
        fontWeight = FontWeight.SemiBold,
        color = OperatorPalette.TextPrimary,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis
      )

      if (task.brief.isNotBlank()) {
        Text(
          task.brief,
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextSecondary,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis
        )
      }

      val badges = buildList {
        task.priority?.let { add(it.uppercase()) }
        task.stage?.let { add(it) }
        task.branch?.let { add(it) }
        task.sprint?.let { add(it) }
        task.prNumber?.let { add("PR #$it") }
      }
      if (badges.isNotEmpty()) {
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState()),
          horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
          for (badge in badges) {
            Surface(
              shape = RoundedCornerShape(6.dp),
              color = OperatorPalette.SurfaceHigh,
              border = BorderStroke(1.dp, OperatorPalette.Hairline)
            ) {
              Text(
                badge,
                style = MaterialTheme.typography.labelSmall,
                color = OperatorPalette.TextSecondary,
                maxLines = 1,
                modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp)
              )
            }
          }
        }
      }
    }
  }
}

@Composable
internal fun BoardTaskDetailContent(
  task: BoardTask,
  busy: Boolean,
  onAction: (String) -> Unit,
  onClose: () -> Unit
) {
  val category = task.category()
  val pillColors = statusPillColors(category)

  Column(
    modifier = Modifier
      .fillMaxWidth()
      .verticalScroll(rememberScrollState())
      .padding(horizontal = 20.dp)
      .padding(bottom = 28.dp),
    verticalArrangement = Arrangement.spacedBy(12.dp)
  ) {
    Row(
      modifier = Modifier.fillMaxWidth(),
      verticalAlignment = Alignment.CenterVertically
    ) {
      StatusDot(task.status)
      Spacer(Modifier.width(8.dp))
      Text(
        task.key.ifBlank { task.id },
        style = MaterialTheme.typography.labelLarge.copy(fontFamily = FontFamily.Monospace),
        color = OperatorPalette.Accent,
        modifier = Modifier.weight(1f)
      )
      Surface(
        shape = RoundedCornerShape(percent = 50),
        color = pillColors.first,
        border = BorderStroke(1.dp, pillColors.second)
      ) {
        Text(
          task.statusLabel(),
          style = MaterialTheme.typography.labelSmall,
          color = pillColors.third,
          modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
        )
      }
    }

    Text(
      task.title,
      style = MaterialTheme.typography.titleMedium,
      fontWeight = FontWeight.SemiBold,
      color = OperatorPalette.TextPrimary
    )

    if (task.brief.isNotBlank()) {
      Text(
        task.brief,
        style = MaterialTheme.typography.bodyMedium,
        color = OperatorPalette.TextSecondary
      )
    }

    val metaRows = buildList {
      task.priority?.let { add("Priority" to it) }
      task.stage?.let { add("Stage" to it) }
      task.branch?.let { add("Branch" to it) }
      task.sprint?.let { add("Sprint" to it) }
      task.prNumber?.let { add("Pull Request" to "#$it") }
      task.parkedReason?.let { add("Parked Reason" to it) }
      task.nextStep?.let { add("Next Step" to it) }
      if (task.dependencies.isNotEmpty()) {
        add("Dependencies" to task.dependencies.joinToString(", "))
      }
    }
    if (metaRows.isNotEmpty()) {
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = OperatorPalette.SurfaceHigh,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier.fillMaxWidth()
      ) {
        Column(
          modifier = Modifier.padding(12.dp),
          verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
          for ((label, value) in metaRows) {
            Row(modifier = Modifier.fillMaxWidth()) {
              Text(
                label,
                style = MaterialTheme.typography.labelSmall,
                color = OperatorPalette.TextSecondary,
                modifier = Modifier.width(104.dp)
              )
              Text(
                value,
                style = MaterialTheme.typography.bodySmall,
                color = OperatorPalette.TextPrimary,
                modifier = Modifier.weight(1f)
              )
            }
          }
        }
      }
    }

    HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)

    Row(
      modifier = Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(10.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      when (category) {
        BoardFilter.Active -> {
          Button(
            onClick = { onAction("stop") },
            enabled = !busy,
            colors = ButtonDefaults.buttonColors(
              containerColor = OperatorPalette.Danger,
              contentColor = OperatorPalette.OnDanger
            ),
            modifier = Modifier.weight(1f)
          ) {
            Text("Cancel Task")
          }
        }
        BoardFilter.Failed -> {
          Button(
            onClick = { onAction("start") },
            enabled = !busy,
            colors = ButtonDefaults.buttonColors(
              containerColor = OperatorPalette.Accent,
              contentColor = OperatorPalette.OnAccent
            ),
            modifier = Modifier.weight(1f)
          ) {
            Text("Retry Task")
          }
        }
        BoardFilter.Queued -> {
          Button(
            onClick = { onAction("start") },
            enabled = !busy,
            colors = ButtonDefaults.buttonColors(
              containerColor = OperatorPalette.Accent,
              contentColor = OperatorPalette.OnAccent
            ),
            modifier = Modifier.weight(1f)
          ) {
            Text("Requeue / Start")
          }
        }
        BoardFilter.Done, BoardFilter.All -> Unit
      }
      if (category != BoardFilter.Active) {
        OutlinedButton(
          onClick = { onAction("delete") },
          enabled = !busy,
          border = BorderStroke(1.dp, OperatorPalette.Danger)
        ) {
          Text("Delete", color = OperatorPalette.Danger)
        }
      }
      OutlinedButton(
        onClick = onClose,
        border = BorderStroke(1.dp, OperatorPalette.Hairline)
      ) {
        Text("Close", color = OperatorPalette.TextPrimary)
      }
    }
  }
}

@Composable
internal fun BoardIntakeDialog(
  busy: Boolean,
  onDismiss: () -> Unit,
  onSubmit: (title: String, brief: String, priority: String) -> Unit
) {
  var title by remember { mutableStateOf("") }
  var brief by remember { mutableStateOf("") }
  var priority by remember { mutableStateOf("normal") }

  val fieldColors = OutlinedTextFieldDefaults.colors(
    focusedTextColor = OperatorPalette.TextPrimary,
    unfocusedTextColor = OperatorPalette.TextPrimary,
    focusedBorderColor = OperatorPalette.Accent,
    unfocusedBorderColor = OperatorPalette.Hairline,
    focusedLabelColor = OperatorPalette.Accent,
    unfocusedLabelColor = OperatorPalette.TextSecondary,
    cursorColor = OperatorPalette.Accent
  )

  AlertDialog(
    onDismissRequest = onDismiss,
    properties = DialogProperties(usePlatformDefaultWidth = false),
    modifier = Modifier
      .fillMaxWidth()
      .padding(horizontal = 24.dp),
    containerColor = OperatorPalette.Surface,
    titleContentColor = OperatorPalette.TextPrimary,
    textContentColor = OperatorPalette.TextPrimary,
    title = {
      Text(
        "New Board Task",
        style = MaterialTheme.typography.titleMedium,
        fontWeight = FontWeight.SemiBold
      )
    },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedTextField(
          value = title,
          onValueChange = { title = it },
          label = { Text("Title") },
          singleLine = true,
          colors = fieldColors,
          modifier = Modifier
            .fillMaxWidth()
            .testTag("board_intake_title")
        )
        OutlinedTextField(
          value = brief,
          onValueChange = { brief = it },
          label = { Text("Brief") },
          minLines = 3,
          maxLines = 5,
          colors = fieldColors,
          modifier = Modifier
            .fillMaxWidth()
            .testTag("board_intake_brief")
        )
        Row(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            "Priority",
            style = MaterialTheme.typography.labelMedium,
            color = OperatorPalette.TextSecondary
          )
          for (option in listOf("low", "normal", "high")) {
            val selected = priority == option
            Surface(
              shape = RoundedCornerShape(percent = 50),
              color = if (selected) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
              border = BorderStroke(
                1.dp,
                if (selected) OperatorPalette.AccentBorder else OperatorPalette.Hairline
              ),
              modifier = Modifier
                .clip(RoundedCornerShape(percent = 50))
                .clickable { priority = option }
            ) {
              Text(
                option.replaceFirstChar { it.uppercase() },
                style = MaterialTheme.typography.labelSmall,
                color = if (selected) OperatorPalette.Accent else OperatorPalette.TextSecondary,
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
              )
            }
          }
        }
      }
    },
    confirmButton = {
      Button(
        onClick = { onSubmit(title.trim(), brief.trim(), priority) },
        enabled = !busy && title.isNotBlank(),
        colors = ButtonDefaults.buttonColors(
          containerColor = OperatorPalette.Accent,
          contentColor = OperatorPalette.OnAccent
        ),
        modifier = Modifier.testTag("board_intake_submit")
      ) {
        Text("Submit")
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
private fun statusPillColors(category: BoardFilter): Triple<Color, Color, Color> = when (category) {
  BoardFilter.Active -> Triple(
    OperatorPalette.AccentSoft,
    OperatorPalette.AccentBorder,
    OperatorPalette.Accent
  )
  BoardFilter.Done -> Triple(
    OperatorPalette.AccentSoft,
    OperatorPalette.AccentBorder,
    OperatorPalette.Accent
  )
  BoardFilter.Failed -> Triple(
    OperatorPalette.WarnSurface,
    OperatorPalette.WarnBorder,
    OperatorPalette.Warn
  )
  BoardFilter.Queued, BoardFilter.All -> Triple(
    OperatorPalette.SurfaceHigh,
    OperatorPalette.Hairline,
    OperatorPalette.TextSecondary
  )
}
