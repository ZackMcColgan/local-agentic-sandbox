package com.operator.android.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.operator.android.Notifications
import com.operator.android.data.AppUpdateController
import com.operator.android.data.Approval
import com.operator.android.data.BrowserActionResult
import com.operator.android.data.ChatEvent
import com.operator.android.data.OperatorRepository
import com.operator.android.data.Session
import com.operator.android.data.UpdateOutcome
import com.operator.android.data.VoiceSteer
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID
import kotlin.math.roundToInt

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
  /** Streamed [ChatEvent.Thinking] payloads accumulated per turn as a Thought chip. */
  val thoughts: List<ChatBubble> = emptyList(),
  /** Streamed [ChatEvent.ToolStart]/[ChatEvent.ToolEnd] phases for the active turn. */
  val toolPhases: List<ToolPhase> = emptyList(),
  val approvals: List<ApprovalUi> = emptyList(),
  val busy: Boolean = false,
  val error: String? = null,
  /** Slice 3: live browser takeover widget state surfaced on the chat screen. */
  val browserMessage: String? = null,
  val browserActive: Boolean = false,
  val browserHandoffId: String? = null,
  /** True when the active thread is an ephemeral temp-* session. */
  val isTemporary: Boolean = false,
  /** Uploaded attachment paths queued for the next message. */
  val attachedFiles: List<String> = emptyList(),
  /** Slice 3: true while the voice-steer mic is transcribing. */
  val listening: Boolean = false,
  /** Server-reported active model shown in the header pill; blank hides the pill. */
  val model: String = "",
  /** Live context token count reported by SSE usage events. */
  val contextTokens: Long? = null,
  /** Live token throughput/context/cache footer stats from SSE usage events. */
  val tokenParts: List<String> = emptyList(),
  /**
   * In-app update state: non-null only when GET /api/app-version publishes a version
   * newer than the installed build, driving the chat header's [UpdateBanner].
   */
  val update: UpdateState? = null,
  /** True while the update APK is downloading; the banner stays visible but inert. */
  val updateDownloading: Boolean = false
)

/** Formats a [ChatEvent.Usage] payload into human-readable token footer parts. */
internal fun formatUsageTokenParts(usage: ChatEvent.Usage): List<String> {
  val parts = mutableListOf<String>()
  usage.tokensPerSec?.let { tps -> parts.add("${tps.roundToInt()} tok/s") }
  usage.contextTokens?.let { ctx ->
    val label = if (ctx >= 1_000L) "ctx ${ctx / 1_000L}k" else "ctx $ctx"
    parts.add(label)
  }
  usage.cacheHitPercent?.let { pct -> parts.add("cache $pct%") }
  if (parts.isEmpty()) {
    usage.inputTokens?.let { parts.add("$it in") }
    usage.outputTokens?.let { parts.add("$it out") }
  }
  return parts
}

