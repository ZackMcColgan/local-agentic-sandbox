package com.operator.android.data

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.ByteArrayOutputStream

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ImageCompressorTest {

  private fun createSamplePng(width: Int, height: Int): ByteArray {
    val bmp = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bmp)
    canvas.drawColor(Color.rgb(42, 128, 210))
    val out = ByteArrayOutputStream()
    bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
    bmp.recycle()
    return out.toByteArray()
  }

  @Test
  fun downscalesLargeRasterPngToMaxDimensionAndConvertsToJpeg() {
    val pngBytes = createSamplePng(3000, 2000)

    val result = compressImageForUpload(
      filename = "IMG_20270101.png",
      mimeType = "image/png",
      bytes = pngBytes,
      maxDimensionPx = 2048
    )

    assertTrue("Expected raster image to be compressed", result.wasCompressed)
    assertEquals("IMG_20270101.jpg", result.filename)
    assertEquals("image/jpeg", result.mimeType)
    assertTrue("Expected non-empty JPEG output", result.bytes.isNotEmpty())

    val decoded = BitmapFactory.decodeByteArray(result.bytes, 0, result.bytes.size)
    assertNotNull("Compressed output must be a valid decodable image", decoded)
    assertEquals(2048, decoded!!.width)
    assertEquals(1365, decoded.height)
    decoded.recycle()
  }

  @Test
  fun passesNonImagesThroughUntouched() {
    val textBytes = "hello operator".toByteArray(Charsets.UTF_8)

    val result = compressImageForUpload(
      filename = "notes.txt",
      mimeType = "text/plain",
      bytes = textBytes
    )

    assertFalse(result.wasCompressed)
    assertEquals("notes.txt", result.filename)
    assertEquals("text/plain", result.mimeType)
    assertArrayEquals(textBytes, result.bytes)
  }

  @Test
  fun passesSvgThroughUntouched() {
    val svgBytes = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"100\" height=\"100\"></svg>"
      .toByteArray(Charsets.UTF_8)

    val byMime = compressImageForUpload(
      filename = "diagram.svg",
      mimeType = "image/svg+xml",
      bytes = svgBytes
    )
    assertFalse(byMime.wasCompressed)
    assertEquals("diagram.svg", byMime.filename)
    assertEquals("image/svg+xml", byMime.mimeType)
    assertArrayEquals(svgBytes, byMime.bytes)

    val byExtension = compressImageForUpload(
      filename = "vector.SVG",
      mimeType = "application/octet-stream",
      bytes = svgBytes
    )
    assertFalse(byExtension.wasCompressed)
    assertArrayEquals(svgBytes, byExtension.bytes)
  }

  @Test
  fun fallsBackGracefullyWhenImageBytesCannotBeDecoded() {
    val corruptBytes = byteArrayOf(0x01, 0x02, 0x03, 0x04, 0x05)

    val result = compressImageForUpload(
      filename = "broken.jpg",
      mimeType = "image/jpeg",
      bytes = corruptBytes
    )

    assertFalse(result.wasCompressed)
    assertEquals("broken.jpg", result.filename)
    assertEquals("image/jpeg", result.mimeType)
    assertArrayEquals(corruptBytes, result.bytes)
  }

  @Test
  fun formatUploadErrorReturnsFriendlyMessageFor413AndStripsHtml() {
    val nginx413Html = """
      <html>
      <head><title>413 Request Entity Too Large</title></head>
      <body><center><h1>413 Request Entity Too Large</h1></center><hr><center>nginx/1.25.5</center></body>
      </html>
    """.trimIndent()

    val msg = formatUploadError(413, nginx413Html)
    assertEquals(
      "Image or file is too large to upload (50 MB server limit). Try a smaller file.",
      msg
    )
    assertFalse(msg.contains("<html", ignoreCase = true))
    assertFalse(msg.contains("nginx", ignoreCase = true))
  }

  @Test
  fun formatUploadErrorExtractsJsonErrorWhenPresent() {
    val body = """{"error":"Missing multipart 'file' field"}"""
    assertEquals("Missing multipart 'file' field", formatUploadError(400, body))
  }

  @Test
  fun formatUploadErrorHandlesAuthUnsupportedMediaAndServerErrors() {
    assertTrue(formatUploadError(401, "").startsWith("Authentication required"))
    assertTrue(formatUploadError(403, "<html>Forbidden</html>").startsWith("Authentication required"))
    assertTrue(formatUploadError(415, "").startsWith("Unsupported file type"))

    val nginx502 = "<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1></body></html>"
    val msg502 = formatUploadError(502, nginx502)
    assertTrue(msg502.startsWith("Server error (HTTP 502)"))
    assertFalse(msg502.contains("<html", ignoreCase = true))

    val json500 = """{"error":"Disk quota exceeded"}"""
    assertEquals("Server error (HTTP 500): Disk quota exceeded", formatUploadError(500, json500))
  }
}
