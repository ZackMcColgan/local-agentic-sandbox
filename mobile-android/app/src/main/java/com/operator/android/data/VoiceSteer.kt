package com.operator.android.data

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.speech.RecognizerIntent
import android.speech.RecognitionListener
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat
import java.util.Locale

/**
 * Slice 3 voice steering: dictation helper around the on-device speech recognizer.
 * The recognizer is created per session and released by [stop]; no external model,
 * the platform's own ASR performs the transcription.
 */
class VoiceSteer(private val context: Context) {

  val available: Boolean
    get() = SpeechRecognizer.isRecognitionAvailable(context)

  private var recognizer: SpeechRecognizer? = null

  /** Starts listening; [onResult] receives the best transcript, [onFailure] a message. */
  fun start(onResult: (String) -> Unit, onFailure: (String) -> Unit) {
    stop()
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) !=
      PackageManager.PERMISSION_GRANTED
    ) {
      onFailure("Microphone permission is required for voice steering")
      return
    }
    if (!available) {
      onFailure("Speech recognition unavailable on this device")
      return
    }
    val speech = SpeechRecognizer.createSpeechRecognizer(context).apply {
      setRecognitionListener(object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) = Unit
        override fun onBeginningOfSpeech() = Unit
        override fun onRmsChanged(rmsdB: Float) = Unit
        override fun onBufferReceived(buffer: ByteArray?) = Unit
        override fun onEndOfSpeech() = Unit
        override fun onError(error: Int) {
          onFailure("Speech recognition failed (code $error)")
        }

        override fun onEvent(eventType: Int, params: Bundle?) = Unit
        override fun onPartialResults(partialResults: Bundle?) = Unit
        override fun onResults(results: Bundle?) {
          val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
          val transcript = matches?.firstOrNull()?.trim().orEmpty()
          if (transcript.isEmpty()) onFailure("No speech detected") else onResult(transcript)
        }
      })
    }
    recognizer = speech
    val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
      .putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault())
      .putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, Locale.getDefault())
      .putExtra(RecognizerIntent.EXTRA_PROMPT, "Steer the Operator session")
    speech.startListening(intent)
  }

  fun stop() {
    recognizer?.cancel()
    recognizer?.destroy()
    recognizer = null
  }
}