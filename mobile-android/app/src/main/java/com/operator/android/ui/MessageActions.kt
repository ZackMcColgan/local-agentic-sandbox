package com.operator.android.ui

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.path
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

/** Lightweight monochrome vector icons for Gemini-style message actions (Copy, Check, Share, TTS). */
object MessageActionIcons {
  val Copy: ImageVector by lazy {
    ImageVector.Builder(
      name = "MessageCopy",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(16f, 1f)
        horizontalLineTo(4f)
        curveTo(2.9f, 1f, 2f, 1.9f, 2f, 3f)
        verticalLineTo(17f)
        horizontalLineTo(4f)
        verticalLineTo(3f)
        horizontalLineTo(16f)
        verticalLineTo(1f)
        close()
        moveTo(19f, 5f)
        horizontalLineTo(8f)
        curveTo(6.9f, 5f, 6f, 5.9f, 6f, 7f)
        verticalLineTo(21f)
        curveTo(6f, 22.1f, 6.9f, 23f, 8f, 23f)
        horizontalLineTo(19f)
        curveTo(20.1f, 23f, 21f, 22.1f, 21f, 21f)
        verticalLineTo(7f)
        curveTo(21f, 5.9f, 20.1f, 5f, 19f, 5f)
        close()
        moveTo(19f, 21f)
        horizontalLineTo(8f)
        verticalLineTo(7f)
        horizontalLineTo(19f)
        verticalLineTo(21f)
        close()
      }
    }.build()
  }

  val Check: ImageVector by lazy {
    ImageVector.Builder(
      name = "MessageCheck",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(9f, 16.17f)
        lineTo(4.83f, 12f)
        lineTo(3.41f, 13.41f)
        lineTo(9f, 19f)
        lineTo(21f, 7f)
        lineTo(19.59f, 5.59f)
        lineTo(9f, 16.17f)
        close()
      }
    }.build()
  }

  val Share: ImageVector by lazy {
    ImageVector.Builder(
      name = "MessageShare",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(18f, 16.08f)
        curveTo(17.24f, 16.08f, 16.56f, 16.38f, 16.04f, 16.85f)
        lineTo(8.91f, 12.7f)
        curveTo(8.96f, 12.47f, 9f, 12.24f, 9f, 12f)
        reflectiveCurveTo(8.96f, 11.53f, 8.91f, 11.3f)
        lineTo(15.96f, 7.19f)
        curveTo(16.5f, 7.69f, 17.21f, 8f, 18f, 8f)
        curveTo(19.66f, 8f, 21f, 6.66f, 21f, 5f)
        reflectiveCurveTo(19.66f, 2f, 18f, 2f)
        reflectiveCurveTo(15f, 3.34f, 15f, 5f)
        curveTo(15f, 5.24f, 15.04f, 5.47f, 15.09f, 5.7f)
        lineTo(8.04f, 9.81f)
        curveTo(7.5f, 9.31f, 6.79f, 9f, 6f, 9f)
        curveTo(4.34f, 9f, 3f, 10.34f, 3f, 12f)
        reflectiveCurveTo(4.34f, 15f, 6f, 15f)
        curveTo(6.79f, 15f, 7.5f, 14.69f, 8.04f, 14.19f)
        lineTo(15.16f, 18.35f)
        curveTo(15.11f, 18.56f, 15.08f, 18.78f, 15.08f, 19f)
        curveTo(15.08f, 20.61f, 16.39f, 21.92f, 18f, 21.92f)
        reflectiveCurveTo(20.92f, 20.61f, 20.92f, 19f)
        reflectiveCurveTo(19.61f, 16.08f, 18f, 16.08f)
        close()
      }
    }.build()
  }

  val ReadAloud: ImageVector by lazy {
    ImageVector.Builder(
      name = "MessageReadAloud",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(3f, 9f)
        verticalLineTo(15f)
        horizontalLineTo(7f)
        lineTo(12f, 20f)
        verticalLineTo(4f)
        lineTo(7f, 9f)
        horizontalLineTo(3f)
        close()
        moveTo(16.5f, 12f)
        curveTo(16.5f, 10.23f, 15.48f, 8.71f, 14f, 7.97f)
        verticalLineTo(16.02f)
        curveTo(15.48f, 15.29f, 16.5f, 13.77f, 16.5f, 12f)
        close()
        moveTo(14f, 3.23f)
        verticalLineTo(5.29f)
        curveTo(16.89f, 6.15f, 19f, 8.83f, 19f, 12f)
        reflectiveCurveTo(16.89f, 17.85f, 14f, 18.71f)
        verticalLineTo(20.77f)
        curveTo(18.01f, 19.86f, 21f, 16.28f, 21f, 12f)
        reflectiveCurveTo(18.01f, 4.14f, 14f, 3.23f)
        close()
      }
    }.build()
  }

  val StopSpeech: ImageVector by lazy {
    ImageVector.Builder(
      name = "MessageStopSpeech",
      defaultWidth = 24.dp,
      defaultHeight = 24.dp,
      viewportWidth = 24f,
      viewportHeight = 24f
    ).apply {
      path(fill = SolidColor(Color.Black), pathFillType = PathFillType.NonZero) {
        moveTo(12f, 2f)
        curveTo(6.48f, 2f, 2f, 6.48f, 2f, 12f)
        reflectiveCurveTo(6.48f, 22f, 12f, 22f)
        reflectiveCurveTo(22f, 17.52f, 22f, 12f)
        reflectiveCurveTo(17.52f, 2f, 12f, 2f)
        close()
        moveTo(12f, 20f)
        curveTo(7.59f, 20f, 4f, 16.41f, 4f, 12f)
        reflectiveCurveTo(7.59f, 4f, 12f, 4f)
        reflectiveCurveTo(20f, 7.59f, 20f, 12f)
        reflectiveCurveTo(16.41f, 20f, 12f, 20f)
        close()
        moveTo(9f, 9f)
        horizontalLineTo(15f)
        verticalLineTo(15f)
        horizontalLineTo(9f)
        close()
      }
    }.build()
  }
}

