package com.operator.android

import android.app.Application
import com.operator.android.data.AppDiagnostics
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

  /** Live sync coordinator for foreground `/api/threads` + `/api/host/approvals` polling. */
  lateinit var liveSyncManager: LiveSyncManager
    private set

  /** Local-first UnifiedPush connector manager (self-hosted ntfy). */
  lateinit var pushRegistrationManager: PushRegistrationManager
    private set

  /** Coroutine scope for fire-and-forget notification action calls. */
  val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

  override fun onCreate() {
    super.onCreate()
    installCrashBreadcrumbHandler()
    AppDiagnostics.logBuffer.info("app", "OperatorApplication created (v${BuildConfig.VERSION_NAME}, build ${BuildConfig.VERSION_CODE})")
    val settings = OperatorSettings(applicationContext)
    repository = OperatorRepository(settings)
    notifications = Notifications(
      context = this,
      onApprove = { approvalId -> scope.launch { repository.decideApproval(approvalId, approved = true) } },
      onStop = { threadId -> scope.launch { repository.stopTurn(threadId) } }
    )
    notifications.ensureChannels()
    liveSyncManager = LiveSyncManager(
      repository = repository,
      notifications = notifications,
      scope = scope
    )
    pushRegistrationManager = PushRegistrationManager(
      context = this,
      settings = settings,
      repository = repository,
      scope = scope
    )
  }

  private fun installCrashBreadcrumbHandler() {
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
      AppDiagnostics.logBuffer.error(
        "crash",
        "${thread.name}: ${throwable.javaClass.simpleName}: ${throwable.message.orEmpty()}"
      )
      previous?.uncaughtException(thread, throwable)
    }
  }
}