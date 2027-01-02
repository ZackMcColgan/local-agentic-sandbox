package com.operator.android.ui

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.operator.android.data.CompactResult
import com.operator.android.data.CompactionInfo
import com.operator.android.data.ContextMeter
import com.operator.android.data.EngineStatus
import com.operator.android.data.TokenEconomics
import com.operator.android.data.parseCompactResult
import com.operator.android.data.parseCompactionInfo
import com.operator.android.data.parseContextMeter
import com.operator.android.data.parseEngineStatus
import com.operator.android.data.parseTokenEconomics
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class ModelContextCompactTest {
  @get:Rule val composeRule = createComposeRule()

  @Test fun parseEngineStatusReadsFields() {
    val json = JSONObject(
      """
      {
        "status": "running",
        "reachable": true,
        "engine": "llama.cpp",
        "model": "swift-qwen4-35b-a3b-gsq-iq3_xxs",
        "vram_mb": 20480,
        "max_context": 131072,
        "budget_tokens": 115000,
        "trigger_tokens": 85000
      }
      """.trimIndent()
    )
    val parsed = parseEngineStatus(json)
    assertEquals("running", parsed.status)
    assertTrue(parsed.reachable)
    assertEquals("llama.cpp", parsed.engine)
    assertEquals(20480, parsed.vramMb)
    assertEquals(131072L, parsed.maxContext)
    assertEquals(85000L, parsed.triggerTokens)
  }

  @Test fun parseContextMeterAndEconomicsAndCompaction() {
    val meter = parseContextMeter(
      JSONObject(
        """{"usedTokens": 42100, "windowTokens": 131072, "triggerTokens": 85000, "fillPercent": 32, "tickPercent": 65, "usedLabel": "42.1K", "windowLabel": "131K"}"""
      )
    )
    assertNotNull(meter)
    assertEquals(42100L, meter!!.usedTokens)
    assertEquals(131072L, meter.windowTokens)
    assertEquals(65, meter.tickPercent)

    val econ = parseTokenEconomics(
      JSONObject("""{"rounds": 6, "promptTokens": 148000, "outputTokens": 9200, "compactions": 1}""")
    )
    assertNotNull(econ)
    assertEquals(6, econ!!.rounds)
    assertEquals(1, econ.compactions)

    val compaction = parseCompactionInfo(
      JSONObject("""{"summary": "Summarized earlier debugging turns.", "tokensBefore": 88000, "tokensAfter": 24000}""")
    )
    assertNotNull(compaction)
    assertEquals(88000L, compaction!!.tokensBefore)
    assertEquals(24000L, compaction.tokensAfter)

    assertNull(parseContextMeter(null))
  }

  @Test fun parseCompactResultHandlesSuccessAndError() {
    val ok = parseCompactResult(
      JSONObject("""{"compacted": true, "tokensBefore": 90000, "tokensAfter": 22000, "summary": "Done"}""")
    )
    assertTrue(ok.ok)
    assertTrue(ok.compacted)
    assertEquals(90000L, ok.tokensBefore)
    assertEquals(22000L, ok.tokensAfter)

    val err = parseCompactResult(JSONObject("""{"error": "Thread not found"}"""))
    assertFalse(err.ok)
    assertEquals("Thread not found", err.message)
  }

  @Test fun resolveEffectiveContextMeterFallsBackToLiveAndEngine() {
    val meter = resolveEffectiveContextMeter(
      serverMeter = null,
      liveContextTokens = 65_536L,
      engineStatus = EngineStatus(
        status = "running",
        reachable = true,
        maxContext = 131_072L,
        triggerTokens = 85_000L
      )
    )
    assertEquals(65_536L, meter.usedTokens)
    assertEquals(131_072L, meter.windowTokens)
    assertEquals(50, meter.fillPercent)
    assertEquals(65, meter.tickPercent)
  }

  @Test fun contextSheetDisplaysStatsAndTriggersCompact() {
    var compactClicks = 0
    val meter = ContextMeter(
      usedTokens = 48_000L,
      windowTokens = 131_072L,
      triggerTokens = 85_000L,
      fillPercent = 37,
      tickPercent = 65,
      usedLabel = "48K",
      windowLabel = "131K"
    )
    composeRule.setContent {
      OperatorTheme {
        ContextSheetContent(
          meter = meter,
          tokenEconomics = TokenEconomics(rounds = 4, promptTokens = 96_000L, outputTokens = 5_400L, compactions = 1),
          compaction = CompactionInfo(summary = "Compacted build logs", tokensBefore = 86_000L, tokensAfter = 21_000L),
          isStreaming = false,
          isTemporary = false,
          compacting = false,
          compactResult = CompactResult(ok = true, compacted = true, tokensBefore = 48_000L, tokensAfter = 18_000L),
          onCompact = { compactClicks++ },
          onDone = {}
        )
      }
    }
    composeRule.onNodeWithText("Context").assertIsDisplayed()
    composeRule.onNodeWithText("48K").assertIsDisplayed()
    composeRule.onNodeWithText("Auto-compact trigger at 85K").assertIsDisplayed()
    composeRule.onNodeWithText("Compacted 48K → 18K").assertIsDisplayed()
    composeRule.onNodeWithText("Compact context").assertIsEnabled().performClick()
    assertEquals(1, compactClicks)
  }

  @Test fun contextSheetDisablesCompactWhileStreaming() {
    val meter = ContextMeter(usedTokens = 12_000L, windowTokens = 131_072L, fillPercent = 9)
    composeRule.setContent {
      OperatorTheme {
        ContextSheetContent(
          meter = meter,
          tokenEconomics = null,
          compaction = null,
          isStreaming = true,
          isTemporary = false,
          compacting = false,
          compactResult = null,
          onCompact = {},
          onDone = {}
        )
      }
    }
    composeRule.onNodeWithText("Compact context").assertIsNotEnabled()
  }

  @Test fun modelPickerShowsEngineControlAndContextButton() {
    var toggled = 0
    var openedContext = 0
    composeRule.setContent {
      OperatorTheme {
        ModelThinkingPickerContent(
          selectedModel = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
          selectedEffort = "xhigh",
          availableModels = DEFAULT_MODEL_OPTIONS,
          engineStatus = EngineStatus(status = "running", reachable = true, engine = "llama.cpp", vramMb = 20480),
          onSelectModel = {},
          onSelectEffort = {},
          onToggleEngine = { toggled++ },
          onOpenContext = { openedContext++ },
          onDone = {}
        )
      }
    }
    composeRule.onNodeWithText("llama.cpp").assertIsDisplayed()
    composeRule.onNodeWithText("Stop").performClick()
    composeRule.onNodeWithText("Context").performClick()
    assertEquals(1, toggled)
    assertEquals(1, openedContext)
  }
}
