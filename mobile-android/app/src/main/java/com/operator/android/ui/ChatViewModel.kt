package com.operator.android.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.operator.android.Notifications
import com.operator.android.PushMessagePayload
import com.operator.android.data.AppDiagnostics
import com.operator.android.data.AppUpdateController
import com.operator.android.data.Approval
import com.operator.android.data.BrowserActionResult
import com.operator.android.data.BrowserControlResult
import com.operator.android.data.BrowserInputEvent
import com.operator.android.data.BrowserInputResult
import com.operator.android.data.BrowserLiveClient
import com.operator.android.data.BrowserLiveEvent
import com.operator.android.data.BrowserLiveUiState
import com.operator.android.data.BrowserSessionState
import com.operator.android.data.BrowserSpecialKey
import com.operator.android.data.ChatEvent
import com.operator.android.data.CompactResult
import com.operator.android.data.CompactionInfo
import com.operator.android.data.ContextMeter
import com.operator.android.data.EngineStatus
import com.operator.android.data.InMemoryOfflineOutboxStore
import com.operator.android.data.InMemoryThreadModelPreferences
import com.operator.android.data.LocationSnapshotProvider
import com.operator.android.data.MessageDiff
import com.operator.android.data.ModelOption
import com.operator.android.data.NoOpLocationProvider
import com.operator.android.data.OfflineOutboxItem
import com.operator.android.data.OfflineOutboxStore
import com.operator.android.data.OperatorRepository
import com.operator.android.data.isRetryableTransportFailure
import com.operator.android.data.Session
import com.operator.android.data.ThreadModelPreferences
import com.operator.android.data.TokenEconomics
import com.operator.android.data.UpdateOutcome
import com.operator.android.data.VoiceSteer
import com.operator.android.data.compressImageForUpload
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID
import kotlin.math.roundToInt

data class ChatBubble(
  val id: String,
  val role: String,
  val content: String,
  val pending: Boolean = false,
  val thought: String? = null,
  val toolPhases: List<ToolPhase> = emptyList(),
  val rawContent: String = content,
  val attachments: List<ChatAttachment> = emptyList(),
  val diffs: List<MessageDiff> = emptyList()
)

data class ApprovalUi(
  val id: String,
  val tool: String,
  val riskReason: String,
  val targetDomain: String?
)

/** Supported reasoning effort levels sent to POST /api/chat and POST /api/threads/{id}. */
val REASONING_EFFORTS: List<String> = listOf("low", "medium", "high", "xhigh")

const val DEFAULT_REASONING_EFFORT: String = "xhigh"

/** Fallback model catalog shown in the picker sheet before /api/sandbox-status responds. */
val DEFAULT_MODEL_OPTIONS: List<ModelOption> = listOf(
  ModelOption(
    id = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
    name = "Swift Qwen4 35B-A3B",
    subtitle = "Installed on local engine",
    installed = true,
    supportsReasoningEffort = true,
    defaultReasoningEffort = "xhigh"
  ),
  ModelOption(
    id = "qwen4-35b-a3b-ud-iq3_xxs",
    name = "Qwen4 35B-A3B (IQ3_XXS)",
    subtitle = "Local engine profile",
    installed = false,
    supportsReasoningEffort = true,
    defaultReasoningEffort = "xhigh"
  ),
  ModelOption(
    id = "qwen4-35b-a3b-q4_k_m",
    name = "Qwen4 35B-A3B (Q4_K_M)",
    subtitle = "Local engine profile",
    installed = false,
    supportsReasoningEffort = true,
    defaultReasoningEffort = "xhigh"
  ),
  ModelOption(
    id = "gemma4:e4b",
    name = "Gemma 4 E4B",
    subtitle = "Fast multimodal",
    installed = false,
    supportsReasoningEffort = true,
    defaultReasoningEffort = "low"
  )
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
  /** Phase 2: live browser screencast & takeover modal state. */
  val browserLive: BrowserLiveUiState = BrowserLiveUiState(),
  /** True when the active thread is an ephemeral temp-* session. */
  val isTemporary: Boolean = false,
  /** Uploaded attachment paths queued for the next message. */
  val attachedFiles: List<String> = emptyList(),
  /** Rich attachment metadata (with local thumbnail bytes for images/SVGs) queued for the next message. */
  val attachments: List<ChatAttachment> = emptyList(),
  /** Composer draft text (edited manually or populated by voice dictation). */
  val draft: String = "",
  /** True while the voice mic is actively transcribing into [draft]. */
  val listening: Boolean = false,
  /** Transient, non-sticky voice error/hint message; auto-clears and dismissible. */
  val voiceError: String? = null,
  /** Server-reported or user-selected active model for this thread; blank hides raw id. */
  val model: String = "",
  /** Active reasoning effort ("low" | "medium" | "high" | "xhigh"), persisted per thread. */
  val reasoningEffort: String = DEFAULT_REASONING_EFFORT,
  /** Selectable models fetched from GET /api/sandbox-status (with offline fallback). */
  val availableModels: List<ModelOption> = DEFAULT_MODEL_OPTIONS,
  /** Live context token count reported by SSE usage events. */
  val contextTokens: Long? = null,
  /** Live token throughput/context/cache footer stats from SSE usage events. */
  val tokenParts: List<String> = emptyList(),
  /** Server-reported inference engine status (GET /api/engine). */
  val engineStatus: EngineStatus? = null,
  /** True while a start/stop engine command is in flight. */
  val engineActionInFlight: Boolean = false,
  /** Server-owned context meter for the active thread (GET /api/threads/{id}). */
  val contextMeter: ContextMeter? = null,
  /** Cumulative run token economics for the active thread. */
  val tokenEconomics: TokenEconomics? = null,
  /** Last compaction boundary recorded on the active thread. */
  val compaction: CompactionInfo? = null,
  /** True while POST /api/threads/{id}/compact is in flight. */
  val compacting: Boolean = false,
  /** Verdict of the most recent Compact action in the Context sheet. */
  val compactResult: CompactResult? = null,
  /**
   * In-app update state: non-null only when GET /api/app-version publishes a version
   * newer than the installed build, driving the chat header's [UpdateBanner].
   */
  val update: UpdateState? = null,
  /** True while the update APK is downloading; the banner stays visible but inert. */
  val updateDownloading: Boolean = false,
  /** Messages queued locally after transient connectivity failures, awaiting retry/reconnect. */
  val offlineQueue: List<OfflineOutboxItem> = emptyList(),
  /** True while draining queued offline messages FIFO. */
  val offlineFlushing: Boolean = false
)

