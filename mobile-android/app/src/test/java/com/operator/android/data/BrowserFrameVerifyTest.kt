package com.operator.android.data

import com.operator.android.ui.isValidJpegFrame
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BrowserFrameVerifyTest {
  @Test
  fun isValidJpegFrame_acceptsValidSoiHeaderAndRejectsCorrupt() {
    val validJpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0x00, 0x10)
    assertTrue(isValidJpegFrame(validJpeg))

    assertFalse(isValidJpegFrame(null))
    assertFalse(isValidJpegFrame(ByteArray(0)))
    assertFalse(isValidJpegFrame(byteArrayOf(0xFF.toByte(), 0xD8.toByte())))
    assertFalse(isValidJpegFrame(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A)))
  }
}
