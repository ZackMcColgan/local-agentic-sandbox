package com.operator.android

import android.app.NotificationManager
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.operator.android.data.Approval
import com.operator.android.data.OperatorSettings
import com.operator.android.data.Session
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class LiveSyncAndNotificationsTest {

  @Test fun syncDiffEngineSeedsBaselineWithoutSpammingNotifications() {
    val engine = SyncDiffEngine()
    val initialSessions = listOf(
      Session(id = "t1", title = "Existing run", status = "running"),
      Session(id = "t2", title = "Old done", status = "completed")
    )
    val initialApprovals = listOf(
      Approval(id = "a1", threadId = "t1", tool = "run_cmd", riskReason = "Shell access", targetDomain = null)
    )
    val events = engine.diff(initialSessions, initialApprovals)
    assertTrue("First snapshot should seed baseline without emitting alerts", events.isEmpty())
  }

  @Test fun syncDiffEngineEmitsNewApprovalOnceAndDeduplicates() {
    val engine = SyncDiffEngine()
    engine.diff(emptyList(), emptyList())

    val approval = Approval(
      id = "a-new",
      threadId = "t1",
      tool = "host_exec",
      riskReason = "Needs approval",
      targetDomain = null
    )
    val first = engine.diff(emptyList(), listOf(approval))
    assertEquals(1, first.size)
    assertTrue(first.first() is SyncNotificationEvent.NewApproval)

    val second = engine.diff(emptyList(), listOf(approval))
    assertTrue("Duplicate poll must not re-notify same approval", second.isEmpty())
  }

  @Test fun syncDiffEngineEmitsThreadFinishedAndAttentionTransitions() {
    val engine = SyncDiffEngine()
    engine.diff(
      listOf(
        Session(id = "t-run", title = "Build APK", status = "running"),
        Session(id = "t-wait", title = "Deploy cluster", status = "active"),
        Session(id = "t-idle", title = "Idle chat", status = "completed")
      ),
      emptyList()
    )

    val events = engine.diff(
      listOf(
        Session(id = "t-run", title = "Build APK", status = "completed"),
        Session(id = "t-wait", title = "Deploy cluster", status = "blocked"),
        Session(id = "t-idle", title = "Idle chat", status = "completed")
      ),
      emptyList()
    )

    assertEquals(2, events.size)
    assertTrue(events.any { it is SyncNotificationEvent.ThreadFinished && it.session.id == "t-run" })
    assertTrue(events.any { it is SyncNotificationEvent.ThreadNeedsAttention && it.session.id == "t-wait" })
  }

  @Test fun notificationsBuildsBackgroundSyncAndPostsAttentionAlert() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val shadowApp = Shadows.shadowOf(context as android.app.Application)
    shadowApp.grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)

    val notifications = Notifications(context = context, onApprove = {}, onStop = {})
    notifications.ensureChannels()

    val syncNotif = notifications.buildBackgroundSyncNotification(activeRuns = 2)
    assertEquals(Notifications.CHANNEL_PROGRESS, syncNotif.channelId)

    notifications.attentionNeeded("thread-blocked-1", "Nightly deploy", "blocked")
    Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()

    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val posted = Shadows.shadowOf(manager).allNotifications
    assertTrue(posted.any { it.channelId == Notifications.CHANNEL_APPROVALS })
  }

  @Test fun backgroundSyncSettingDefaultsTrueAndPersists() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val settings = OperatorSettings(context)
    assertTrue(settings.backgroundSyncEnabled)
    settings.backgroundSyncEnabled = false
    assertFalse(settings.backgroundSyncEnabled)
    settings.backgroundSyncEnabled = true
    assertTrue(settings.backgroundSyncEnabled)
  }
}
