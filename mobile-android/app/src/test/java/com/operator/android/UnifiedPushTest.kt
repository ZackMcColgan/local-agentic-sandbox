package com.operator.android

import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import androidx.test.core.app.ApplicationProvider
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class UnifiedPushTest {

  @Test fun parsePushPayloadHandlesValidAndInvalidJson() {
    val valid = parsePushPayload(
      """
      {
        "type": "approval",
        "threadId": "thread-42",
        "title": "Approval: host_exec",
        "body": "Run git status",
        "approvalId": "appr-99",
        "status": "pending",
        "prUrl": null,
        "timestamp": "2027-01-02T04:00:00Z"
      }
      """.trimIndent()
    )
    assertNotNull(valid)
    assertEquals("approval", valid!!.type)
    assertEquals("thread-42", valid.threadId)
    assertEquals("Approval: host_exec", valid.title)
    assertEquals("Run git status", valid.body)
    assertEquals("appr-99", valid.approvalId)
    assertEquals("pending", valid.status)
    assertNull(valid.prUrl)

    assertNull(parsePushPayload(""))
    assertNull(parsePushPayload("not-json"))
    assertNull(parsePushPayload("""{"title":"missing type"}"""))
  }

  @Test fun dispatchPushPayloadPostsExpectedNotifications() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val shadowApp = Shadows.shadowOf(context as android.app.Application)
    shadowApp.grantPermissions(android.Manifest.permission.POST_NOTIFICATIONS)

    val notifications = Notifications(context = context, onApprove = {}, onStop = {})
    notifications.ensureChannels()

    val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    dispatchPushPayload(
      PushMessagePayload(
        type = "approval",
        threadId = "t-1",
        title = "Approval: shell",
        body = "Needs approval",
        approvalId = "a-1",
        status = "pending",
        prUrl = null,
        timestamp = null
      ),
      notifications
    )
    dispatchPushPayload(
      PushMessagePayload(
        type = "needs_attention",
        threadId = "t-2",
        title = "Deploy blocked",
        body = "Waiting for input",
        approvalId = null,
        status = "blocked",
        prUrl = null,
        timestamp = null
      ),
      notifications
    )
    dispatchPushPayload(
      PushMessagePayload(
        type = "build_complete",
        threadId = "t-3",
        title = "Build finished",
        body = "All tests green",
        approvalId = null,
        status = "completed",
        prUrl = "https://github.com/example/repo/pull/7",
        timestamp = null
      ),
      notifications
    )
    dispatchPushPayload(
      PushMessagePayload(
        type = "test",
        threadId = "",
        title = "Push Test",
        body = "Local-first UnifiedPush is connected!",
        approvalId = null,
        status = null,
        prUrl = null,
        timestamp = null
      ),
      notifications
    )

    Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
    val posted = Shadows.shadowOf(manager).allNotifications
    assertTrue("Expected at least 4 notifications, got ${posted.size}", posted.size >= 4)
    assertTrue(posted.any { it.channelId == Notifications.CHANNEL_APPROVALS })
    assertTrue(posted.any { it.channelId == Notifications.CHANNEL_MESSAGES })
  }

  @Test fun manifestHasNoForegroundServicePermissionOrBackgroundSyncService() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val pm = context.packageManager
    val flags = PackageManager.GET_PERMISSIONS or
      PackageManager.GET_SERVICES or
      PackageManager.GET_RECEIVERS
    @Suppress("DEPRECATION")
    val pkgInfo = pm.getPackageInfo(context.packageName, flags)

    val permissions = pkgInfo.requestedPermissions?.toList().orEmpty()
    assertFalse(
      "FOREGROUND_SERVICE permission must be removed",
      permissions.contains("android.permission.FOREGROUND_SERVICE")
    )
    assertFalse(
      "FOREGROUND_SERVICE_DATA_SYNC permission must be removed",
      permissions.contains("android.permission.FOREGROUND_SERVICE_DATA_SYNC")
    )

    val services = pkgInfo.services?.map { it.name }.orEmpty()
    assertFalse(
      "BackgroundSyncService must not be declared in manifest",
      services.any { it.endsWith("BackgroundSyncService") }
    )

    val receivers = pkgInfo.receivers?.map { it.name }.orEmpty()
    assertTrue(
      "UnifiedPushReceiver must be registered in manifest",
      receivers.any { it.endsWith("UnifiedPushReceiver") }
    )
  }

  @Test fun pushRegistrationManagerTracksStateAndSettings() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val settings = OperatorSettings(context)
    settings.pushEnabled = true
    settings.pushEndpoint = ""
    settings.pushDistributor = ""

    val repo = OperatorRepository(settings)
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    val manager = PushRegistrationManager(context, settings, repo, scope)

    val initial = manager.refreshState()
    assertTrue(initial.enabled)
    assertFalse(initial.connected)
    assertEquals("No distributor installed (install ntfy)", initial.statusLabel)

    // Simulate distributor callback delivering a new endpoint
    manager.onNewEndpoint("http://ntfy:80/up-test-endpoint", "tok-123")
    val connected = manager.state.value
    assertTrue(connected.connected)
    assertEquals("Connected via UnifiedPush", connected.statusLabel)
    assertEquals("http://ntfy:80/up-test-endpoint", settings.pushEndpoint)
    assertEquals("tok-123", settings.pushToken)

    // Disabling push clears endpoint and marks Disabled
    manager.setPushEnabled(false)
    val disabled = manager.state.value
    assertFalse(disabled.enabled)
    assertFalse(disabled.connected)
    assertEquals("Disabled", disabled.statusLabel)
    assertEquals("", settings.pushEndpoint)
  }

  @Test fun liveSyncStopsPersistentPollingWhenPushConnected() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val settings = OperatorSettings(context)
    val repo = OperatorRepository(settings)
    val notifications = Notifications(context = context, onApprove = {}, onStop = {})
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    val syncManager = LiveSyncManager(repo, notifications, scope)

    // Without push connected, fallback polling activates
    syncManager.setPushConnected(false)
    syncManager.startForegroundSync(LiveSyncManager.FOREGROUND_POLL_MS)
    assertTrue("Expected fallback polling when push is disconnected", syncManager.isPollingActive)

    // Once UnifiedPush connects, persistent polling stops immediately
    syncManager.setPushConnected(true)
    assertFalse("Persistent polling must stop when UnifiedPush connects", syncManager.isPollingActive)

    // Subsequent startForegroundSync while connected must NOT restart polling
    syncManager.startForegroundSync(LiveSyncManager.FOREGROUND_POLL_MS)
    assertFalse("startForegroundSync must not restart polling while push is connected", syncManager.isPollingActive)
  }

  @Test fun pushIncomingEventsFlowEmitsParsedMessages() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val settings = OperatorSettings(context)
    val repo = OperatorRepository(settings)
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    val manager = PushRegistrationManager(context, settings, repo, scope)

    val received = mutableListOf<PushMessagePayload>()
    val collectorScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    val job = collectorScope.launch {
      manager.incomingEvents.collect { received.add(it) }
    }
    val sample = PushMessagePayload(
      type = "run_finished",
      threadId = "t-push-1",
      title = "Reply ready",
      body = "Done",
      approvalId = null,
      status = "completed",
      prUrl = null,
      timestamp = null
    )
    manager.onPushMessage(sample)
    assertEquals(1, received.size)
    assertEquals("t-push-1", received.first().threadId)
    assertEquals("run_finished", received.first().type)
    job.cancel()
  }
}