/** Combines an existing composer draft prefix with a newly dictated transcript. */
internal fun combineDraftWithTranscript(prefix: String, transcript: String): String {
  val cleanTranscript = transcript.trim()
  if (cleanTranscript.isEmpty()) return prefix
  val cleanPrefix = prefix.trimEnd()
  return if (cleanPrefix.isEmpty()) cleanTranscript else "$cleanPrefix $cleanTranscript"
}

/** Formats a [ChatEvent.Usage] payload into human-readable token footer parts. */
internal fun formatUsageTokenParts(usage: ChatEvent.Usage): List<String> {
  val parts = mutableListOf<String>()
  usage.tokensPerSec?.takeIf { it > 0.0 }?.let { tps -> parts.add("${tps.roundToInt()} tok/s") }
  usage.contextTokens?.takeIf { it > 0L }?.let { ctx ->
    parts.add("ctx ${formatTokenCount(ctx)}")
  }
  usage.cacheHitPercent?.takeIf { it > 0 }?.let { pct -> parts.add("cache $pct%") }
  if (parts.isEmpty()) {
    usage.inputTokens?.takeIf { it > 0L }?.let { parts.add("$it in") }
    usage.outputTokens?.takeIf { it > 0L }?.let { parts.add("$it out") }
  }
  return parts
}

private fun mergeToolPhases(existing: List<ToolPhase>, incoming: List<ToolPhase>): List<ToolPhase> {
  if (incoming.isEmpty()) return existing
  val merged = existing.toMutableList()
  for (phase in incoming) {
    val idx = merged.indexOfFirst { it.tool == phase.tool && it.detail == phase.detail }
    if (idx >= 0) {
      merged[idx] = merged[idx].copy(done = merged[idx].done || phase.done)
    } else {
      merged.add(phase)
    }
  }
  return merged
}

private fun upsertToolPhase(
  existing: List<ToolPhase>,
  tool: String,
  detail: String,
  done: Boolean
): List<ToolPhase> {
  val phases = existing.toMutableList()
  val runningIdx = phases.indexOfLast { it.tool == tool && !it.done }
  if (runningIdx >= 0) {
    phases[runningIdx] = phases[runningIdx].copy(detail = detail, done = done)
  } else {
    phases.add(ToolPhase(tool = tool, detail = detail, done = done))
  }
  return phases
}

internal fun storedMessageToBubble(message: com.operator.android.data.StoredMessage): ChatBubble {
  if (message.role != "assistant") {
    val (parsedAttachments, cleanBody) = parseAttachedFileRefs(message.content)
    return ChatBubble(
      id = message.id,
      role = message.role,
      content = cleanBody,
      rawContent = message.content,
      attachments = parsedAttachments
    )
  }
  val parsed = parseAndStripToolCallXml(message.content, markDone = true)
  return ChatBubble(
    id = message.id,
    role = message.role,
    content = parsed.cleanText,
    thought = message.thought?.trim()?.ifEmpty { null },
    toolPhases = parsed.toolPhases,
    rawContent = message.content,
    diffs = message.diffs
  )
}

