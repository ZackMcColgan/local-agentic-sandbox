package com.operator.android.data

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Result of preparing a file for multipart upload to POST /api/files.
 */
data class CompressedUpload(
  val filename: String,
  val mimeType: String,
  val bytes: ByteArray,
  val wasCompressed: Boolean = false
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is CompressedUpload) return false
    return filename == other.filename &&
      mimeType == other.mimeType &&
      wasCompressed == other.wasCompressed &&
      bytes.contentEquals(other.bytes)
  }

  override fun hashCode(): Int {
    var result = filename.hashCode()
    result = 31 * result + mimeType.hashCode()
    result = 31 * result + bytes.contentHashCode()
    result = 31 * result + wasCompressed.hashCode()
    return result
  }
}

private val RASTER_IMAGE_EXTENSIONS = setOf(
  "jpg", "jpeg", "png", "webp", "heic", "heif", "bmp", "gif"
)

private val JPEG_QUALITY_STEPS = intArrayOf(85, 75, 65, 50)

/**
 * Downscales and JPEG-compresses raster images before upload so large camera photos
 * never hit proxy/server 413 limits or waste bandwidth.
 *
 * Non-images and SVGs (`image/svg+xml`, `.svg`) pass through untouched.
 * If decoding fails for any reason, falls back gracefully to the original bytes.
 */
fun compressImageForUpload(
  filename: String,
  mimeType: String,
  bytes: ByteArray,
  maxDimensionPx: Int = 2048,
  targetMaxBytes: Int = 4 * 1024 * 1024
): CompressedUpload {
  val passthrough = CompressedUpload(
    filename = filename,
    mimeType = mimeType,
    bytes = bytes,
    wasCompressed = false
  )
  if (bytes.isEmpty() || maxDimensionPx <= 0 || targetMaxBytes <= 0) {
    return passthrough
  }

  val normalizedMime = mimeType.trim().lowercase()
  val extension = filename.substringAfterLast('.', missingDelimiterValue = "").lowercase()

  // Never rasterize SVGs or touch non-image files.
  if (normalizedMime == "image/svg+xml" || normalizedMime.contains("svg") || extension == "svg") {
    return passthrough
  }
  val isRasterImage = normalizedMime.startsWith("image/") || extension in RASTER_IMAGE_EXTENSIONS
  if (!isRasterImage) {
    return passthrough
  }

  return runCatching {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    val srcWidth = bounds.outWidth
    val srcHeight = bounds.outHeight
    if (srcWidth <= 0 || srcHeight <= 0) {
      return passthrough
    }

    val sampleSize = computeInSampleSize(srcWidth, srcHeight, maxDimensionPx)
    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
    val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts)
      ?: return passthrough

    var working: Bitmap = decoded
    try {
      val longest = max(working.width, working.height)
      if (longest > maxDimensionPx) {
        val scale = maxDimensionPx.toDouble() / longest.toDouble()
        val targetWidth = (working.width * scale).roundToInt().coerceAtLeast(1)
        val targetHeight = (working.height * scale).roundToInt().coerceAtLeast(1)
        val scaled = Bitmap.createScaledBitmap(working, targetWidth, targetHeight, true)
        if (scaled !== working) {
          working.recycle()
          working = scaled
        }
      }

      var compressedBytes = ByteArray(0)
      for (quality in JPEG_QUALITY_STEPS) {
        val out = ByteArrayOutputStream()
        val ok = working.compress(Bitmap.CompressFormat.JPEG, quality, out)
        if (!ok) {
          return passthrough
        }
        compressedBytes = out.toByteArray()
        if (compressedBytes.size <= targetMaxBytes) {
          break
        }
      }

      if (compressedBytes.isEmpty()) {
        return passthrough
      }

      CompressedUpload(
        filename = replaceExtensionWithJpg(filename),
        mimeType = "image/jpeg",
        bytes = compressedBytes,
        wasCompressed = true
      )
    } finally {
      if (!working.isRecycled) {
        working.recycle()
      }
    }
  }.getOrElse { passthrough }
}

internal fun computeInSampleSize(width: Int, height: Int, maxDimensionPx: Int): Int {
  var inSampleSize = 1
  val longest = max(width, height)
  if (longest > maxDimensionPx) {
    val halfWidth = width / 2
    val halfHeight = height / 2
    while (max(halfWidth / inSampleSize, halfHeight / inSampleSize) >= maxDimensionPx) {
      inSampleSize *= 2
    }
  }
  return inSampleSize
}

private fun replaceExtensionWithJpg(filename: String): String {
  val trimmed = filename.trim()
  if (trimmed.isEmpty()) return "upload.jpg"
  val dotIndex = trimmed.lastIndexOf('.')
  val base = if (dotIndex > 0) trimmed.substring(0, dotIndex) else trimmed
  return "$base.jpg"
}