private val FENCED_CODE_REGEX = Regex("```[\\s\\S]*?(?:```|$)|~~~[\\s\\S]*?(?:~~~|$)")
private val IMAGE_REGEX = Regex("!\\[([^\\]]*)]\\([^)]*\\)")
private val LINK_REGEX = Regex("\\[([^\\]]+)]\\([^)]*\\)")
private val REF_LINK_DEF_REGEX = Regex("(?m)^\\s*\\[[^\\]]+]:\\s*\\S+.*$")
private val INLINE_CODE_REGEX = Regex("`([^`]+)`")
private val HEADING_REGEX = Regex("(?m)^\\s{0,3}#{1,6}\\s+")
private val TRAILING_HASH_REGEX = Regex("(?m)\\s+#+\\s*$")
private val BLOCKQUOTE_REGEX = Regex("(?m)^\\s{0,3}>\\s?")
private val HORIZONTAL_RULE_REGEX = Regex("(?m)^\\s{0,3}([-*_])(?:\\s*\\1){2,}\\s*$")
private val TABLE_SEP_REGEX = Regex("(?m)^\\s*\\|?(?:\\s*:?-+:?\\s*\\|)+\\s*:?-+:?\\s*\\|?\\s*$")
private val LIST_MARKER_REGEX = Regex("(?m)^\\s*(?:[-*+]|\\d+[.)])\\s+")
private val BOLD_ITALIC_ASTERISK_REGEX = Regex("\\*{3}(.+?)\\*{3}")
private val BOLD_ASTERISK_REGEX = Regex("\\*{2}(.+?)\\*{2}")
private val ITALIC_ASTERISK_REGEX = Regex("\\*(?!\\s)(.+?)(?<!\\s)\\*")
private val BOLD_UNDERSCORE_REGEX = Regex("(?<![\\p{L}\\p{N}])__(.+?)__(?![\\p{L}\\p{N}])")
private val ITALIC_UNDERSCORE_REGEX = Regex("(?<![\\p{L}\\p{N}])_([^_\\s](?:[^_]*[^_\\s])?)_(?![\\p{L}\\p{N}])")
private val STRIKETHROUGH_REGEX = Regex("~~(.+?)~~")
private val HTML_TAG_REGEX = Regex("<[^>]+>")
private val MULTI_SPACE_REGEX = Regex("[ \\t]{2,}")
private val MULTI_NEWLINE_REGEX = Regex("\\n{3,}")

/**
 * Strips markdown formatting so [TextToSpeech] reads natural prose without
 * verbalizing syntax tokens like hashes, asterisks, backticks, or raw URLs.
 */
