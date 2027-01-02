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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import com.operator.android.data.BrowseProjectEntry
import com.operator.android.data.DeployStatusSummary
import com.operator.android.data.OperatorRepository
import com.operator.android.data.ProjectBrowseResult
import com.operator.android.data.ProjectBuildTask
import com.operator.android.data.ProjectDetail
import com.operator.android.data.ProjectDiffFile
import com.operator.android.data.ProjectFileEntry
import com.operator.android.data.browseProjectDirs
import com.operator.android.data.clearDeploySuspension
import com.operator.android.data.createGreenfieldProject
import com.operator.android.data.createProject
import com.operator.android.data.deleteProject
import com.operator.android.data.fetchDeployStatus
import com.operator.android.data.fetchProjectDiff
import com.operator.android.data.fetchProjectFiles
import com.operator.android.data.fetchProjectTasks
import com.operator.android.data.fetchProjectsDetailed
import com.operator.android.data.initProjectRepo
import com.operator.android.data.toggleDeployKillSwitch
import com.operator.android.data.updateProjectAllowlist
import kotlinx.coroutines.launch

/** Tabs inside the Project Detail inspector. */
enum class ProjectDetailTab(val label: String) {
  Tasks("Builds / Tasks"),
  Diffs("Diffs"),
  Files("Files")
}

private val DiffAddedBg = Color(0xFF0A261B)
private val DiffAddedText = Color(0xFF34D399)
private val DiffRemovedBg = Color(0xFF2B1114)
private val DiffRemovedText = Color(0xFFF87171)
private val DiffHunkText = Color(0xFF60A5FA)

/**
 * Full Phase 3 Builds & Projects screen wired to `/api/projects*` and `/api/deploy`.
 */
