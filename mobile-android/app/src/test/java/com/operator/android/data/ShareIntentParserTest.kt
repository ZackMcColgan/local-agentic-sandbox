package com.operator.android.data

import android.content.Intent
import android.net.Uri
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ShareIntentParserTest {
  @Test
  fun parseIncomingShareIntent_ignoresNonShareIntents() {
    val launcher = Intent(Intent.ACTION_MAIN)
    assertNull(parseIncomingShareIntent(launcher))
    assertNull(parseIncomingShareIntent(null))
  }

  @Test
  fun parseIncomingShareIntent_combinesSubjectAndText() {
    val intent = Intent(Intent.ACTION_SEND).apply {
      type = "text/plain"
      putExtra(Intent.EXTRA_SUBJECT, "Cool link")
      putExtra(Intent.EXTRA_TEXT, "https://example.com/article")
    }
    val parsed = parseIncomingShareIntent(intent)
    assertNotNull(parsed)
    assertEquals("Cool link\nhttps://example.com/article", parsed!!.text)
    assertTrue(parsed.streamUris.isEmpty())
    assertEquals("text/plain", parsed.mimeType)
  }

  @Test
  fun parseIncomingShareIntent_deduplicatesAndCapsMultipleStreams() {
    val uris = ArrayList((1..8).map { Uri.parse("content://media/external/images/$it") })
    uris.add(Uri.parse("content://media/external/images/1"))
    uris.add(Uri.parse("http://evil.example/file"))
    val intent = Intent(Intent.ACTION_SEND_MULTIPLE).apply {
      type = "image/*"
      putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris)
    }
    val parsed = parseIncomingShareIntent(intent)
    assertNotNull(parsed)
    assertEquals(MAX_SHARED_STREAMS, parsed!!.streamUris.size)
    assertTrue(parsed.streamUris.all { it.scheme == "content" })
  }

  @Test
  fun sanitizeShareFilename_stripsTraversalAndControls() {
    assertEquals("a_b_c.png", sanitizeShareFilename("a/b\\c.png"))
    assertEquals("shared-file", sanitizeShareFilename("..."))
    assertEquals(120, sanitizeShareFilename("x".repeat(200)).length)
  }

  @Test
  fun combineSharedText_avoidsDuplicateSubject() {
    assertEquals("Hello world", combineSharedText("Hello", "Hello world"))
    assertNull(combineSharedText("  ", ""))
  }
}
