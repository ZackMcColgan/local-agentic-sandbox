package com.operator.android.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class OfflineOutboxTest {
  @Test
  fun isRetryableTransportFailure_distinguishesNetworkFromClientErrors() {
    assertTrue(isRetryableTransportFailure("Failed to connect to /192.168.50.254:3000"))
    assertTrue(isRetryableTransportFailure("SocketTimeoutException: timeout"))
    assertTrue(isRetryableTransportFailure("Connection closed before completion"))
    assertTrue(isRetryableTransportFailure("HTTP 503: upstream unavailable"))
    assertFalse(isRetryableTransportFailure("HTTP 400: Invalid messages payload"))
    assertFalse(isRetryableTransportFailure("HTTP 401: Unauthorized"))
    assertFalse(isRetryableTransportFailure("HTTP 404: Thread not found"))
    assertFalse(isRetryableTransportFailure(null))
  }

  @Test
  fun encodeDecodeOutboxItems_roundTripsAndHandlesCorruption() {
    val items = listOf(
      OfflineOutboxItem(
        id = "q-1",
        threadId = "t-1",
        text = "Check the build",
        model = "qwen4",
        reasoningEffort = "high",
        createdAtMs = 12345L,
        attempts = 2,
        lastError = "timeout"
      )
    )
    val decoded = decodeOutboxItems(encodeOutboxItems(items))
    assertEquals(items, decoded)
    assertTrue(decodeOutboxItems("{not-valid-json").isEmpty())
    assertTrue(decodeOutboxItems(null).isEmpty())
  }

  @Test
  fun inMemoryOutboxStore_deduplicatesCapsAndTracksAttempts() {
    val store = InMemoryOfflineOutboxStore()
    val first = OfflineOutboxItem(id = "a", threadId = "t1", text = "hi")
    store.enqueue(first)
    store.enqueue(first) // duplicate id ignored
    assertEquals(1, store.loadAll().size)

    val afterFail = store.markAttemptFailed("a", "offline")
    assertEquals(1, afterFail[0].attempts)
    assertEquals("offline", afterFail[0].lastError)

    for (i in 1..(MAX_OUTBOX_ITEMS + 5)) {
      store.enqueue(OfflineOutboxItem(id = "id-$i", threadId = "t1", text = "msg $i"))
    }
    assertEquals(MAX_OUTBOX_ITEMS, store.loadAll().size)

    val removed = store.remove("id-${MAX_OUTBOX_ITEMS + 5}")
    assertEquals(MAX_OUTBOX_ITEMS - 1, removed.size)
  }
}