@Composable
fun ProjectsScreen(
  repository: OperatorRepository,
  onOpenDrawer: () -> Unit,
  contentPadding: PaddingValues
) {
  var projects by remember { mutableStateOf<List<ProjectDetail>>(emptyList()) }
  var deployStatus by remember { mutableStateOf<DeployStatusSummary?>(null) }
  var loading by remember { mutableStateOf(true) }
  var error by remember { mutableStateOf<String?>(null) }

  var selectedProject by remember { mutableStateOf<ProjectDetail?>(null) }
  var selectedTab by remember { mutableStateOf(ProjectDetailTab.Tasks) }
  var detailLoading by remember { mutableStateOf(false) }
  var detailError by remember { mutableStateOf<String?>(null) }
  var tasks by remember { mutableStateOf<List<ProjectBuildTask>>(emptyList()) }
  var diffs by remember { mutableStateOf<List<ProjectDiffFile>>(emptyList()) }
  var files by remember { mutableStateOf<List<ProjectFileEntry>>(emptyList()) }

  var showAddDialog by remember { mutableStateOf(false) }
  var creating by remember { mutableStateOf(false) }
  var browseResult by remember { mutableStateOf<ProjectBrowseResult?>(null) }
  var browseLoading by remember { mutableStateOf(false) }
  var browseError by remember { mutableStateOf<String?>(null) }
  var browseSubpath by remember { mutableStateOf("") }
  val scope = rememberCoroutineScope()

  fun loadBrowseDir(subpath: String) {
    browseLoading = true
    browseError = null
    scope.launch {
      repository.browseProjectDirs(subpath)
        .onSuccess {
          browseSubpath = subpath
          browseResult = it
        }
        .onFailure { browseError = it.message ?: "Failed to browse directories" }
      browseLoading = false
    }
  }

  fun reloadList() {
    loading = true
    error = null
    scope.launch {
      repository.fetchProjectsDetailed()
        .onSuccess { list ->
          projects = list
          selectedProject?.let { current ->
            selectedProject = list.firstOrNull { it.id == current.id } ?: current
          }
        }
        .onFailure { error = it.message ?: "Failed to load projects" }
      repository.fetchDeployStatus()
        .onSuccess { deployStatus = it }
      loading = false
    }
  }

  fun loadProjectDetails(project: ProjectDetail) {
    detailLoading = true
    detailError = null
    scope.launch {
      val errors = mutableListOf<String>()
      repository.fetchProjectTasks(project.id)
        .onSuccess { tasks = it }
        .onFailure { errors.add(it.message ?: "Failed to load tasks") }
      repository.fetchProjectDiff(project.id)
        .onSuccess { diffs = it }
        .onFailure { errors.add(it.message ?: "Failed to load diffs") }
      repository.fetchProjectFiles(project.id)
        .onSuccess { files = it }
        .onFailure { errors.add(it.message ?: "Failed to load files") }
      detailError = errors.firstOrNull()
      detailLoading = false
    }
  }

  LaunchedEffect(Unit) { reloadList() }

  BuildsProjectsScreenContent(
    projects = projects,
    deployStatus = deployStatus,
    loading = loading,
    error = error,
    selectedProject = selectedProject,
    selectedTab = selectedTab,
    detailLoading = detailLoading,
    detailError = detailError,
    tasks = tasks,
    diffs = diffs,
    files = files,
    showAddDialog = showAddDialog,
    creatingProject = creating,
    onOpenDrawer = onOpenDrawer,
    onRefresh = {
      val current = selectedProject
      if (current != null) loadProjectDetails(current) else reloadList()
    },
    onOpenAddDialog = {
      showAddDialog = true
      loadBrowseDir("")
    },
    onDismissAddDialog = { if (!creating) showAddDialog = false },
    onCreateProject = { name, rootPath, baseBranch ->
      creating = true
      error = null
      scope.launch {
        repository.createProject(name, rootPath, baseBranch)
          .onSuccess {
            showAddDialog = false
            reloadList()
          }
          .onFailure { error = it.message ?: "Failed to register project" }
        creating = false
      }
    },
    browseResult = browseResult,
    browseLoading = browseLoading,
    browseError = browseError,
    onBrowseSubpath = { subpath -> loadBrowseDir(subpath) },
    onInitRepo = { entry ->
      browseLoading = true
      browseError = null
      scope.launch {
        repository.initProjectRepo(entry.path)
          .onSuccess { loadBrowseDir(browseSubpath) }
          .onFailure { browseError = it.message ?: "Failed to initialize git repo" }
        browseLoading = false
      }
    },
    onCreateGreenfield = { name ->
      creating = true
      browseError = null
      scope.launch {
        repository.createGreenfieldProject(name)
          .onSuccess { res ->
            val projectPath = res.optString("projectPath")
            if (projectPath.isNotBlank()) {
              repository.createProject(name, projectPath, res.optString("defaultBranch", "main"))
            }
            showAddDialog = false
            reloadList()
          }
          .onFailure { browseError = it.message ?: "Failed to create project" }
        creating = false
      }
    },
    onClearDeploySuspension = {
      scope.launch {
        repository.clearDeploySuspension()
          .onSuccess { reloadList() }
          .onFailure { error = it.message ?: "Failed to clear deploy suspension" }
      }
    },
    onToggleDeployKillSwitch = { enabled ->
      scope.launch {
        repository.toggleDeployKillSwitch(enabled)
          .onSuccess { newEnabled ->
            deployStatus = deployStatus?.copy(selfDeployEnabled = newEnabled)
          }
          .onFailure { error = it.message ?: "Failed to toggle deploy kill switch" }
      }
    },
    onToggleAllowlist = { project, allowlisted ->
      scope.launch {
        repository.updateProjectAllowlist(project.id, allowlisted)
          .onSuccess {
            projects = projects.map {
              if (it.id == project.id) it.copy(allowlisted = allowlisted) else it
            }
            if (selectedProject?.id == project.id) {
              selectedProject = selectedProject?.copy(allowlisted = allowlisted)
            }
          }
          .onFailure { error = it.message ?: "Failed to update allowlist" }
      }
    },
    onDeleteProject = { project ->
      scope.launch {
        repository.deleteProject(project.id)
          .onSuccess {
            projects = projects.filterNot { it.id == project.id }
            if (selectedProject?.id == project.id) {
              selectedProject = null
            }
          }
          .onFailure { error = it.message ?: "Failed to delete project" }
      }
    },
    onSelectProject = { project ->
      selectedProject = project
      selectedTab = ProjectDetailTab.Tasks
      tasks = emptyList()
      diffs = emptyList()
      files = emptyList()
      loadProjectDetails(project)
    },
    onBackFromDetail = {
      selectedProject = null
      detailError = null
    },
    onSelectTab = { selectedTab = it },
    contentPadding = contentPadding
  )
}

