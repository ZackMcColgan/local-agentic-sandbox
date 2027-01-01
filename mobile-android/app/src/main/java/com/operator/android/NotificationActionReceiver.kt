package com.operator.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.launch

/**
 * Handles notification action taps: "Approve once" POSTs the approvals API,
 * "Not now" just dismisses the notice, and "Stop" aborts the run server-side.
 * Every tap also cancels its notice so the action reads as decided and the
 * shade stays tidy; API calls run in the app's long-lived scope.
 */
class NotificationActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val app = context.applicationContext as OperatorApplication
    val approvalId = intent.getStringExtra(MainActivity.EXTRA_ACTION_ID).orEmpty()
    when (intent.action) {
      "com.operator.android.action.approve" -> {
        if (approvalId.isNotBlank()) {
          app.notifications.cancel(approvalId.hashCode())
          app.scope.launch { app.repository.decideApproval(approvalId, approved = true) }
        }
      }
      "com.operator.android.action.stop" -> {
        // "Stop" carries the thread id so it aborts the right run even if the app died.
        val threadId = intent.getStringExtra(MainActivity.EXTRA_THREAD_ID).orEmpty()
        if (threadId.isNotBlank()) {
          app.notifications.cancel(Notifications.PROGRESS_NOTIFICATION_ID)
          app.scope.launch { app.repository.stopTurn(threadId) }
        }
      }
      "com.operator.android.action.notnow" ->
        if (approvalId.isNotBlank()) app.notifications.cancel(approvalId.hashCode())
    }
  }
}