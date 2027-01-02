package com.operator.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.ui.unit.Dp
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.ScaffoldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.operator.android.data.AppDiagnostics
import com.operator.android.data.AndroidCoarseLocationProvider
import com.operator.android.data.AppUpdateController
import com.operator.android.data.MAX_SHARED_FILE_BYTES
import com.operator.android.data.OfflineOutboxStore
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import com.operator.android.data.Session
import com.operator.android.data.SharedPrefsOfflineOutboxStore
import com.operator.android.data.VoiceSteer
import com.operator.android.data.parseIncomingShareIntent
import com.operator.android.data.sanitizeShareFilename
import com.operator.android.ui.ApprovalUi
import com.operator.android.ui.BoardScreen
import com.operator.android.ui.ChatScreen
import com.operator.android.ui.ChatViewModel
import com.operator.android.ui.LocalHapticsEnabled
import com.operator.android.ui.MemoryScreen
import com.operator.android.ui.MorningScreen
import com.operator.android.ui.OperatorDestination
import com.operator.android.ui.OperatorDrawer
import com.operator.android.ui.OperatorPalette
import com.operator.android.ui.OperatorTheme
import com.operator.android.ui.PhasedChatContent
import com.operator.android.ui.PhasedUiState
import com.operator.android.ui.ProjectsScreen
import com.operator.android.ui.SchedulesScreen
import com.operator.android.ui.SettingsScreen
import com.operator.android.ui.SkillsScreen
import com.operator.android.ui.TasksScreen
import com.operator.android.ui.TracesScreen
import com.operator.android.ui.WorkspaceScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream

