package com.operator.android.ui

import android.content.Context
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.test.core.app.ApplicationProvider
import com.operator.android.data.OperatorRepository
import com.operator.android.data.OperatorSettings
import com.operator.android.data.VoiceSteer
import com.operator.android.data.buildSpeechRecognizerIntent
import com.operator.android.data.friendlySpeechErrorMessage
import com.operator.android.data.isRetryableSpeechError
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.Locale

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class VoiceDraftTest {

  private class FakeVoiceSteer(context: Context) : VoiceSteer(context) {
    var startedCount = 0
    var stoppedCount = 0
    var lastOnPartial: ((String) -> Unit)? = null
    var lastOnResult: ((String) -> Unit)? = null
    var lastOnFailure: ((String) -> Unit)? = null

    override val available: Boolean = true

    override fun start(
      onResult: (String) -> Unit,
      onFailure: (String) -> Unit,
      onPartial: (String) -> Unit
    ) {
      startedCount++
      lastOnResult = onResult
      lastOnFailure = onFailure
      lastOnPartial = onPartial
    }

    override fun stop() {
      stoppedCount++
    }
  }

  private fun newViewModel(context: Context, fakeVoice: FakeVoiceSteer): ChatViewModel {
    val settings = OperatorSettings(context)
    val repo = OperatorRepository(settings)
    return ChatViewModel(repository = repo, voiceSteer = fakeVoice)
  }

  @Test
  fun speechIntentSetsStringLanguageModelPartialAndTimeouts() {
    val intent = buildSpeechRecognizerIntent("com.operator.android", Locale.US)
    assertEquals(RecognizerIntent.ACTION_RECOGNIZE_SPEECH, intent.action)
    assertEquals(
      RecognizerIntent.LANGUAGE_MODEL_FREE_FORM,
      intent.getStringExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL)
    )
    assertEquals("en-US", intent.getStringExtra(RecognizerIntent.EXTRA_LANGUAGE))
    assertEquals("en-US", intent.getStringExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE))
    assertEquals("com.operator.android", intent.getStringExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE))
    assertTrue(intent.getBooleanExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false))
    assertTrue(intent.getLongExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 0L) > 0L)
    assertTrue(intent.getLongExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 0L) > 0L)
  }

  @Test
  fun errorCode7MapsToFriendlyMessageAndIsRetryable() {
    val msg = friendlySpeechErrorMessage(SpeechRecognizer.ERROR_NO_MATCH)
    assertFalse("must not expose raw error code 7", msg.contains("code 7", ignoreCase = true))
    assertTrue(msg.contains("try again", ignoreCase = true))
    assertTrue(isRetryableSpeechError(SpeechRecognizer.ERROR_NO_MATCH))
    assertTrue(isRetryableSpeechError(SpeechRecognizer.ERROR_RECOGNIZER_BUSY))
    assertFalse(isRetryableSpeechError(SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS))
  }

  @Test
  fun voiceSteerFailsCleanlyWithoutRecordAudioPermission() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val voice = VoiceSteer(context)
    var failure: String? = null
    voice.start(
      onResult = { throw AssertionError("Should not succeed without RECORD_AUDIO") },
      onFailure = { failure = it }
    )
    assertTrue(failure != null && failure!!.contains("permission", ignoreCase = true))
  }

  @Test
  fun voiceDraftsIntoComposerAndNeverAutoSendsOrSteers() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val fakeVoice = FakeVoiceSteer(context)
    val vm = newViewModel(context, fakeVoice)

    vm.updateDraft("Check")
    vm.toggleVoiceDraft()
    assertTrue(vm.state.value.listening)
    assertEquals(1, fakeVoice.startedCount)

    // Partial result updates composer draft live without sending any message.
    fakeVoice.lastOnPartial?.invoke("the failing")
    assertEquals("Check the failing", vm.state.value.draft)
    assertTrue(vm.state.value.messages.isEmpty())
    assertFalse(vm.state.value.busy)

    // Final result settles draft and stops listening; still no auto-send or auto-steer.
    fakeVoice.lastOnResult?.invoke("the failing lint check")
    assertEquals("Check the failing lint check", vm.state.value.draft)
    assertFalse(vm.state.value.listening)
    assertTrue(vm.state.value.messages.isEmpty())
    assertFalse(vm.state.value.busy)
  }

  @Test
  fun voiceErrorIsTransientNotMainErrorBannerAndClearsOnEdit() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val fakeVoice = FakeVoiceSteer(context)
    val vm = newViewModel(context, fakeVoice)

    vm.toggleVoiceDraft()
    fakeVoice.lastOnFailure?.invoke("Didn't catch that — tap the mic and try again")

    assertFalse(vm.state.value.listening)
    assertNull("main error banner must stay clear for voice errors", vm.state.value.error)
    assertEquals("Didn't catch that — tap the mic and try again", vm.state.value.voiceError)

    vm.updateDraft("manual edit")
    assertNull(vm.state.value.voiceError)
  }

  @Test
  fun secondMicTapStopsListeningAndPreservesDraft() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val fakeVoice = FakeVoiceSteer(context)
    val vm = newViewModel(context, fakeVoice)

    vm.toggleVoiceDraft()
    fakeVoice.lastOnPartial?.invoke("partial note")
    vm.toggleVoiceDraft()

    assertFalse(vm.state.value.listening)
    assertEquals(1, fakeVoice.stoppedCount)
    assertEquals("partial note", vm.state.value.draft)
  }
}
