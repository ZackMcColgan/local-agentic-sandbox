package com.operator.android

import android.content.Context
import android.content.Intent
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** High-level UnifiedPush registration state surfaced in Settings. */
data class PushRegistrationState(
  val enabled: Boolean,
  val distributor: String?,
  val endpoint: String,
  val statusLabel: String,
  val connected: Boolean
)

/**
 * Local-first UnifiedPush connector manager.
 * Discovers installed UnifiedPush distributors (preferring `io.heckel.ntfy`),
 * sends registration broadcasts, and syncs the resulting endpoint to the
 * the orchestrator (`POST /api/push/register`).
 */
class PushRegistrationManager(
  private val context: Context,
  private val settings: OperatorSettings,
  private val repository: OperatorRepository,
  private val scope: CoroutineScope
) {
  private val _state = MutableStateFlow(computeState())
  val state: StateFlow<PushRegistrationState> = _state.asStateFlow()

  private val _incomingEvents = MutableSharedFlow<PushMessagePayload>(extraBufferCapacity = 16)
  val incomingEvents: SharedFlow<PushMessagePayload> = _incomingEvents.asSharedFlow()

  fun isPushConnected(): Boolean = _state.value.connected

  /** Emits a received UnifiedPush payload so foreground screens can refresh immediately. */
  fun onPushMessage(payload: PushMessagePayload) {
    _incomingEvents.tryEmit(payload)
  }

  /**
   * Returns installed UnifiedPush distributor package names, placing
   * [PREFERRED_DISTRIBUTOR] (`io.heckel.ntfy`) first when available.
   */
  fun discoverDistributors(): List<String> {
    val intent = Intent(ACTION_DISTRIBUTOR_REGISTER)
    val resolved = runCatching {
      context.packageManager.queryBroadcastReceivers(intent, 0)
    }.getOrDefault(emptyList())
    val packages = resolved
      .mapNotNull { it.activityInfo?.packageName?.trim()?.ifBlank { null } }
      .distinct()
    return packages.sortedWith(
      compareByDescending<String> { it == PREFERRED_DISTRIBUTOR }.thenBy { it }
    )
  }

  /** Returns the best installed distributor (`io.heckel.ntfy` if present, else first available). */
  fun preferredDistributor(): String? = discoverDistributors().firstOrNull()

  /** Registers with the distributor when [OperatorSettings.pushEnabled] is true. */
  fun registerIfEnabled(): Boolean {
    if (!settings.pushEnabled) {
      refreshState()
      return false
    }
    return register()
  }

  /**
   * Sends a UnifiedPush `REGISTER` broadcast to the selected distributor.
   * Returns `true` if a distributor was found and the registration intent was sent.
   */
  fun register(distributorPackage: String? = null): Boolean {
    val installed = discoverDistributors()
    val chosen = distributorPackage?.takeIf { it.isNotBlank() }
      ?: settings.pushDistributor.takeIf { it.isNotBlank() && it in installed }
      ?: installed.firstOrNull()

    if (chosen == null) {
      settings.pushDistributor = ""
      refreshState()
      return false
    }

    val token = settings.ensurePushToken()
    settings.pushDistributor = chosen

    val registerIntent = Intent(ACTION_DISTRIBUTOR_REGISTER).apply {
      setPackage(chosen)
      putExtra(EXTRA_APPLICATION, context.packageName)
      putExtra(EXTRA_TOKEN, token)
    }
    context.sendBroadcast(registerIntent)
    refreshState()
    return true
  }

  /** Unregisters from the distributor and removes the endpoint on the orchestrator. */
  fun unregister() {
    val distributor = settings.pushDistributor
    val token = settings.pushToken
    if (distributor.isNotBlank() && token.isNotBlank()) {
      val unregisterIntent = Intent(ACTION_DISTRIBUTOR_UNREGISTER).apply {
        setPackage(distributor)
        putExtra(EXTRA_TOKEN, token)
      }
      runCatching { context.sendBroadcast(unregisterIntent) }
    }
    settings.pushEndpoint = ""
    if (token.isNotBlank()) {
      scope.launch { repository.unregisterPushEndpoint(token) }
    }
    refreshState()
  }

  /** Called by [UnifiedPushReceiver] when the distributor assigns an endpoint URL. */
  fun onNewEndpoint(endpoint: String, token: String) {
    val cleanEndpoint = endpoint.trim()
    val cleanToken = token.trim().ifBlank { settings.ensurePushToken() }
    if (cleanEndpoint.isEmpty()) return

    settings.pushToken = cleanToken
    settings.pushEndpoint = cleanEndpoint
    refreshState()

    scope.launch {
      repository.registerPushEndpoint(
        endpoint = cleanEndpoint,
        token = cleanToken,
        label = "Android"
      )
    }
  }

  /** Called by [UnifiedPushReceiver] when the distributor unregisters this app. */
  fun onUnregistered(token: String) {
    val cleanToken = token.trim().ifBlank { settings.pushToken }
    settings.pushEndpoint = ""
    refreshState()
    if (cleanToken.isNotBlank()) {
      scope.launch { repository.unregisterPushEndpoint(cleanToken) }
    }
  }

  /** Called by [UnifiedPushReceiver] when distributor registration fails. */
  fun onRegistrationFailed(reason: String) {
    settings.pushEndpoint = ""
    refreshState(failureMessage = reason.trim().ifBlank { null })
  }

  fun setPushEnabled(enabled: Boolean) {
    settings.pushEnabled = enabled
    if (enabled) {
      register()
    } else {
      unregister()
    }
  }

  fun refreshState(failureMessage: String? = null): PushRegistrationState {
    val next = computeState(failureMessage)
    _state.value = next
    return next
  }

  private fun computeState(failureMessage: String? = null): PushRegistrationState {
    val enabled = settings.pushEnabled
    val distributor = settings.pushDistributor.ifBlank { preferredDistributor().orEmpty() }.ifBlank { null }
    val endpoint = settings.pushEndpoint
    val connected = enabled && endpoint.isNotBlank()
    val label = when {
      !enabled -> "Disabled"
      failureMessage != null -> "Registration failed: $failureMessage"
      connected -> "Connected via UnifiedPush"
      distributor == null -> "No distributor installed (install ntfy)"
      else -> "Waiting for distributor ($distributor)"
    }
    return PushRegistrationState(
      enabled = enabled,
      distributor = distributor,
      endpoint = endpoint,
      statusLabel = label,
      connected = connected
    )
  }

  companion object {
    const val PREFERRED_DISTRIBUTOR = "io.heckel.ntfy"
    const val ACTION_DISTRIBUTOR_REGISTER = "org.unifiedpush.android.distributor.REGISTER"
    const val ACTION_DISTRIBUTOR_UNREGISTER = "org.unifiedpush.android.distributor.UNREGISTER"
    const val EXTRA_APPLICATION = "application"
    const val EXTRA_TOKEN = "token"
  }
}
