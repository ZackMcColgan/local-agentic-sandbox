package com.operator.android

import com.operator.android.data.sha256Hex
import com.operator.android.data.verifyApkSha256
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.File

class SecurityHardeningTest {
  @Test
  fun validatedThreadIdAcceptsSafeIdsAndRejectsTraversal() {
    assertEquals("thread-abc_123.0", MainActivity.validatedThreadId("thread-abc_123.0"))
    assertNull(MainActivity.validatedThreadId(null))
    assertNull(MainActivity.validatedThreadId("   "))
    assertNull(MainActivity.validatedThreadId("../etc/passwd"))
    assertNull(MainActivity.validatedThreadId("thread/../../secret"))
    assertNull(MainActivity.validatedThreadId("thread?foo=bar"))
    assertNull(MainActivity.validatedThreadId("a".repeat(129)))
  }

  @Test
  fun verifyApkSha256PassesOnMatchAndFailsOnMismatch() {
    val tmp = File.createTempFile("operator-apk-test", ".apk")
    try {
      tmp.writeText("fake-apk-bytes")
      val expected = sha256Hex(tmp)
      assertNull(verifyApkSha256(tmp, expected))
      assertNull(verifyApkSha256(tmp, expected.uppercase()))
      assertNotNull(verifyApkSha256(tmp, "0".repeat(64)))
      assertNotNull(verifyApkSha256(tmp, "not-a-sha256"))
    } finally {
      tmp.delete()
    }
  }
}