/** Stateless Builds & Projects UI used by [ProjectsScreen], UI tests, and Roborazzi snapshots. */
@Composable
fun BuildsProjectsScreenContent(
  projects: List<ProjectDetail>,
  deployStatus: DeployStatusSummary?,
  loading: Boolean,
  error: String?,
  selectedProject: ProjectDetail? = null,
  selectedTab: ProjectDetailTab = ProjectDetailTab.Tasks,
  detailLoading: Boolean = false,
  detailError: String? = null,
  tasks: List<ProjectBuildTask> = emptyList(),
  diffs: List<ProjectDiffFile> = emptyList(),
  files: List<ProjectFileEntry> = emptyList(),
  showAddDialog: Boolean = false,
  creatingProject: Boolean = false,
  onOpenDrawer: () -> Unit = {},
  onRefresh: () -> Unit = {},
  onOpenAddDialog: () -> Unit = {},
  onDismissAddDialog: () -> Unit = {},
  onCreateProject: (name: String, rootPath: String, baseBranch: String) -> Unit = { _, _, _ -> },
  browseResult: ProjectBrowseResult? = null,
  browseLoading: Boolean = false,
  browseError: String? = null,
  onBrowseSubpath: (String) -> Unit = {},
  onInitRepo: (BrowseProjectEntry) -> Unit = {},
  onCreateGreenfield: (String) -> Unit = {},
  onClearDeploySuspension: (() -> Unit)? = null,
  onToggleDeployKillSwitch: ((Boolean) -> Unit)? = null,
  onToggleAllowlist: (ProjectDetail, Boolean) -> Unit = { _, _ -> },
  onDeleteProject: ((ProjectDetail) -> Unit)? = null,
  onSelectProject: (ProjectDetail) -> Unit = {},
  onBackFromDetail: () -> Unit = {},
  onSelectTab: (ProjectDetailTab) -> Unit = {},
  contentPadding: PaddingValues = PaddingValues(0.dp)
) {
  Column(
    Modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .padding(contentPadding)
  ) {
    if (selectedProject != null) {
      ProjectDetailView(
        project = selectedProject,
        selectedTab = selectedTab,
        loading = detailLoading,
        error = detailError,
        tasks = tasks,
        diffs = diffs,
        files = files,
        onBack = onBackFromDetail,
        onRefresh = onRefresh,
        onSelectTab = onSelectTab,
        onToggleAllowlist = { allowlisted -> onToggleAllowlist(selectedProject, allowlisted) },
        onDeleteProject = onDeleteProject?.let { handler -> { handler(selectedProject) } }
      )
    } else {
      ProjectsListHeader(
        onOpenDrawer = onOpenDrawer,
        onOpenAddDialog = onOpenAddDialog,
        onRefresh = onRefresh
      )
      error?.let {
        Text(
          it,
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.error,
          modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)
        )
      }
      if (loading && projects.isEmpty()) {
        Text(
          "Loading projects…",
          style = MaterialTheme.typography.bodyMedium,
          color = OperatorPalette.TextSecondary,
          modifier = Modifier.padding(16.dp)
        )
      }
      LazyColumn(
        modifier = Modifier
          .weight(1f)
          .fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
      ) {
        if (deployStatus != null) {
          item(key = "deploy_banner") {
            DeployStatusBanner(
              deploy = deployStatus,
              onClearSuspension = onClearDeploySuspension,
              onToggleKillSwitch = onToggleDeployKillSwitch
            )
          }
        }
        if (!loading && projects.isEmpty()) {
          item(key = "empty_projects") {
            Surface(
              shape = RoundedCornerShape(16.dp),
              color = OperatorPalette.Surface,
              border = BorderStroke(1.dp, OperatorPalette.Hairline),
              modifier = Modifier.fillMaxWidth()
            ) {
              Column(
                modifier = Modifier.padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
              ) {
                Text(
                  "No projects registered",
                  style = MaterialTheme.typography.titleSmall,
                  color = OperatorPalette.TextPrimary
                )
                Text(
                  "Tap + Project to register a local repository for builds, diffs, and file inspection.",
                  style = MaterialTheme.typography.bodySmall,
                  color = OperatorPalette.TextSecondary
                )
              }
            }
          }
        }
        items(projects, key = { it.id }) { project ->
          ProjectCard(
            project = project,
            onClick = { onSelectProject(project) },
            onToggleAllowlist = { checked -> onToggleAllowlist(project, checked) }
          )
        }
      }
    }
  }

  if (showAddDialog) {
    AddProjectDialog(
      creating = creatingProject,
      browseResult = browseResult,
      browseLoading = browseLoading,
      browseError = browseError,
      onBrowseSubpath = onBrowseSubpath,
      onInitRepo = onInitRepo,
      onCreateGreenfield = onCreateGreenfield,
      onDismiss = onDismissAddDialog,
      onSubmit = onCreateProject
    )
  }
}

@Composable
private fun ProjectsListHeader(
  onOpenDrawer: () -> Unit,
  onOpenAddDialog: () -> Unit,
  onRefresh: () -> Unit
) {
  Row(
    Modifier
      .fillMaxWidth()
      .padding(horizontal = 4.dp, vertical = 6.dp),
    verticalAlignment = Alignment.CenterVertically
  ) {
    IconButton(onClick = onOpenDrawer, modifier = Modifier.size(48.dp)) {
      Icon(
        Icons.Default.Menu,
        contentDescription = "Open drawer",
        tint = OperatorPalette.TextPrimary
      )
    }
    Text(
      "Builds & Projects",
      style = MaterialTheme.typography.titleLarge,
      fontWeight = FontWeight.SemiBold,
      color = OperatorPalette.TextPrimary,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier.weight(1f)
    )
    Surface(
      shape = RoundedCornerShape(percent = 50),
      color = OperatorPalette.AccentSoft,
      border = BorderStroke(1.dp, OperatorPalette.AccentBorder),
      modifier = Modifier
        .padding(end = 4.dp)
        .clickable(onClick = onOpenAddDialog)
    ) {
      Row(
        modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Text(
          "+ Project",
          style = MaterialTheme.typography.labelMedium,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.Accent
        )
      }
    }
    IconButton(onClick = onRefresh, modifier = Modifier.size(48.dp)) {
      Icon(
        Icons.Default.Refresh,
        contentDescription = "Refresh",
        tint = OperatorPalette.TextSecondary
      )
    }
  }
}

