package com.operator.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.operator.android.data.Approval
import org.json.JSONObject

/** Parsed JSON payload delivered through a UnifiedPush `MESSAGE` broadcast. */
data class PushMessagePayload(
  val type: String,
  val threadId: String,
  val title: String,
  val body: String,
  val approvalId: String?,
  val status: String?,
  val prUrl: String?,
  val timestamp: String?
)

/** Parses a UnifiedPush JSON payload string into a typed [PushMessagePayload]. */
fun parsePushPayload(raw: String): PushMessagePayload? {
  val trimmed = raw.trim()
  if (trimmed.isEmpty()) return null
  val json = runCatching { JSONObject(trimmed) }.getOrNull() ?: return null
  val type = json.optString("type").trim()
  if (type.isEmpty()) return null
  return PushMessagePayload(
    type = type,
    threadId = json.optString("threadId").takeUnless { it == "null" }.orEmpty().trim(),
    title = json.optString("title").takeUnless { it == "null" }.orEmpty().trim(),
    body = json.optString("body").takeUnless { it == "null" }.orEmpty().trim(),
    approvalId = json.optString("approvalId").takeUnless { it.isBlank() || it == "null" }?.trim(),
    status = json.optString("status").takeUnless { it.isBlank() || it == "null" }?.trim(),
    prUrl = json.optString("prUrl").takeUnless { it.isBlank() || it == "null" }?.trim(),
    timestamp = json.optString("timestamp").takeUnless { it.isBlank() || it == "null" }?.trim()
  )
}

/** Dispatches a parsed [PushMessagePayload] to the matching [Notifications] handler. */
fun dispatchPushPayload(payload: PushMessagePayload, notifications: Notifications) {
  val threadId = payload.threadId.ifBlank { "general" }
  when (payload.type.lowercase()) {
    "approval" -> {
      val toolName = payload.title
        .removePrefix("Approval:")
        .trim()
        .ifBlank { "tool" }
      val approval = Approval(
        id = payload.approvalId?.ifBlank { null } ?: "push-${System.currentTimeMillis()}",
        threadId = threadId,
        tool = toolName,
        riskReason = payload.body.ifBlank { "Awaiting decision in Operator" },
        targetDomain = null
      )
      notifications.approval(approval)
    }
    "needs_attention" -> {
      notifications.attentionNeeded(
        threadId = threadId,
        title = payload.title.ifBlank { threadId },
        status = payload.status?.ifBlank { null } ?: "blocked"
      )
    }
    "run_finished", "build_complete" -> {
      notifications.completion(
        threadId = threadId,
        reply = payload.body.ifBlank { payload.title.ifBlank { "Run completed." } },
        prUrl = payload.prUrl
      )
    }
    "test" -> {
      notifications.messageComplete(
        threadId = "push-test",
        reply = payload.body.ifBlank { payload.title.ifBlank { "Local-first UnifiedPush is connected!" } }
      )
    }
    else -> {
      if (payload.body.isNotBlank() || payload.title.isNotBlank()) {
        notifications.messageComplete(
          threadId = threadId,
          reply = payload.body.ifBlank { payload.title }
        )
      }
    }
  }
}

/**
 * Receives UnifiedPush connector broadcasts from the user's local-first push distributor
 * (e.g. self-hosted `ntfy` via `io.heckel.ntfy`) without running any foreground service.
 */
class UnifiedPushReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val app = context.applicationContext as? OperatorApplication ?: return
    when (intent.action) {
      ACTION_NEW_ENDPOINT -> {
        val endpoint = intent.getStringExtra(EXTRA_ENDPOINT).orEmpty()
        val token = intent.getStringExtra(EXTRA_TOKEN).orEmpty()
        app.pushRegistrationManager.onNewEndpoint(endpoint, token)
      }
      ACTION_MESSAGE -> {
        val raw = extractMessageText(intent) ?: return
        val payload = parsePushPayload(raw) ?: return
        dispatchPushPayload(payload, app.notifications)
        app.pushRegistrationManager.onPushMessage(payload)
      }
      ACTION_UNREGISTERED -> {
        val token = intent.getStringExtra(EXTRA_TOKEN).orEmpty()
        app.pushRegistrationManager.onUnregistered(token)
      }
      ACTION_REGISTRATION_FAILED -> {
        val reason = intent.getStringExtra(EXTRA_MESSAGE).orEmpty()
        app.pushRegistrationManager.onRegistrationFailed(reason)
      }
    }
  }

  private fun extractMessageText(intent: Intent): String? {
    val bytes = intent.getByteArrayExtra(EXTRA_BYTES_MESSAGE)
      ?: intent.getByteArrayExtra(EXTRA_MESSAGE)
    if (bytes != null) {
      return bytes.toString(Charsets.UTF_8)
    }
    return intent.getStringExtra(EXTRA_MESSAGE)
  }

  companion object {
    const val ACTION_NEW_ENDPOINT = "org.unifiedpush.android.connector.NEW_ENDPOINT"
    const val ACTION_MESSAGE = "org.unifiedpush.android.connector.MESSAGE"
    const val ACTION_UNREGISTERED = "org.unifiedpush.android.connector.UNREGISTERED"
    const val ACTION_REGISTRATION_FAILED = "org.unifiedpush.android.connector.REGISTRATION_FAILED"
    const val EXTRA_ENDPOINT = "endpoint"
    const val EXTRA_TOKEN = "token"
    const val EXTRA_MESSAGE = "message"
    const val EXTRA_BYTES_MESSAGE = "bytesMessage"
  }
}
