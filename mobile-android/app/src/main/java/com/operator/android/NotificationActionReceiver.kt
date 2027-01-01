package com.operator.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.launch

/**
 * Handles notification action taps: "Approve once" POSTs the approvals API,
 * "Not now" just dismisses the notice, and "Stop" aborts the run server-side.
 * Uses [goAsync] for network-backed actions so the system keeps the receiver
 * alive until the API call completes.
 */
class NotificationActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val app = context.applicationContext as OperatorApplication
    val approvalId = intent.getStringExtra(MainActivity.EXTRA_ACTION_ID).orEmpty()
    when (intent.action) {
      "com.operator.android.action.approve" -> {
        if (approvalId.isNotBlank()) {
          app.notifications.cancel(approvalId.hashCode())
          val pending = goAsync()
          app.scope.launch {
            try {
              app.repository.decideApproval(approvalId, approved = true)
            } finally {
              pending.finish()
            }
          }
        }
      }
      "com.operator.android.action.stop" -> {
        val threadId = intent.getStringExtra(MainActivity.EXTRA_THREAD_ID).orEmpty()
        if (threadId.isNotBlank()) {
          app.notifications.cancel(Notifications.PROGRESS_NOTIFICATION_ID)
          val pending = goAsync()
          app.scope.launch {
            try {
              app.repository.stopTurn(threadId)
            } finally {
              pending.finish()
            }
          }
        }
      }
      "com.operator.android.action.notnow" ->
        if (approvalId.isNotBlank()) app.notifications.cancel(approvalId.hashCode())
    }
  }
}