@Composable
private fun DeployStatusBanner(
  deploy: DeployStatusSummary,
  onClearSuspension: (() -> Unit)? = null,
  onToggleKillSwitch: ((Boolean) -> Unit)? = null
) {
  val isHealthy = deploy.status.equals("deployed", ignoreCase = true) ||
    deploy.status.equals("idle", ignoreCase = true)
  val isWarn = deploy.deploySuspended ||
    deploy.status.equals("rolling_out", ignoreCase = true) ||
    deploy.status.equals("rolled_back", ignoreCase = true)
  val pillBg = when {
    deploy.status.equals("failed", ignoreCase = true) -> DiffRemovedBg
    isWarn -> OperatorPalette.WarnSurface
    else -> OperatorPalette.AccentSoft
  }
  val pillBorder = when {
    deploy.status.equals("failed", ignoreCase = true) -> OperatorPalette.Danger
    isWarn -> OperatorPalette.WarnBorder
    else -> OperatorPalette.AccentBorder
  }
  val pillText = when {
    deploy.status.equals("failed", ignoreCase = true) -> DiffRemovedText
    isWarn -> OperatorPalette.Warn
    else -> OperatorPalette.Accent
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
        verticalAlignment = Alignment.CenterVertically
      ) {
        StatusDot(if (isHealthy) "done" else if (isWarn) "running" else "failed")
        Spacer(Modifier.width(8.dp))
        Text(
          "Deploy Pipeline",
          style = MaterialTheme.typography.titleSmall,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.TextPrimary,
          modifier = Modifier.weight(1f)
        )
        Surface(
          shape = RoundedCornerShape(percent = 50),
          color = pillBg,
          border = BorderStroke(1.dp, pillBorder)
        ) {
          Text(
            deploy.status.replace('_', ' '),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Medium,
            color = pillText,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 3.dp)
          )
        }
      }
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically
      ) {
        Text(
          deploy.service,
          style = MaterialTheme.typography.bodySmall,
          fontFamily = FontFamily.Monospace,
          color = OperatorPalette.TextPrimary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f)
        )
        deploy.timestamp?.let { ts ->
          Spacer(Modifier.width(8.dp))
          Text(
            compactTimestamp(ts),
            style = MaterialTheme.typography.labelSmall,
            color = OperatorPalette.TextSecondary
          )
        }
      }
      deploy.detail?.let { msg ->
        Text(
          msg,
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextSecondary,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis
        )
      }
      if (onToggleKillSwitch != null || (deploy.deploySuspended && onClearSuspension != null)) {
        HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
          if (onToggleKillSwitch != null) {
            Text(
              "Self-deploy",
              style = MaterialTheme.typography.labelMedium,
              color = OperatorPalette.TextSecondary,
              modifier = Modifier.weight(1f)
            )
            Switch(
              checked = deploy.selfDeployEnabled,
              onCheckedChange = onToggleKillSwitch,
              colors = SwitchDefaults.colors(
                checkedThumbColor = OperatorPalette.OnAccent,
                checkedTrackColor = OperatorPalette.Accent,
                uncheckedThumbColor = OperatorPalette.TextSecondary,
                uncheckedTrackColor = OperatorPalette.SurfaceHigh
              )
            )
          }
          if (deploy.deploySuspended && onClearSuspension != null) {
            OutlinedButton(
              onClick = onClearSuspension,
              border = BorderStroke(1.dp, OperatorPalette.WarnBorder)
            ) {
              Text("Clear Suspension", color = OperatorPalette.Warn, style = MaterialTheme.typography.labelSmall)
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ProjectCard(
  project: ProjectDetail,
  onClick: () -> Unit,
  onToggleAllowlist: (Boolean) -> Unit
) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier
      .fillMaxWidth()
      .clickable(onClick = onClick)
  ) {
    Column(
      modifier = Modifier.padding(14.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Column(modifier = Modifier.weight(1f)) {
          Text(
            project.name,
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.TextPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
          )
          Spacer(Modifier.height(4.dp))
          AllowlistPill(allowlisted = project.allowlisted)
        }
        Switch(
          checked = project.allowlisted,
          onCheckedChange = onToggleAllowlist,
          colors = SwitchDefaults.colors(
            checkedThumbColor = OperatorPalette.OnAccent,
            checkedTrackColor = OperatorPalette.Accent,
            uncheckedThumbColor = OperatorPalette.TextSecondary,
            uncheckedTrackColor = OperatorPalette.SurfaceHigh
          )
        )
      }
      Text(
        project.rootPath,
        style = MaterialTheme.typography.bodySmall,
        fontFamily = FontFamily.Monospace,
        color = OperatorPalette.TextSecondary,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis
      )
      Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Surface(
          shape = RoundedCornerShape(8.dp),
          color = OperatorPalette.SurfaceHigh,
          border = BorderStroke(1.dp, OperatorPalette.Hairline)
        ) {
          Text(
            "Branch: ${project.baseBranch}",
            style = MaterialTheme.typography.labelSmall,
            color = OperatorPalette.TextSecondary,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
          )
        }
        if (project.toolchain.isNotBlank()) {
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = OperatorPalette.SurfaceHigh,
            border = BorderStroke(1.dp, OperatorPalette.Hairline)
          ) {
            Text(
              project.toolchain,
              style = MaterialTheme.typography.labelSmall,
              color = OperatorPalette.TextSecondary,
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
            )
          }
        }
        Spacer(Modifier.weight(1f))
        Text(
          "Inspect →",
          style = MaterialTheme.typography.labelMedium,
          color = OperatorPalette.Accent
        )
      }
    }
  }
}