class MainActivity : ComponentActivity() {
  private val settings: OperatorSettings by lazy { OperatorSettings(applicationContext) }
  private val repository: OperatorRepository by lazy { OperatorRepository(settings) }
  private val openChatSignal = MutableStateFlow(0)
  private var networkCallbackRegistered: Boolean = false
  private val networkCallback = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) {
      runOnUiThread { chatViewModel.flushOfflineQueue() }
    }
  }
  private val chatViewModel: ChatViewModel by viewModels {
    val app = application as OperatorApplication
    val voiceSteer = VoiceSteer(applicationContext)
    val updateController = AppUpdateController(repository, applicationContext)
    val locationProvider = AndroidCoarseLocationProvider(applicationContext, settings)
    val outboxStore = SharedPrefsOfflineOutboxStore(applicationContext)
    ChatViewModelFactory(repository, voiceSteer, updateController, app.notifications, settings, locationProvider, outboxStore)
  }

  private fun handleDeepLink(targetIntent: Intent) {
    validatedThreadId(targetIntent.getStringExtra(EXTRA_THREAD_ID))?.let { threadId ->
      AppDiagnostics.logBuffer.info("nav", "deep-link opened thread")
      chatViewModel.openSession(threadId)
      chatViewModel.loadHistory()
      openChatSignal.value += 1
    }
  }

  private fun handleIncomingShare(targetIntent: Intent) {
    val payload = parseIncomingShareIntent(targetIntent) ?: return
    // Clear action so configuration changes do not re-process the same share intent.
    targetIntent.action = Intent.ACTION_MAIN
    openChatSignal.value += 1
    payload.text?.let { shared ->
      val currentDraft = chatViewModel.state.value.draft
      val nextDraft = if (currentDraft.isBlank()) shared else "$currentDraft\n\n$shared"
      chatViewModel.updateDraft(nextDraft)
    }
    if (payload.streamUris.isNotEmpty()) {
      lifecycleScope.launch {
        payload.streamUris.forEach { uri ->
          readSharedUri(uri, payload.mimeType)?.let { (name, mime, bytes) ->
            chatViewModel.uploadAttachment(name, mime, bytes)
          }
        }
      }
    }
  }

  private suspend fun readSharedUri(uri: Uri, fallbackMime: String): Triple<String, String, ByteArray>? =
    withContext(Dispatchers.IO) {
      val resolver = contentResolver
      val mimeType = resolver.getType(uri)?.takeIf { it.isNotBlank() } ?: fallbackMime
      var displayName = uri.lastPathSegment ?: "shared-file"
      runCatching {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
          if (cursor.moveToFirst()) {
            val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (idx >= 0) cursor.getString(idx)?.let { displayName = it }
          }
        }
      }
      val safeName = sanitizeShareFilename(displayName)
      val bytes = runCatching {
        resolver.openInputStream(uri)?.use { input ->
          val out = ByteArrayOutputStream()
          val buf = ByteArray(8192)
          var total = 0L
          while (true) {
            val read = input.read(buf)
            if (read <= 0) break
            total += read
            if (total > MAX_SHARED_FILE_BYTES) return@use null
            out.write(buf, 0, read)
          }
          out.toByteArray()
        }
      }.getOrNull() ?: return@withContext null
      Triple(safeName, mimeType, bytes)
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    enableEdgeToEdge()

    // Slice 4: POST_NOTIFICATIONS is requested at launch (Android 13+); without it the
    // notification callbacks silently no-op and everything stays in-app.
    val notificationPermission =
      registerForActivityResult(ActivityResultContracts.RequestPermission()) { _ -> }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
      PackageManager.PERMISSION_GRANTED
    ) {
      notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    // Deep link from a notification or incoming Android share sheet intent.
    handleDeepLink(intent)
    handleIncomingShare(intent)

    // Wire UnifiedPush connection state + incoming push events so persistent
    // foreground polling is replaced by event-driven push refreshes whenever connected.
    val app = application as OperatorApplication
    lifecycleScope.launch {
      repeatOnLifecycle(Lifecycle.State.STARTED) {
        launch {
          app.pushRegistrationManager.state.collect { pushState ->
            app.liveSyncManager.setPushConnected(pushState.connected)
            chatViewModel.setPushConnected(pushState.connected)
            if (pushState.connected) {
              app.liveSyncManager.stopPolling()
              chatViewModel.stopLiveThreadSync()
            } else {
              app.liveSyncManager.startForegroundSync(LiveSyncManager.FOREGROUND_POLL_MS)
              chatViewModel.startLiveThreadSync()
            }
          }
        }
        launch {
          app.pushRegistrationManager.incomingEvents.collect { payload ->
            app.liveSyncManager.onPushEvent()
            chatViewModel.onPushEvent(payload)
          }
        }
      }
    }

    setContent {
      val openChatCount by openChatSignal.collectAsState()
      var hapticsEnabled by remember { mutableStateOf(settings.hapticsEnabled) }
      OperatorTheme {
        CompositionLocalProvider(LocalHapticsEnabled provides hapticsEnabled) {
          OperatorShell(
            chatViewModel = chatViewModel,
            settings = settings,
            repository = repository,
            pushRegistrationManager = app.pushRegistrationManager,
            openChatSignal = openChatCount,
            onHapticsEnabledChange = { hapticsEnabled = it }
          )
        }
      }
    }
  }

  override fun onStart() {
    super.onStart()
    val app = application as OperatorApplication
    val pushConnected = app.pushRegistrationManager.registerIfEnabled()
      .let { app.pushRegistrationManager.isPushConnected() }
    app.liveSyncManager.setPushConnected(pushConnected)
    chatViewModel.setPushConnected(pushConnected)
    app.liveSyncManager.startForegroundSync(LiveSyncManager.FOREGROUND_POLL_MS)
    chatViewModel.startLiveThreadSync()
    chatViewModel.syncNow()
    if (!networkCallbackRegistered) {
      val cm = getSystemService(ConnectivityManager::class.java)
      if (cm != null && runCatching { cm.registerDefaultNetworkCallback(networkCallback) }.isSuccess) {
        networkCallbackRegistered = true
      }
    }
  }

  override fun onStop() {
    super.onStop()
    chatViewModel.stopLiveThreadSync()
    if (networkCallbackRegistered) {
      runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(networkCallback) }
      networkCallbackRegistered = false
    }
    val app = application as OperatorApplication
    if (!isChangingConfigurations) {
      app.liveSyncManager.stopPolling()
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    // FLAG_ACTIVITY_SINGLE_TOP taps arrive here instead of onCreate: route the
    // notification's thread through the single activity ViewModel instance.
    setIntent(intent)
    handleDeepLink(intent)
    handleIncomingShare(intent)
  }

  companion object {
    const val EXTRA_THREAD_ID = "threadId"
    const val EXTRA_ACTION_ID = "actionId"

    private val THREAD_ID_PATTERN = Regex("^[A-Za-z0-9._-]{1,128}$")

    /** Validates deep-link thread ids to reject path traversal, whitespace, or control chars. */
    internal fun validatedThreadId(raw: String?): String? {
      val trimmed = raw?.trim() ?: return null
      if (trimmed.isEmpty() || trimmed.contains("..")) return null
      return if (THREAD_ID_PATTERN.matches(trimmed)) trimmed else null
    }
  }
}

