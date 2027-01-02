package com.operator.android.data

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Address
import android.location.Geocoder
import android.location.Location
import android.location.LocationManager
import android.os.Build
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.Locale
import java.util.TimeZone
import kotlin.coroutines.resume
import kotlin.math.roundToLong

/** Privacy-preserving coarse location context sent optionally with chat requests for weather/local queries. */
data class ClientLocation(
  val lat: Double? = null,
  val lon: Double? = null,
  val label: String? = null,
  val timezone: String? = null
) {
  /** True when at least a coordinate pair or a non-blank location label is present. */
  val hasLocation: Boolean
    get() = (lat != null && lon != null) || !label.isNullOrBlank()

  /** Serializes to the JSON contract accepted by POST /api/chat (`clientLocation`). */
  fun toJson(): JSONObject {
    val obj = JSONObject()
    if (lat != null && lon != null && lat.isFinite() && lon.isFinite()) {
      obj.put("lat", roundCoarseCoord(lat))
      obj.put("lon", roundCoarseCoord(lon))
    }
    sanitizeLocationLabel(label)?.let { obj.put("label", it) }
    sanitizeLocationLabel(timezone)?.let { obj.put("timezone", it) }
    return obj
  }
}

/** Rounds a coordinate to 2 decimal places (~1.1 km) to protect owner privacy. */
internal fun roundCoarseCoord(value: Double): Double =
  (value * 100.0).roundToLong() / 100.0

/** Removes control characters, angle brackets, and excess whitespace from a location label. */
internal fun sanitizeLocationLabel(raw: String?): String? {
  if (raw == null) return null
  val cleaned = raw
    .replace(Regex("[\\u0000-\\u001F\\u007F<>]"), " ")
    .replace(Regex("\\s+"), " ")
    .trim()
    .take(80)
  return cleaned.ifEmpty { null }
}

/** Formats an Android [Address] into a compact city/region label (e.g. "Austin, TX"). */
internal fun formatLocationAddress(locality: String?, adminArea: String?, countryCode: String?): String? {
  val parts = listOfNotNull(
    sanitizeLocationLabel(locality),
    sanitizeLocationLabel(adminArea) ?: sanitizeLocationLabel(countryCode)
  )
  return if (parts.isEmpty()) null else parts.joinToString(", ")
}

/** Pure abstraction for supplying optional coarse location context to chat sends. */
interface LocationSnapshotProvider {
  fun currentLocation(): ClientLocation?
}

/** No-op provider used in unit tests and when location sharing is disabled. */
object NoOpLocationProvider : LocationSnapshotProvider {
  override fun currentLocation(): ClientLocation? = null
}

/**
 * Coarse location provider backed by Android's platform [LocationManager] (zero Play Services deps).
 * Only reads coarse cached location when the user explicitly opts in via [OperatorSettings.locationEnabled]
 * AND has granted `ACCESS_COARSE_LOCATION`. Manual city/ZIP labels also work without location permission.
 */
class AndroidCoarseLocationProvider(
  private val context: Context,
  private val settings: OperatorSettings
) : LocationSnapshotProvider {

  override fun currentLocation(): ClientLocation? {
    if (!settings.locationEnabled) return null
    val tz = TimeZone.getDefault().id
    val manualLabel = sanitizeLocationLabel(settings.locationLabel)
    val loc = readLastKnownCoarseLocation()
    if (loc != null) {
      return ClientLocation(
        lat = roundCoarseCoord(loc.latitude),
        lon = roundCoarseCoord(loc.longitude),
        label = manualLabel,
        timezone = tz
      )
    }
    if (manualLabel != null) {
      return ClientLocation(label = manualLabel, timezone = tz)
    }
    return null
  }

  /** True when the app currently holds `ACCESS_COARSE_LOCATION`. */
  fun hasCoarsePermission(): Boolean =
    ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) ==
      PackageManager.PERMISSION_GRANTED

  /** Reverse-geocodes the last-known coarse fix on IO and caches a short city/region label. */
  suspend fun refreshLocationLabel(): String? = withContext(Dispatchers.IO) {
    if (!settings.locationEnabled) return@withContext null
    val loc = readLastKnownCoarseLocation() ?: return@withContext sanitizeLocationLabel(settings.locationLabel)
    if (!Geocoder.isPresent()) return@withContext sanitizeLocationLabel(settings.locationLabel)
    val geocoder = Geocoder(context, Locale.getDefault())
    val address = resolveFirstAddress(geocoder, roundCoarseCoord(loc.latitude), roundCoarseCoord(loc.longitude))
    val formatted = formatLocationAddress(address?.locality, address?.adminArea, address?.countryCode)
    if (!formatted.isNullOrBlank()) {
      settings.locationLabel = formatted
    }
    formatted ?: sanitizeLocationLabel(settings.locationLabel)
  }

  @SuppressLint("MissingPermission")
  private fun readLastKnownCoarseLocation(): Location? {
    if (!hasCoarsePermission()) return null
    val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return null
    return try {
      val candidates = listOfNotNull(
        runCatching { manager.getLastKnownLocation(LocationManager.NETWORK_PROVIDER) }.getOrNull(),
        runCatching { manager.getLastKnownLocation(LocationManager.PASSIVE_PROVIDER) }.getOrNull()
      )
      candidates.maxByOrNull { it.time }
    } catch (_: SecurityException) {
      null
    }
  }

  @Suppress("DEPRECATION")
  private suspend fun resolveFirstAddress(geocoder: Geocoder, lat: Double, lon: Double): Address? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      suspendCancellableCoroutine { cont ->
        runCatching {
          geocoder.getFromLocation(lat, lon, 1) { addresses ->
            if (cont.isActive) cont.resume(addresses.firstOrNull())
          }
        }.onFailure {
          if (cont.isActive) cont.resume(null)
        }
      }
    } else {
      runCatching { geocoder.getFromLocation(lat, lon, 1)?.firstOrNull() }.getOrNull()
    }
}
