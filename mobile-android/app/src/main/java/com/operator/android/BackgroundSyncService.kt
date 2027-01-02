package com.operator.android

import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Lightweight foreground data-sync service that keeps [LiveSyncManager] polling
 * `/api/threads` and `/api/host/approvals` while the app is backgrounded so
 * approval prompts and run completions surface promptly as system notifications.
 */
class BackgroundSyncService : Service() {

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      stopSelf()
      return START_NOT_STICKY
    }
    val app = application as OperatorApplication
    val initialRuns = app.liveSyncManager.status.value.activeRuns
    val notification = app.notifications.buildBackgroundSyncNotification(initialRuns)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(
        Notifications.BACKGROUND_SYNC_NOTIFICATION_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
      )
    } else {
      startForeground(Notifications.BACKGROUND_SYNC_NOTIFICATION_ID, notification)
    }

    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    app.liveSyncManager.setPollInterval(LiveSyncManager.BACKGROUND_POLL_MS)
    app.liveSyncManager.startPolling(LiveSyncManager.BACKGROUND_POLL_MS) { activeRuns ->
      manager.notify(
        Notifications.BACKGROUND_SYNC_NOTIFICATION_ID,
        app.notifications.buildBackgroundSyncNotification(activeRuns)
      )
    }
    return START_STICKY
  }

  override fun onDestroy() {
    super.onDestroy()
    val app = application as? OperatorApplication ?: return
    app.liveSyncManager.setPollInterval(LiveSyncManager.FOREGROUND_POLL_MS)
  }

  companion object {
    const val ACTION_START = "com.operator.android.action.START_SYNC"
    const val ACTION_STOP = "com.operator.android.action.STOP_SYNC"

    fun start(context: Context) {
      val intent = Intent(context, BackgroundSyncService::class.java).setAction(ACTION_START)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, BackgroundSyncService::class.java))
    }
  }
}
