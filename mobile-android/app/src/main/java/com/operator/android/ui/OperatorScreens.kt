package com.operator.android.ui

import android.Manifest
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import com.operator.android.BuildConfig
import com.operator.android.PushRegistrationManager
import com.operator.android.data.AndroidCoarseLocationProvider
import com.operator.android.data.AppDiagnostics
import com.operator.android.data.DiagnosticDeviceInfo
import com.operator.android.data.DiagnosticsSnapshot
import com.operator.android.data.HostRunnerStatus
import com.operator.android.data.HostSettingsSummary
import com.operator.android.data.NotificationSettingsSummary
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import com.operator.android.data.ProjectInfo
import com.operator.android.data.WorkspaceFilePreview
import com.operator.android.data.WorkspaceNode
import com.operator.android.data.buildDiagnosticsReport
import com.operator.android.data.fetchHostStatus
import com.operator.android.data.fetchNotificationSettings
import com.operator.android.data.fetchWorkspaceFilePreview
import com.operator.android.data.probeHost
import com.operator.android.data.sendTestOutboundNotification
import com.operator.android.data.setNotificationsEnabled
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Top-level destinations reachable from the Operator navigation drawer. */
enum class OperatorDestination(val label: String) {
  Chat("Chat"),
  Board("Board"),
  Morning("Morning"),
  Projects("Projects"),
  Workspace("Workspace"),
  Schedules("Schedules"),
  Skills("Skills"),
  Memory("Memory"),
  Tasks("Tasks"),
  Traces("Traces"),
  Settings("Settings")
}

@Composable
private fun ScreenHeader(
  title: String,
  onOpenDrawer: () -> Unit,
  onRefresh: (() -> Unit)? = null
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
      title,
      style = MaterialTheme.typography.titleLarge,
      fontWeight = FontWeight.SemiBold,
      color = OperatorPalette.TextPrimary,
      modifier = Modifier.weight(1f)
    )
    if (onRefresh != null) {
      IconButton(onClick = onRefresh, modifier = Modifier.size(48.dp)) {
        Icon(Icons.Default.Refresh, contentDescription = "Refresh", tint = OperatorPalette.TextSecondary)
      }
    }
  }
}

/** Stateless Projects UI retained for backwards compatibility with [OperatorScreensTest]. */
@Composable
fun ProjectsScreenContent(
  projects: List<ProjectInfo>,
  loading: Boolean,
  error: String?,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp)
) {
  Column(
    Modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .padding(contentPadding)
  ) {
    ScreenHeader("Projects", onOpenDrawer = onOpenDrawer, onRefresh = onRefresh)
    error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(16.dp)) }
    if (loading && projects.isEmpty()) {
      Text("Loading projects…", color = OperatorPalette.TextSecondary, modifier = Modifier.padding(16.dp))
    }
    LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
      items(projects, key = { it.id }) { project ->
        Column(Modifier.fillMaxWidth().padding(vertical = 10.dp)) {
          Row(verticalAlignment = Alignment.CenterVertically) {
            Text(project.name, style = MaterialTheme.typography.titleSmall, color = OperatorPalette.TextPrimary, modifier = Modifier.weight(1f))
            Text(
              if (project.allowlisted) "Allowlisted" else "Restricted",
              style = MaterialTheme.typography.labelSmall,
              color = if (project.allowlisted) OperatorPalette.Accent else OperatorPalette.TextSecondary
            )
          }
          Text(project.rootPath, style = MaterialTheme.typography.bodySmall, color = OperatorPalette.TextSecondary)
          Text("Branch: ${project.baseBranch}", style = MaterialTheme.typography.labelSmall, color = OperatorPalette.TextSecondary)
          Spacer(Modifier.height(8.dp))
          HorizontalDivider(color = OperatorPalette.SurfaceHigh)
        }
      }
    }
  }
}

/** Normalizes workspace explorer paths so `"."` and `"./"` map cleanly to the root `""`. */
internal fun normalizeWorkspacePath(raw: String): String {
  val trimmed = raw.trim().trimEnd('/')
  return when {
    trimmed.isEmpty() || trimmed == "." -> ""
    trimmed.startsWith("./") -> trimmed.removePrefix("./").trimEnd('/')
    else -> trimmed
  }
}

/** Returns the parent directory for a workspace explorer path, or `""` at root. */
internal fun parentWorkspacePath(raw: String): String {
  val normalized = normalizeWorkspacePath(raw)
  return if ('/' in normalized) normalized.substringBeforeLast('/', "") else ""
}

/** True when Settings reflects a live healthy backend connection (`Reachable`, `READY`, or `connected`). */
internal fun isSettingsConnected(
  probeStatus: String?,
  hostSettings: HostSettingsSummary?,
  hostRunnerStatus: HostRunnerStatus? = null
): Boolean =
  probeStatus.equals("Reachable", ignoreCase = true) ||
    hostSettings?.runnerState.equals("connected", ignoreCase = true) ||
    hostSettings?.runnerState.equals("READY", ignoreCase = true) ||
    hostRunnerStatus?.runnerAvailable == true

