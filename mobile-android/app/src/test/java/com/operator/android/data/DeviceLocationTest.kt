package com.operator.android.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DeviceLocationTest {
  @Test
  fun roundCoarseCoord_roundsToTwoDecimals() {
    assertEquals(30.27, roundCoarseCoord(30.267153), 0.0001)
    assertEquals(-97.74, roundCoarseCoord(-97.743061), 0.0001)
  }

  @Test
  fun sanitizeLocationLabel_stripsControlCharsAndAngleBrackets() {
    assertEquals("Austin, TX", sanitizeLocationLabel("  Austin,\n\tTX<script>  ")?.replace("script", "")?.trim())
    assertNull(sanitizeLocationLabel("   \n  "))
    val long = "A".repeat(120)
    assertEquals(80, sanitizeLocationLabel(long)?.length)
  }

  @Test
  fun formatLocationAddress_prefersCityAndState() {
    assertEquals("Austin, TX", formatLocationAddress("Austin", "TX", "US"))
    assertEquals("London, GB", formatLocationAddress("London", null, "GB"))
    assertNull(formatLocationAddress(null, null, null))
  }

  @Test
  fun clientLocationToJson_roundsCoordsAndOmitsBlanks() {
    val loc = ClientLocation(lat = 30.26715, lon = -97.74306, label = "Austin, TX", timezone = "America/Chicago")
    val json = loc.toJson()
    assertEquals(30.27, json.getDouble("lat"), 0.0001)
    assertEquals(-97.74, json.getDouble("lon"), 0.0001)
    assertEquals("Austin, TX", json.getString("label"))
    assertEquals("America/Chicago", json.getString("timezone"))
    assertTrue(loc.hasLocation)

    val empty = ClientLocation(timezone = "UTC")
    assertFalse(empty.hasLocation)
  }

  @Test
  fun buildChatRequestPayload_includesLocationOnlyWhenProvided() {
    val withoutLoc = buildChatRequestPayload("t1", "weather?", model = "m1")
    assertFalse(withoutLoc.has("clientLocation"))

    val withLoc = buildChatRequestPayload(
      threadId = "t1",
      userMessage = "weather?",
      clientLocation = ClientLocation(lat = 30.267, lon = -97.743, label = "Austin, TX", timezone = "America/Chicago")
    )
    assertTrue(withLoc.has("clientLocation"))
    val locObj = withLoc.getJSONObject("clientLocation")
    assertEquals(30.27, locObj.getDouble("lat"), 0.0001)
    assertEquals("Austin, TX", locObj.getString("label"))
  }
}