fun stripMarkdownForSpeech(text: String): String {
  if (text.isBlank()) return ""
  var out = text.replace("\r\n", "\n").replace('\r', '\n')
  out = FENCED_CODE_REGEX.replace(out, " ")
  out = IMAGE_REGEX.replace(out) { it.groupValues[1] }
  out = LINK_REGEX.replace(out) { it.groupValues[1] }
  out = REF_LINK_DEF_REGEX.replace(out, "")
  out = INLINE_CODE_REGEX.replace(out) { it.groupValues[1] }
  out = HEADING_REGEX.replace(out, "")
  out = TRAILING_HASH_REGEX.replace(out, "")
  out = BLOCKQUOTE_REGEX.replace(out, "")
  out = HORIZONTAL_RULE_REGEX.replace(out, "")
  out = TABLE_SEP_REGEX.replace(out, "")
  out = LIST_MARKER_REGEX.replace(out, "")
  out = BOLD_ITALIC_ASTERISK_REGEX.replace(out) { it.groupValues[1] }
  out = BOLD_ASTERISK_REGEX.replace(out) { it.groupValues[1] }
  out = ITALIC_ASTERISK_REGEX.replace(out) { it.groupValues[1] }
  out = BOLD_UNDERSCORE_REGEX.replace(out) { it.groupValues[1] }
  out = ITALIC_UNDERSCORE_REGEX.replace(out) { it.groupValues[1] }
  out = STRIKETHROUGH_REGEX.replace(out) { it.groupValues[1] }
  out = HTML_TAG_REGEX.replace(out, " ")
  out = out.replace('|', ' ')
  out = MULTI_SPACE_REGEX.replace(out, " ")
  out = out.lines().joinToString("\n") { it.trim() }
  out = MULTI_NEWLINE_REGEX.replace(out, "\n\n")
  return out.trim()
}

/**
 * Launches the Android plain-text share sheet via [Intent.createChooser].
 * Returns true if the chooser activity was launched, false if text was blank
 * or the environment could not resolve/start the intent (e.g. headless/Robolectric).
 */
fun sharePlainText(
  context: Context,
  text: String,
  chooserTitle: String = "Share message"
): Boolean {
  if (text.isBlank()) return false
  val sendIntent = Intent(Intent.ACTION_SEND).apply {
    type = "text/plain"
    putExtra(Intent.EXTRA_TEXT, text)
  }
  val chooser = Intent.createChooser(sendIntent, chooserTitle).apply {
    if (context !is Activity) {
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
  }
  return runCatching {
    context.startActivity(chooser)
    true
  }.getOrDefault(false)
}

/** Minimal speech engine abstraction so [MessageTtsController] is deterministic in tests. */
interface TtsSpeechEngine {
  fun speak(
    utteranceId: String,
    text: String,
    onDone: () -> Unit,
    onError: () -> Unit
  ): Boolean

  fun stop()
  fun shutdown()
}

private data class PendingUtterance(
  val utteranceId: String,
  val text: String,
  val onDone: () -> Unit,
  val onError: () -> Unit
)

/**
 * Android [TextToSpeech] adapter that initializes lazily on first playback,
 * dispatches completion callbacks on the main thread, and degrades gracefully
 * when no TTS engine is installed (emulators / Robolectric).
 */
class AndroidTtsEngine(context: Context) : TtsSpeechEngine {
  private val appContext = context.applicationContext
  private val mainHandler = Handler(Looper.getMainLooper())
  private var tts: TextToSpeech? = null
  private var ready: Boolean = false
  private var initFailed: Boolean = false
  private var isShutDown: Boolean = false
  private var activeCallbacks: Pair<String, Pair<() -> Unit, () -> Unit>>? = null
  private var pending: PendingUtterance? = null

  private fun ensureInitialized(): Boolean {
    if (isShutDown || initFailed) return false
    if (tts != null) return true
    val created = runCatching {
      TextToSpeech(appContext) { status ->
        mainHandler.post {
          if (isShutDown) return@post
          if (status == TextToSpeech.SUCCESS) {
            ready = true
            attachListener()
            val queued = pending
            pending = null
            if (queued != null) {
              speakNow(queued)
            }
          } else {
            initFailed = true
            val queued = pending
            pending = null
            queued?.onError?.invoke()
          }
        }
      }
    }.getOrNull()
    if (created == null) {
      initFailed = true
      return false
    }
    tts = created
    return true
  }

  private fun attachListener() {
    runCatching {
      tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
        override fun onStart(utteranceId: String?) = Unit

        override fun onDone(utteranceId: String?) {
          mainHandler.post {
            val current = activeCallbacks
            if (current != null && (utteranceId == null || current.first == utteranceId)) {
              activeCallbacks = null
              current.second.first.invoke()
            }
          }
        }

        @Deprecated("Deprecated in Android API")
        override fun onError(utteranceId: String?) {
          notifyError(utteranceId)
        }

        override fun onError(utteranceId: String?, errorCode: Int) {
          notifyError(utteranceId)
        }
      })
    }
  }

  private fun notifyError(utteranceId: String?) {
    mainHandler.post {
      val current = activeCallbacks
      if (current != null && (utteranceId == null || current.first == utteranceId)) {
        activeCallbacks = null
        current.second.second.invoke()
      }
    }
  }

  private fun speakNow(utterance: PendingUtterance): Boolean {
    activeCallbacks = utterance.utteranceId to (utterance.onDone to utterance.onError)
    val result = runCatching {
      tts?.speak(utterance.text, TextToSpeech.QUEUE_FLUSH, null, utterance.utteranceId)
    }.getOrNull()
    return if (result == TextToSpeech.SUCCESS) {
      true
    } else {
      activeCallbacks = null
      utterance.onError()
      false
    }
  }

  override fun speak(
    utteranceId: String,
    text: String,
    onDone: () -> Unit,
    onError: () -> Unit
  ): Boolean {
    if (!ensureInitialized()) return false
    val utterance = PendingUtterance(utteranceId, text, onDone, onError)
    if (!ready) {
      pending = utterance
      return true
    }
    return speakNow(utterance)
  }

  override fun stop() {
    pending = null
    activeCallbacks = null
    runCatching { tts?.stop() }
  }

  override fun shutdown() {
    isShutDown = true
    pending = null
    activeCallbacks = null
    runCatching {
      tts?.stop()
      tts?.shutdown()
    }
    tts = null
    ready = false
  }
}