/** Stateless Workspace UI used by [WorkspaceScreen] and Roborazzi screenshot tests. */
@Composable
fun WorkspaceScreenContent(
  currentPath: String,
  nodes: List<WorkspaceNode>,
  selectedFile: String?,
  fileContent: String?,
  error: String?,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  onNavigateUp: () -> Unit,
  onSelectNode: (WorkspaceNode) -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp),
  fileSizeBytes: Long? = null,
  fileTruncated: Boolean = false,
  loading: Boolean = false
) {
  val clipboard = LocalClipboardManager.current
  val normalizedPath = remember(currentPath) { normalizeWorkspacePath(currentPath) }
  var copied by remember(selectedFile, fileContent) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1_500L)
      copied = false
    }
  }

  Column(
    Modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .padding(contentPadding)
  ) {
    ScreenHeader("Workspace", onOpenDrawer = onOpenDrawer, onRefresh = onRefresh)
    if (normalizedPath.isNotEmpty() || selectedFile != null) {
      Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        OutlinedButton(onClick = onNavigateUp) {
          Text("Up")
        }
        Spacer(Modifier.width(10.dp))
        Text(
          selectedFile ?: "/$normalizedPath",
          style = MaterialTheme.typography.labelMedium,
          color = OperatorPalette.TextSecondary,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
          modifier = Modifier.weight(1f)
        )
        if (fileContent != null) {
          TextButton(
            onClick = {
              clipboard.setText(AnnotatedString(fileContent))
              copied = true
            }
          ) {
            Text(
              if (copied) "Copied" else "Copy",
              color = if (copied) OperatorPalette.TextPrimary else OperatorPalette.Accent
            )
          }
        }
      }
    }
    if (fileContent != null && (fileSizeBytes != null || fileTruncated)) {
      Row(
        Modifier
          .fillMaxWidth()
          .padding(horizontal = 16.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        fileSizeBytes?.takeIf { it > 0L }?.let { bytes ->
          Surface(
            shape = RoundedCornerShape(6.dp),
            color = OperatorPalette.SurfaceHigh,
            border = BorderStroke(1.dp, OperatorPalette.Hairline)
          ) {
            Text(
              if (bytes < 1024L) "${bytes}B" else "${bytes / 1024L}KB",
              style = MaterialTheme.typography.labelSmall,
              fontFamily = FontFamily.Monospace,
              color = OperatorPalette.TextSecondary,
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
            )
          }
        }
        if (fileTruncated) {
          Surface(
            shape = RoundedCornerShape(6.dp),
            color = OperatorPalette.WarnSurface,
            border = BorderStroke(1.dp, OperatorPalette.WarnBorder)
          ) {
            Text(
              "Truncated preview (256 KB limit)",
              style = MaterialTheme.typography.labelSmall,
              color = OperatorPalette.Warn,
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp)
            )
          }
        }
      }
    }
    error?.let {
      Row(
        Modifier
          .fillMaxWidth()
          .padding(horizontal = 16.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically
      ) {
        Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
        TextButton(onClick = onRefresh) { Text("Retry", color = OperatorPalette.Accent) }
      }
    }
    if (loading && nodes.isEmpty() && fileContent == null) {
      Text("Loading workspace…", color = OperatorPalette.TextSecondary, modifier = Modifier.padding(16.dp))
    }
    if (fileContent != null) {
      Box(
        modifier = Modifier
          .weight(1f)
          .fillMaxWidth()
          .verticalScroll(rememberScrollState())
          .horizontalScroll(rememberScrollState())
          .padding(16.dp)
      ) {
        Text(
          fileContent,
          style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
          color = OperatorPalette.TextPrimary
        )
      }
    } else {
      LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(16.dp)) {
        items(nodes, key = { it.path }) { node ->
          Row(
            Modifier
              .fillMaxWidth()
              .defaultMinSize(minHeight = 48.dp)
              .clickable { onSelectNode(node) }
              .padding(vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
          ) {
            Text(
              if (node.isDirectory) "[DIR]" else "[FILE]",
              style = MaterialTheme.typography.labelSmall,
              color = if (node.isDirectory) OperatorPalette.Accent else OperatorPalette.TextSecondary
            )
            Spacer(Modifier.width(10.dp))
            Text(node.name, style = MaterialTheme.typography.bodyMedium, color = OperatorPalette.TextPrimary)
          }
          HorizontalDivider(color = OperatorPalette.SurfaceHigh)
        }
      }
    }
  }
}

/** Workspace file explorer wired to GET /api/explorer/tree?depth=1 and GET /api/explorer/read. */
@Composable
fun WorkspaceScreen(
  repository: OperatorRepository,
  onOpenDrawer: () -> Unit,
  contentPadding: PaddingValues
) {
  var currentPath by remember { mutableStateOf("") }
  var nodes by remember { mutableStateOf<List<WorkspaceNode>>(emptyList()) }
  var selectedFile by remember { mutableStateOf<String?>(null) }
  var filePreview by remember { mutableStateOf<WorkspaceFilePreview?>(null) }
  var loading by remember { mutableStateOf(true) }
  var error by remember { mutableStateOf<String?>(null) }
  val scope = rememberCoroutineScope()

  fun loadDir(path: String) {
    val normalizedPath = normalizeWorkspacePath(path)
    selectedFile = null
    filePreview = null
    loading = true
    error = null
    scope.launch {
      repository.fetchWorkspaceTree(normalizedPath, depth = 1)
        .onSuccess {
          currentPath = normalizedPath
          nodes = it
        }
        .onFailure { error = it.message ?: "Failed to load workspace" }
      loading = false
    }
  }

  fun loadFile(path: String) {
    selectedFile = path
    loading = true
    error = null
    scope.launch {
      repository.fetchWorkspaceFilePreview(path)
        .onSuccess { filePreview = it }
        .onFailure { error = it.message ?: "Failed to read file" }
      loading = false
    }
  }

  LaunchedEffect(Unit) { loadDir("") }

  WorkspaceScreenContent(
    currentPath = currentPath,
    nodes = nodes,
    selectedFile = selectedFile,
    fileContent = filePreview?.content,
    fileSizeBytes = filePreview?.size,
    fileTruncated = filePreview?.truncated == true,
    loading = loading,
    error = error,
    onOpenDrawer = onOpenDrawer,
    onRefresh = {
      val file = selectedFile
      if (file != null) loadFile(file) else loadDir(currentPath)
    },
    onNavigateUp = {
      if (selectedFile != null) {
        selectedFile = null
        filePreview = null
      } else {
        loadDir(parentWorkspacePath(currentPath))
      }
    },
    onSelectNode = { node ->
      if (node.isDirectory) {
        loadDir(node.path)
      } else {
        loadFile(node.path)
      }
    },
    contentPadding = contentPadding
  )
}