private class ChatViewModelFactory(
  private val repository: OperatorRepository,
  private val voiceSteer: VoiceSteer,
  private val updateController: AppUpdateController,
  private val notifications: Notifications,
  private val settings: OperatorSettings,
  private val locationProvider: AndroidCoarseLocationProvider,
  private val outboxStore: OfflineOutboxStore
) : ViewModelProvider.Factory {
  @Suppress("UNCHECKED_CAST")
  override fun <T : ViewModel> create(modelClass: Class<T>): T =
    ChatViewModel(
      repository = repository,
      voiceSteer = voiceSteer,
      approvalNotifier = { approval -> notifications.approval(approval) },
      updateController = updateController,
      installedVersionCode = BuildConfig.VERSION_CODE,
      notifiers = notifications,
      threadPrefs = settings,
      locationProvider = locationProvider,
      outboxStore = outboxStore
    ) as T
}

/**
 * Live app shell frame: renders [content] inside a [ModalNavigationDrawer]
 * (340dp OLED black [ModalDrawerSheet] hosting [OperatorDrawer]) and a
 * [Scaffold] with [contentWindowInsets], passing both the scaffold
 * [androidx.compose.foundation.layout.PaddingValues] and a live [onOpenDrawer]
 * callback so the header hamburger button opens the drawer.
 */
@Composable
internal fun OperatorShellFrame(
  sessions: List<Session>,
  sessionsLoading: Boolean,
  error: String?,
  onRefreshSessions: () -> Unit,
  onOpenSession: (Session) -> Unit,
  onNewChat: () -> Unit,
  onTempChat: (() -> Unit)? = null,
  onPinSession: ((Session, Boolean) -> Unit)? = null,
  onRenameSession: ((Session, String) -> Unit)? = null,
  onDeleteSession: ((Session) -> Unit)? = null,
  selectedDestination: OperatorDestination = OperatorDestination.Chat,
  onSelectDestination: ((OperatorDestination) -> Unit)? = null,
  navActions: Map<String, () -> Unit> = emptyMap(),
  contentWindowInsets: WindowInsets = ScaffoldDefaults.contentWindowInsets,
  initialDrawerValue: DrawerValue = DrawerValue.Closed,
  content: @Composable (androidx.compose.foundation.layout.PaddingValues, onOpenDrawer: () -> Unit) -> Unit
) {
  val drawerState = rememberDrawerState(initialDrawerValue)
  val scope = rememberCoroutineScope()
  val resolvedNavActions = buildMap<String, () -> Unit> {
    put("Chat") { scope.launch { drawerState.close() } }
    navActions.forEach { (label, action) ->
      put(label) {
        action()
        scope.launch { drawerState.close() }
      }
    }
  }

  ModalNavigationDrawer(
    drawerState = drawerState,
    scrimColor = Color.Black.copy(alpha = 0.65f),
    drawerContent = {
      ModalDrawerSheet(
        modifier = Modifier.width(340.dp),
        drawerContainerColor = OperatorPalette.Background
      ) {
        OperatorDrawer(
          sessions = sessions,
          loading = sessionsLoading,
          error = error,
          onRefresh = onRefreshSessions,
          onOpen = { session ->
            onOpenSession(session)
            scope.launch { drawerState.close() }
          },
          onNewChat = {
            onNewChat()
            scope.launch { drawerState.close() }
          },
          onTempChat = onTempChat?.let { handler ->
            {
              handler()
              scope.launch { drawerState.close() }
            }
          },
          onPinSession = onPinSession,
          onRenameSession = onRenameSession,
          onDeleteSession = onDeleteSession,
          selectedDestination = selectedDestination,
          onSelectDestination = onSelectDestination?.let { handler ->
            { next ->
              handler(next)
              scope.launch { drawerState.close() }
            }
          },
          navActions = resolvedNavActions
        )
      }
    }
  ) {
    // No bottomBar: navigation lives in the modal drawer, so nothing reserves the
    // bottom of the scaffold and the chat surface takes the whole content area.
    Scaffold(contentWindowInsets = contentWindowInsets) { contentPadding ->
      content(contentPadding) { scope.launch { drawerState.open() } }
    }
  }
}

