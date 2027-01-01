package com.operator.android

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import com.operator.android.data.VoiceSteer
import com.operator.android.ui.ChatScreen
import com.operator.android.ui.ChatViewModel
import com.operator.android.ui.OperatorTheme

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
        ChatScreen(chatViewModel)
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