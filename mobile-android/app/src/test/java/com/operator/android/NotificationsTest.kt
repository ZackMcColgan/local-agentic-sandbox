package com.operator.android

import android.Manifest
import android.app.Application
import android.app.NotificationManager
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.operator.android.data.Approval
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNotificationManager

/**
 * Slice 4 notifications on Robolectric: one completion notice per run (message-complete
 * unless the server published a PR url, then build-complete), progress cleared on failure,
 * progress reposts throttled to two seconds, and approval taps dismissing the notice.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NotificationsTest {

  private fun notifications(clock: () -> Long = { 0L }): Notifications {
    val context: Context = ApplicationProvider.getApplicationContext()
    shadowOf(context as android.app.Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    val notifications = Notifications(context, onApprove = {}, onStop = {}, clock = clock)
    notifications.ensureChannels()
    return notifications
  }

  private fun manager(context: Context): ShadowNotificationManager =
    shadowOf(context.getSystemService(NotificationManager::class.java))

  private fun idle() {
    shadowOf(android.os.Looper.getMainLooper()).idle()
  }

  @Test fun approvalNoticeWiresApproveAndNotNow() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val notifications = notifications()
    notifications.approval(
      Approval(id = "a1", threadId = "t1", tool = "shell", riskReason = "git push", targetDomain = null)
    )
    idle()
    val posted = manager(context).allNotifications
    assertEquals(1, posted.size)
    val labels = posted[0].actions
      .map { action -> action.title.toString() }
    assertTrue(labels.any { label -> label == "Approve once" })
    assertTrue(labels.any { label -> label == "Not now" })
    assertEquals("Approval: shell", posted[0].extras.getString("android.title"))
  }

  @Test fun notNowDismissesApprovalNotice() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val notifications = notifications()
    notifications.approval(
      Approval(id = "a1", threadId = "t1", tool = "shell", riskReason = "git push", targetDomain = null)
    )
    idle()
    assertEquals(1, manager(context).allNotifications.size)
    notifications.cancel("a1".hashCode())
    idle()
    assertEquals(0, manager(context).allNotifications.size)
  }

  @Test fun buildCompleteCarriesOpenThreadAndViewPrActions() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val notifications = notifications()
    notifications.buildComplete(threadId = "t1", prUrl = "https://github.com/org/repo/pull/401")
    idle()
    val posted = manager(context).allNotifications
    assertEquals(1, posted.size)
    val titles = posted[0].actions.map { action -> action.title.toString() }
    assertEquals(listOf("Open Thread View", "PR"), titles)
  }

  @Test fun messageCompletePreviewsReply() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val notifications = notifications()
    notifications.messageComplete(threadId = "t1", reply = "Build green, PR ready to review")
    idle()
    val posted = manager(context).allNotifications
    assertEquals("Build green, PR ready to review", posted[0].extras.getString("android.text"))
  }

  @Test fun completionEmitsExactlyOneNoticePreferingBuildCompleteWithPrUrl() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val notifications = notifications()
    notifications.progressStarted("t1")
    idle()
    assertEquals(1, manager(context).allNotifications.size)
    notifications.completion(threadId = "t1", reply = "done", prUrl = "https://github.com/org/repo/pull/9")
    idle()
    val posted = manager(context).allNotifications
    assertEquals(1, posted.size)
    assertEquals("Build complete", posted[0].extras.getString("android.title"))
  }

  @Test fun completionWithoutPrUrlEmitsMessageCompleteOnly() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val notifications = notifications()
    notifications.progressStarted("t1")
    idle()
    notifications.completion(threadId = "t1", reply = "all green", prUrl = null)
    idle()
    val posted = manager(context).allNotifications
    assertEquals(1, posted.size)
    assertEquals("Response ready", posted[0].extras.getString("android.title"))
    assertEquals("all green", posted[0].extras.getString("android.text"))
  }

  @Test fun failureClearsProgressNotification() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val notifications = notifications()
    notifications.progressStarted("t1")
    idle()
    assertEquals(1, manager(context).allNotifications.size)
    notifications.progressFinished()
    idle()
    assertEquals(0, manager(context).allNotifications.size)
  }

  @Test fun progressRepostsThrottledToTwoSeconds() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    var now = 0L
    val notifications = notifications(clock = { now })
    notifications.progressStarted("t1")
    idle()
    now = 500
    notifications.progressUpdated("t1", "token burst ")
    idle()
    assertEquals(1, manager(context).allNotifications.size)
    now = Notifications.PROGRESS_THROTTLE_MS
    notifications.progressUpdated("t1", "more tokens")
    idle()
    val posted = manager(context).allNotifications
    assertEquals(1, posted.size)
    assertEquals("token burst more tokens", posted[0].extras.getString("android.text"))
  }
}