@Composable
private fun AllowlistPill(allowlisted: Boolean) {
  Surface(
    shape = RoundedCornerShape(percent = 50),
    color = if (allowlisted) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
    border = BorderStroke(
      1.dp,
      if (allowlisted) OperatorPalette.AccentBorder else OperatorPalette.Hairline
    )
  ) {
    Text(
      if (allowlisted) "Allowlisted" else "Restricted",
      style = MaterialTheme.typography.labelSmall,
      color = if (allowlisted) OperatorPalette.Accent else OperatorPalette.TextSecondary,
      modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp)
    )
  }
}

@Composable
private fun ProjectDetailView(
  project: ProjectDetail,
  selectedTab: ProjectDetailTab,
  loading: Boolean,
  error: String?,
  tasks: List<ProjectBuildTask>,
  diffs: List<ProjectDiffFile>,
  files: List<ProjectFileEntry>,
  onBack: () -> Unit,
  onRefresh: () -> Unit,
  onSelectTab: (ProjectDetailTab) -> Unit,
  onToggleAllowlist: (Boolean) -> Unit,
  onDeleteProject: (() -> Unit)? = null
) {
  Column(Modifier.fillMaxSize()) {
    // Detail header with Back button
    Row(
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 4.dp, vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      IconButton(onClick = onBack, modifier = Modifier.size(48.dp)) {
        Icon(
          Icons.AutoMirrored.Filled.ArrowBack,
          contentDescription = "Back",
          tint = OperatorPalette.TextPrimary
        )
      }
      Column(Modifier.weight(1f)) {
        Text(
          project.name,
          style = MaterialTheme.typography.titleMedium,
          fontWeight = FontWeight.SemiBold,
          color = OperatorPalette.TextPrimary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
        Text(
          "${project.baseBranch} · ${project.rootPath}",
          style = MaterialTheme.typography.labelSmall,
          color = OperatorPalette.TextSecondary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis
        )
      }
      AllowlistPill(allowlisted = project.allowlisted)
      if (onDeleteProject != null) {
        TextButton(onClick = onDeleteProject) {
          Text("Delete", color = OperatorPalette.Danger, style = MaterialTheme.typography.labelMedium)
        }
      }
      IconButton(onClick = onRefresh, modifier = Modifier.size(48.dp)) {
        Icon(
          Icons.Default.Refresh,
          contentDescription = "Refresh",
          tint = OperatorPalette.TextSecondary
        )
      }
    }

    // Compact 3-tab selector
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 16.dp, vertical = 6.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
      ProjectDetailTab.entries.forEach { tab ->
        val selected = tab == selectedTab
        Surface(
          shape = RoundedCornerShape(12.dp),
          color = if (selected) OperatorPalette.AccentSoft else OperatorPalette.Surface,
          border = BorderStroke(
            1.dp,
            if (selected) OperatorPalette.AccentBorder else OperatorPalette.Hairline
          ),
          modifier = Modifier
            .weight(1f)
            .clickable { onSelectTab(tab) }
        ) {
          Box(
            modifier = Modifier.padding(vertical = 9.dp, horizontal = 6.dp),
            contentAlignment = Alignment.Center
          ) {
            Text(
              tab.label,
              style = MaterialTheme.typography.labelMedium,
              fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
              color = if (selected) OperatorPalette.Accent else OperatorPalette.TextSecondary,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis
            )
          }
        }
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

    if (loading && tasks.isEmpty() && diffs.isEmpty() && files.isEmpty()) {
      Text(
        "Loading project details…",
        style = MaterialTheme.typography.bodyMedium,
        color = OperatorPalette.TextSecondary,
        modifier = Modifier.padding(16.dp)
      )
    }

    if (!project.allowlisted && selectedTab != ProjectDetailTab.Tasks) {
      Surface(
        shape = RoundedCornerShape(14.dp),
        color = OperatorPalette.WarnSurface,
        border = BorderStroke(1.dp, OperatorPalette.WarnBorder),
        modifier = Modifier
          .fillMaxWidth()
          .padding(horizontal = 16.dp, vertical = 8.dp)
      ) {
        Row(
          modifier = Modifier.padding(12.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            "Project is restricted. Enable allowlist to inspect diffs and files.",
            style = MaterialTheme.typography.bodySmall,
            color = OperatorPalette.Warn,
            modifier = Modifier.weight(1f)
          )
          TextButton(onClick = { onToggleAllowlist(true) }) {
            Text("Allow", color = OperatorPalette.Accent)
          }
        }
      }
    }

    when (selectedTab) {
      ProjectDetailTab.Tasks -> TasksTabContent(tasks = tasks, modifier = Modifier.weight(1f))
      ProjectDetailTab.Diffs -> DiffsTabContent(diffs = diffs, modifier = Modifier.weight(1f))
      ProjectDetailTab.Files -> FilesTabContent(files = files, modifier = Modifier.weight(1f))
    }
  }
}

@Composable
private fun TasksTabContent(
  tasks: List<ProjectBuildTask>,
  modifier: Modifier = Modifier
) {
  if (tasks.isEmpty()) {
    EmptyTabState(
      title = "No builds or tasks yet",
      subtitle = "Project build runs and agent tasks will appear here.",
      modifier = modifier
    )
    return
  }
  LazyColumn(
    modifier = modifier.fillMaxWidth(),
    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
    verticalArrangement = Arrangement.spacedBy(10.dp)
  ) {
    items(tasks, key = { it.id }) { task ->
      Surface(
        shape = RoundedCornerShape(14.dp),
        color = OperatorPalette.Surface,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier.fillMaxWidth()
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
              task.status,
              style = MaterialTheme.typography.labelMedium,
              fontWeight = FontWeight.Medium,
              color = OperatorPalette.Accent,
              modifier = Modifier.weight(1f)
            )
            task.durationLabel?.let { duration ->
              Text(
                duration,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = OperatorPalette.TextSecondary
              )
            }
          }
          Text(
            task.prompt,
            style = MaterialTheme.typography.titleSmall,
            color = OperatorPalette.TextPrimary,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis
          )
          Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
          ) {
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
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp)
              )
            }
            task.createdAt?.let { ts ->
              Text(
                compactTimestamp(ts),
                style = MaterialTheme.typography.labelSmall,
                color = OperatorPalette.TextSecondary
              )
            }
          }
        }
      }
    }
  }
}

