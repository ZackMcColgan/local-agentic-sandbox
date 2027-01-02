package com.operator.android

import android.Manifest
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
import com.operator.android.data.Approval

/**
 * Slice 4 notifications: every operator-facing event becomes a system notification.
 * Three channels, created up front from [OperatorApplication.onCreate]:
 *  - operator-approvals (HIGH): approval needed -> "Approve once" / "Not now" actions
 *    wired to the approvals API (POST /api/host/approvals).
 *  - operator-progress (LOW): live progress while a run is busy -> Steer / Stop actions.
 *  - operator-messages (DEFAULT): message complete with a reply preview, build complete
 *    with "Open Thread View" and "PR" actions.
 */
class Notifications(
  private val context: Context,
  private val onApprove: (String) -> Unit,
  private val onStop: (String) -> Unit,
  private val clock: () -> Long = { System.currentTimeMillis() }
) {
  private val manager: NotificationManager
    get() = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

  private val handler = Handler(Looper.getMainLooper())

  /** Wall-clock millis of the last progress repost; drives the [PROGRESS_THROTTLE_MS] gate. */
  private var lastProgressPostMs = 0L

  /** Accumulated progress text for the active run so reposts show a readable summary. */
  private val progressSummary = StringBuilder()

  /** Creates all channels; safe to call repeatedly (createNotificationChannel is idempotent). */
  fun ensureChannels() {
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_APPROVALS, "Approvals", NotificationManager.IMPORTANCE_HIGH).apply {
        description = "Tool approvals waiting for operator decision"
      }
    )
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_PROGRESS, "Live progress", NotificationManager.IMPORTANCE_LOW).apply {
        description = "Ongoing run progress with Steer and Stop"
      }
    )
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_MESSAGES, "Messages", NotificationManager.IMPORTANCE_DEFAULT).apply {
        description = "Message and build completion notices"
      }
    )
  }

  /** Notification id used for approval notices; the "Not now" tap cancels it. */
  fun approvalNotificationId(approval: Approval): Int = approval.id.hashCode()

  /** Approval needed: Approve once -> approvals API; Not now -> dismiss the notice. */
  fun approval(
    approval: Approval,
    onNotNow: (String) -> Unit = { cancel(it.hashCode()) }
  ) {
    if (!granted()) return
    val approveIntent = actionIntent("approve", approval.id)
    val notNowIntent = actionIntent("notnow", approval.id)
    val summary = approval.riskReason.ifBlank { "Awaiting decision in Operator" }
    val notification = NotificationCompat.Builder(context, CHANNEL_APPROVALS)
      .setSmallIcon(android.R.drawable.ic_dialog_alert)
      .setContentTitle("Approval: ${approval.tool}")
      .setContentText(summary)
      .setStyle(NotificationCompat.BigTextStyle().bigText(summary))
      .setContentIntent(openThread(approval.threadId))
      .setAutoCancel(true)
      .addAction(android.R.drawable.ic_menu_view, "Approve once", approveIntent)
      .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Not now", notNowIntent)
      .build()
    handler.post { manager.notify(approval.id.hashCode(), notification) }
  }

  /** Live progress while the run is busy; replaced in place so the shade stays tidy. */
  fun progressStarted(threadId: String) {
    if (!granted()) return
    progressSummary.setLength(0)
    lastProgressPostMs = clock()
    val notification = NotificationCompat.Builder(context, CHANNEL_PROGRESS)
      .setSmallIcon(android.R.drawable.ic_menu_info_details)
      .setContentTitle("Operator is working")
      .setContentText("Streaming response…")
      .setContentIntent(openThread(threadId))
      .setOngoing(true)
      .setAutoCancel(false)
      .setOnlyAlertOnce(true)
      .addAction(android.R.drawable.ic_menu_edit, "Steer", openThread(threadId))
      .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopIntent(threadId))
      .build()
    handler.post { manager.notify(PROGRESS_NOTIFICATION_ID, notification) }
  }

  /**
   * Keeps the progress notification fresh as streamed text arrives, reposted at most
   * once every [PROGRESS_THROTTLE_MS] so a fast token stream cannot flood the shade.
   */
  fun progressUpdated(threadId: String, streamed: String) {
    if (!granted()) return
    if (streamed.isNotEmpty()) {
      progressSummary.append(streamed)
      if (progressSummary.length > PROGRESS_BUFFER_MAX_CHARS) {
        progressSummary.delete(0, progressSummary.length - PROGRESS_BUFFER_MAX_CHARS)
      }
    }
    val now = clock()
    if (now - lastProgressPostMs < PROGRESS_THROTTLE_MS) return
    lastProgressPostMs = now
    val normalized = progressSummary.toString().replace(Regex("\\s+"), " ").trim()
    val preview = if (normalized.length <= PROGRESS_PREVIEW_CHARS) {
      normalized
    } else {
      "…" + normalized.takeLast(PROGRESS_PREVIEW_CHARS - 1).trimStart()
    }
    val notification = NotificationCompat.Builder(context, CHANNEL_PROGRESS)
      .setSmallIcon(android.R.drawable.ic_menu_info_details)
      .setContentTitle("Operator is working")
      .setContentText(preview.ifBlank { "Streaming response…" })
      .setContentIntent(openThread(threadId))
      .setOngoing(true)
      .setAutoCancel(false)
      .setOnlyAlertOnce(true)
      .addAction(android.R.drawable.ic_menu_edit, "Steer", openThread(threadId))
      .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopIntent(threadId))
      .build()
    handler.post { manager.notify(PROGRESS_NOTIFICATION_ID, notification) }
  }

  /** Run finished: clears the ongoing progress notification. */
  fun progressFinished() {
    progressSummary.setLength(0)
    handler.post { manager.cancel(PROGRESS_NOTIFICATION_ID) }
  }

  /**
   * Exactly one completion notice per run: [buildComplete] (with the PR link) when the
   * server published a pull-request URL, otherwise [messageComplete] with the reply preview.
   * The ongoing progress notice is cleared in both cases.
   */
  fun completion(threadId: String, reply: String, prUrl: String?) {
    progressFinished()
    if (prUrl != null) buildComplete(threadId, prUrl) else messageComplete(threadId, reply)
  }

  /**
   * Message complete with a reply preview; tapping opens the thread that produced it.
   */
  fun messageComplete(threadId: String, reply: String) {
    if (!granted()) return
    val preview = reply.take(PROGRESS_PREVIEW_CHARS).replace('\n', ' ').trim()
    val notification = NotificationCompat.Builder(context, CHANNEL_MESSAGES)
      .setSmallIcon(android.R.drawable.ic_dialog_email)
      .setContentTitle("Response ready")
      .setContentText(preview.ifBlank { "Open the thread to read the reply." })
      .setContentIntent(openThread(threadId))
      .setAutoCancel(true)
      .build()
    handler.post { manager.notify(threadId.hashCode(), notification) }
  }

  /** Build complete with Open Thread View and a PR action deep-linking to [prUrl]. */
  fun buildComplete(threadId: String, prUrl: String) {
    if (!granted()) return
    val openIntent = PendingIntent.getActivity(
      context,
      threadId.hashCode(),
      Intent(context, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
        putExtra(MainActivity.EXTRA_THREAD_ID, threadId)
      },
      PENDING_INTENT_FLAGS
    )
    val prIntent = PendingIntent.getActivity(
      context,
      threadId.hashCode() + 1,
      Intent(Intent.ACTION_VIEW, android.net.Uri.parse(prUrl)),
      PENDING_INTENT_FLAGS
    )
    val notification = NotificationCompat.Builder(context, CHANNEL_MESSAGES)
      .setSmallIcon(android.R.drawable.ic_menu_manage)
      .setContentTitle("Build complete")
      .setContentText("Open the thread view or review the pull request.")
      .setContentIntent(openIntent)
      .setAutoCancel(true)
      .addAction(android.R.drawable.ic_menu_view, "Open Thread View", openIntent)
      .addAction(android.R.drawable.ic_menu_view, "PR", prIntent)
      .build()
    handler.post { manager.notify(threadId.hashCode() + 2, notification) }
  }

  /** Attention needed (blocked / needs_input): high-visibility notice deep-linking to the thread. */
  fun attentionNeeded(threadId: String, title: String, status: String) {
    if (!granted()) return
    val label = title.trim().ifBlank { threadId }.take(PROGRESS_PREVIEW_CHARS)
    val detail = if (status.equals("blocked", ignoreCase = true)) {
      "Run is blocked and needs your input."
    } else {
      "Operator is waiting for your input."
    }
    val notification = NotificationCompat.Builder(context, CHANNEL_APPROVALS)
      .setSmallIcon(android.R.drawable.ic_dialog_alert)
      .setContentTitle("Needs attention: $label")
      .setContentText(detail)
      .setContentIntent(openThread(threadId))
      .setAutoCancel(true)
      .build()
    handler.post { manager.notify("attn:$threadId".hashCode(), notification) }
  }

  /** Ongoing silent notification used by [BackgroundSyncService] while keeping live sync active. */
  fun buildBackgroundSyncNotification(activeRuns: Int): android.app.Notification {
    val text = when {
      activeRuns == 1 -> "1 active run · watching for approvals & replies"
      activeRuns > 1 -> "$activeRuns active runs · watching for approvals & replies"
      else -> "Connected · watching for approvals & replies"
    }
    return NotificationCompat.Builder(context, CHANNEL_PROGRESS)
      .setSmallIcon(android.R.drawable.ic_menu_info_details)
      .setContentTitle("Sandy live sync")
      .setContentText(text)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setContentIntent(
        PendingIntent.getActivity(
          context,
          BACKGROUND_SYNC_NOTIFICATION_ID,
          Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
          },
          PENDING_INTENT_FLAGS
        )
      )
      .build()
  }

  fun cancel(id: Int) {
    handler.post { manager.cancel(id) }
  }

  private fun granted(): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
      context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
        PackageManager.PERMISSION_GRANTED

  /** A PendingIntent that fires an action at [NotificationActionReceiver] with [id] as extra. */
  private fun actionIntent(action: String, id: String): PendingIntent {
    val intent = Intent(context, NotificationActionReceiver::class.java)
      .setAction("${BuildConfig.APPLICATION_ID}.action.$action")
      .putExtra(MainActivity.EXTRA_ACTION_ID, id)
    return PendingIntent.getBroadcast(context, "${action}:${id}".hashCode(), intent, PENDING_INTENT_FLAGS)
  }

  /**
   * "Stop" carries the thread id in its own extra so [NotificationActionReceiver]
   * aborts the right run even if the app process died before the callbacks exist.
   */
  private fun stopIntent(threadId: String): PendingIntent {
    val intent = Intent(context, NotificationActionReceiver::class.java)
      .setAction("${BuildConfig.APPLICATION_ID}.action.stop")
      .putExtra(MainActivity.EXTRA_THREAD_ID, threadId)
    return PendingIntent.getBroadcast(
      context,
      "stop:${threadId}".hashCode(),
      intent,
      PENDING_INTENT_FLAGS
    )
  }

  /** Tapping a notification body: opens the app on the thread that raised it. */
  private fun openThread(threadId: String): PendingIntent =
    PendingIntent.getActivity(
      context,
      threadId.hashCode(),
      Intent(context, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP
        putExtra(MainActivity.EXTRA_THREAD_ID, threadId)
      },
      PENDING_INTENT_FLAGS
    )

  companion object {
    const val CHANNEL_APPROVALS = "operator-approvals"
    const val CHANNEL_PROGRESS = "operator-progress"
    const val CHANNEL_MESSAGES = "operator-messages"
    const val PROGRESS_NOTIFICATION_ID = 1_001
    const val BACKGROUND_SYNC_NOTIFICATION_ID = 1_002
    private const val PROGRESS_PREVIEW_CHARS = 80
    private const val PROGRESS_BUFFER_MAX_CHARS = 240
    const val PROGRESS_THROTTLE_MS = 2_000L
    private const val PENDING_INTENT_FLAGS =
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
  }
}