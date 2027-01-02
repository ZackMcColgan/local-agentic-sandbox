package com.operator.android.data

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import java.util.Locale

/** Builds a properly configured [RecognizerIntent.ACTION_RECOGNIZE_SPEECH] intent. */
internal fun buildSpeechRecognizerIntent(
  packageName: String,
  locale: Locale = Locale.getDefault()
): Intent {
  val languageTag = locale.toLanguageTag().ifBlank { "en-US" }
  return Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
    putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
    putExtra(RecognizerIntent.EXTRA_LANGUAGE, languageTag)
    putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, languageTag)
    putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, packageName)
    putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
    putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
    putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 5_000L)
    putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 2_500L)
    putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 2_000L)
  }
}

/** Maps [SpeechRecognizer] error codes to concise, user-friendly guidance. */
internal fun friendlySpeechErrorMessage(errorCode: Int): String = when (errorCode) {
  SpeechRecognizer.ERROR_NO_MATCH -> "Didn't catch that — tap the mic and try again"
  SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "No speech heard — tap the mic and try again"
  SpeechRecognizer.ERROR_AUDIO -> "Microphone audio error — check mic access"
  SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone permission is required for voice input"
  SpeechRecognizer.ERROR_NETWORK,
  SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Speech recognition network issue — try again"
  SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "Voice recognizer is busy — try again in a moment"
  SpeechRecognizer.ERROR_CLIENT -> "Voice input stopped"
  SpeechRecognizer.ERROR_SERVER -> "Speech service unavailable — try again"
  else -> "Voice input couldn't complete — try again"
}

/** True for transient recognition errors that merit one automatic retry before failing. */
internal fun isRetryableSpeechError(errorCode: Int): Boolean =
  errorCode == SpeechRecognizer.ERROR_NO_MATCH ||
    errorCode == SpeechRecognizer.ERROR_RECOGNIZER_BUSY

/**
 * Voice dictation helper around the Android [SpeechRecognizer].
 * Captures partial results, configures silence timeouts, retries once on transient
 * ERROR_NO_MATCH / ERROR_RECOGNIZER_BUSY, and delivers transcripts for composer
 * drafting (never auto-sending or auto-steering).
 */
open class VoiceSteer(private val context: Context) {

  open val available: Boolean
    get() = SpeechRecognizer.isRecognitionAvailable(context)

  private var recognizer: SpeechRecognizer? = null

  /**
   * Starts dictation. [onPartial] receives interim live transcripts, [onResult]
   * receives the final transcript, and [onFailure] receives a friendly error string.
   */
  open fun start(
    onResult: (String) -> Unit,
    onFailure: (String) -> Unit,
    onPartial: (String) -> Unit = {}
  ) {
    stop()
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) !=
      PackageManager.PERMISSION_GRANTED
    ) {
      onFailure("Microphone permission is required for voice input")
      return
    }
    if (!available) {
      onFailure("Speech recognition is unavailable on this device")
      return
    }
    startAttempt(attempt = 0, onResult = onResult, onFailure = onFailure, onPartial = onPartial)
  }

  private fun startAttempt(
    attempt: Int,
    onResult: (String) -> Unit,
    onFailure: (String) -> Unit,
    onPartial: (String) -> Unit
  ) {
    destroyRecognizer()
    var lastPartial = ""
    var finished = false

    val speech = SpeechRecognizer.createSpeechRecognizer(context)
    speech.setRecognitionListener(object : RecognitionListener {
      override fun onReadyForSpeech(params: Bundle?) = Unit
      override fun onBeginningOfSpeech() = Unit
      override fun onRmsChanged(rmsdB: Float) = Unit
      override fun onBufferReceived(buffer: ByteArray?) = Unit
      override fun onEndOfSpeech() = Unit
      override fun onEvent(eventType: Int, params: Bundle?) = Unit

      override fun onPartialResults(partialResults: Bundle?) {
        if (finished) return
        val partial = bestTranscript(partialResults)
        if (partial.isNotEmpty()) {
          lastPartial = partial
          onPartial(partial)
        }
      }

      override fun onResults(results: Bundle?) {
        if (finished) return
        finished = true
        destroyRecognizer()
        val transcript = bestTranscript(results).ifEmpty { lastPartial }
        if (transcript.isEmpty()) {
          onFailure(friendlySpeechErrorMessage(SpeechRecognizer.ERROR_NO_MATCH))
        } else {
          onResult(transcript)
        }
      }

      override fun onError(error: Int) {
        if (finished) return
        // If partial speech was already recognized before NO_MATCH/TIMEOUT, keep it.
        if (lastPartial.isNotEmpty() &&
          (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT)
        ) {
          finished = true
          destroyRecognizer()
          onResult(lastPartial)
          return
        }
        // Retry once on transient recognizer startup glitches after a short cooldown so
        // Android's SpeechRecognizer binder finishes tearing down (prevents instant ERROR_RECOGNIZER_BUSY).
        if (attempt < MAX_RETRIES && isRetryableSpeechError(error)) {
          finished = true
          destroyRecognizer()
          android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
            startAttempt(
              attempt = attempt + 1,
              onResult = onResult,
              onFailure = onFailure,
              onPartial = onPartial
            )
          }, 250L)
          return
        }
        finished = true
        destroyRecognizer()
        onFailure(friendlySpeechErrorMessage(error))
      }
    })
    recognizer = speech
    speech.startListening(buildSpeechRecognizerIntent(context.packageName))
  }

  open fun stop() {
    destroyRecognizer()
  }

  private fun destroyRecognizer() {
    recognizer?.cancel()
    recognizer?.destroy()
    recognizer = null
  }

  private fun bestTranscript(bundle: Bundle?): String {
    val matches = bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) ?: return ""
    return matches.firstOrNull { it.isNotBlank() }?.trim().orEmpty()
  }

  companion object {
    private const val MAX_RETRIES = 1
  }
}