@Composable
private fun DiffsTabContent(
  diffs: List<ProjectDiffFile>,
  modifier: Modifier = Modifier
) {
  if (diffs.isEmpty()) {
    EmptyTabState(
      title = "No changed files",
      subtitle = "Working tree and latest task diffs are clean.",
      modifier = modifier
    )
    return
  }
  LazyColumn(
    modifier = modifier.fillMaxWidth(),
    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
    verticalArrangement = Arrangement.spacedBy(10.dp)
  ) {
    items(diffs, key = { it.filePath }) { diffFile ->
      ExpandableDiffCard(diffFile)
    }
  }
}

@Composable
private fun ExpandableDiffCard(diffFile: ProjectDiffFile) {
  var expanded by remember(diffFile.filePath) { mutableStateOf(false) }

  Surface(
    shape = RoundedCornerShape(14.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = Modifier.fillMaxWidth()
  ) {
    Column(Modifier.fillMaxWidth()) {
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .defaultMinSize(minHeight = 52.dp)
          .clickable { expanded = !expanded }
          .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Surface(
          shape = RoundedCornerShape(6.dp),
          color = OperatorPalette.SurfaceHigh,
          border = BorderStroke(1.dp, OperatorPalette.Hairline)
        ) {
          Text(
            diffFile.changeType,
            style = MaterialTheme.typography.labelSmall,
            fontFamily = FontFamily.Monospace,
            fontWeight = FontWeight.Bold,
            color = OperatorPalette.Accent,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
          )
        }
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
          Text(
            diffFile.filePath,
            style = MaterialTheme.typography.bodySmall,
            fontFamily = FontFamily.Monospace,
            color = OperatorPalette.TextPrimary,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis
          )
          Spacer(Modifier.height(2.dp))
          Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
              "+${diffFile.addedLines}",
              style = MaterialTheme.typography.labelSmall,
              fontFamily = FontFamily.Monospace,
              color = DiffAddedText
            )
            Text(
              "-${diffFile.removedLines}",
              style = MaterialTheme.typography.labelSmall,
              fontFamily = FontFamily.Monospace,
              color = DiffRemovedText
            )
            Text(
              diffFile.status,
              style = MaterialTheme.typography.labelSmall,
              color = OperatorPalette.TextSecondary
            )
          }
        }
        Icon(
          imageVector = if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
          contentDescription = if (expanded) "Collapse diff" else "Expand diff",
          tint = OperatorPalette.TextSecondary
        )
      }

      if (expanded) {
        HorizontalDivider(color = OperatorPalette.Hairline)
        if (diffFile.diff.isBlank()) {
          Text(
            "No unified diff lines available.",
            style = MaterialTheme.typography.bodySmall,
            color = OperatorPalette.TextSecondary,
            modifier = Modifier.padding(14.dp)
          )
        } else {
          Column(
            modifier = Modifier
              .fillMaxWidth()
              .background(OperatorPalette.CodeHeader)
              .horizontalScroll(rememberScrollState())
              .padding(vertical = 8.dp)
          ) {
            diffFile.diff.lineSequence().forEach { line ->
              val isAdd = line.startsWith("+") && !line.startsWith("+++")
              val isRemove = line.startsWith("-") && !line.startsWith("---")
              val isHunk = line.startsWith("@@")
              val bg = when {
                isAdd -> DiffAddedBg
                isRemove -> DiffRemovedBg
                else -> Color.Transparent
              }
              val fg = when {
                isAdd -> DiffAddedText
                isRemove -> DiffRemovedText
                isHunk -> DiffHunkText
                else -> OperatorPalette.TextSecondary
              }
              Text(
                text = line.ifEmpty { " " },
                style = MaterialTheme.typography.bodySmall.copy(
                  fontFamily = FontFamily.Monospace,
                  fontSize = 11.sp,
                  lineHeight = 16.sp
                ),
                color = fg,
                modifier = Modifier
                  .fillMaxWidth()
                  .background(bg)
                  .padding(horizontal = 12.dp, vertical = 1.dp)
              )
            }
          }
        }
      }
    }
  }
}