/** OLED #111111 settings section card with hairline border. */
@Composable
private fun SettingsCard(
  modifier: Modifier = Modifier,
  content: @Composable () -> Unit
) {
  Surface(
    shape = RoundedCornerShape(16.dp),
    color = OperatorPalette.Surface,
    border = BorderStroke(1.dp, OperatorPalette.Hairline),
    modifier = modifier.fillMaxWidth()
  ) {
    Column(
      modifier = Modifier.padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
      content()
    }
  }
}

/** Stateless Settings UI grouped into OLED #111111 cards: Connection, Model & Voice, App Updates. */
@Composable
fun SettingsScreenContent(
  baseUrl: String,
  onBaseUrlChange: (String) -> Unit,
  apiToken: String = "",
  onApiTokenChange: (String) -> Unit = {},
  probeStatus: String?,
  hostSettings: HostSettingsSummary?,
  error: String?,
  onOpenDrawer: () -> Unit,
  onRefresh: () -> Unit,
  onSaveUrl: () -> Unit,
  onTestConnection: () -> Unit,
  onToggleHostAccess: (Boolean) -> Unit,
  onToggleBrowserLane: (Boolean) -> Unit,
  contentPadding: PaddingValues = PaddingValues(0.dp),
  onResetUrl: () -> Unit = {},
  activeModel: String = "",
  voiceDraftEnabled: Boolean = true,
  onToggleVoiceDraft: (Boolean) -> Unit = {},
  hapticsEnabled: Boolean = true,
  onToggleHaptics: (Boolean) -> Unit = {},
  installedVersionName: String = BuildConfig.VERSION_NAME,
  installedVersionCode: Int = BuildConfig.VERSION_CODE,
  updateStatusText: String = "Up to date",
  onCheckForUpdates: () -> Unit = {},
  pushEnabled: Boolean = true,
  pushStatusLabel: String = "No distributor installed (install ntfy)",
  pushConnected: Boolean = false,
  pushEndpointPreview: String = "",
  pushActionFeedback: String? = null,
  onTogglePushEnabled: (Boolean) -> Unit = {},
  onRegisterPush: () -> Unit = {},
  onSendTestPush: () -> Unit = {},
  hostRunnerStatus: HostRunnerStatus? = null,
  hostRunnerError: String? = null,
  outboundNotifications: NotificationSettingsSummary? = null,
  outboundError: String? = null,
  outboundFeedback: String? = null,
  onToggleOutboundNotifications: (Boolean) -> Unit = {},
  onSendTestOutbound: () -> Unit = {},
  showLocationCard: Boolean = false,
  locationEnabled: Boolean = false,
  locationLabel: String = "",
  locationStatusText: String? = null,
  onToggleLocationEnabled: (Boolean) -> Unit = {},
  onLocationLabelChange: (String) -> Unit = {},
  onSaveLocationLabel: () -> Unit = {},
  onDetectLocation: () -> Unit = {},
  showDiagnosticsCard: Boolean = false,
  diagnosticsEventCount: Int = 0,
  diagnosticsFeedback: String? = null,
  onCopyDiagnostics: () -> Unit = {},
  onShareDiagnostics: () -> Unit = {},
  onClearDiagnostics: () -> Unit = {}
) {
  val haptics = rememberOperatorHaptics()
  val isConnected = isSettingsConnected(probeStatus, hostSettings, hostRunnerStatus)
  var showApiToken by remember { mutableStateOf(false) }
  val connectionBadgeLabel = when {
    isConnected -> "Connected"
    probeStatus.equals("Unreachable", ignoreCase = true) -> "Offline"
    else -> "Standby"
  }
  val connectionDotColor = when {
    isConnected -> OperatorPalette.Accent
    probeStatus.equals("Unreachable", ignoreCase = true) -> MaterialTheme.colorScheme.error
    else -> OperatorPalette.Warn
  }

  Column(
    Modifier
      .fillMaxSize()
      .background(OperatorPalette.Background)
      .padding(contentPadding)
  ) {
    ScreenHeader("Settings", onOpenDrawer = onOpenDrawer, onRefresh = onRefresh)
    Column(
      Modifier
        .weight(1f)
        .verticalScroll(rememberScrollState())
        .padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
      // Card 1: Connection (with Reset + Connected dot + Host Runner toggles)
      SettingsCard {
        Row(
          Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            "Connection",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.TextPrimary,
            modifier = Modifier.weight(1f)
          )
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
                  .background(connectionDotColor)
              )
              Spacer(Modifier.width(6.dp))
              Text(
                connectionBadgeLabel,
                style = MaterialTheme.typography.labelSmall,
                color = if (isConnected) OperatorPalette.Accent else OperatorPalette.TextSecondary
              )
            }
          }
        }
        Text(
          "Sandbox Server URL",
          style = MaterialTheme.typography.labelMedium,
          color = OperatorPalette.TextSecondary
        )
        Surface(
          shape = RoundedCornerShape(12.dp),
          color = OperatorPalette.SurfaceHigh,
          border = BorderStroke(1.dp, OperatorPalette.Hairline),
          modifier = Modifier.fillMaxWidth()
        ) {
          SearchField(
            value = baseUrl,
            onValueChange = onBaseUrlChange,
            placeholder = OperatorSettings.DEFAULT_BASE_URL
          )
        }
        Text(
          "Operator API Token (optional)",
          style = MaterialTheme.typography.labelMedium,
          color = OperatorPalette.TextSecondary
        )
        Surface(
          shape = RoundedCornerShape(12.dp),
          color = OperatorPalette.SurfaceHigh,
          border = BorderStroke(1.dp, OperatorPalette.Hairline),
          modifier = Modifier.fillMaxWidth()
        ) {
          Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically
          ) {
            SearchField(
              value = apiToken,
              onValueChange = onApiTokenChange,
              placeholder = "Optional X-Operator-Token",
              visualTransformation = if (showApiToken) VisualTransformation.None else PasswordVisualTransformation(),
              modifier = Modifier.weight(1f)
            )
            if (apiToken.isNotEmpty()) {
              TextButton(onClick = { showApiToken = !showApiToken }) {
                Text(if (showApiToken) "Hide" else "Show", color = OperatorPalette.TextSecondary)
              }
            }
          }
        }
        Row(
          Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Button(onClick = onSaveUrl) {
            Text("Save")
          }
          OutlinedButton(onClick = onTestConnection) {
            Text("Test")
          }
          Spacer(Modifier.weight(1f))
          TextButton(onClick = onResetUrl) {
            Text("Reset", color = OperatorPalette.TextSecondary)
          }
        }
        probeStatus?.let {
          Text(it, style = MaterialTheme.typography.bodySmall, color = OperatorPalette.Accent)
        }
        error?.let {
          Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
        }
        hostSettings?.let { hs ->
          HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
          Text(
            "Host Runner (${hs.runnerState})",
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.Medium,
            color = OperatorPalette.TextPrimary
          )
          Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
              "Host access enabled",
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.TextPrimary,
              modifier = Modifier.weight(1f)
            )
            Switch(checked = hs.hostAccessEnabled, onCheckedChange = onToggleHostAccess)
          }
          Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
              "Browser lane enabled",
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.TextPrimary,
              modifier = Modifier.weight(1f)
            )
            Switch(checked = hs.browserEnabled, onCheckedChange = onToggleBrowserLane)
          }
        }
        if (hostRunnerStatus != null || !hostRunnerError.isNullOrBlank()) {
          HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
          hostRunnerStatus?.let { status ->
            val hasDrift = status.hasContractDrift || status.hasShaDrift
            val driftLabel = when {
              status.hasContractDrift -> "Contract SHA drift"
              status.hasShaDrift -> "Runner SHA drift"
              status.runnerAvailable -> "Healthy · SHA matched"
              else -> status.reason ?: status.runnerState
            }
            Text(
              "Runner status: ${status.runnerState} · $driftLabel",
              style = MaterialTheme.typography.bodySmall,
              fontWeight = if (hasDrift) FontWeight.SemiBold else FontWeight.Normal,
              color = if (hasDrift || !status.runnerAvailable) {
                OperatorPalette.Warn
              } else {
                OperatorPalette.TextSecondary
              }
            )
            if (!status.expectedSha.isNullOrBlank() || !status.actualSha.isNullOrBlank()) {
              Text(
                "Runner SHA: ${status.actualSha?.take(8) ?: "—"} / expected ${status.expectedSha?.take(8) ?: "—"}",
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = if (status.hasShaDrift) OperatorPalette.Warn else OperatorPalette.TextSecondary
              )
            }
            if (!status.expectedContractSha.isNullOrBlank() || !status.actualContractSha.isNullOrBlank()) {
              Text(
                "Contract SHA: ${status.actualContractSha?.take(8) ?: "—"} / expected ${status.expectedContractSha?.take(8) ?: "—"}",
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = if (status.hasContractDrift) OperatorPalette.Warn else OperatorPalette.TextSecondary
              )
            }
          }
          hostRunnerError?.let { msg ->
            Text(
              "Host status check failed: $msg",
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.error
            )
          }
        }
      }

      // Card 2: Model & Voice (active formatted model + voice-draft toggle)
      SettingsCard {
        Row(
          Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            "Model & Voice",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.TextPrimary,
            modifier = Modifier.weight(1f)
          )
          if (activeModel.isNotBlank()) {
            Surface(
              shape = RoundedCornerShape(percent = 50),
              color = OperatorPalette.AccentSoft,
              border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
            ) {
              Text(
                compactModelLabel(activeModel),
                style = MaterialTheme.typography.labelSmall,
                color = OperatorPalette.Accent,
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
              )
            }
          }
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
          Column(Modifier.weight(1f)) {
            Text(
              "Voice-to-draft dictation",
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.TextPrimary
            )
            Text(
              "Insert mic transcripts into the composer before sending",
              style = MaterialTheme.typography.bodySmall,
              color = OperatorPalette.TextSecondary
            )
          }
          Spacer(Modifier.width(12.dp))
          Switch(
            checked = voiceDraftEnabled,
            onCheckedChange = {
              haptics.tap()
              onToggleVoiceDraft(it)
            }
          )
        }
        HorizontalDivider(thickness = 0.5.dp, color = OperatorPalette.Hairline)
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
          Column(Modifier.weight(1f)) {
            Text(
              "Haptic feedback",
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.TextPrimary
            )
            Text(
              "Subtle tactile pulses on sends, approvals, and toggles",
              style = MaterialTheme.typography.bodySmall,
              color = OperatorPalette.TextSecondary
            )
          }
          Spacer(Modifier.width(12.dp))
          Switch(
            checked = hapticsEnabled,
            onCheckedChange = {
              haptics.tap()
              onToggleHaptics(it)
            }
          )
        }
      }

      // Card 3: App Updates (version + SHA-256 verified badge + Check for Updates)
      SettingsCard {
        Row(
          Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            "App Updates",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.TextPrimary,
            modifier = Modifier.weight(1f)
          )
          Surface(
            shape = RoundedCornerShape(percent = 50),
            color = OperatorPalette.AccentSoft,
            border = BorderStroke(1.dp, OperatorPalette.AccentBorder)
          ) {
            Text(
              "SHA-256 verified",
              style = MaterialTheme.typography.labelSmall,
              color = OperatorPalette.Accent,
              modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
            )
          }
        }
        Text(
          "Version $installedVersionName (build $installedVersionCode)",
          style = MaterialTheme.typography.bodyMedium,
          color = OperatorPalette.TextPrimary
        )
        Text(
          updateStatusText,
          style = MaterialTheme.typography.bodySmall,
          color = OperatorPalette.TextSecondary
        )
        OutlinedButton(onClick = onCheckForUpdates) {
          Text("Check for Updates")
        }
      }

      // Card 4: Push Notifications (UnifiedPush / ntfy)
      SettingsCard {
        Row(
          Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Text(
            "Push Notifications",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.TextPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
          )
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
                  .background(
                    when {
                      pushConnected -> OperatorPalette.Accent
                      !pushEnabled -> OperatorPalette.TextSecondary
                      else -> OperatorPalette.Warn
                    }
                  )
              )
              Spacer(Modifier.width(6.dp))
              Text(
                when {
                  pushConnected -> "Connected"
                  !pushEnabled -> "Disabled"
                  else -> "Setup"
                },
                style = MaterialTheme.typography.labelSmall,
                color = if (pushConnected) OperatorPalette.Accent else OperatorPalette.TextSecondary
              )
            }
          }
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
          Column(Modifier.weight(1f)) {
            Text(
              "Local-first push alerts",
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.TextPrimary
            )
            Text(
              pushStatusLabel,
              style = MaterialTheme.typography.bodySmall,
              color = OperatorPalette.TextSecondary
            )
          }
          Spacer(Modifier.width(12.dp))
          Switch(checked = pushEnabled, onCheckedChange = onTogglePushEnabled)
        }
        if (pushEndpointPreview.isNotBlank()) {
          Text(
            pushEndpointPreview,
            style = MaterialTheme.typography.bodySmall,
            fontFamily = FontFamily.Monospace,
            color = OperatorPalette.TextSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
          )
        }
        Row(
          Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
          verticalAlignment = Alignment.CenterVertically
        ) {
          Button(onClick = onRegisterPush, enabled = pushEnabled) {
            Text("Register Push")
          }
          OutlinedButton(onClick = onSendTestPush, enabled = pushEnabled) {
            Text("Send Test")
          }
        }
        pushActionFeedback?.let { feedback ->
          Text(
            feedback,
            style = MaterialTheme.typography.bodySmall,
            color = OperatorPalette.Accent
          )
        }
      }

      // Card 5: Server Outbound Alerts (shows live status, lastResult errors, or fetch failure)
      if (outboundNotifications != null || !outboundError.isNullOrBlank()) {
        SettingsCard {
          val channelTitle = outboundNotifications?.channel?.replaceFirstChar { it.uppercase() } ?: "Telegram"
          Text(
            "Server Alerts ($channelTitle)",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.TextPrimary
          )
          outboundNotifications?.let { outbound ->
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
              Column(Modifier.weight(1f)) {
                Text(
                  "Outbound notifications",
                  style = MaterialTheme.typography.bodyMedium,
                  color = OperatorPalette.TextPrimary
                )
                Text(
                  outbound.statusText,
                  style = MaterialTheme.typography.bodySmall,
                  color = OperatorPalette.TextSecondary
                )
              }
              Spacer(Modifier.width(12.dp))
              Switch(
                checked = outbound.enabled,
                onCheckedChange = onToggleOutboundNotifications,
                enabled = outbound.configured
              )
            }
            if (outbound.lastResultOk != null) {
              val outcome = if (outbound.lastResultOk) "delivered" else "failed"
              val detail = listOfNotNull(
                outbound.lastResultEvent?.let { "$it $outcome" } ?: "Last alert $outcome",
                outbound.lastResultError?.takeIf { !outbound.lastResultOk }
              ).joinToString(" · ")
              Text(
                detail,
                style = MaterialTheme.typography.bodySmall,
                color = if (outbound.lastResultOk) OperatorPalette.Accent else OperatorPalette.Warn
              )
            }
            OutlinedButton(
              onClick = onSendTestOutbound,
              enabled = outbound.configured && outbound.enabled
            ) {
              Text("Send Server Test")
            }
          }
          outboundError?.let { err ->
            Text(
              "Unable to load server alerts: $err",
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.error
            )
          }
          outboundFeedback?.let { msg ->
            Text(
              msg,
              style = MaterialTheme.typography.bodySmall,
              color = OperatorPalette.Accent
            )
          }
        }
      }

      // Card 6: Location (opt-in coarse location for weather / local time)
      if (showLocationCard) {
        SettingsCard {
          Text(
            "Location (Weather)",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = OperatorPalette.TextPrimary
          )
          Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
              Text(
                "Share coarse location",
                style = MaterialTheme.typography.bodyMedium,
                color = OperatorPalette.TextPrimary
              )
              Text(
                "Rounded (~1 km) city/coords attached only to chat turns for local weather",
                style = MaterialTheme.typography.bodySmall,
                color = OperatorPalette.TextSecondary
              )
            }
            Spacer(Modifier.width(12.dp))
            Switch(checked = locationEnabled, onCheckedChange = onToggleLocationEnabled)
          }
          if (locationEnabled) {
            Surface(
              shape = RoundedCornerShape(12.dp),
              color = OperatorPalette.SurfaceHigh,
              border = BorderStroke(1.dp, OperatorPalette.Hairline),
              modifier = Modifier.fillMaxWidth()
            ) {
              SearchField(
                value = locationLabel,
                onValueChange = onLocationLabelChange,
                placeholder = "City, State (optional override)"
              )
            }
            Row(
              Modifier.fillMaxWidth(),
              horizontalArrangement = Arrangement.spacedBy(8.dp),
              verticalAlignment = Alignment.CenterVertically
            ) {
              Button(onClick = onSaveLocationLabel) {
                Text("Save")
              }
              OutlinedButton(onClick = onDetectLocation) {
                Text("Use Device")
              }
            }
            locationStatusText?.let { status ->
              Text(
                status,
                style = MaterialTheme.typography.bodySmall,
                color = OperatorPalette.Accent
              )
            }
          }
        }
      }

      // Card 7: Diagnostics export (privacy-safe, redacted tokens/endpoints/messages)
      if (showDiagnosticsCard) {
        SettingsCard {
          Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically
          ) {
            Text(
              "Diagnostics",
              style = MaterialTheme.typography.titleMedium,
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
                "$diagnosticsEventCount ${if (diagnosticsEventCount == 1) "event" else "events"}",
                style = MaterialTheme.typography.labelSmall,
                color = OperatorPalette.TextSecondary,
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
              )
            }
          }
          Text(
            "Export app version, device info, connection health, and recent breadcrumbs. Tokens, message contents, and URL paths are redacted.",
            style = MaterialTheme.typography.bodySmall,
            color = OperatorPalette.TextSecondary
          )
          Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
          ) {
            Button(
              onClick = {
                haptics.confirm()
                onCopyDiagnostics()
              }
            ) {
              Text("Copy")
            }
            OutlinedButton(
              onClick = {
                haptics.tap()
                onShareDiagnostics()
              }
            ) {
              Text("Share")
            }
            Spacer(Modifier.weight(1f))
            if (diagnosticsEventCount > 0) {
              TextButton(
                onClick = {
                  haptics.tap()
                  onClearDiagnostics()
                }
              ) {
                Text("Clear", color = OperatorPalette.TextSecondary)
              }
            }
          }
          diagnosticsFeedback?.let { feedback ->
            Text(
              feedback,
              style = MaterialTheme.typography.bodySmall,
              color = OperatorPalette.Accent
            )
          }
        }
      }
    }
  }
}

