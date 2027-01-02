package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.unit.dp
import com.github.takahirom.roborazzi.captureRoboImage
import com.operator.android.OperatorShellContent
import com.operator.android.data.BrowserLiveAction
import com.operator.android.data.BrowserLiveUiState
import com.operator.android.data.BrowserSessionState
import com.operator.android.data.CompactResult
import com.operator.android.data.CompactionInfo
import com.operator.android.data.ContextMeter
import com.operator.android.data.MessageDiff
import com.operator.android.data.Session
import com.operator.android.data.TokenEconomics
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Fixed clock so relative timestamps render deterministically in goldens. */
private const val NOW_MILLIS = 1_767_222_000_000L // 2025-12-31T23:00:00Z, pinned by tests

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class ScreenshotTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  private fun session(
    id: String,
    title: String,
    status: String,
    updatedAt: String,
    pinned: Boolean = false
  ) = Session(id = id, title = title, updatedAt = updatedAt, status = status, pinned = pinned)

  /** One-line truncated title, status dot, relative time, and the pinned badge. */
  @Test fun recents() {
    composeRule.setContent {
      OperatorTheme {
        RecentsScreen(
          sessions = listOf(
            session(
              id = "t1",
              title = "Fix drawer truncation in the recents list and add status dots for running sessions",
              status = "running",
              updatedAt = "2026-01-01T00:00:00Z"
            ),
            session(
              id = "t2",
              title = "Failed deployment investigation with a very long thread title that exceeds the row cap",
              status = "failed",
              updatedAt = "2025-12-28T12:00:00Z",
              pinned = true
            ),
            session(
              id = "temp-3",
              title = "Second line of a brief is ignored by the row title\nExtra context",
              status = "needs_input",
              updatedAt = "2025-12-31T18:00:00Z"
            )
          ),
          loading = false,
          error = null,
          onRefresh = {},
          onOpen = {},
          nowMillis = NOW_MILLIS
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/recents.png")
  }

  /**
   * Preview sample data for the chat goldens: the screen renders live
   * [PhasedUiState] derived from the view model, so the tests inject a fixed
   * sample covering every phased component to keep the goldens deterministic.
   */
  private fun previewState(running: Boolean = false) = PhasedUiState(
    messages = listOf(
      ChatBubble(
        id = "m1",
        role = "user",
        content = "TASK: refactor the drawer truncation, add status dots, and verify the chat feed goldens end to end across the whole pipeline."
      )
    ),
    thoughts = listOf(
      ChatBubble(
        id = "s-t1",
        role = "thinking",
        content = "checking the recents truncation fix\nRead RecentsScreen, compared sessionTitle against the stored titles, confirmed the ellipsis path before touching the feed."
      )
    ),
    toolPhases = listOf(
      ToolPhase("Explore", "5 calls", true),
      ToolPhase("Edit ChatScreen.kt", "+42 -17", true),
      ToolPhase("Run tests", if (running) "streaming…" else "31 tests pass", done = !running)
    ),
    approvals = listOf(
      ApprovalUi(id = "a1", tool = "shell", riskReason = "git push origin develop", targetDomain = null)
    ),
    assistantReply =
      "Done. The drawer rows truncate cleanly, status dots are live, and both goldens are recorded.",
    contextTokens = 48_000L,
    running = running,
    model = "Pi Qwen4 35B",
    tokenParts = listOf("48 tok/s", "ctx 48k", "cache 71%")
  )

  /** Phased chat with live sample data: brief bubble, thought chip, phase rows, approval, composer. */
  @Test fun chat() {
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = previewState(),
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {}
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/chat.png")
  }

  /** Phased chat while running: Steer/Stop controls and the Latest pill. */
  @Test fun phased() {
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = previewState(running = true),
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {},
          showLatest = true
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/phased.png")
  }

  @Test fun drawer() {
    composeRule.setContent {
      OperatorTheme {
        OperatorDrawer(
          sessions = listOf(
            session(id = "t1", title = "Audit Android QA gate", status = "running", updatedAt = "2025-12-31T22:59:00Z"),
            session(id = "t2", title = "Fix drawer truncation", status = "idle", updatedAt = "2025-12-31T22:42:00Z"),
            session(id = "t3", title = "Verify Pi worker tool bridge", status = "done", updatedAt = "2025-12-31T21:15:00Z"),
            session(id = "t4", title = "ROCm bandwidth comparison", status = "idle", updatedAt = "2025-12-31T19:00:00Z"),
            session(id = "t5", title = "In-app APK SHA-256 updater", status = "done", updatedAt = "2025-12-31T14:30:00Z"),
            session(id = "t6", title = "Morning briefing summary", status = "idle", updatedAt = "2025-12-30T12:00:00Z"),
            session(id = "t7", title = "Host bridge token hardening", status = "done", updatedAt = "2025-12-29T08:00:00Z"),
            session(id = "t8", title = "Browser lane takeover review", status = "idle", updatedAt = "2025-12-28T06:00:00Z")
          ),
          loading = false,
          error = null,
          onRefresh = {},
          onOpen = {},
          onSelectDestination = {},
          nowMillis = NOW_MILLIS
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/drawer.png")
  }

  /** Full OperatorShell under simulated Galaxy S24 status + nav bar insets with live state. */
  @Test fun operatorShellS24() {
    composeRule.setContent {
      OperatorTheme {
        OperatorShellContent(
          chatState = previewState(running = false),
          sessions = listOf(
            session(id = "t1", title = "Audit Android QA gate", status = "running", updatedAt = "2026-01-01T00:00:00Z")
          ),
          sessionsLoading = false,
          error = null,
          onRefreshSessions = {},
          onOpenSession = {},
          onNewChat = {},
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {},
          contentWindowInsets = WindowInsets(top = 38.dp, bottom = 24.dp)
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/operatorShellS24.png")
  }

  /**
   * Full OperatorShell with simulated status bar + open IME keyboard insets:
   * verifies header stays pinned below status bar, thoughts/tools are scoped per turn,
   * raw tool XML is rendered as ToolPhaseRow, Latest pill is hidden at bottom,
   * and composer uses compact icon buttons.
   */
  @Test fun operatorShellKeyboardInsets() {
    val multiTurnState = PhasedUiState(
      messages = listOf(
        ChatBubble(id = "u1", role = "user", content = "hi"),
        ChatBubble(
          id = "a1",
          role = "assistant",
          content = "Hi! I'm ready to help. What are you working on?",
          thought = "The user greeted me. Reply concisely."
        ),
        ChatBubble(id = "u2", role = "user", content = "browse to Amazon.com"),
        ChatBubble(
          id = "a2",
          role = "assistant",
          content = "Loaded Amazon.com homepage. What would you like to search for?",
          thought = "The user wants to browse Amazon.com; fetch via browser lane.",
          toolPhases = listOf(
            ToolPhase("fetch_webpage_markdown", "https://www.amazon.com", done = true)
          )
        )
      ),
      model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
      contextTokens = null,
      tokenParts = emptyList()
    )
    composeRule.setContent {
      OperatorTheme {
        OperatorShellContent(
          chatState = multiTurnState,
          sessions = listOf(
            session(id = "t1", title = "Browse Amazon", status = "idle", updatedAt = "2026-01-01T00:00:00Z")
          ),
          sessionsLoading = false,
          error = null,
          onRefreshSessions = {},
          onOpenSession = {},
          onNewChat = {},
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {},
          contentWindowInsets = WindowInsets(top = 38.dp, bottom = 24.dp),
          imeBottomInset = 310.dp
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/operatorShellKeyboardInsets.png")
  }

  /** Banner state: published version newer than the installed build. */
  @Test fun updateBannerAvailable() {
    composeRule.setContent {
      OperatorTheme {
        UpdateBanner(state = UpdateState.Available(versionCode = 3), onTap = {})
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/updateBannerAvailable.png")
  }

  /** Banner state: the APK is downloading, so the action pill is hidden. */
  @Test fun updateBannerDownloading() {
    composeRule.setContent {
      OperatorTheme {
        UpdateBanner(state = UpdateState.Downloading, onTap = {})
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/updateBannerDownloading.png")
  }

  /** Banner state: a failed download surfaces its message in the warning colour. */
  @Test fun updateBannerFailed() {
    composeRule.setContent {
      OperatorTheme {
        UpdateBanner(state = UpdateState.Failed("Download failed: HTTP 500"), onTap = {})
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/updateBannerFailed.png")
  }

  /**
   * Rich markdown assistant reply + redesigned composer: headings, bold, inline code,
   * bullet list, table, clickable link, fenced code card with syntax header + Copy,
   * and multiline composer draft with + attach left, mic icon, and emerald send arrow.
   */
  @Test fun chatRichMarkdown() {
    val richMarkdown = """
      ## ROCm Bandwidth Comparison
      Here is a quick summary with **bold**, `inline_code`, and [ROCm docs](https://rocm.docs.amd.com):

      - **RX 9070 XT**: ~896 GB/s (PCIe 5.0 x16)
      - **RX 7900 XTX**: 960 GB/s (384-bit GDDR6)

      | GPU | Bandwidth | Bus |
      | --- | --- | --- |
      | 7900 XTX | 960 GB/s | 384-bit |
      | 9070 XT | 896 GB/s | 256-bit |

      ```kotlin
      fun throughput(gbps: Int): String = "${'$'}gbps GB/s"
      ```
    """.trimIndent()

    val richState = PhasedUiState(
      messages = listOf(
        ChatBubble(id = "u1", role = "user", content = "Compare RX 9070 XT vs 7900 XTX bandwidth"),
        ChatBubble(
          id = "a1",
          role = "assistant",
          content = richMarkdown,
          thought = "Compare memory bus widths and bandwidth specs cleanly."
        )
      ),
      model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
      contextTokens = 18_400L,
      tokenParts = listOf("207 tok/s", "ctx 18k", "cache 99%"),
      draft = "Also check FP8 throughput\nand power draw under load"
    )
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = richState,
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {}
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/chatRichMarkdown.png")
  }

  /** Model & Thinking picker sheet with reasoning effort pills + model list. */
  @Test fun modelThinkingPicker() {
    composeRule.setContent {
      OperatorTheme {
        androidx.compose.material3.Surface(color = OperatorPalette.Surface) {
          ModelThinkingPickerContent(
            selectedModel = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
            selectedEffort = "xhigh",
            availableModels = DEFAULT_MODEL_OPTIONS,
            onSelectModel = {},
            onSelectEffort = {},
            onDone = {}
          )
        }
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/modelThinkingPicker.png")
  }

  /**
   * Rich rendering: inline SVG, fenced ```svg block, markdown image ![alt](url),
   * and image attachment thumbnails in both user bubble and composer strip.
   */
  @Test fun chatRichSvgAndImage() {
    val sampleSvg = """
      <svg viewBox="0 0 240 84" xmlns="http://www.w3.org/2000/svg">
        <rect x="4" y="4" width="232" height="76" rx="12" fill="#0F2922" stroke="#10B981" stroke-width="2"/>
        <circle cx="42" cy="42" r="20" fill="#10B981"/>
        <rect x="76" y="24" width="136" height="14" rx="4" fill="#F3F4F6"/>
        <rect x="76" y="48" width="96" height="10" rx="4" fill="#9CA3AF"/>
      </svg>
    """.trimIndent()

    val badgeSvg = """
      <svg viewBox="0 0 180 48" xmlns="http://www.w3.org/2000/svg">
        <rect x="2" y="2" width="176" height="44" rx="10" fill="#111827" stroke="#10B981" stroke-width="2"/>
        <circle cx="24" cy="24" r="8" fill="#10B981"/>
        <rect x="44" y="18" width="112" height="12" rx="4" fill="#E5E7EB"/>
      </svg>
    """.trimIndent()

    val dataSvgUri = "data:image/svg+xml;utf8," + java.net.URLEncoder.encode(badgeSvg, "UTF-8")

    val richAssistant = """
      Inline vector icon:
      $badgeSvg

      Fenced SVG card:
      ```svg
      $sampleSvg
      ```

      ![Telemetry Snapshot]($dataSvgUri)
    """.trimIndent()

    val thumbAttachment = ChatAttachment(
      name = "cluster-map.svg",
      path = "uploads/cluster-map.svg",
      mimeType = "image/svg+xml",
      previewBytes = sampleSvg.toByteArray(Charsets.UTF_8)
    )
    val queuedAttachment = ChatAttachment(
      name = "badge.svg",
      path = "uploads/badge.svg",
      mimeType = "image/svg+xml",
      previewBytes = badgeSvg.toByteArray(Charsets.UTF_8)
    )

    val state = PhasedUiState(
      messages = listOf(
        ChatBubble(
          id = "u1",
          role = "user",
          content = "Render the cluster SVG and snapshot",
          attachments = listOf(thumbAttachment)
        ),
        ChatBubble(
          id = "a1",
          role = "assistant",
          content = richAssistant
        )
      ),
      attachments = listOf(queuedAttachment),
      model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
      contextTokens = 12_400L,
      tokenParts = listOf("195 tok/s", "ctx 12k", "cache 94%")
    )

    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = state,
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {},
          onRemoveAttachment = {}
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/chatRichSvgAndImage.png")
  }

  /** Rich rendering: Mermaid & PlantUML diagram fallback cards with structured edge highlights. */
  @Test fun chatRichMermaidFallback() {
    val diagramReply = """
      ## Request Pipeline
      ```mermaid
      flowchart LR
        Client[Android App] --> Gateway[Sandbox API]
        Gateway --> Engine[Local LLM]
        Engine --> SSE[Token Stream]
      ```

      ```plantuml
      @startuml
      Mobile -> Server: POST /api/chat
      Server --> Mobile: SSE tokens
      @enduml
      ```
    """.trimIndent()

    val state = PhasedUiState(
      messages = listOf(
        ChatBubble(id = "u1", role = "user", content = "Draw the chat streaming pipeline"),
        ChatBubble(id = "a1", role = "assistant", content = diagramReply)
      ),
      model = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
      contextTokens = 9_200L,
      tokenParts = listOf("210 tok/s", "ctx 9.2k")
    )

    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = state,
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {}
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/chatRichMermaidFallback.png")
  }

  /** Fullscreen OLED media lightbox inspecting an SVG vector graphic with zoom controls. */
  @Test fun fullscreenMediaViewer() {
    val heroSvg = """
      <svg viewBox="0 0 320 180" xmlns="http://www.w3.org/2000/svg">
        <rect x="8" y="8" width="304" height="164" rx="16" fill="#0F2922" stroke="#10B981" stroke-width="3"/>
        <circle cx="96" cy="90" r="42" fill="#10B981"/>
        <rect x="160" y="58" width="124" height="22" rx="6" fill="#F3F4F6"/>
        <rect x="160" y="96" width="88" height="16" rx="5" fill="#9CA3AF"/>
      </svg>
    """.trimIndent()

    composeRule.setContent {
      OperatorTheme {
        FullscreenMediaViewerBody(
          media = FullscreenMediaContent.Svg(title = "cluster-map.svg", svgXml = heroSvg),
          onDismiss = {}
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/fullscreenMediaViewer.png")
  }

  /** Artifact bottom sheet inspecting multi-file unified diffs with color-coded rows. */
  @Test fun artifactDiffSheet() {
    val sampleDiffs = listOf(
      MessageDiff(
        path = "web-ui/lib/tokenEconomics.ts",
        diff = """
          @@ -12,4 +12,5 @@ export function formatContextK(tokens: number) {
           if (tokens <= 0) return "0";
          -return `${'$'}{Math.round(tokens / 1000)}k`;
          +if (tokens >= 100_000) return `${'$'}{Math.round(tokens / 1000)}K`;
          +return `${'$'}{(tokens / 1000).toFixed(1)}K`;
          }
        """.trimIndent(),
        addedLines = 2,
        removedLines = 1
      ),
      MessageDiff(
        path = "mobile-android/app/build.gradle.kts",
        diff = """
          @@ -14,3 +14,3 @@ android {
          -    versionCode = 3
          +    versionCode = 4
          """.trimIndent(),
        addedLines = 1,
        removedLines = 1
      )
    )
    composeRule.setContent {
      OperatorTheme {
        ArtifactSheetContent(
          artifact = SheetArtifact.Diff(title = "Changes", files = sampleDiffs),
          onDone = {}
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/artifactDiffSheet.png")
  }

  /** Context & Compaction bottom sheet with trigger tick, run totals, and compaction summary. */
  @Test fun contextSheet() {
    composeRule.setContent {
      OperatorTheme {
        ContextSheetContent(
          meter = ContextMeter(
            usedTokens = 54_200L,
            windowTokens = 131_072L,
            triggerTokens = 85_000L,
            fillPercent = 41,
            tickPercent = 65,
            usedLabel = "54.2K",
            windowLabel = "131K"
          ),
          tokenEconomics = TokenEconomics(
            rounds = 7,
            promptTokens = 162_000L,
            outputTokens = 11_400L,
            compactions = 1
          ),
          compaction = CompactionInfo(
            summary = "Summarized initial cluster audit and benchmark logs.",
            tokensBefore = 89_000L,
            tokensAfter = 24_500L
          ),
          isStreaming = false,
          isTemporary = false,
          compacting = false,
          compactResult = CompactResult(
            ok = true,
            compacted = true,
            tokensBefore = 89_000L,
            tokensAfter = 24_500L
          ),
          onCompact = {},
          onDone = {}
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/contextSheet.png")
  }

  /** Browser Live View bottom sheet showing live status, URL bar, approvals, and recent actions. */
  @Test fun browserLiveSheet() {
    composeRule.setContent {
      OperatorTheme {
        BrowserLiveSheetContent(
          liveState = BrowserLiveUiState(
            sheetOpen = true,
            sessionActive = true,
            sessionState = BrowserSessionState.AGENT_ACTING,
            url = "https://github.com/ZackMcColgan/local-agentic-sandbox/pulls",
            title = "Pull requests · local-agentic-sandbox",
            recentActions = listOf(
              BrowserLiveAction(
                tool = "browser_navigate",
                url = "https://github.com/ZackMcColgan/local-agentic-sandbox/pulls",
                outcome = "ok"
              ),
              BrowserLiveAction(
                tool = "browser_act",
                action = "click",
                elementName = "Merge pull request",
                outcome = "ok"
              )
            )
          ),
          browserApprovals = listOf(
            ApprovalUi(
              id = "appr-browser-1",
              tool = "browser_act",
              riskReason = "Click \"Merge pull request\" on github.com",
              targetDomain = "github.com"
            )
          ),
          onReconnect = {},
          onStartTakeover = {},
          onEndTakeover = {},
          onTogglePrivacy = {},
          onApprove = {},
          onReject = {},
          onClose = {}
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/browserLiveSheet.png")
  }

  /** Browser Live View in active Owner Takeover mode with Tap/Scroll, special keys, and keyboard bar. */
  @Test fun browserTakeoverActive() {
    composeRule.setContent {
      OperatorTheme {
        BrowserLiveSheetContent(
          liveState = BrowserLiveUiState(
            sheetOpen = true,
            sessionActive = true,
            takeoverActive = true,
            sessionState = BrowserSessionState.OWNER_TAKEOVER,
            url = "https://github.com/ZackMcColgan/local-agentic-sandbox/settings",
            title = "Repository Settings"
          ),
          browserApprovals = emptyList(),
          onReconnect = {},
          onStartTakeover = {},
          onEndTakeover = {},
          onTogglePrivacy = {},
          onApprove = {},
          onReject = {},
          onClose = {}
        )
      }
    }
    composeRule.onRoot().captureRoboImage("src/test/snapshots/browserTakeoverActive.png")
  }
}