package com.operator.android.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.operator.android.data.ChatEvent
import com.operator.android.data.OperatorRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID

data class ChatBubble(
  val id: String,
  val role: String,
  val content: String,
  val pending: Boolean = false
)

data class ApprovalUi(
  val id: String,
  val tool: String,
  val riskReason: String,
  val targetDomain: String?
)

data class ChatUiState(
  val messages: List<ChatBubble> = emptyList(),
  val approvals: List<ApprovalUi> = emptyList(),
  val busy: Boolean = false,
  val error: String? = null
)

/**
 * Chat session view-model: streaming chat with live approvals pushed over SSE.
 * When [approvalNotifier] is set (wired from [OperatorApplication]), each streamed
 * approval also raises a system notification - Slice 2 of the Operator Android plan.
 */
class ChatViewModel(
  private val repository: OperatorRepository,
  private val approvalNotifier: ((Approval) -> Unit)? = null
) : ViewModel() {
  private val _state = MutableStateFlow(ChatUiState())
  val state: StateFlow<ChatUiState> = _state.asStateFlow()

  val threadId: String = "thread-operator-android-${UUID.randomUUID()}"

  fun send(text: String) {
    val trimmed = text.trim()
    if (trimmed.isEmpty() || _state.value.busy) return
    _state.update { current ->
      current.copy(
        busy = true,
        error = null,
        messages = current.messages +
          ChatBubble(id = "u-${current.messages.size}", role = "user", content = trimmed) +
          ChatBubble(id = "a-${current.messages.size}", role = "assistant", content = "", pending = true)
      )
    }
    viewModelScope.launch {
      repository.streamChat(threadId, trimmed).collect { event ->
        when (event) {
          is ChatEvent.Token -> appendToAssistant(event.text)
          is ChatEvent.Thinking -> Unit
          is ChatEvent.ApprovalRequired -> {
            // Slice 2: approvals arrive live over the chat SSE stream, not via polling.
            val approval = event.approval
            _state.update { current ->
              if (current.approvals.any { it.id == approval.id }) current
              else current.copy(
                approvals = current.approvals + ApprovalUi(
                  approval.id,
                  approval.tool,
                  approval.riskReason,
                  approval.targetDomain
                )
              )
            }
            approvalNotifier?.invoke(approval)
          }
          is ChatEvent.Done -> finishAssistant(event.content)
          is ChatEvent.Failure -> {
            _state.update { it.copy(busy = false, error = event.message) }
            refreshApprovals()
          }
        }
      }
      refreshApprovals()
    }
  }

  fun refreshApprovals() {
    viewModelScope.launch {
      repository.fetchApprovals(threadId)
        .onSuccess { approvals ->
          _state.update {
            it.copy(
              approvals = approvals.map {
                ApprovalUi(it.id, it.tool, it.riskReason, it.targetDomain)
              }
            )
          }
        }
    }
  }

  fun decide(approval: ApprovalUi, approved: Boolean) {
    _state.update { current -> current.copy(approvals = current.approvals.filter { it.id != approval.id }) }
    viewModelScope.launch { repository.decideApproval(approval.id, approved) }
  }

  private fun appendToAssistant(delta: String) {
    _state.update { current ->
      val messages = current.messages.toMutableList()
      val lastIndex = messages.lastIndex
      if (lastIndex >= 0 && messages[lastIndex].pending) {
        messages[lastIndex] = messages[lastIndex].copy(content = messages[lastIndex].content + delta)
      }
      current.copy(messages = messages)
    }
  }

  private fun finishAssistant(finalContent: String) {
    _state.update { current ->
      val messages = current.messages.toMutableList()
      val lastIndex = messages.lastIndex
      if (lastIndex >= 0 && messages[lastIndex].pending) {
        val resolved = finalContent.ifBlank { messages[lastIndex].content }
        messages[lastIndex] = messages[lastIndex].copy(content = resolved, pending = false)
      }
      current.copy(messages = messages, busy = false)
    }
  }
}