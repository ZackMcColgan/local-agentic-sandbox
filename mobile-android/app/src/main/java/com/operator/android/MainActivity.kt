package com.operator.android

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import com.operator.android.data.Session
import com.operator.android.data.VoiceSteer
import com.operator.android.ui.ChatScreen
import com.operator.android.ui.ChatViewModel
import com.operator.android.ui.SessionsScreen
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
      ChatViewModelFactory(
        repository,
        voiceSteer
      ) { approval -> app.notifyApproval(approval.id, approval.tool, approval.riskReason) }
    }
    setContent {
      MaterialTheme(colorScheme = darkColorScheme()) {
        OperatorApp(chatViewModel, repository)
      }
    }
  }
}

private class ChatViewModelFactory(
  private val repository: OperatorRepository,
  private val voiceSteer: com.operator.android.data.VoiceSteer,
  private val notifier: (com.operator.android.data.Approval) -> Unit
) : ViewModelProvider.Factory {
  @Suppress("UNCHECKED_CAST")
  override fun <T : ViewModel> create(modelClass: Class<T>): T =
    ChatViewModel(repository, voiceSteer, notifier) as T
}

private enum class Tab { Chat, Sessions }

@Composable
private fun OperatorApp(chatViewModel: ChatViewModel, repository: OperatorRepository) {
  var tab by remember { mutableStateOf(Tab.Chat) }
  val scope = rememberCoroutineScope()

  var sessions by remember { mutableStateOf(emptyList<Session>()) }
  var sessionsLoading by remember { mutableStateOf(false) }
  var sessionsError by remember { mutableStateOf<String?>(null) }

  fun refreshSessions() {
    sessionsLoading = true
    sessionsError = null
    scope.launch {
      repository.fetchSessions()
        .onSuccess {
          sessions = it
          sessionsLoading = false
        }
        .onFailure {
          sessionsError = it.message
          sessionsLoading = false
        }
    }
  }

  Scaffold(bottomBar = {
    NavigationBar {
      NavigationBarItem(
        selected = tab == Tab.Chat,
        onClick = { tab = Tab.Chat },
        icon = { Text("C") },
        label = { Text("Chat") }
      )
      NavigationBarItem(
        selected = tab == Tab.Sessions,
        onClick = {
          tab = Tab.Sessions
          if (sessions.isEmpty()) refreshSessions()
        },
        icon = { Text("S") },
        label = { Text("Sessions") }
      )
    }
  }) {
    when (tab) {
      Tab.Chat -> ChatScreen(chatViewModel)
      Tab.Sessions -> SessionsScreen(
        sessions = sessions,
        loading = sessionsLoading,
        error = sessionsError,
        onRefresh = ::refreshSessions,
        // Opening a session switches to chat and loads that session's history.
        onOpen = { session ->
          chatViewModel.openSession(session.id)
          tab = Tab.Chat
        }
      )
    }
  }
}