/**
 * State holder for per-message text-to-speech playback.
 * Tracks [speakingMessageId] so tapping TTS starts reading, tapping again stops it,
 * and tapping another message cleanly switches playback.
 */
class MessageTtsController(private val engine: TtsSpeechEngine) {
  var speakingMessageId: String? by mutableStateOf(null)
    private set

  fun isSpeaking(messageId: String): Boolean = speakingMessageId == messageId

  fun toggle(messageId: String, rawText: String) {
    if (speakingMessageId == messageId) {
      stop()
      return
    }
    val speechText = stripMarkdownForSpeech(rawText)
    if (speechText.isBlank()) {
      stop()
      return
    }
    engine.stop()
    speakingMessageId = messageId
    val started = engine.speak(
      utteranceId = messageId,
      text = speechText,
      onDone = {
        if (speakingMessageId == messageId) {
          speakingMessageId = null
        }
      },
      onError = {
        if (speakingMessageId == messageId) {
          speakingMessageId = null
        }
      }
    )
    if (!started && speakingMessageId == messageId) {
      speakingMessageId = null
    }
  }

  fun stop() {
    engine.stop()
    speakingMessageId = null
  }

  fun shutdown() {
    speakingMessageId = null
    engine.shutdown()
  }
}

/** Creates a [MessageTtsController] scoped to the composition and shuts it down on dispose. */
@Composable
fun rememberMessageTtsController(engine: TtsSpeechEngine? = null): MessageTtsController {
  val context = LocalContext.current
  val controller = remember(engine, context) {
    MessageTtsController(engine ?: AndroidTtsEngine(context))
  }
  DisposableEffect(controller) {
    onDispose { controller.shutdown() }
  }
  return controller
}

/**
 * Gemini-style action row rendered directly under every completed assistant response:
 * one-tap Copy (with brief checkmark + "Copied" state), Share, and Read aloud / Stop TTS.
 */
