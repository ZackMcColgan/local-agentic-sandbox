package com.operator.android

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.Scaffold
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import com.operator.android.data.VoiceSteer
import com.operator.android.ui.ChatScreen
import com.operator.android.ui.ChatViewModel
import com.operator.android.ui.OperatorPalette
import com.operator.android.ui.OperatorTheme
import com.operator.android.ui.RecentsScreen
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    enableEdgeToEdge()
    val app = application as OperatorApplication
    val settings = OperatorSettings(applicationContext)
    val repository = OperatorRepository(settings)
    val voiceSteer = VoiceSteer(applicationContext)
    val chatViewModel: ChatViewModel by viewModels {
      ChatViewModelFactory(repository, voiceSteer) { approval ->
        app.notifyApproval(approval.id, approval.tool, approval.riskReason)
      }
    }
    setContent {
      OperatorTheme {
        OperatorShell(chatViewModel)
      }
    }
  }
}

private class ChatViewModelFactory(
  private val repository: OperatorRepository,
  private val voiceSteer: VoiceSteer,
  private val notifier: (com.operator.android.data.Approval) -> Unit
) : ViewModelProvider.Factory {
  @Suppress("UNCHECKED_CAST")
  override fun <T : ViewModel> create(modelClass: Class<T>): T =
    ChatViewModel(repository, voiceSteer, notifier) as T
}

/**
 * App shell: the chat surface inside a [ModalNavigationDrawer].
 *
 * Navigation moved out of the bottom bar into this drawer, so the scaffold declares
 * no bottomBar slot and the chat surface keeps the full height. The drawer holds the
 * searchable recents list ([RecentsScreen] over GET /api/threads); picking a session
 * swaps the active thread and closes the drawer. Its background is the OLED black
 * [OperatorPalette.Background], so nothing paints above true black in the drawer.
 */
@Composable
private fun OperatorShell(chatViewModel: ChatViewModel) {
  val drawerState = rememberDrawerState(DrawerValue.Closed)
  val scope = rememberCoroutineScope()
  val sessions by chatViewModel.sessions.collectAsState()
  val sessionsLoading by chatViewModel.sessionsLoading.collectAsState()
  val chatState by chatViewModel.state.collectAsState()

  ModalNavigationDrawer(
    drawerState = drawerState,
    drawerContent = {
      Box(
        Modifier
          .fillMaxSize()
          .background(OperatorPalette.Background)
      ) {
        RecentsScreen(
          sessions = sessions,
          loading = sessionsLoading,
          error = chatState.error,
          onRefresh = chatViewModel::loadSessions,
          onOpen = { session ->
            chatViewModel.openSession(session.id)
            chatViewModel.loadHistory()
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
}