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
 * Slice 4 notifications on Robolectric: verifies the approval notice carries the
 * Approve once / Not now actions and the build-complete notice the thread/PR actions.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class NotificationsTest {

  private fun notifications(): Notifications {
    val context: Context = ApplicationProvider.getApplicationContext()
    shadowOf(context as android.app.Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    val notifications = Notifications(context, onApprove = {}, onStop = {})
    notifications.ensureChannels()
    return notifications
  }

  private fun manager(context: Context): ShadowNotificationManager =
    shadowOf(context.getSystemService(NotificationManager::class.java))

  @Test fun approvalNoticeWiresApproveAndNotNow() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val notifications = notifications()
    notifications.approval(
      Approval(id = "a1", threadId = "t1", tool = "shell", riskReason = "git push", targetDomain = null)
    )
    shadowOf(android.os.Looper.getMainLooper()).idle()
    val posted = manager(context).allNotifications
    assertEquals(1, posted.size)
    val labels = posted[0].actions
      .map { action -> action.title.toString() }
    assertTrue(labels.any { label -> label == "Approve once" })
    assertTrue(labels.any { label -> label == "Not now" })
    assertEquals("Approval: shell", posted[0].extras.getString("android.title"))
  }

  @Test fun buildCompleteCarriesOpenThreadAndViewPrActions() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val notifications = notifications()
    notifications.buildComplete(threadId = "t1")
    shadowOf(android.os.Looper.getMainLooper()).idle()
    val posted = manager(context).allNotifications
    assertEquals(1, posted.size)
    val titles = posted[0].actions.map { action -> action.title.toString() }
    assertEquals(listOf("Open Thread View", "PR"), titles)
  }

  @Test fun messageCompletePreviewsReply() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val notifications = notifications()
    notifications.messageComplete(threadId = "t1", reply = "Build green, PR ready to review")
    shadowOf(android.os.Looper.getMainLooper()).idle()
    val posted = manager(context).allNotifications
    assertEquals("Build green, PR ready to review", posted[0].extras.getString("android.text"))
  }
}