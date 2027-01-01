package com.operator.android.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.operator.android.data.Approval
import com.operator.android.data.BrowserActionResult
import com.operator.android.data.BrowserHandoff
import com.operator.android.data.ChatEvent
import com.operator.android.data.OperatorRepository
import com.operator.android.data.Session
import com.operator.android.data.VoiceSteer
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
  val error: String? = null,
  /** Slice 3: live browser takeover widget state surfaced on the chat screen. */
  val browserMessage: String? = null,
  val browserActive: Boolean = false,
  val browserHandoffId: String? = null,
  /** Slice 3: true while the voice-steer mic is transcribing. */
  val listening: Boolean = false,
  /** Redesign: model shown in the header pill; defaults to the sandbox chat default. */
  val model: String = "operator"
)

/**
 * Chat session view-model: streaming chat with live approvals pushed over SSE.
 * When [approvalNotifier] is set (wired from [OperatorApplication]), each streamed
 * approval also raises a system notification - Slice 2 of the Operator Android plan.
 * Slice 3 adds browser takeover controls and voice steering onto this session:
 * the mic transcript is queued as a mid-turn steer, and the browser widget drives
 * POST /api/host/browser takeover/resume for the active thread.
 * The redesign adds a header model pill ([ChatUiState.model] via [setModel]).
 */
class ChatViewModel(
  private val repository: OperatorRepository,
  private val voiceSteer: VoiceSteer,
  private val approvalNotifier: ((Approval) -> Unit)? = null
) : ViewModel() {
  private val _state = MutableStateFlow(ChatUiState())
  val state: StateFlow<ChatUiState> = _state.asStateFlow()

  var threadId: String = "thread-operator-android-${UUID.randomUUID()}"
    private set

  /**
   * Opens an existing session: swaps the active thread and loads its stored
   * messages from GET /api/threads/{id} so history is visible on the chat screen.
   */
  fun openSession(id: String) {
    if (id.isBlank() || id == threadId) return
    threadId = id
    _state.update { it.copy(messages = emptyList(), error = null, busy = false) }
    refreshApprovals()
    viewModelScope.launch {
      repository.fetchThreadMessages(id)
        .onSuccess { messages ->
          _state.update { current ->
            current.copy(
              messages = messages.map { ChatBubble(id = it.id, role = it.role, content = it.content) }
            )
          }
        }
        .onFailure { failure ->
          _state.update { it.copy(error = "Load failed: ${failure.message}") }
        }
    }
  }

  /**
   * Loads stored messages for the current thread from GET /api/threads/{id}
   * without clobbering a live conversation; used on chat-screen entry.
   */
  fun loadHistory() {
    viewModelScope.launch {
      repository.fetchThreadMessages(threadId)
        .onSuccess { messages ->
          if (messages.isEmpty() || _state.value.messages.isNotEmpty()) return@onSuccess
          _state.update {
            it.copy(messages = messages.map { ChatBubble(id = it.id, role = it.role, content = it.content) })
          }
        }
    }
  }

  /**
   * Starts a brand-new chat: rotates the thread id to a fresh UUID thread and
   * clears the visible transcript/approvals so the next send opens a clean session.
   */
  fun startNewChat() {
    threadId = "thread-operator-android-${UUID.randomUUID()}"
    _state.update { it.copy(messages = emptyList(), approvals = emptyList(), busy = false, error = null) }
  }

  // Redesign: recents list for the searchable session sheet (GET /api/threads).
  private val _sessions = MutableStateFlow<List<Session>>(emptyList())
  val sessions: StateFlow<List<Session>> = _sessions.asStateFlow()

  private val _sessionsLoading = MutableStateFlow(false)
  val sessionsLoading: StateFlow<Boolean> = _sessionsLoading.asStateFlow()

  fun loadSessions() {
    if (_sessionsLoading.value) return
    _sessionsLoading.value = true
    viewModelScope.launch {
      repository.fetchSessions()
        .onSuccess { _sessions.value = it }
        .onFailure { _state.update { state -> state.copy(error = "Recents failed: ${it.message}") } }
      _sessionsLoading.value = false
    }
  }

  /** Redesign: updates the model pill label shown in the chat header. */
  fun setModel(model: String) {
    val trimmed = model.trim()
    if (trimmed.isEmpty()) return
    _state.update { it.copy(model = trimmed) }
  }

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

  /** Slice 3: enter browser takeover for this session (POST action=takeover). */
  fun takeOverBrowser() {
    applyBrowserAction("takeover")
  }

  /** Slice 3: hand control back to the agent (POST action=resume). */
  fun resumeBrowser() {
    applyBrowserAction("resume")
  }

  private fun applyBrowserAction(action: String) {
    _state.update { it.copy(browserMessage = null) }
    viewModelScope.launch {
      val result = repository.browserAction(
        threadId = threadId,
        action = action,
        handoffId = if (action == "resume") _state.value.browserHandoffId else null
      )
      _state.update { current ->
        when (result) {
          is BrowserActionResult.Success -> current.copy(
            browserMessage = result.message,
            browserActive = action == "takeover",
            browserHandoffId = result.handoff?.id ?: current.browserHandoffId
          )
          is BrowserActionResult.Failure -> current.copy(
            browserMessage = result.message,
            browserActive = if (action == "takeover") current.browserActive else false
          )
        }
      }
    }
  }

  /**
   * Slice 3: start dictation; the transcript is queued as a mid-turn steer via
   * POST /api/threads/{id}/steer so it reaches the agent without waiting for a turn end.
   */
  fun listenAndSteer() {
    _state.update { it.copy(listening = true, error = null) }
    voiceSteer.start(
      onResult = { transcript ->
        _state.update { it.copy(listening = false) }
        viewModelScope.launch {
          repository.steer(threadId, transcript)
            .onSuccess {
              _state.update {
                it.copy(
                  messages = it.messages + ChatBubble(
                    id = "v-${it.messages.size}",
                    role = "user",
                    content = "Steer: $transcript"
                  )
                )
              }
            }
            .onFailure { failure ->
              _state.update { it.copy(error = "Steer failed: ${failure.message}") }
            }
        }
      },
      onFailure = { message ->
        _state.update { it.copy(listening = false, error = message) }
      }
    )
  }

  override fun onCleared() {
    super.onCleared()
    voiceSteer.stop()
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