/**
 * Stateless entry point over the live [OperatorShellFrame] for Roborazzi
 * screenshot tests under simulated device insets (e.g. Samsung S24 status/nav
 * bars) with live [PhasedUiState] and the header hamburger wired to the drawer.
 */
@Composable
internal fun OperatorShellContent(
  chatState: PhasedUiState,
  sessions: List<Session>,
  sessionsLoading: Boolean,
  error: String?,
  onRefreshSessions: () -> Unit,
  onOpenSession: (Session) -> Unit,
  onNewChat: () -> Unit,
  onApprove: (ApprovalUi) -> Unit,
  onDeny: (ApprovalUi) -> Unit,
  onAttach: () -> Unit,
  onMic: () -> Unit,
  onSend: (String) -> Unit,
  onSteer: (String) -> Unit,
  onStop: () -> Unit,
  onLatest: () -> Unit,
  contentWindowInsets: WindowInsets = ScaffoldDefaults.contentWindowInsets,
  imeBottomInset: Dp = 0.dp,
  initialDrawerValue: DrawerValue = DrawerValue.Closed
) {
  OperatorShellFrame(
    sessions = sessions,
    sessionsLoading = sessionsLoading,
    error = error,
    onRefreshSessions = onRefreshSessions,
    onOpenSession = onOpenSession,
    onNewChat = onNewChat,
    contentWindowInsets = contentWindowInsets,
    initialDrawerValue = initialDrawerValue
  ) { contentPadding, onOpenDrawer ->
    androidx.compose.foundation.layout.Box(
      Modifier
        .fillMaxSize()
        .padding(contentPadding)
        .consumeWindowInsets(contentPadding)
        .imePadding()
        .padding(bottom = imeBottomInset)
    ) {
      PhasedChatContent(
        state = chatState,
        onApprove = onApprove,
        onDeny = onDeny,
        onAttach = onAttach,
        onMic = onMic,
        onSend = onSend,
        onSteer = onSteer,
        onStop = onStop,
        onLatest = onLatest,
        onOpenDrawer = onOpenDrawer
      )
    }
  }
}

