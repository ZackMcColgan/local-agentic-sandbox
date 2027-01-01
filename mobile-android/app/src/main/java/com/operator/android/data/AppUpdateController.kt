package com.operator.android.data

import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.provider.Settings
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest

/** Computes lowercase SHA-256 hex digest of [file]. */
internal fun sha256Hex(file: File): String {
  val digest = MessageDigest.getInstance("SHA-256")
  FileInputStream(file).use { input ->
    val buffer = ByteArray(8192)
    while (true) {
      val read = input.read(buffer)
      if (read <= 0) break
      digest.update(buffer, 0, read)
    }
  }
  return digest.digest().joinToString("") { "%02x".format(it) }
}

/** Verifies [file] against [expectedSha256] when provided; returns error message on mismatch. */
internal fun verifyApkSha256(file: File, expectedSha256: String?): String? {
  val expected = expectedSha256?.trim()?.lowercase().orEmpty()
  if (expected.isEmpty()) return null
  if (!Regex("^[a-f0-9]{64}$").matches(expected)) {
    return "Invalid APK SHA-256 metadata"
  }
  val actual = sha256Hex(file)
  return if (actual == expected) null else "APK SHA-256 verification failed"
}

/** Outcome of an update action, phrased as the message the banner shows. */
sealed class UpdateOutcome {
  data class Downloading(val message: String) : UpdateOutcome()
  data class Downloaded(val file: File) : UpdateOutcome()
  data class Failure(val message: String) : UpdateOutcome()
}

/** Absolute APK ready for ACTION_VIEW: [uri] plus whether it is a FileProvider share. */
data class InstalledApk(
  val file: File,
  val uri: Uri,
  val viaFileProvider: Boolean
)

/**
 * In-app update client: checks GET /api/app-version, downloads the newer APK into the
 * app cache with [HttpURLConnection], then offers it to the system installer via
 * ACTION_VIEW over a FileProvider content URI.
 *
 * The download deliberately avoids [DownloadManager]: a plain copy means a failed
 * update leaves no stale entry in the system download queue. [downloadViaManager] is
 * the opt-in alternative for callers that want a visible notification while fetching.
 */
class AppUpdateController(
  private val repository: OperatorRepository,
  private val context: Context
) {
  /**
   * GET /api/app-version, so the banner trigger has a single source of truth: a
   * [AppVersion] with a [AppVersion.versionCode] newer than [installedVersionCode]
   * and a non-blank [AppVersion.apkUrl]. A failed check surfaces as [Result.failure]
   * so callers can keep the banner hidden rather than showing a broken one.
   */
  suspend fun availableUpdate(installedVersionCode: Int): Result<AppVersion> = repository.fetchAppVersion()

  /** Resolves a possibly server-relative [AppVersion.apkUrl] against the configured base url. */
  fun resolveApkUrl(info: AppVersion): String = repository.resolveUrl(info.apkUrl)

  /**
   * Checks for a newer version, then downloads its APK into the app cache. Returns
   * [UpdateOutcome.Downloaded] on success; a check failure or a transport error is an
   * [UpdateOutcome.Failure] the banner surfaces.
   */
  suspend fun downloadUpdate(installedVersionCode: Int): UpdateOutcome {
    val published = availableUpdate(installedVersionCode).getOrNull()
      ?: return UpdateOutcome.Failure("No newer update published")
    return download(published)
  }

  /**
   * Copies the APK into the app cache on [Dispatchers.IO] so the blocking copy never
   * runs on the caller's (Main) dispatcher; returns [UpdateOutcome.Downloaded] on success.
   */
  suspend fun download(info: AppVersion): UpdateOutcome = withContext(Dispatchers.IO) {
    try {
      val target = File(updatesDirectory(), "app-update-${info.versionCode}.apk")
      if (target.exists()) target.delete()
      copyToFile(resolveApkUrl(info), target)
      val verifyError = verifyApkSha256(target, info.sha256)
      if (verifyError != null) {
        target.delete()
        return@withContext UpdateOutcome.Failure(verifyError)
      }
      UpdateOutcome.Downloaded(target)
    } catch (error: Exception) {
      UpdateOutcome.Failure(error.message ?: "Download failed")
    }
  }

  /**
   * Same download through the system [DownloadManager] so the OS shows progress and a
   * completion notification; returns [UpdateOutcome.Downloading] with the queue id.
   */
  fun downloadViaManager(info: AppVersion): UpdateOutcome {
    val manager = context.getSystemService(Context.DOWNLOAD_SERVICE) as? DownloadManager
      ?: return UpdateOutcome.Failure("DownloadManager unavailable")
    val request = DownloadManager.Request(Uri.parse(resolveApkUrl(info))).apply {
      setTitle(UPDATE_TITLE)
      setDescription("Downloading update v${info.versionCode}")
      setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
      setDestinationInExternalFilesDir(context, Environment.DIRECTORY_DOWNLOADS, "update.apk")
    }
    return UpdateOutcome.Downloading(manager.enqueue(request).toString())
  }

  /**
   * Wraps the cached [apk] for ACTION_VIEW. Prefers a FileProvider content URI, since a
   * file:// uri is blocked across processes on Android 7+; falls back to a plain file
   * uri when the provider is unavailable so install still has a target.
   */
  fun preparedInstall(apk: File): InstalledApk {
    val fileProviderUri = runCatching {
      FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
    }.getOrNull()
    if (fileProviderUri != null) return InstalledApk(apk, fileProviderUri, viaFileProvider = true)
    return InstalledApk(apk, Uri.fromFile(apk), viaFileProvider = false)
  }

  /** Returns true when this app is allowed to launch the package installer for APKs (API 26+). */
  fun canRequestPackageInstalls(): Boolean =
    runCatching { context.packageManager.canRequestPackageInstalls() }.getOrDefault(false)

  /** Opens system Settings so the user can grant Install Unknown Apps for this package. */
  fun openUnknownAppSourcesSettings() {
    val intent = Intent(
      Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
      Uri.parse("package:${context.packageName}")
    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    runCatching { context.startActivity(intent) }
  }

  /** Fires ACTION_VIEW so the system package installer offers [apk]. */
  fun launchInstaller(apk: InstalledApk) {
    val intent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(apk.uri, APK_MIME)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    if (apk.viaFileProvider) {
      intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      context.grantUriPermission(context.packageName, apk.uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    runCatching { context.startActivity(intent) }
  }

  private fun copyToFile(url: String, target: File) {
    val connection = URI(url).toURL().openConnection() as HttpURLConnection
    try {
      connection.connectTimeout = 15_000
      connection.readTimeout = 120_000
      val token = repository.authToken().trim()
      if (token.isNotEmpty()) {
        connection.setRequestProperty("X-Operator-Token", token)
        connection.setRequestProperty("Authorization", "Bearer $token")
      }
      val status = connection.responseCode
      if (status !in 200..299) throw IllegalStateException("HTTP $status")
      connection.inputStream.use { input ->
        target.parentFile?.mkdirs()
        FileOutputStream(target).use { output -> input.copyTo(output) }
      }
    } finally {
      connection.disconnect()
    }
  }

  private fun updatesDirectory(): File = File(cacheDirectory(), "updates")

  private fun cacheDirectory(): File = context.cacheDir ?: File(context.filesDir, "cache")

  companion object {
    const val APK_MIME = "application/vnd.android.package-archive"
    const val UPDATE_TITLE = "Sandy update"
  }
}