@Composable
private fun FilesTabContent(
  files: List<ProjectFileEntry>,
  modifier: Modifier = Modifier
) {
  if (files.isEmpty()) {
    EmptyTabState(
      title = "No files found",
      subtitle = "Project tree is empty or unavailable.",
      modifier = modifier
    )
    return
  }
  LazyColumn(
    modifier = modifier.fillMaxWidth(),
    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
    verticalArrangement = Arrangement.spacedBy(8.dp)
  ) {
    items(files, key = { it.path }) { entry ->
      Surface(
        shape = RoundedCornerShape(12.dp),
        color = OperatorPalette.Surface,
        border = BorderStroke(1.dp, OperatorPalette.Hairline),
        modifier = Modifier.fillMaxWidth()
      ) {
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 10.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Surface(
            shape = RoundedCornerShape(6.dp),
            color = if (entry.isDirectory) OperatorPalette.AccentSoft else OperatorPalette.SurfaceHigh,
            border = BorderStroke(
              1.dp,
              if (entry.isDirectory) OperatorPalette.AccentBorder else OperatorPalette.Hairline
            )
          ) {
            Text(
              if (entry.isDirectory) "DIR" else "FILE",
              style = MaterialTheme.typography.labelSmall,
              fontFamily = FontFamily.Monospace,
              color = if (entry.isDirectory) OperatorPalette.Accent else OperatorPalette.TextSecondary,
              modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
            )
          }
          Spacer(Modifier.width(10.dp))
          Text(
            entry.path,
            style = MaterialTheme.typography.bodySmall,
            fontFamily = FontFamily.Monospace,
            color = OperatorPalette.TextPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
          )
          entry.size?.let { bytes ->
            Spacer(Modifier.width(8.dp))
            Text(
              formatFileBytes(bytes),
              style = MaterialTheme.typography.labelSmall,
              color = OperatorPalette.TextSecondary
            )
          }
        }
      }
    }
  }
}

@Composable
private fun EmptyTabState(
  title: String,
  subtitle: String,
  modifier: Modifier = Modifier
) {
  Box(
    modifier = modifier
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
        modifier = Modifier.padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)
      ) {
        Text(title, style = MaterialTheme.typography.titleSmall, color = OperatorPalette.TextPrimary)
        Text(subtitle, style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary)
      }
    }
  }
}

