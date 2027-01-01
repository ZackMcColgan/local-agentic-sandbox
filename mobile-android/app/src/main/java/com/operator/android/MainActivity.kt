package com.operator.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.width
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import com.operator.android.data.AppUpdateController
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import com.operator.android.data.VoiceSteer
import com.operator.android.ui.ChatScreen
import com.operator.android.ui.ChatViewModel
import com.operator.android.ui.OperatorDrawer
import com.operator.android.ui.OperatorPalette
import com.operator.android.ui.OperatorTheme
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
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

    val app = application as OperatorApplication
    val settings = OperatorSettings(applicationContext)
    val repository = OperatorRepository(settings)
    val voiceSteer = VoiceSteer(applicationContext)
    val updateController = AppUpdateController(repository, applicationContext)
    val chatViewModel: ChatViewModel by viewModels {
      ChatViewModelFactory(repository, voiceSteer, updateController, app.notifications)
    }
    // Deep link from a notification: validate threadId before opening.
    validatedThreadId(intent.getStringExtra(EXTRA_THREAD_ID))?.let { threadId ->
      chatViewModel.openSession(threadId)
      chatViewModel.loadHistory()
    }
    setContent {
      OperatorTheme {
        OperatorShell(chatViewModel, settings)
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    // FLAG_ACTIVITY_SINGLE_TOP taps arrive here instead of onCreate: route the
    // notification's thread through openSession so the deep link still works.
    setIntent(intent)
    val app = application as OperatorApplication
    val settings = OperatorSettings(applicationContext)
    val repository = OperatorRepository(settings)
    val voiceSteer = VoiceSteer(applicationContext)
    val updateController = AppUpdateController(repository, applicationContext)
    val chatViewModel: ChatViewModel by viewModels {
      ChatViewModelFactory(repository, voiceSteer, updateController, app.notifications)
    }
    validatedThreadId(intent.getStringExtra(EXTRA_THREAD_ID))?.let { threadId ->
      chatViewModel.openSession(threadId)
      chatViewModel.loadHistory()
    }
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
  private val notifications: Notifications
) : ViewModelProvider.Factory {
  @Suppress("UNCHECKED_CAST")
  override fun <T : ViewModel> create(modelClass: Class<T>): T =
    ChatViewModel(
      repository = repository,
      voiceSteer = voiceSteer,
      approvalNotifier = { approval -> notifications.approval(approval) },
      updateController = updateController,
      installedVersionCode = BuildConfig.VERSION_CODE,
      notifiers = notifications
    ) as T
}

/**
 * App shell: the chat surface inside a [ModalNavigationDrawer] whose sheet is a
 * 340dp [ModalDrawerSheet] with an OLED black background. The drawer holds the
 * Sandy header, New chat button, mock nav rows and the searchable recents list
 * below ([OperatorDrawer]); picking a session swaps the active thread and closes
 * the drawer. Status bar insets are padded inside the drawer so its title never
 * collides with the clock.
 */
@Composable
private fun OperatorShell(chatViewModel: ChatViewModel, settings: OperatorSettings) {
  val drawerState = rememberDrawerState(DrawerValue.Closed)
  val scope = rememberCoroutineScope()
  val sessions by chatViewModel.sessions.collectAsState()
  val sessionsLoading by chatViewModel.sessionsLoading.collectAsState()
  val chatState by chatViewModel.state.collectAsState()
  var showSettingsDialog by remember { mutableStateOf(false) }

  ModalNavigationDrawer(
    drawerState = drawerState,
    drawerContent = {
      ModalDrawerSheet(
        modifier = Modifier.width(340.dp),
        drawerContainerColor = OperatorPalette.Background
      ) {
        OperatorDrawer(
          sessions = sessions,
          loading = sessionsLoading,
          error = chatState.error,
          onRefresh = chatViewModel::loadSessions,
          onOpen = { session ->
            chatViewModel.openSession(session.id)
            chatViewModel.loadHistory()
            scope.launch { drawerState.close() }
          },
          onNewChat = {
            chatViewModel.startNewChat()
            scope.launch { drawerState.close() }
          },
          onNavSelect = { label ->
            if (label == "Settings") {
              showSettingsDialog = true
            }
            scope.launch { drawerState.close() }
          }
        )
      }
    }
  ) {
    // No bottomBar: navigation lives in the modal drawer, so nothing reserves the
    // bottom of the scaffold and the chat surface takes the whole content area.
    Scaffold { contentPadding ->
      ChatScreen(
        chatViewModel,
        onOpenDrawer = { scope.launch { drawerState.open() } },
        contentPadding = contentPadding
      )
    }
  }

  if (showSettingsDialog) {
    OperatorSettingsDialog(
      initialBaseUrl = settings.baseUrl,
      initialApiToken = settings.apiToken,
      onDismiss = { showSettingsDialog = false },
      onSave = { baseUrl, apiToken ->
        settings.baseUrl = baseUrl
        settings.apiToken = apiToken
        showSettingsDialog = false
      }
    )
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