/** Applies one streamed [ChatEvent] to [ChatUiState] (pure, unit-testable reducer). */
internal fun reduceChatEvent(current: ChatUiState, event: ChatEvent): ChatUiState = when (event) {
  is ChatEvent.Token -> {
    val messages = current.messages.toMutableList()
    val lastIndex = messages.lastIndex
    if (lastIndex >= 0 && messages[lastIndex].pending) {
      messages[lastIndex] = messages[lastIndex].copy(content = messages[lastIndex].content + event.text)
    }
    current.copy(messages = messages)
  }
  is ChatEvent.Thinking -> {
    if (event.text.isEmpty()) current
    else {
      val updated = if (current.thoughts.isEmpty()) {
        listOf(ChatBubble(id = "thought-${current.messages.size}", role = "thinking", content = event.text))
      } else {
        val last = current.thoughts.last()
        current.thoughts.dropLast(1) + last.copy(content = last.content + event.text)
      }
      current.copy(thoughts = updated)
    }
  }
  is ChatEvent.ToolStart -> {
    val phases = current.toolPhases.toMutableList()
    val runningIdx = phases.indexOfLast { it.tool == event.tool && !it.done }
    if (runningIdx >= 0) {
      phases[runningIdx] = phases[runningIdx].copy(detail = event.detail)
    } else {
      phases.add(ToolPhase(tool = event.tool, detail = event.detail, done = false))
    }
    current.copy(toolPhases = phases)
  }
  is ChatEvent.ToolEnd -> {
    val phases = current.toolPhases.toMutableList()
    val runningIdx = phases.indexOfLast { it.tool == event.tool && !it.done }
    if (runningIdx >= 0) {
      phases[runningIdx] = phases[runningIdx].copy(detail = event.detail, done = true)
    } else {
      phases.add(ToolPhase(tool = event.tool, detail = event.detail, done = true))
    }
    current.copy(toolPhases = phases)
  }
  is ChatEvent.Usage -> {
    val parts = formatUsageTokenParts(event)
    current.copy(
      contextTokens = event.contextTokens ?: current.contextTokens,
      tokenParts = if (parts.isNotEmpty()) parts else current.tokenParts
    )
  }
  is ChatEvent.ModelInfo -> {
    val trimmed = event.model.trim()
    if (trimmed.isNotEmpty()) current.copy(model = trimmed) else current
  }
  is ChatEvent.ApprovalRequired -> {
    val approval = event.approval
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
  is ChatEvent.Done -> {
    val messages = current.messages.toMutableList()
    val lastIndex = messages.lastIndex
    if (lastIndex >= 0 && messages[lastIndex].pending) {
      val resolved = event.content.ifBlank { messages[lastIndex].content }
      messages[lastIndex] = messages[lastIndex].copy(content = resolved, pending = false)
    }
    val nextModel = event.model?.trim()?.takeIf { it.isNotEmpty() } ?: current.model
    val usageParts = event.usage?.let { formatUsageTokenParts(it) }.orEmpty()
    current.copy(
      messages = messages,
      busy = false,
      model = nextModel,
      contextTokens = event.usage?.contextTokens ?: current.contextTokens,
      tokenParts = if (usageParts.isNotEmpty()) usageParts else current.tokenParts
    )
  }
  is ChatEvent.Failure -> current.copy(busy = false, error = event.message)
}

/**
 * Chat session view-model: streaming chat with live approvals pushed over SSE.
 */
class ChatViewModel(
  private val repository: OperatorRepository,
  private val voiceSteer: VoiceSteer,
  private val approvalNotifier: ((Approval) -> Unit)? = null,
  private val updateController: AppUpdateController? = null,
  private val installedVersionCode: Int = 0,
  private val notifiers: Notifications? = null
) : ViewModel() {
  private val _state = MutableStateFlow(ChatUiState())
  val state: StateFlow<ChatUiState> = _state.asStateFlow()

  var threadId: String = "thread-operator-android-${UUID.randomUUID()}"
    private set

  private var hasOpenedThread: Boolean = false

  /**
   * Opens an existing session: swaps the active thread and loads its stored
   * messages from GET /api/threads/{id} so history is visible on the chat screen.
   */
  fun openSession(id: String) {
    if (id.isBlank() || (id == threadId && hasOpenedThread)) return
    hasOpenedThread = true
    threadId = id
    _state.update {
      it.copy(
        messages = emptyList(),
        thoughts = emptyList(),
        toolPhases = emptyList(),
        tokenParts = emptyList(),
        contextTokens = null,
        error = null,
        busy = false
      )
    }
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
    hasOpenedThread = true
    threadId = "thread-operator-android-${UUID.randomUUID()}"
    _state.update {
      it.copy(
        messages = emptyList(),
        thoughts = emptyList(),
        toolPhases = emptyList(),
        tokenParts = emptyList(),
        contextTokens = null,
        approvals = emptyList(),
        attachedFiles = emptyList(),
        isTemporary = false,
        busy = false,
        error = null
      )
    }
  }

  /** Starts an ephemeral temporary chat using the server temp- thread id prefix. */
  fun startTemporaryChat() {
    hasOpenedThread = true
    threadId = "temp-operator-android-${UUID.randomUUID()}"
    _state.update {
      it.copy(
        messages = emptyList(),
        thoughts = emptyList(),
        toolPhases = emptyList(),
        tokenParts = emptyList(),
        contextTokens = null,
        approvals = emptyList(),
        attachedFiles = emptyList(),
        isTemporary = true,
        busy = false,
        error = null
      )
    }
  }

  /** Uploads a picked file via multipart POST /api/files and queues its path for the next turn. */
  fun uploadAttachment(filename: String, mimeType: String, bytes: ByteArray) {
    viewModelScope.launch {
      repository.uploadFile(filename, mimeType, bytes)
        .onSuccess { uploaded ->
          _state.update { current ->
            current.copy(
              attachedFiles = current.attachedFiles + uploaded.path,
              error = null
            )
          }
        }
        .onFailure { failure ->
          _state.update { it.copy(error = "Upload failed: ${failure.message}") }
        }
    }
  }

  // Recents list for the searchable session sheet (GET /api/threads).
  private val _sessions = MutableStateFlow<List<Session>>(emptyList())
  val sessions: StateFlow<List<Session>> = _sessions.asStateFlow()

  private val _sessionsLoading = MutableStateFlow(false)
  val sessionsLoading: StateFlow<Boolean> = _sessionsLoading.asStateFlow()

  fun loadSessions(autoOpenLatest: Boolean = false) {
    if (_sessionsLoading.value) return
    _sessionsLoading.value = true
    viewModelScope.launch {
      repository.fetchSessions()
        .onSuccess { list ->
          _sessions.value = list
          if (autoOpenLatest && !hasOpenedThread && _state.value.messages.isEmpty() && list.isNotEmpty()) {
            openSession(list.first().id)
          }
        }
        .onFailure { _state.update { state -> state.copy(error = "Recents failed: ${it.message}") } }
      _sessionsLoading.value = false
    }
  }

  /** Fetches the active model name from the server so the header pill never uses a hardcoded fallback. */
  fun loadActiveModel() {
    viewModelScope.launch {
      repository.fetchActiveModel()
        .onSuccess { model ->
          if (!model.isNullOrBlank()) setModel(model)
        }
    }
  }

  /** Updates the model pill label shown in the chat header. */
  fun setModel(model: String) {
    val trimmed = model.trim()
    if (trimmed.isEmpty()) return
    _state.update { it.copy(model = trimmed) }
  }

  /**
   * In-app update check against GET /api/app-version. The banner appears only when the
   * published versionCode is newer than the installed build; a failed check keeps the
   * banner hidden rather than showing a broken one.
   */
  fun refreshUpdate() {
    val controller = updateController ?: return
    if (_state.value.updateDownloading) return
    viewModelScope.launch {
      controller.availableUpdate(installedVersionCode)
        .onSuccess { published ->
          _state.update { it.copy(update = updateStateFor(published, installedVersionCode)) }
        }
    }
  }

  /**
   * Tapping the banner: downloads the published APK into the cache, then hands it to
   * the system installer via ACTION_VIEW. Progress and failures are surfaced on the
   * banner itself ([ChatUiState.update]).
   */
  fun installUpdate() {
    val controller = updateController ?: return
    if (_state.value.updateDownloading) return
    if (!controller.canRequestPackageInstalls()) {
      controller.openUnknownAppSourcesSettings()
      _state.update {
        it.copy(
          updateDownloading = false,
          update = UpdateState.Failed("Allow 'Install unknown apps' in Settings, then tap Update again.")
        )
      }
      return
    }
    _state.update { it.copy(updateDownloading = true, update = UpdateState.Downloading) }
    viewModelScope.launch {
      when (val outcome = controller.downloadUpdate(installedVersionCode)) {
        is UpdateOutcome.Downloaded -> {
          controller.launchInstaller(controller.preparedInstall(outcome.file))
          _state.update { current -> current.copy(updateDownloading = false) }
        }
        is UpdateOutcome.Downloading ->
          _state.update { it.copy(update = UpdateState.Failed(outcome.message)) }
        is UpdateOutcome.Failure ->
          _state.update { it.copy(updateDownloading = false, update = UpdateState.Failed(outcome.message)) }
      }
    }
  }

  fun send(text: String) {
    val trimmed = text.trim()
    val attachments = _state.value.attachedFiles
    val outbound = if (attachments.isEmpty()) {
      trimmed
    } else {
      val refs = attachments.joinToString("\n") { "[Attached file: $it]" }
      if (trimmed.isEmpty()) refs else "$refs\n\n$trimmed"
    }
    if (outbound.isEmpty() || _state.value.busy) return
    hasOpenedThread = true
    _state.update { current ->
      current.copy(
        busy = true,
        error = null,
        attachedFiles = emptyList(),
        thoughts = emptyList(),
        toolPhases = emptyList(),
        tokenParts = emptyList(),
        contextTokens = null,
        messages = current.messages +
          ChatBubble(id = "u-${current.messages.size}", role = "user", content = outbound) +
          ChatBubble(id = "a-${current.messages.size}", role = "assistant", content = "", pending = true)
      )
    }
    notifiers?.progressStarted(threadId)
    viewModelScope.launch {
      repository.streamChat(threadId, outbound).collect { event ->
        _state.update { current -> reduceChatEvent(current, event) }
        when (event) {
          is ChatEvent.Token -> notifiers?.progressUpdated(threadId, event.text)
          is ChatEvent.ApprovalRequired -> approvalNotifier?.invoke(event.approval)
          is ChatEvent.Done -> notifiers?.completion(threadId, event.content, event.prUrl)
          is ChatEvent.Failure -> {
            notifiers?.progressFinished()
            refreshApprovals()
          }
          else -> Unit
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

  /** Mid-turn steer of raw draft text (distinct from the mic transcript path). */
  fun steerDraft(text: String) {
    val trimmed = text.trim()
    if (trimmed.isEmpty()) return
    viewModelScope.launch { repository.steer(threadId, trimmed) }
  }

  /** Stop button: POST /api/threads/{id} {action:"stop"} aborts the run server-side. */
  fun stopTurn() {
    _state.update { current ->
      val messages = current.messages.toMutableList()
      val lastIndex = messages.lastIndex
      if (lastIndex >= 0 && messages[lastIndex].pending) {
        messages[lastIndex] = messages[lastIndex].copy(pending = false)
      }
      current.copy(busy = false, messages = messages)
    }
    notifiers?.progressFinished()
    viewModelScope.launch { repository.stopTurn(threadId) }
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
}