/** Applies one streamed [ChatEvent] to [ChatUiState] (pure, unit-testable reducer). */
internal fun reduceChatEvent(current: ChatUiState, event: ChatEvent): ChatUiState = when (event) {
  is ChatEvent.Token -> {
    val messages = current.messages.toMutableList()
    val lastIndex = messages.indexOfLast { it.role == "assistant" && it.pending }
    if (lastIndex >= 0) {
      val prev = messages[lastIndex]
      val nextRaw = prev.rawContent + event.text
      val parsed = parseAndStripToolCallXml(nextRaw, markDone = false)
      messages[lastIndex] = prev.copy(
        content = parsed.cleanText,
        rawContent = nextRaw,
        toolPhases = mergeToolPhases(prev.toolPhases, parsed.toolPhases)
      )
    }
    current.copy(messages = messages)
  }
  is ChatEvent.Thinking -> {
    if (event.text.isEmpty()) current
    else {
      val pendingIdx = current.messages.indexOfLast { it.role == "assistant" && it.pending }
      if (pendingIdx >= 0) {
        val messages = current.messages.toMutableList()
        val prev = messages[pendingIdx]
        messages[pendingIdx] = prev.copy(thought = (prev.thought ?: "") + event.text)
        current.copy(messages = messages)
      } else {
        val updated = if (current.thoughts.isEmpty()) {
          listOf(ChatBubble(id = "thought-${current.messages.size}", role = "thinking", content = event.text))
        } else {
          val last = current.thoughts.last()
          current.thoughts.dropLast(1) + last.copy(content = last.content + event.text)
        }
        current.copy(thoughts = updated)
      }
    }
  }
  is ChatEvent.ToolStart -> {
    val nextBrowserLive = if (event.tool.startsWith("browser_")) {
      current.browserLive.copy(
        sessionActive = true,
        sessionState = if (current.browserLive.takeoverActive) {
          BrowserSessionState.OWNER_TAKEOVER
        } else {
          BrowserSessionState.AGENT_ACTING
        }
      )
    } else current.browserLive
    val pendingIdx = current.messages.indexOfLast { it.role == "assistant" && it.pending }
    if (pendingIdx >= 0) {
      val messages = current.messages.toMutableList()
      val prev = messages[pendingIdx]
      messages[pendingIdx] = prev.copy(
        toolPhases = upsertToolPhase(prev.toolPhases, event.tool, event.detail, done = false)
      )
      current.copy(messages = messages, browserLive = nextBrowserLive)
    } else {
      current.copy(
        toolPhases = upsertToolPhase(current.toolPhases, event.tool, event.detail, done = false),
        browserLive = nextBrowserLive
      )
    }
  }
  is ChatEvent.ToolEnd -> {
    val pendingIdx = current.messages.indexOfLast { it.role == "assistant" && it.pending }
    if (pendingIdx >= 0) {
      val messages = current.messages.toMutableList()
      val prev = messages[pendingIdx]
      messages[pendingIdx] = prev.copy(
        toolPhases = upsertToolPhase(prev.toolPhases, event.tool, event.detail, done = true)
      )
      current.copy(messages = messages)
    } else {
      current.copy(
        toolPhases = upsertToolPhase(current.toolPhases, event.tool, event.detail, done = true)
      )
    }
  }
  is ChatEvent.Usage -> {
    val parts = formatUsageTokenParts(event)
    val nextCtx = event.contextTokens?.takeIf { it > 0L } ?: current.contextTokens
    current.copy(
      contextTokens = nextCtx,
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
  is ChatEvent.BrowserHandoffEvent -> {
    val handoff = event.handoff
    val isCredBlur = handoff.code == "CREDENTIAL_FIELD_BLOCKED" || handoff.code == "LOGIN_REQUIRED"
    val isTakeover = handoff.code == "OWNER_TAKEOVER"
    current.copy(
      browserActive = isTakeover || current.browserActive,
      browserHandoffId = handoff.id.ifBlank { current.browserHandoffId },
      browserMessage = handoff.reason.ifBlank { current.browserMessage },
      browserLive = current.browserLive.copy(
        sessionActive = true,
        handoff = handoff,
        takeoverActive = isTakeover || current.browserLive.takeoverActive,
        sessionState = if (isTakeover) BrowserSessionState.OWNER_TAKEOVER else BrowserSessionState.HANDOFF,
        privacyBlurred = if (isCredBlur) true else current.browserLive.privacyBlurred,
        privacyReason = if (isCredBlur) handoff.reason.ifBlank { "Credential field focused — frame blurred." } else current.browserLive.privacyReason,
        frameBytes = if (isCredBlur) null else current.browserLive.frameBytes,
        url = handoff.url?.takeIf { it.isNotBlank() } ?: current.browserLive.url,
        title = handoff.title?.takeIf { it.isNotBlank() } ?: current.browserLive.title
      )
    )
  }
  is ChatEvent.Done -> {
    val messages = current.messages.toMutableList()
    val lastIndex = messages.indexOfLast { it.role == "assistant" && it.pending }
    if (lastIndex >= 0) {
      val prev = messages[lastIndex]
      val resolvedRaw = event.content.ifBlank { prev.rawContent }
      val parsed = parseAndStripToolCallXml(resolvedRaw, markDone = true)
      val settledPhases = mergeToolPhases(
        prev.toolPhases.map { it.copy(done = true) },
        parsed.toolPhases
      )
      messages[lastIndex] = prev.copy(
        content = parsed.cleanText,
        rawContent = resolvedRaw,
        toolPhases = settledPhases,
        pending = false
      )
    }
    val nextModel = event.model?.trim()?.takeIf { it.isNotEmpty() } ?: current.model
    val usageParts = event.usage?.let { formatUsageTokenParts(it) }.orEmpty()
    val nextCtx = event.usage?.contextTokens?.takeIf { it > 0L } ?: current.contextTokens
    current.copy(
      messages = messages,
      busy = false,
      model = nextModel,
      contextTokens = nextCtx,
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
  private val notifiers: Notifications? = null,
  private val threadPrefs: ThreadModelPreferences = InMemoryThreadModelPreferences(),
  private val locationProvider: LocationSnapshotProvider = NoOpLocationProvider,
  private val outboxStore: OfflineOutboxStore = InMemoryOfflineOutboxStore()
) : ViewModel() {
  private val _state = MutableStateFlow(ChatUiState(offlineQueue = outboxStore.loadAll()))
  val state: StateFlow<ChatUiState> = _state.asStateFlow()

  var threadId: String = "thread-operator-android-${UUID.randomUUID()}"
    private set

  private var hasOpenedThread: Boolean = false
  private var voiceErrorClearJob: Job? = null
  private var browserLiveStreamJob: Job? = null
  private val browserLiveClient: BrowserLiveClient by lazy { repository.browserLiveClient() }
  private var liveThreadSyncJob: Job? = null
  private var lastThreadEtag: String? = null
  private var flushingOutbox: Boolean = false

  /** Builds a [RichMediaResolver] for loading server-relative images and attachment thumbnails. */
  fun mediaResolver(): RichMediaResolver = RichMediaResolver(
    baseUrl = repository.baseUrl(),
    authToken = repository.authToken()
  )

  /** Updates the composer draft text and clears any transient voice hint. */
  fun updateDraft(text: String) {
    voiceErrorClearJob?.cancel()
    _state.update { it.copy(draft = text, voiceError = null) }
  }

  /** Dismisses the chat error banner. */
  fun dismissError() {
    _state.update { it.copy(error = null) }
  }

  /** Dismisses the transient voice error notice. */
  fun dismissVoiceError() {
    voiceErrorClearJob?.cancel()
    _state.update { it.copy(voiceError = null) }
  }

  /** Surfaces a transient, auto-clearing voice notice (never stuck in the main error banner). */
  fun reportVoiceError(message: String) {
    voiceErrorClearJob?.cancel()
    _state.update { it.copy(listening = false, voiceError = message) }
    voiceErrorClearJob = viewModelScope.launch {
      delay(VOICE_ERROR_AUTO_DISMISS_MS)
      _state.update { current ->
        if (current.voiceError == message) current.copy(voiceError = null) else current
      }
    }
  }

  /**
   * Opens an existing session: swaps the active thread and loads its stored
   * messages from GET /api/threads/{id} so history is visible on the chat screen.
   */
  fun openSession(id: String) {
    if (id.isBlank() || (id == threadId && hasOpenedThread)) return
    hasOpenedThread = true
    threadId = id
    browserLiveStreamJob?.cancel()
    browserLiveStreamJob = null
    lastThreadEtag = null
    val savedModel = threadPrefs.getThreadModel(id)
    val savedEffort = threadPrefs.getThreadReasoningEffort(id)
      ?.takeIf { it in REASONING_EFFORTS }
    _state.update {
      it.copy(
        messages = emptyList(),
        thoughts = emptyList(),
        toolPhases = emptyList(),
        tokenParts = emptyList(),
        contextTokens = null,
        contextMeter = null,
        tokenEconomics = null,
        compaction = null,
        compactResult = null,
        compacting = false,
        browserActive = false,
        browserMessage = null,
        browserHandoffId = null,
        browserLive = BrowserLiveUiState(),
        error = null,
        busy = false,
        isTemporary = id.startsWith("temp-"),
        model = savedModel ?: it.model,
        reasoningEffort = savedEffort ?: DEFAULT_REASONING_EFFORT
      )
    }
    refreshApprovals()
    viewModelScope.launch {
      repository.fetchThreadDetail(id)
        .onSuccess { detail ->
          val resolvedModel = detail.model?.takeIf { it.isNotBlank() }
          val resolvedEffort = detail.reasoningEffort?.takeIf { it in REASONING_EFFORTS }
          if (resolvedModel != null) threadPrefs.setThreadModel(id, resolvedModel)
          if (resolvedEffort != null) threadPrefs.setThreadReasoningEffort(id, resolvedEffort)
          _state.update { current ->
            if (threadId != id) current
            else current.copy(
              messages = detail.messages.map { storedMessageToBubble(it) },
              model = resolvedModel ?: current.model,
              reasoningEffort = resolvedEffort ?: current.reasoningEffort,
              contextMeter = detail.contextMeter ?: current.contextMeter,
              contextTokens = detail.contextMeter?.usedTokens?.takeIf { it > 0L } ?: current.contextTokens,
              tokenEconomics = detail.tokenEconomics ?: current.tokenEconomics,
              compaction = detail.compaction ?: current.compaction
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
            it.copy(messages = messages.map { storedMessageToBubble(it) })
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
    browserLiveStreamJob?.cancel()
    browserLiveStreamJob = null
    lastThreadEtag = null
    _state.update {
      it.copy(
        messages = emptyList(),
        thoughts = emptyList(),
        toolPhases = emptyList(),
        tokenParts = emptyList(),
        contextTokens = null,
        contextMeter = null,
        tokenEconomics = null,
        compaction = null,
        compactResult = null,
        compacting = false,
        browserActive = false,
        browserMessage = null,
        browserHandoffId = null,
        browserLive = BrowserLiveUiState(),
        approvals = emptyList(),
        attachedFiles = emptyList(),
        attachments = emptyList(),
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
    browserLiveStreamJob?.cancel()
    browserLiveStreamJob = null
    lastThreadEtag = null
    _state.update {
      it.copy(
        messages = emptyList(),
        thoughts = emptyList(),
        toolPhases = emptyList(),
        tokenParts = emptyList(),
        contextTokens = null,
        contextMeter = null,
        tokenEconomics = null,
        compaction = null,
        compactResult = null,
        compacting = false,
        browserActive = false,
        browserMessage = null,
        browserHandoffId = null,
        browserLive = BrowserLiveUiState(),
        approvals = emptyList(),
        attachedFiles = emptyList(),
        attachments = emptyList(),
        isTemporary = true,
        busy = false,
        error = null
      )
    }
  }

  /** Toggles between temporary incognito chat and a fresh persisted chat. */
  fun toggleTemporaryChat() {
    if (_state.value.isTemporary) startNewChat() else startTemporaryChat()
  }

  /** Uploads a picked file via multipart POST /api/files and queues its path & thumbnail preview for the next turn. */
  fun uploadAttachment(filename: String, mimeType: String, bytes: ByteArray) {
    viewModelScope.launch {
      val prepared = withContext(Dispatchers.Default) {
        compressImageForUpload(
          filename = filename,
          mimeType = mimeType,
          bytes = bytes
        )
      }
      repository.uploadFile(prepared.filename, prepared.mimeType, prepared.bytes)
        .onSuccess { uploaded ->
          val effectiveName = uploaded.name.ifBlank { prepared.filename }
          val preview = if (isImageMimeOrName(prepared.mimeType, effectiveName)) prepared.bytes else null
          val encodedPath = java.net.URLEncoder.encode(uploaded.path, "UTF-8")
          val attachment = ChatAttachment(
            name = effectiveName,
            path = uploaded.path,
            mimeType = prepared.mimeType,
            previewBytes = preview,
            url = repository.resolveUrl("/api/files?path=$encodedPath")
          )
          _state.update { current ->
            current.copy(
              attachedFiles = current.attachedFiles + uploaded.path,
              attachments = current.attachments + attachment,
              error = null
            )
          }
        }
        .onFailure { failure ->
          _state.update { it.copy(error = failure.message?.takeIf { msg -> msg.isNotBlank() } ?: "Upload failed") }
        }
    }
  }

  /** Removes a queued attachment at [index] before sending. */
  fun removeAttachment(index: Int) {
    _state.update { current ->
      if (index !in current.attachments.indices) current
      else {
        val nextAttachments = current.attachments.filterIndexed { i, _ -> i != index }
        current.copy(
          attachments = nextAttachments,
          attachedFiles = nextAttachments.map { it.path }
        )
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

  /** Pins or unpins a session with optimistic UI update and rollback on server failure. */
  fun pinSession(session: Session, pinned: Boolean) {
    val previous = _sessions.value
    _sessions.value = previous.map { item ->
      if (item.id == session.id) item.copy(pinned = pinned) else item
    }
    viewModelScope.launch {
      repository.pinThread(session.id, pinned)
        .onFailure { failure ->
          _sessions.value = previous
          _state.update { it.copy(error = "Pin failed: ${failure.message}") }
        }
    }
  }

  /** Renames a session with optimistic UI update and rollback on server failure. */
  fun renameSession(session: Session, newTitle: String) {
    val trimmed = newTitle.trim()
    if (trimmed.isEmpty() || trimmed == session.title) return
    val previous = _sessions.value
    _sessions.value = previous.map { item ->
      if (item.id == session.id) item.copy(title = trimmed) else item
    }
    viewModelScope.launch {
      repository.renameThread(session.id, trimmed)
        .onFailure { failure ->
          _sessions.value = previous
          _state.update { it.copy(error = "Rename failed: ${failure.message}") }
        }
    }
  }

  /** Deletes a session with optimistic UI update and rollback on server failure. */
  fun deleteSession(session: Session) {
    val previous = _sessions.value
    _sessions.value = previous.filterNot { it.id == session.id }
    val wasActive = threadId == session.id
    if (wasActive) {
      startNewChat()
    }
    viewModelScope.launch {
      repository.deleteThread(session.id)
        .onFailure { failure ->
          _sessions.value = previous
          _state.update { it.copy(error = "Delete failed: ${failure.message}") }
        }
    }
  }

  /** Fetches selectable models from GET /api/sandbox-status for the model picker sheet. */
  fun loadAvailableModels() {
    viewModelScope.launch {
      repository.fetchAvailableModels()
        .onSuccess { models ->
          if (models.isEmpty()) return@onSuccess
          _state.update { current ->
            val nextModel = current.model.ifBlank {
              models.firstOrNull { it.installed }?.id ?: models.first().id
            }
            current.copy(availableModels = models, model = nextModel)
          }
        }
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

  /** Queries GET /api/engine for engine status, VRAM, and context budget. */
  fun refreshEngineStatus() {
    viewModelScope.launch {
      repository.fetchEngineStatus()
        .onSuccess { status ->
          _state.update { current ->
            val nextModel = current.model.ifBlank { status.model.orEmpty() }
            current.copy(engineStatus = status, model = nextModel)
          }
        }
    }
  }

  /** Starts or stops the local inference engine via POST /api/engine. */
  fun toggleEngine() {
    if (_state.value.engineActionInFlight) return
    val currentlyRunning = _state.value.engineStatus?.status.equals("running", ignoreCase = true)
    val action = if (currentlyRunning) "stop" else "start"
    _state.update { it.copy(engineActionInFlight = true) }
    viewModelScope.launch {
      repository.controlEngine(action)
        .onSuccess { updated ->
          _state.update { it.copy(engineStatus = updated, engineActionInFlight = false) }
          refreshEngineStatus()
        }
        .onFailure { failure ->
          _state.update {
            it.copy(
              engineActionInFlight = false,
              error = failure.message ?: "Engine $action failed"
            )
          }
        }
    }
  }

  /** Compacts the active thread via POST /api/threads/{id}/compact and refreshes context meter. */
  fun compactThread() {
    val current = _state.value
    if (current.compacting || current.busy || current.isTemporary) return
    val targetThreadId = threadId
    _state.update { it.copy(compacting = true, compactResult = null) }
    viewModelScope.launch {
      repository.compactThread(targetThreadId)
        .onSuccess { result ->
          _state.update { state ->
            if (threadId != targetThreadId) state
            else state.copy(compacting = false, compactResult = result)
          }
          if (result.ok) {
            repository.fetchThreadDetail(targetThreadId).onSuccess { detail ->
              _state.update { state ->
                if (threadId != targetThreadId) state
                else state.copy(
                  messages = detail.messages.map { storedMessageToBubble(it) },
                  contextMeter = detail.contextMeter ?: state.contextMeter,
                  contextTokens = detail.contextMeter?.usedTokens?.takeIf { it > 0L } ?: state.contextTokens,
                  tokenEconomics = detail.tokenEconomics ?: state.tokenEconomics,
                  compaction = detail.compaction ?: state.compaction
                )
              }
            }
          }
        }
        .onFailure { failure ->
          _state.update { state ->
            if (threadId != targetThreadId) state
            else state.copy(
              compacting = false,
              compactResult = CompactResult(
                ok = false,
                compacted = false,
                message = failure.message ?: "Compaction failed"
              )
            )
          }
        }
    }
  }

  /** Updates the model pill label shown in the chat header (without overriding per-thread choice). */
  fun setModel(model: String) {
    val trimmed = model.trim()
    if (trimmed.isEmpty()) return
    _state.update { current ->
      val models = if (current.availableModels.any { it.id.equals(trimmed, ignoreCase = true) }) {
        current.availableModels
      } else {
        listOf(ModelOption(id = trimmed, name = trimmed, subtitle = "Active on engine", installed = true)) +
          current.availableModels
      }
      current.copy(model = trimmed, availableModels = models)
    }
  }

  /** Selects a model for the active thread, persists locally + server-side. */
  fun selectModel(modelId: String) {
    val trimmed = modelId.trim()
    if (trimmed.isEmpty()) return
    val activeThread = threadId
    val effort = _state.value.reasoningEffort
    threadPrefs.setThreadModel(activeThread, trimmed)
    _state.update { current -> current.copy(model = trimmed) }
    viewModelScope.launch {
      repository.updateThreadModel(activeThread, model = trimmed, reasoningEffort = effort)
    }
  }

  /** Selects a reasoning effort ("low" | "medium" | "high" | "xhigh") for the active thread. */
  fun selectReasoningEffort(effort: String) {
    val normalized = effort.trim().lowercase()
    if (normalized !in REASONING_EFFORTS) return
    val activeThread = threadId
    val activeModel = _state.value.model.ifBlank { null }
    threadPrefs.setThreadReasoningEffort(activeThread, normalized)
    _state.update { current -> current.copy(reasoningEffort = normalized) }
    viewModelScope.launch {
      repository.updateThreadModel(activeThread, model = activeModel, reasoningEffort = normalized)
    }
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
    val queuedAttachments = _state.value.attachments
    val attachmentPaths = if (queuedAttachments.isNotEmpty()) {
      queuedAttachments.map { it.path }
    } else {
      _state.value.attachedFiles
    }
    val outbound = if (attachmentPaths.isEmpty()) {
      trimmed
    } else {
      val refs = attachmentPaths.joinToString("\n") { "[Attached file: $it]" }
      if (trimmed.isEmpty()) refs else "$refs\n\n$trimmed"
    }
    if (outbound.isEmpty() || _state.value.busy) return
    if (_state.value.listening) voiceSteer.stop()
    voiceErrorClearJob?.cancel()
    hasOpenedThread = true
    val priorHistory: List<Pair<String, String>> = _state.value.messages
      .filter { !it.pending && (it.role == "user" || it.role == "assistant") }
      .mapNotNull { bubble ->
        val textContent = if (bubble.role == "user") {
          bubble.rawContent.ifBlank { bubble.content }.trim()
        } else {
          bubble.content.ifBlank { bubble.rawContent }.trim()
        }
        if (textContent.isEmpty()) null else bubble.role to textContent
      }
      .takeLast(MAX_CHAT_HISTORY_MESSAGES)
    _state.update { current ->
      current.copy(
        busy = true,
        error = null,
        draft = "",
        listening = false,
        voiceError = null,
        attachedFiles = emptyList(),
        attachments = emptyList(),
        thoughts = emptyList(),
        toolPhases = emptyList(),
        tokenParts = emptyList(),
        contextTokens = null,
        messages = current.messages +
          ChatBubble(
            id = "u-${current.messages.size}",
            role = "user",
            content = trimmed,
            rawContent = outbound,
            attachments = queuedAttachments
          ) +
          ChatBubble(id = "a-${current.messages.size}", role = "assistant", content = "", pending = true)
      )
    }
    val selectedModel = _state.value.model.ifBlank { null }
    val selectedEffort = _state.value.reasoningEffort
    if (selectedModel != null) threadPrefs.setThreadModel(threadId, selectedModel)
    threadPrefs.setThreadReasoningEffort(threadId, selectedEffort)
    notifiers?.progressStarted(threadId)
    val activeThread = threadId
    viewModelScope.launch {
      repository.streamChat(
        threadId = activeThread,
        userMessage = outbound,
        model = selectedModel,
        reasoningEffort = selectedEffort,
        history = priorHistory,
        clientLocation = locationProvider.currentLocation()
      ).collect { event ->
        if (event is ChatEvent.Failure &&
          !activeThread.startsWith("temp-") &&
          isRetryableTransportFailure(event.message)
        ) {
          val queued = outboxStore.enqueue(
            OfflineOutboxItem(
              id = "outbox-${UUID.randomUUID()}",
              threadId = activeThread,
              text = outbound,
              model = selectedModel,
              reasoningEffort = selectedEffort,
              lastError = event.message
            )
          )
          _state.update { current ->
            val msgs = current.messages.toMutableList()
            val lastIdx = msgs.indexOfLast { it.role == "assistant" && it.pending }
            if (lastIdx >= 0) {
              msgs[lastIdx] = msgs[lastIdx].copy(
                content = "Queued offline — will send automatically when reconnected.",
                rawContent = "",
                pending = false
              )
            }
            current.copy(
              busy = false,
              error = null,
              messages = msgs,
              offlineQueue = queued
            )
          }
          notifiers?.progressFinished()
          refreshApprovals()
          return@collect
        }
        _state.update { current -> reduceChatEvent(current, event) }
        when (event) {
          is ChatEvent.Token -> notifiers?.progressUpdated(activeThread, event.text)
          is ChatEvent.ApprovalRequired -> approvalNotifier?.invoke(event.approval)
          is ChatEvent.Done -> notifiers?.completion(activeThread, event.content, event.prUrl)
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

  /** Mid-turn steer of explicit composer draft text (only triggered by the Steer button while running). */
  fun steerDraft(text: String) {
    val trimmed = text.trim()
    if (trimmed.isEmpty()) return
    if (_state.value.listening) voiceSteer.stop()
    voiceErrorClearJob?.cancel()
    _state.update { it.copy(draft = "", listening = false, voiceError = null) }
    viewModelScope.launch { repository.steer(threadId, trimmed) }
  }

  /** Stop button: POST /api/threads/{id} {action:"stop"} aborts the run server-side. */
  fun stopTurn() {
    AppDiagnostics.logBuffer.info("chat", "stopTurn requested")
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
    AppDiagnostics.logBuffer.info("approval", "${approval.tool} -> ${if (approved) "approve" else "deny"}")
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
   * Starts or stops voice dictation into the composer draft.
   * Dictated text is ALWAYS drafted into [ChatUiState.draft] for user review/editing
   * and NEVER auto-sent or auto-steered.
   */
  fun toggleVoiceDraft() {
    if (_state.value.listening) {
      voiceSteer.stop()
      _state.update { it.copy(listening = false) }
      return
    }
    val baseDraft = _state.value.draft
    voiceErrorClearJob?.cancel()
    _state.update { it.copy(listening = true, voiceError = null) }
    voiceSteer.start(
      onPartial = { partial ->
        _state.update { current ->
          current.copy(draft = combineDraftWithTranscript(baseDraft, partial))
        }
      },
      onResult = { transcript ->
        _state.update { current ->
          current.copy(
            listening = false,
            voiceError = null,
            draft = combineDraftWithTranscript(baseDraft, transcript)
          )
        }
      },
      onFailure = { message ->
        reportVoiceError(message)
      }
    )
  }

  /** Opens the Browser Live View sheet and starts the SSE frame stream for the active thread. */
  fun openBrowserLive() {
    _state.update { current ->
      current.copy(
        browserLive = current.browserLive.copy(
          sheetOpen = true,
          connecting = true,
          error = null
        )
      )
    }
    startBrowserLiveStream()
  }

  /** Closes the Browser Live View sheet and stops the SSE stream so no frames stream in background. */
  fun closeBrowserLive() {
    browserLiveStreamJob?.cancel()
    browserLiveStreamJob = null
    _state.update { current ->
      current.copy(
        browserLive = current.browserLive.copy(
          sheetOpen = false,
          connecting = false,
          frameBytes = null
        )
      )
    }
  }

  /** Reconnects the Browser Live View SSE stream. */
  fun reconnectBrowserLive() {
    _state.update { current ->
      current.copy(
        browserLive = current.browserLive.copy(
          connecting = true,
          error = null
        )
      )
    }
    startBrowserLiveStream()
  }

  private fun startBrowserLiveStream() {
    browserLiveStreamJob?.cancel()
    val activeThread = threadId
    browserLiveStreamJob = viewModelScope.launch {
      browserLiveClient.streamLive(activeThread).collect { event ->
        if (threadId != activeThread) return@collect
        _state.update { current ->
          val live = current.browserLive
          val nextLive = when (event) {
            is BrowserLiveEvent.StateUpdate -> {
              val blurred = event.privacyBlurred ?: live.privacyBlurred
              val active = event.sessionActive ?: live.sessionActive
              live.copy(
                connecting = false,
                sessionActive = active,
                sessionState = event.sessionState ?: live.sessionState,
                takeoverActive = event.takeoverActive ?: live.takeoverActive,
                privacyBlurred = blurred,
                privacyReason = when {
                  event.privacyReason != null -> event.privacyReason
                  event.privacyBlurred == false -> null
                  else -> live.privacyReason
                },
                frameBytes = if (blurred || !active) null else live.frameBytes,
                url = event.url ?: live.url,
                title = event.title ?: live.title,
                viewportWidth = event.viewportWidth ?: live.viewportWidth,
                viewportHeight = event.viewportHeight ?: live.viewportHeight,
                recentActions = event.recentActions?.takeLast(30) ?: live.recentActions,
                error = event.error
              )
            }
            is BrowserLiveEvent.Frame -> {
              val frame = event.frame
              live.copy(
                connecting = false,
                sessionActive = true,
                sessionState = event.sessionState ?: live.sessionState,
                privacyBlurred = frame.privacyBlurred,
                frameBytes = if (frame.privacyBlurred || frame.jpegBytes.isEmpty()) null else frame.jpegBytes,
                frameSeq = frame.seq,
                url = frame.url.ifBlank { live.url },
                title = frame.title.ifBlank { live.title },
                viewportWidth = frame.viewportWidth,
                viewportHeight = frame.viewportHeight,
                error = null
              )
            }
            is BrowserLiveEvent.Action -> {
              live.copy(recentActions = (live.recentActions + event.item).takeLast(30))
            }
            is BrowserLiveEvent.Error -> {
              live.copy(connecting = false, error = event.message)
            }
          }
          current.copy(browserLive = nextLive)
        }
      }
    }
  }

  /** Starts interactive Owner Takeover via POST /api/host/browser/live/control. */
  fun startBrowserTakeover() {
    if (_state.value.browserLive.busyAction) return
    val activeThread = threadId
    _state.update { it.copy(browserLive = it.browserLive.copy(busyAction = true, error = null)) }
    viewModelScope.launch {
      when (val result = browserLiveClient.control(activeThread, action = "start_takeover")) {
        is BrowserControlResult.Success -> {
          _state.update { current ->
            if (threadId != activeThread) return@update current
            current.copy(
              browserActive = true,
              browserHandoffId = result.handoff?.id ?: current.browserHandoffId,
              browserLive = current.browserLive.copy(
                busyAction = false,
                sessionActive = true,
                takeoverActive = true,
                sessionState = BrowserSessionState.OWNER_TAKEOVER,
                handoff = result.handoff ?: current.browserLive.handoff,
                error = null
              )
            )
          }
        }
        is BrowserControlResult.Failure -> {
          _state.update { current ->
            current.copy(
              browserLive = current.browserLive.copy(
                busyAction = false,
                error = result.message
              )
            )
          }
        }
      }
    }
  }

  /** Ends Owner Takeover / Handoff and resumes the agent via POST /api/host/browser/live/control. */
  fun endBrowserTakeover() {
    if (_state.value.browserLive.busyAction) return
    val activeThread = threadId
    val handoffId = _state.value.browserLive.handoff?.id ?: _state.value.browserHandoffId
    _state.update { it.copy(browserLive = it.browserLive.copy(busyAction = true, error = null)) }
    viewModelScope.launch {
      when (val result = browserLiveClient.control(activeThread, action = "end_takeover", handoffId = handoffId)) {
        is BrowserControlResult.Success -> {
          _state.update { current ->
            if (threadId != activeThread) return@update current
            current.copy(
              browserActive = false,
              browserHandoffId = null,
              browserLive = current.browserLive.copy(
                busyAction = false,
                takeoverActive = false,
                privacyBlurred = false,
                privacyReason = null,
                handoff = null,
                sessionState = result.sessionState ?: BrowserSessionState.AGENT_ACTING,
                error = null
              )
            )
          }
        }
        is BrowserControlResult.Failure -> {
          _state.update { current ->
            current.copy(
              browserLive = current.browserLive.copy(
                busyAction = false,
                error = result.message
              )
            )
          }
        }
      }
    }
  }

  /** Toggles server-side privacy blur on the live screencast via POST /api/host/browser/live/control. */
  fun toggleBrowserPrivacy() {
    if (_state.value.browserLive.busyAction) return
    val activeThread = threadId
    val nextPaused = !_state.value.browserLive.privacyBlurred
    val reason = if (nextPaused) "Frame paused and blurred by owner for credential entry." else null
    _state.update { it.copy(browserLive = it.browserLive.copy(busyAction = true, error = null)) }
    viewModelScope.launch {
      when (val result = browserLiveClient.control(activeThread, action = "privacy", paused = nextPaused, reason = reason)) {
        is BrowserControlResult.Success -> {
          _state.update { current ->
            if (threadId != activeThread) return@update current
            current.copy(
              browserLive = current.browserLive.copy(
                busyAction = false,
                privacyBlurred = nextPaused,
                privacyReason = reason,
                frameBytes = if (nextPaused) null else current.browserLive.frameBytes,
                error = null
              )
            )
          }
        }
        is BrowserControlResult.Failure -> {
          _state.update { current ->
            current.copy(
              browserLive = current.browserLive.copy(
                busyAction = false,
                error = result.message
              )
            )
          }
        }
      }
    }
  }

  /** Dispatches a single tap (mousePressed + mouseReleased) at remote Chromium viewport coords. */
  fun sendBrowserTap(x: Int, y: Int) {
    if (!canDispatchBrowserInput()) return
    val activeThread = threadId
    viewModelScope.launch {
      val pressRes = browserLiveClient.sendInput(
        activeThread,
        BrowserInputEvent.Mouse(type = "mousePressed", x = x, y = y, button = "left", clickCount = 1)
      )
      handleBrowserInputResult(activeThread, pressRes)
      val releaseRes = browserLiveClient.sendInput(
        activeThread,
        BrowserInputEvent.Mouse(type = "mouseReleased", x = x, y = y, button = "left", clickCount = 1)
      )
      handleBrowserInputResult(activeThread, releaseRes)
    }
  }

  /** Dispatches a wheel scroll gesture at remote Chromium viewport coords. */
  fun sendBrowserScroll(x: Int, y: Int, deltaX: Int, deltaY: Int) {
    if (!canDispatchBrowserInput()) return
    val activeThread = threadId
    viewModelScope.launch {
      val res = browserLiveClient.sendInput(
        activeThread,
        BrowserInputEvent.Wheel(x = x, y = y, deltaX = deltaX, deltaY = deltaY)
      )
      handleBrowserInputResult(activeThread, res)
    }
  }

  /** Dispatches text from the mobile takeover keyboard bar (never logged). */
  fun sendBrowserText(text: String) {
    if (text.isEmpty() || !canDispatchBrowserInput()) return
    val activeThread = threadId
    viewModelScope.launch {
      val res = browserLiveClient.sendInput(activeThread, BrowserInputEvent.Text(text))
      handleBrowserInputResult(activeThread, res)
    }
  }

  /** Dispatches a special key press (keyDown + keyUp) from the mobile takeover toolbar. */
  fun sendBrowserSpecialKey(key: BrowserSpecialKey) {
    if (!canDispatchBrowserInput()) return
    val activeThread = threadId
    viewModelScope.launch {
      val down = browserLiveClient.sendInput(
        activeThread,
        BrowserInputEvent.Key(
          type = "keyDown",
          key = key.key,
          code = key.code,
          virtualKeyCode = key.virtualKeyCode
        )
      )
      handleBrowserInputResult(activeThread, down)
      val up = browserLiveClient.sendInput(
        activeThread,
        BrowserInputEvent.Key(
          type = "keyUp",
          key = key.key,
          code = key.code,
          virtualKeyCode = key.virtualKeyCode
        )
      )
      handleBrowserInputResult(activeThread, up)
    }
  }

  private fun canDispatchBrowserInput(): Boolean {
    val live = _state.value.browserLive
    return live.sessionActive && (live.takeoverActive || live.handoff != null) && !live.privacyBlurred
  }

  private fun handleBrowserInputResult(activeThread: String, result: BrowserInputResult) {
    if (threadId != activeThread) return
    when (result) {
      is BrowserInputResult.Ok -> if (result.privacyBlurred) {
        _state.update { current ->
          current.copy(
            browserLive = current.browserLive.copy(
              privacyBlurred = true,
              privacyReason = "Credential field focused — live frame paused and blurred.",
              frameBytes = null
            )
          )
        }
      }
      is BrowserInputResult.Failure -> {
        _state.update { current ->
          current.copy(
            browserLive = current.browserLive.copy(
              error = result.message
            )
          )
        }
      }
    }
  }

  private var pushConnected: Boolean = false

  /** True when the fallback live thread polling coroutine is running. */
  internal val isLiveThreadPollingActive: Boolean
    get() = liveThreadSyncJob?.isActive == true

  /**
   * When UnifiedPush is connected, disable persistent 3s foreground thread polling
   * and rely on push-driven refreshes via [onPushEvent] (plus one-shot resume sync).
   */
  fun setPushConnected(connected: Boolean) {
    pushConnected = connected
    if (connected) {
      stopLiveThreadSync()
    }
  }

  /** Handles an incoming UnifiedPush payload by refreshing the active UI immediately. */
  fun onPushEvent(payload: PushMessagePayload) {
    AppDiagnostics.logBuffer.info("push", "received event type=${payload.type.ifBlank { "unknown" }}")
    syncNow()
    if (payload.type.equals("approval", ignoreCase = true)) {
      viewModelScope.launch { refreshApprovals() }
    }
  }

  /**
   * Starts ETag-conditional live polling of the currently open thread ONLY as a
   * fallback when UnifiedPush is not connected. Skips polling while a local SSE
   * stream is active (`state.busy == true`).
   */
  fun startLiveThreadSync() {
    if (pushConnected) {
      stopLiveThreadSync()
      return
    }
    if (liveThreadSyncJob?.isActive == true) return
    liveThreadSyncJob = viewModelScope.launch {
      while (true) {
        delay(LIVE_THREAD_SYNC_INTERVAL_MS)
        syncActiveThreadOnce()
      }
    }
  }

  /** Stops the foreground live thread sync loop (e.g. when the activity pauses). */
  fun stopLiveThreadSync() {
    liveThreadSyncJob?.cancel()
    liveThreadSyncJob = null
  }

  /** Removes one queued offline message from the durable outbox. */
  fun removeOfflineItem(id: String) {
    val updated = outboxStore.remove(id)
    _state.update { it.copy(offlineQueue = updated) }
  }

  /** Manually or automatically drains queued offline messages FIFO while preserving order on failure. */
  fun flushOfflineQueue() {
    if (flushingOutbox || _state.value.busy) return
    val snapshot = outboxStore.loadAll()
    if (snapshot.isEmpty()) {
      _state.update { it.copy(offlineQueue = emptyList(), offlineFlushing = false) }
      return
    }
    flushingOutbox = true
    AppDiagnostics.logBuffer.info("outbox", "flushing ${snapshot.size} queued item(s)")
    _state.update { it.copy(offlineFlushing = true, offlineQueue = snapshot) }
    viewModelScope.launch {
      try {
        for (item in snapshot) {
          var succeeded = false
          var failureMessage: String? = null
          repository.streamChat(
            threadId = item.threadId,
            userMessage = item.text,
            model = item.model,
            reasoningEffort = item.reasoningEffort,
            history = emptyList(),
            clientLocation = locationProvider.currentLocation()
          ).collect { event ->
            when (event) {
              is ChatEvent.Done -> succeeded = true
              is ChatEvent.Failure -> failureMessage = event.message
              else -> Unit
            }
          }
          if (succeeded) {
            val next = outboxStore.remove(item.id)
            _state.update { it.copy(offlineQueue = next) }
            if (item.threadId == threadId) {
              syncActiveThreadOnce()
            }
          } else if (isRetryableTransportFailure(failureMessage)) {
            val next = outboxStore.markAttemptFailed(item.id, failureMessage)
            _state.update { it.copy(offlineQueue = next) }
            break
          } else {
            val next = outboxStore.remove(item.id)
            _state.update {
              it.copy(
                offlineQueue = next,
                error = failureMessage ?: "Queued message rejected by server"
              )
            }
          }
        }
      } finally {
        flushingOutbox = false
        _state.update { it.copy(offlineFlushing = false, offlineQueue = outboxStore.loadAll()) }
      }
    }
  }

  /** Performs one immediate ETag-conditional sync of the active thread + approvals + recents. */
  fun syncNow() {
    viewModelScope.launch {
      syncActiveThreadOnce()
      refreshApprovals()
    }
    loadSessions()
    flushOfflineQueue()
  }

  internal suspend fun syncActiveThreadOnce() {
    val activeId = threadId
    if (_state.value.busy || activeId.isBlank() || activeId.startsWith("temp-") || !hasOpenedThread) {
      return
    }
    repository.syncThreadIfModified(activeId, lastThreadEtag)
      .onSuccess { result ->
        if (threadId != activeId || _state.value.busy) return@onSuccess
        if (result is OperatorRepository.ThreadSyncResult.Updated) {
          lastThreadEtag = result.etag
          val resolvedModel = result.detail.model?.takeIf { it.isNotBlank() }
          val resolvedEffort = result.detail.reasoningEffort?.takeIf { it in REASONING_EFFORTS }
          _state.update { current ->
            if (threadId != activeId || current.busy) current
            else current.copy(
              messages = result.detail.messages.map { storedMessageToBubble(it) },
              model = resolvedModel ?: current.model,
              reasoningEffort = resolvedEffort ?: current.reasoningEffort
            )
          }
        }
      }
  }
  override fun onCleared() {
    super.onCleared()
    browserLiveStreamJob?.cancel()
    voiceErrorClearJob?.cancel()
    liveThreadSyncJob?.cancel()
    voiceSteer.stop()
  }

  companion object {
    private const val VOICE_ERROR_AUTO_DISMISS_MS = 4_500L
    private const val LIVE_THREAD_SYNC_INTERVAL_MS = 3_000L
    private const val MAX_CHAT_HISTORY_MESSAGES = 40
  }
}
