package com.operator.android

import android.app.Application
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class OperatorApplication : Application() {
  lateinit var repository: OperatorRepository
    private set

  /**
   * Slice 4 notifications: channels are created at startup and all operator-facing
   * events (approvals, live progress, message/build completion) flow through here.
   * "Approve once" posts to the approvals API and "Stop" aborts the run, both from
   * [NotificationActionReceiver] via the callbacks wired below.
   */
  lateinit var notifications: Notifications
    private set

  /** Coroutine scope for fire-and-forget notification action calls. */
  val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

  override fun onCreate() {
    super.onCreate()
    val settings = OperatorSettings(applicationContext)
    repository = OperatorRepository(settings)
    notifications = Notifications(
      context = this,
      onApprove = { approvalId -> scope.launch { repository.decideApproval(approvalId, approved = true) } },
      onStop = { threadId -> scope.launch { repository.stopTurn(threadId) } }
    )
    notifications.ensureChannels()
  }
}