/** Settings screen wired to OperatorSettings + GET/POST /api/settings/host. */
@Composable
fun SettingsScreen(
  settings: OperatorSettings,
  repository: OperatorRepository,
  pushRegistrationManager: PushRegistrationManager? = null,
  onOpenDrawer: () -> Unit,
  contentPadding: PaddingValues,
  activeModel: String = "",
  updateState: UpdateState? = null,
  offlineQueueCount: Int = 0,
  onHapticsEnabledChange: (Boolean) -> Unit = {},
  onCheckForUpdates: () -> Unit = {}
) {
  var baseUrl by remember { mutableStateOf(settings.baseUrl) }
  var apiToken by remember { mutableStateOf(settings.apiToken) }
  var voiceDraftEnabled by remember { mutableStateOf(settings.voiceDraftEnabled) }
  var hapticsEnabled by remember { mutableStateOf(settings.hapticsEnabled) }
  var probeStatus by remember { mutableStateOf<String?>(null) }
  var hostSettings by remember { mutableStateOf<HostSettingsSummary?>(null) }
  var hostRunnerStatus by remember { mutableStateOf<HostRunnerStatus?>(null) }
  var hostRunnerError by remember { mutableStateOf<String?>(null) }
  var outboundNotifications by remember { mutableStateOf<NotificationSettingsSummary?>(null) }
  var outboundError by remember { mutableStateOf<String?>(null) }
  var outboundFeedback by remember { mutableStateOf<String?>(null) }
  var locationEnabled by remember { mutableStateOf(settings.locationEnabled) }
  var locationLabel by remember { mutableStateOf(settings.locationLabel) }
  var locationStatusText by remember { mutableStateOf<String?>(null) }
  var diagnosticsFeedback by remember { mutableStateOf<String?>(null) }
  var diagnosticsCount by remember { mutableIntStateOf(AppDiagnostics.logBuffer.size()) }
  var error by remember { mutableStateOf<String?>(null) }
  var checkTriggered by remember { mutableStateOf(false) }
  var pushActionFeedback by remember { mutableStateOf<String?>(null) }
  val pushState = pushRegistrationManager?.state?.collectAsState()?.value
  val scope = rememberCoroutineScope()
  val context = LocalContext.current
  val clipboard = LocalClipboardManager.current
  val locationProvider = remember(context, settings) { AndroidCoarseLocationProvider(context.applicationContext, settings) }

  fun buildDiagnosticsText(): String {
    val cfg = context.resources.configuration
    return buildDiagnosticsReport(
      DiagnosticsSnapshot(
        versionName = BuildConfig.VERSION_NAME,
        versionCode = BuildConfig.VERSION_CODE,
        buildType = BuildConfig.BUILD_TYPE,
        device = DiagnosticDeviceInfo.current(fontScale = cfg.fontScale, densityDpi = cfg.densityDpi),
        baseUrl = settings.baseUrl,
        hasApiToken = settings.apiToken.isNotBlank(),
        probeStatus = probeStatus,
        runnerState = hostRunnerStatus?.runnerState ?: hostSettings?.runnerState,
        runnerAvailable = hostRunnerStatus?.runnerAvailable,
        runnerShaDrift = hostRunnerStatus?.hasShaDrift,
        contractShaDrift = hostRunnerStatus?.hasContractDrift,
        activeModel = activeModel,
        voiceDraftEnabled = voiceDraftEnabled,
        hapticsEnabled = hapticsEnabled,
        pushEnabled = pushState?.enabled ?: settings.pushEnabled,
        pushConnected = pushState?.connected ?: (settings.pushEnabled && settings.pushEndpoint.isNotBlank()),
        pushDistributor = settings.pushDistributor,
        pushEndpoint = pushState?.endpoint ?: settings.pushEndpoint,
        locationEnabled = locationEnabled,
        offlineQueueCount = offlineQueueCount,
        entries = AppDiagnostics.logBuffer.snapshot()
      )
    )
  }
  val coarseLocationPermission = rememberLauncherForActivityResult(
    ActivityResultContracts.RequestPermission()
  ) { granted ->
    if (granted) {
      locationStatusText = "Detecting city…"
      scope.launch {
        val detected = locationProvider.refreshLocationLabel()
        locationLabel = settings.locationLabel
        locationStatusText = if (!detected.isNullOrBlank()) "Using $detected" else "Using coarse coordinates"
      }
    } else {
      locationStatusText = "Permission denied — you can enter a city manually"
    }
  }

  fun loadServerSettings() {
    error = null
    hostRunnerError = null
    outboundError = null
    scope.launch {
      repository.fetchHostSettings()
        .onSuccess { hostSettings = it }
        .onFailure { error = it.message }
      repository.fetchHostStatus()
        .onSuccess { hostRunnerStatus = it }
        .onFailure { hostRunnerError = it.message }
      repository.fetchNotificationSettings()
        .onSuccess { outboundNotifications = it }
        .onFailure { outboundError = it.message }
    }
  }

  LaunchedEffect(Unit) { loadServerSettings() }

  val updateStatusText = when (updateState) {
    is UpdateState.Available -> "Update available: build ${updateState.versionCode}"
    is UpdateState.Downloading -> "Downloading verified APK…"
    is UpdateState.Downloaded -> "Ready to install: build ${updateState.versionCode}"
    is UpdateState.Failed -> updateState.message
    null -> if (checkTriggered) "Checked · up to date" else "Up to date"
  }

  SettingsScreenContent(
    baseUrl = baseUrl,
    onBaseUrlChange = { baseUrl = it },
    apiToken = apiToken,
    onApiTokenChange = { apiToken = it },
    probeStatus = probeStatus,
    hostSettings = hostSettings,
    error = error,
    onOpenDrawer = onOpenDrawer,
    onRefresh = ::loadServerSettings,
    onSaveUrl = {
      settings.baseUrl = baseUrl
      settings.apiToken = apiToken
      probeStatus = "Saved endpoint"
      loadServerSettings()
    },
    onTestConnection = {
      scope.launch {
        val ok = withContext(Dispatchers.IO) { probeHost(baseUrl) }
        probeStatus = if (ok) "Reachable" else "Unreachable"
      }
    },
    onResetUrl = {
      settings.resetBaseUrl()
      baseUrl = settings.baseUrl
      probeStatus = "Reset to default"
      loadServerSettings()
    },
    onToggleHostAccess = { checked ->
      scope.launch {
        repository.updateHostSettings(hostAccessEnabled = checked)
          .onSuccess { hostSettings = it }
          .onFailure { error = it.message }
      }
    },
    onToggleBrowserLane = { checked ->
      scope.launch {
        repository.updateHostSettings(browserEnabled = checked)
          .onSuccess { hostSettings = it }
          .onFailure { error = it.message }
      }
    },
    activeModel = activeModel,
    voiceDraftEnabled = voiceDraftEnabled,
    onToggleVoiceDraft = { enabled ->
      voiceDraftEnabled = enabled
      settings.voiceDraftEnabled = enabled
    },
    hapticsEnabled = hapticsEnabled,
    onToggleHaptics = { enabled ->
      hapticsEnabled = enabled
      settings.hapticsEnabled = enabled
      onHapticsEnabledChange(enabled)
    },
    updateStatusText = updateStatusText,
    onCheckForUpdates = {
      checkTriggered = true
      onCheckForUpdates()
    },
    pushEnabled = pushState?.enabled ?: settings.pushEnabled,
    pushStatusLabel = pushState?.statusLabel ?: if (settings.pushEnabled) {
      if (settings.pushEndpoint.isNotBlank()) "Connected via UnifiedPush" else "No distributor installed (install ntfy)"
    } else {
      "Disabled"
    },
    pushConnected = pushState?.connected ?: (settings.pushEnabled && settings.pushEndpoint.isNotBlank()),
    pushEndpointPreview = (pushState?.endpoint ?: settings.pushEndpoint).let { ep ->
      if (ep.length <= 42) ep else "${ep.take(30)}…${ep.takeLast(8)}"
    },
    pushActionFeedback = pushActionFeedback,
    onTogglePushEnabled = { enabled ->
      pushActionFeedback = null
      pushRegistrationManager?.setPushEnabled(enabled) ?: run {
        settings.pushEnabled = enabled
      }
    },
    onRegisterPush = {
      val started = pushRegistrationManager?.register() ?: false
      pushActionFeedback = if (started) {
        "Registration request sent to UnifiedPush distributor"
      } else {
        "No UnifiedPush distributor installed (install ntfy)"
      }
    },
    onSendTestPush = {
      pushActionFeedback = "Sending test push…"
      scope.launch {
        repository.sendTestPush()
          .onSuccess { delivered ->
            pushActionFeedback = if (delivered > 0) {
              "Test push delivered ($delivered endpoint${if (delivered == 1) "" else "s"})"
            } else {
              "No registered endpoints on server yet"
            }
          }
          .onFailure { err ->
            pushActionFeedback = "Test push failed: ${err.message}"
          }
      }
    },
    hostRunnerStatus = hostRunnerStatus,
    hostRunnerError = hostRunnerError,
    outboundNotifications = outboundNotifications,
    outboundError = outboundError,
    outboundFeedback = outboundFeedback,
    onToggleOutboundNotifications = { enabled ->
      outboundFeedback = null
      scope.launch {
        repository.setNotificationsEnabled(enabled)
          .onSuccess { outboundNotifications = it }
          .onFailure { err -> outboundFeedback = "Failed: ${err.message}" }
      }
    },
    onSendTestOutbound = {
      outboundFeedback = "Sending test alert…"
      scope.launch {
        repository.sendTestOutboundNotification()
          .onSuccess { ok ->
            outboundFeedback = if (ok) "Test alert sent" else "Server returned not delivered"
          }
          .onFailure { err -> outboundFeedback = "Test failed: ${err.message}" }
      }
    },
    showLocationCard = true,
    locationEnabled = locationEnabled,
    locationLabel = locationLabel,
    locationStatusText = locationStatusText,
    onToggleLocationEnabled = { enabled ->
      locationEnabled = enabled
      settings.locationEnabled = enabled
      locationStatusText = if (enabled) {
        if (locationProvider.hasCoarsePermission()) "Location enabled" else "Tap 'Use Device' or enter a city"
      } else {
        null
      }
    },
    onLocationLabelChange = { locationLabel = it },
    onSaveLocationLabel = {
      settings.locationLabel = locationLabel
      locationStatusText = if (locationLabel.isNotBlank()) "Saved: ${settings.locationLabel}" else "Cleared manual city"
    },
    onDetectLocation = {
      if (locationProvider.hasCoarsePermission()) {
        locationStatusText = "Detecting city…"
        scope.launch {
          val detected = locationProvider.refreshLocationLabel()
          locationLabel = settings.locationLabel
          locationStatusText = if (!detected.isNullOrBlank()) "Using $detected" else "Using coarse coordinates"
        }
      } else {
        coarseLocationPermission.launch(Manifest.permission.ACCESS_COARSE_LOCATION)
      }
    },
    showDiagnosticsCard = true,
    diagnosticsEventCount = diagnosticsCount,
    diagnosticsFeedback = diagnosticsFeedback,
    onCopyDiagnostics = {
      val report = buildDiagnosticsText()
      clipboard.setText(AnnotatedString(report))
      diagnosticsFeedback = "Diagnostics copied (${report.lines().size} lines)"
    },
    onShareDiagnostics = {
      val report = buildDiagnosticsText()
      val launched = sharePlainText(context, report, chooserTitle = "Share diagnostics")
      diagnosticsFeedback = if (launched) "Opened share sheet" else "Diagnostics ready (share unavailable)"
    },
    onClearDiagnostics = {
      AppDiagnostics.logBuffer.clear()
      diagnosticsCount = 0
      diagnosticsFeedback = "Log buffer cleared"
    },
    contentPadding = contentPadding
  )
}