@Composable
fun AssistantActionRow(
  text: String,
  isSpeaking: Boolean,
  onToggleTts: () -> Unit,
  modifier: Modifier = Modifier,
  onCopied: (() -> Unit)? = null,
  onShare: ((String) -> Unit)? = null
) {
  val clipboard = LocalClipboardManager.current
  val context = LocalContext.current
  val haptics = rememberOperatorHaptics()
  var copied by remember(text) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1_500L)
      copied = false
    }
  }

  DisableSelection {
    Row(
      modifier = modifier,
      horizontalArrangement = Arrangement.spacedBy(2.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      ActionIconChip(
        icon = if (copied) MessageActionIcons.Check else MessageActionIcons.Copy,
        contentDescription = if (copied) "Copied" else "Copy response",
        label = if (copied) "Copied" else null,
        highlighted = copied,
        onClick = {
          haptics.tap()
          clipboard.setText(AnnotatedString(text))
          copied = true
          onCopied?.invoke()
        }
      )
      ActionIconChip(
        icon = MessageActionIcons.Share,
        contentDescription = "Share response",
        onClick = {
          haptics.tap()
          if (onShare != null) onShare(text) else sharePlainText(context, text)
        }
      )
      ActionIconChip(
        icon = if (isSpeaking) MessageActionIcons.StopSpeech else MessageActionIcons.ReadAloud,
        contentDescription = if (isSpeaking) "Stop reading" else "Read aloud",
        highlighted = isSpeaking,
        onClick = {
          haptics.tap()
          onToggleTts()
        }
      )
    }
  }
}

/**
 * Compact subtle Copy + Share action row placed beneath user message bubbles
 * so full user prompts can be copied or shared with a single tap.
 */
@Composable
fun UserMessageActionRow(
  text: String,
  modifier: Modifier = Modifier,
  onCopied: (() -> Unit)? = null,
  onShare: ((String) -> Unit)? = null
) {
  val clipboard = LocalClipboardManager.current
  val context = LocalContext.current
  val haptics = rememberOperatorHaptics()
  var copied by remember(text) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1_500L)
      copied = false
    }
  }

  DisableSelection {
    Row(
      modifier = modifier,
      horizontalArrangement = Arrangement.spacedBy(2.dp),
      verticalAlignment = Alignment.CenterVertically
    ) {
      ActionIconChip(
        icon = if (copied) MessageActionIcons.Check else MessageActionIcons.Copy,
        contentDescription = if (copied) "Copied message" else "Copy message",
        label = if (copied) "Copied" else null,
        highlighted = copied,
        onClick = {
          haptics.tap()
          clipboard.setText(AnnotatedString(text))
          copied = true
          onCopied?.invoke()
        }
      )
      ActionIconChip(
        icon = MessageActionIcons.Share,
        contentDescription = "Share message",
        onClick = {
          haptics.tap()
          if (onShare != null) onShare(text) else sharePlainText(context, text)
        }
      )
    }
  }
}

/** Compact one-tap copy button for non-empty composer drafts. */
@Composable
fun ComposerCopyDraftButton(
  text: String,
  modifier: Modifier = Modifier,
  onCopied: (() -> Unit)? = null
) {
  val clipboard = LocalClipboardManager.current
  val haptics = rememberOperatorHaptics()
  var copied by remember(text) { mutableStateOf(false) }

  LaunchedEffect(copied) {
    if (copied) {
      delay(1_500L)
      copied = false
    }
  }

  ActionIconChip(
    icon = if (copied) MessageActionIcons.Check else MessageActionIcons.Copy,
    contentDescription = if (copied) "Draft copied" else "Copy draft",
    highlighted = copied,
    onClick = {
      haptics.tap()
      clipboard.setText(AnnotatedString(text))
      copied = true
      onCopied?.invoke()
    },
    modifier = modifier
  )
}

@Composable
private fun ActionIconChip(
  icon: ImageVector,
  contentDescription: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  label: String? = null,
  highlighted: Boolean = false
) {
  val tint = if (highlighted) OperatorPalette.Accent else OperatorPalette.TextSecondary
  val bg = if (highlighted) OperatorPalette.AccentSoft else Color.Transparent
  Box(
    contentAlignment = Alignment.Center,
    modifier = modifier
      .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
      .clip(RoundedCornerShape(10.dp))
      .background(bg)
      .semantics {
        this.contentDescription = contentDescription
        this.role = Role.Button
      }
      .clickable(onClick = onClick)
      .padding(horizontal = 8.dp, vertical = 6.dp)
  ) {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Icon(
        imageVector = icon,
        contentDescription = null,
        tint = tint,
        modifier = Modifier.size(18.dp)
      )
      if (label != null) {
        Spacer(Modifier.width(4.dp))
        Text(
          label,
          style = MaterialTheme.typography.labelSmall,
          color = tint
        )
      }
    }
  }
}
