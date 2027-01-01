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
import androidx.compose.foundation.layout.width
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.Scaffold
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import com.operator.android.data.AppUpdateController
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import com.operator.android.data.VoiceSteer
import com.operator.android.ui.BoardScreen
import com.operator.android.ui.ChatScreen
import com.operator.android.ui.ChatViewModel
import com.operator.android.ui.MorningScreen
import com.operator.android.ui.OperatorDestination
import com.operator.android.ui.OperatorDrawer
import com.operator.android.ui.OperatorPalette
import com.operator.android.ui.OperatorTheme
import com.operator.android.ui.ProjectsScreen
import com.operator.android.ui.SettingsScreen
import com.operator.android.ui.WorkspaceScreen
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
    // Deep link from a notification: tapping it opens the source thread.
    intent.getStringExtra(EXTRA_THREAD_ID)?.let { threadId ->
      chatViewModel.openSession(threadId)
      chatViewModel.loadHistory()
    }
    setContent {
      OperatorTheme {
        OperatorShell(chatViewModel, settings, repository)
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
    intent.getStringExtra(EXTRA_THREAD_ID)?.let { threadId ->
      chatViewModel.openSession(threadId)
      chatViewModel.loadHistory()
    }
  }

  companion object {
    const val EXTRA_THREAD_ID = "threadId"
    const val EXTRA_ACTION_ID = "actionId"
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
private fun OperatorShell(
  chatViewModel: ChatViewModel,
  settings: OperatorSettings,
  repository: OperatorRepository
) {
  val drawerState = rememberDrawerState(DrawerValue.Closed)
  val scope = rememberCoroutineScope()
  val sessions by chatViewModel.sessions.collectAsState()
  val sessionsLoading by chatViewModel.sessionsLoading.collectAsState()
  val chatState by chatViewModel.state.collectAsState()
  var destination by remember { mutableStateOf(OperatorDestination.Chat) }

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
            destination = OperatorDestination.Chat
            scope.launch { drawerState.close() }
          },
          onNewChat = {
            chatViewModel.startNewChat()
            destination = OperatorDestination.Chat
            scope.launch { drawerState.close() }
          },
          onTempChat = {
            chatViewModel.startTemporaryChat()
            destination = OperatorDestination.Chat
            scope.launch { drawerState.close() }
          },
          selectedDestination = destination,
          onSelectDestination = { next ->
            destination = next
            scope.launch { drawerState.close() }
          }
        )
      }
    }
  ) {
    val openDrawer: () -> Unit = { scope.launch { drawerState.open() } }
    Scaffold { contentPadding ->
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
        OperatorDestination.Settings -> SettingsScreen(settings, repository, openDrawer, contentPadding)
      }
    }
  }
}