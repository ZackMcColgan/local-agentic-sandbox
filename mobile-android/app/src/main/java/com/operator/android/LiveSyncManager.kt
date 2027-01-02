package com.operator.android

import com.operator.android.data.Approval
import com.operator.android.data.OperatorRepository
import com.operator.android.data.Session
import com.operator.android.ui.isRunningStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** Operator-facing notification events emitted by [SyncDiffEngine] on server state transitions. */
sealed class SyncNotificationEvent {
  data class NewApproval(val approval: Approval) : SyncNotificationEvent()
  data class ThreadFinished(val session: Session) : SyncNotificationEvent()
  data class ThreadNeedsAttention(val session: Session) : SyncNotificationEvent()
}

/** Snapshot of the live sync loop's health and active run count. */
data class LiveSyncStatus(
  val connected: Boolean = false,
  val activeRuns: Int = 0,
  val pendingApprovals: Int = 0,
  val lastSyncAtMs: Long = 0L
)

/**
 * Pure, unit-testable state differ for background & foreground live sync.
 * The first snapshot seeds the baseline without spamming historical notifications;
 * subsequent snapshots emit events only on real transitions (new approvals,
 * running -> settled thread completions, or transitions into blocked/needs_input).
 */
class SyncDiffEngine {
  private var initialized: Boolean = false
  private val seenStatuses = mutableMapOf<String, String>()
  private val seenApprovalIds = mutableSetOf<String>()

  fun diff(sessions: List<Session>, approvals: List<Approval>): List<SyncNotificationEvent> {
    if (!initialized) {
      initialized = true
      sessions.forEach { seenStatuses[it.id] = it.status }
      approvals.forEach { seenApprovalIds.add(it.id) }
      return emptyList()
    }

    val events = mutableListOf<SyncNotificationEvent>()

    val currentApprovalIds = approvals.map { it.id }.toSet()
    for (approval in approvals) {
      if (seenApprovalIds.add(approval.id)) {
        events.add(SyncNotificationEvent.NewApproval(approval))
      }
    }
    // Prune resolved approvals so a future distinct approval id is tracked cleanly.
    seenApprovalIds.retainAll(currentApprovalIds)

    for (session in sessions) {
      val prevStatus = seenStatuses[session.id]
      val nextStatus = session.status
      seenStatuses[session.id] = nextStatus

      if (prevStatus == null || prevStatus.equals(nextStatus, ignoreCase = true)) continue

      val wasRunning = isRunningStatus(prevStatus)
      val isNowAttention = nextStatus.equals("needs_input", ignoreCase = true) ||
        nextStatus.equals("blocked", ignoreCase = true)
      val isNowRunning = isRunningStatus(nextStatus)

      when {
        isNowAttention -> events.add(SyncNotificationEvent.ThreadNeedsAttention(session))
        wasRunning && !isNowRunning -> events.add(SyncNotificationEvent.ThreadFinished(session))
      }
    }

    return events
  }

  fun reset() {
    initialized = false
    seenStatuses.clear()
    seenApprovalIds.clear()
  }
}

/**
 * Coordinates periodic polling of `/api/threads` and `/api/host/approvals`,
 * emits [LiveSyncStatus] updates, and dispatches system notifications through
 * [Notifications] whenever background runs finish or request approval.
 */