@Composable
private fun AddProjectDialog(
  creating: Boolean,
  browseResult: ProjectBrowseResult? = null,
  browseLoading: Boolean = false,
  browseError: String? = null,
  onBrowseSubpath: (String) -> Unit = {},
  onInitRepo: (BrowseProjectEntry) -> Unit = {},
  onCreateGreenfield: (String) -> Unit = {},
  onDismiss: () -> Unit,
  onSubmit: (name: String, rootPath: String, baseBranch: String) -> Unit
) {
  var name by remember { mutableStateOf("") }
  var rootPath by remember { mutableStateOf("") }
  var baseBranch by remember { mutableStateOf("develop") }
  var mode by remember { mutableIntStateOf(0) } // 0 = Manual, 1 = Browse
  var greenfieldName by remember { mutableStateOf("") }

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
      .padding(horizontal = 20.dp),
    containerColor = OperatorPalette.Surface,
    titleContentColor = OperatorPalette.TextPrimary,
    textContentColor = OperatorPalette.TextSecondary,
    title = { Text("Add Project", fontWeight = FontWeight.SemiBold) },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          FilterChip(label = "Manual", selected = mode == 0, onClick = { mode = 0 })
          FilterChip(
            label = "Browse Workspace",
            selected = mode == 1,
            onClick = {
              mode = 1
              if (browseResult == null) onBrowseSubpath("")
            }
          )
        }
        if (mode == 0) {
          OutlinedTextField(
            value = name,
            onValueChange = { name = it },
            label = { Text("Project Name") },
            singleLine = true,
            colors = fieldColors,
            modifier = Modifier.fillMaxWidth()
          )
          OutlinedTextField(
            value = rootPath,
            onValueChange = { rootPath = it },
            label = { Text("Root Path") },
            placeholder = { Text("/workspace/my-repo", color = OperatorPalette.TextSecondary) },
            singleLine = true,
            colors = fieldColors,
            modifier = Modifier.fillMaxWidth()
          )
          OutlinedTextField(
            value = baseBranch,
            onValueChange = { baseBranch = it },
            label = { Text("Base Branch") },
            singleLine = true,
            colors = fieldColors,
            modifier = Modifier.fillMaxWidth()
          )
        } else {
          // Greenfield project creator
          Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
          ) {
            OutlinedTextField(
              value = greenfieldName,
              onValueChange = { greenfieldName = it },
              label = { Text("New greenfield repo") },
              singleLine = true,
              colors = fieldColors,
              modifier = Modifier.weight(1f)
            )
            OutlinedButton(
              onClick = {
                val clean = greenfieldName.trim()
                if (clean.isNotEmpty()) {
                  onCreateGreenfield(clean)
                  greenfieldName = ""
                }
              },
              enabled = !creating && greenfieldName.isNotBlank()
            ) {
              Text("Create")
            }
          }
          browseError?.let {
            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
          }
          browseResult?.let { result ->
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
              if (!result.isAtRoot) {
                TextButton(onClick = {
                  val parentRel = result.relPath.substringBeforeLast('/', "")
                  onBrowseSubpath(parentRel)
                }) {
                  Text("← Up", color = OperatorPalette.Accent)
                }
              }
              Text(
                result.relPath,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = OperatorPalette.TextSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
              )
            }
            if (browseLoading) {
              Text("Loading directories…", style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary)
            }
            LazyColumn(
              modifier = Modifier
                .fillMaxWidth()
                .height(220.dp),
              verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
              items(result.items, key = { it.path }) { entry ->
                Surface(
                  shape = RoundedCornerShape(10.dp),
                  color = OperatorPalette.SurfaceHigh,
                  border = BorderStroke(
                    1.dp,
                    if (entry.isGitRepo) OperatorPalette.AccentBorder else OperatorPalette.Hairline
                  ),
                  modifier = Modifier
                    .fillMaxWidth()
                    .clickable {
                      if (entry.isGitRepo) {
                        name = entry.name
                        rootPath = entry.path
                        baseBranch = entry.defaultBranch
                        mode = 0
                      } else {
                        onBrowseSubpath(entry.relPath)
                      }
                    }
                ) {
                  Row(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                  ) {
                    Column(Modifier.weight(1f)) {
                      Text(
                        entry.name,
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.Medium,
                        color = OperatorPalette.TextPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                      )
                      Text(
                        if (entry.isGitRepo) "git · ${entry.defaultBranch} · ${entry.toolchain}" else entry.toolchain,
                        style = MaterialTheme.typography.labelSmall,
                        color = if (entry.isGitRepo) OperatorPalette.Accent else OperatorPalette.TextSecondary
                      )
                    }
                    if (!entry.isGitRepo) {
                      TextButton(onClick = { onInitRepo(entry) }, enabled = !browseLoading) {
                        Text("Init Git", style = MaterialTheme.typography.labelSmall, color = OperatorPalette.Accent)
                      }
                    } else {
                      Text("Use", style = MaterialTheme.typography.labelSmall, color = OperatorPalette.Accent)
                    }
                  }
                }
              }
            }
          }
        }
      }
    },
    confirmButton = {
      if (mode == 0) {
        Button(
          onClick = { onSubmit(name.trim(), rootPath.trim(), baseBranch.trim().ifBlank { "develop" }) },
          enabled = !creating && name.isNotBlank() && rootPath.isNotBlank(),
          colors = ButtonDefaults.buttonColors(
            containerColor = OperatorPalette.Accent,
            contentColor = OperatorPalette.OnAccent
          )
        ) {
          Text(if (creating) "Adding…" else "Add")
        }
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss, enabled = !creating) {
        Text("Cancel", color = OperatorPalette.TextSecondary)
      }
    }
  )
}

private fun compactTimestamp(raw: String): String {
  val trimmed = raw.trim()
  return if (trimmed.length >= 16 && trimmed.contains("T")) {
    trimmed.substring(0, 16).replace('T', ' ')
  } else {
    trimmed
  }
}

private fun formatFileBytes(bytes: Long): String = when {
  bytes < 1024L -> "${bytes}B"
  bytes < 1024L * 1024L -> "${bytes / 1024L}KB"
  else -> "${bytes / (1024L * 1024L)}MB"
}
