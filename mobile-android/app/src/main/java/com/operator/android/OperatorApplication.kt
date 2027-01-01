package com.operator.android

import android.Manifest
import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings

class OperatorApplication : Application() {
  lateinit var repository: OperatorRepository
    private set

  override fun onCreate() {
    super.onCreate()
    val settings = OperatorSettings(applicationContext)
    repository = OperatorRepository(settings)
  }

  /**
   * Slice 2 notifications: a live approval surfaced over the chat stream becomes a
   * system notification so the operator sees it even when the app is backgrounded.
   * Approval decisions stay inside the app; the notification only alerts.
   */
  fun notifyApproval(approvalId: String, tool: String, riskReason: String) {
    if (
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
        checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
      return // user has not granted notifications; approvals stay in-app
    }
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val channel = NotificationChannel(CHANNEL_APPROVALS, "Approvals", NotificationManager.IMPORTANCE_HIGH).apply {
      description = "Tool approvals waiting for operator decision"
    }
    manager.createNotificationChannel(channel)
    val open = PendingIntent.getActivity(
      this,
      0,
      Intent(this, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
      },
      PendingIntent.FLAG_IMMUTABLE
    )
    val summary = riskReason.ifBlank { "Awaiting decision in Operator" }
    val notification = NotificationCompat.Builder(this, CHANNEL_APPROVALS)
      .setSmallIcon(android.R.drawable.ic_dialog_alert)
      .setContentTitle("Approval: $tool")
      .setContentText(summary)
      .setStyle(NotificationCompat.BigTextStyle().bigText(summary))
      .setContentIntent(open)
      .setAutoCancel(true)
      .build()
    Handler(Looper.getMainLooper()).post {
      manager.notify(approvalId.hashCode(), notification)
    }
  }

  private companion object {
    const val CHANNEL_APPROVALS = "operator-approvals"
  }
}