@Composable
private fun OperatorShell(
  chatViewModel: ChatViewModel,
  settings: OperatorSettings,
  repository: OperatorRepository,
  pushRegistrationManager: PushRegistrationManager,
  openChatSignal: Int = 0,
  onHapticsEnabledChange: (Boolean) -> Unit = {}
) {
  val sessions by chatViewModel.sessions.collectAsState()
  val sessionsLoading by chatViewModel.sessionsLoading.collectAsState()
  val chatState by chatViewModel.state.collectAsState()
  var destination by remember { mutableStateOf(OperatorDestination.Chat) }

  LaunchedEffect(openChatSignal) {
    if (openChatSignal > 0) destination = OperatorDestination.Chat
  }

  LaunchedEffect(Unit) {
    chatViewModel.loadSessions(autoOpenLatest = true)
    chatViewModel.loadActiveModel()
    chatViewModel.loadAvailableModels()
    chatViewModel.refreshEngineStatus()
    chatViewModel.refreshUpdate()
  }

  OperatorShellFrame(
    sessions = sessions,
    sessionsLoading = sessionsLoading,
    error = chatState.error,
    onRefreshSessions = { chatViewModel.loadSessions() },
    onOpenSession = { session ->
      chatViewModel.openSession(session.id)
      destination = OperatorDestination.Chat
    },
    onNewChat = {
      chatViewModel.startNewChat()
      destination = OperatorDestination.Chat
    },
    onTempChat = {
      chatViewModel.startTemporaryChat()
      destination = OperatorDestination.Chat
    },
    onPinSession = { session, pinned -> chatViewModel.pinSession(session, pinned) },
    onRenameSession = { session, newTitle -> chatViewModel.renameSession(session, newTitle) },
    onDeleteSession = { session -> chatViewModel.deleteSession(session) },
    selectedDestination = destination,
    onSelectDestination = { destination = it }
  ) { contentPadding, openDrawer ->
    when (destination) {
      OperatorDestination.Chat -> ChatScreen(
        chatViewModel,
        onOpenDrawer = openDrawer,
        contentPadding = contentPadding
      )
      OperatorDestination.Board -> BoardScreen(repository, openDrawer, contentPadding)
      OperatorDestination.Morning -> MorningScreen(repository, openDrawer, contentPadding)
      OperatorDestination.Projects -> ProjectsScreen(repository, openDrawer, contentPadding)
      OperatorDestination.Workspace -> WorkspaceScreen(repository, openDrawer, contentPadding)
      OperatorDestination.Schedules -> SchedulesScreen(repository, openDrawer, contentPadding)
      OperatorDestination.Skills -> SkillsScreen(repository, openDrawer, contentPadding)
      OperatorDestination.Memory -> MemoryScreen(repository, openDrawer, contentPadding)
      OperatorDestination.Tasks -> TasksScreen(repository, openDrawer, contentPadding)
      OperatorDestination.Traces -> TracesScreen(repository, openDrawer, contentPadding)
      OperatorDestination.Settings -> SettingsScreen(
        settings = settings,
        repository = repository,
        pushRegistrationManager = pushRegistrationManager,
        onOpenDrawer = openDrawer,
        contentPadding = contentPadding,
        activeModel = chatState.model,
        updateState = chatState.update,
        offlineQueueCount = chatState.offlineQueue.size,
        onHapticsEnabledChange = onHapticsEnabledChange,
        onCheckForUpdates = { chatViewModel.refreshUpdate() }
      )
    }
  }
}

@Composable
internal fun OperatorSettingsDialog(
  initialBaseUrl: String,
  initialApiToken: String,
  onDismiss: () -> Unit,
  onSave: (baseUrl: String, apiToken: String) -> Unit
) {
  var baseUrl by remember(initialBaseUrl) { mutableStateOf(initialBaseUrl) }
  var apiToken by remember(initialApiToken) { mutableStateOf(initialApiToken) }
  var showToken by remember { mutableStateOf(false) }

  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text("Settings") },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        OutlinedTextField(
          value = baseUrl,
          onValueChange = { baseUrl = it },
          label = { Text("Server URL") },
          singleLine = true,
          modifier = Modifier.fillMaxWidth()
        )
        OutlinedTextField(
          value = apiToken,
          onValueChange = { apiToken = it },
          label = { Text("Operator API Token") },
          placeholder = { Text("Optional X-Operator-Token") },
          singleLine = true,
          visualTransformation = if (showToken) VisualTransformation.None else PasswordVisualTransformation(),
          trailingIcon = {
            TextButton(onClick = { showToken = !showToken }) {
              Text(if (showToken) "Hide" else "Show")
            }
          },
          modifier = Modifier.fillMaxWidth()
        )
      }
    },
    confirmButton = {
      TextButton(onClick = { onSave(baseUrl, apiToken) }) {
        Text("Save")
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) {
        Text("Cancel")
      }
    }
  )
}