class LiveSyncManager(
  private val repository: OperatorRepository,
  private val notifications: Notifications,
  private val scope: CoroutineScope,
  private val clock: () -> Long = { System.currentTimeMillis() }
) {
  private val diffEngine = SyncDiffEngine()
  private val _status = MutableStateFlow(LiveSyncStatus())
  val status: StateFlow<LiveSyncStatus> = _status.asStateFlow()

  private val _sessions = MutableStateFlow<List<Session>>(emptyList())
  val sessions: StateFlow<List<Session>> = _sessions.asStateFlow()

  private var pollJob: Job? = null
  private var intervalMs: Long = FOREGROUND_POLL_MS
  private var pushConnected: Boolean = false

  /** True while persistent fallback polling is active. */
  val isPollingActive: Boolean
    get() = pollJob?.isActive == true

  /**
   * Switches between push-first (no persistent polling) and fallback polling.
   * When UnifiedPush is connected, any running polling loop is cancelled immediately.
   */
  fun setPushConnected(connected: Boolean) {
    pushConnected = connected
    if (connected) {
      stopPolling()
    }
  }

  /**
   * Runs an immediate one-shot sync on foreground resume.
   * Only starts fallback polling when UnifiedPush is not connected.
   */
  fun startForegroundSync(
    pollIntervalMs: Long = FOREGROUND_POLL_MS,
    onActiveRunsChanged: ((Int) -> Unit)? = null
  ) {
    intervalMs = pollIntervalMs.coerceAtLeast(MIN_POLL_MS)
    if (pushConnected) {
      stopPolling()
      scope.launch { runCatching { syncOnce(onActiveRunsChanged) } }
      return
    }
    startPolling(pollIntervalMs, onActiveRunsChanged)
  }

  /** Triggers an immediate event-driven sync when a UnifiedPush message arrives. */
  fun onPushEvent(onActiveRunsChanged: ((Int) -> Unit)? = null) {
    scope.launch { runCatching { syncOnce(onActiveRunsChanged) } }
  }

  /** Runs one poll cycle immediately and dispatches any transition notifications. */
  suspend fun syncOnce(onActiveRunsChanged: ((Int) -> Unit)? = null): LiveSyncStatus {
    val sessionsResult = repository.fetchSessions(limit = 50)
    val approvalsResult = repository.fetchApprovals(threadId = null)

    if (sessionsResult.isFailure && approvalsResult.isFailure) {
      val offline = _status.value.copy(connected = false)
      _status.value = offline
      return offline
    }

    val latestSessions = sessionsResult.getOrElse { _sessions.value }
    val latestApprovals = approvalsResult.getOrElse { emptyList() }
    _sessions.value = latestSessions

    val events = diffEngine.diff(latestSessions, latestApprovals)
    for (event in events) {
      when (event) {
        is SyncNotificationEvent.NewApproval -> notifications.approval(event.approval)
        is SyncNotificationEvent.ThreadNeedsAttention ->
          notifications.attentionNeeded(event.session.id, event.session.title, event.session.status)
        is SyncNotificationEvent.ThreadFinished -> {
          val label = event.session.title.ifBlank { event.session.id }
          val summary = if (event.session.status.equals("failed", ignoreCase = true)) {
            "Run failed: $label"
          } else {
            "Finished: $label"
          }
          notifications.messageComplete(event.session.id, summary)
        }
      }
    }

    val activeRuns = latestSessions.count { isRunningStatus(it.status) }
    val nextStatus = LiveSyncStatus(
      connected = true,
      activeRuns = activeRuns,
      pendingApprovals = latestApprovals.size,
      lastSyncAtMs = clock()
    )
    _status.value = nextStatus
    onActiveRunsChanged?.invoke(activeRuns)
    return nextStatus
  }

  /** Starts (or updates interval of) the repeating sync loop when push is unavailable. */
  fun startPolling(
    pollIntervalMs: Long = FOREGROUND_POLL_MS,
    onActiveRunsChanged: ((Int) -> Unit)? = null
  ) {
    intervalMs = pollIntervalMs.coerceAtLeast(MIN_POLL_MS)
    if (pushConnected) {
      stopPolling()
      scope.launch { runCatching { syncOnce(onActiveRunsChanged) } }
      return
    }
    if (pollJob?.isActive == true) return
    pollJob = scope.launch {
      while (isActive) {
        runCatching { syncOnce(onActiveRunsChanged) }
        delay(intervalMs)
      }
    }
  }

  /** Updates polling cadence without cancelling the active coroutine. */
  fun setPollInterval(pollIntervalMs: Long) {
    intervalMs = pollIntervalMs.coerceAtLeast(MIN_POLL_MS)
  }

  fun stopPolling() {
    pollJob?.cancel()
    pollJob = null
  }

  companion object {
    const val FOREGROUND_POLL_MS = 5_000L
    const val BACKGROUND_POLL_MS = 15_000L
    private const val MIN_POLL_MS = 2_000L
  }
}
