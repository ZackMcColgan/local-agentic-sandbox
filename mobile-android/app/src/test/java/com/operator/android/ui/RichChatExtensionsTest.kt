package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.text.font.FontStyle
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
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class RichChatExtensionsTest {

  @get:Rule
  val composeRule = createAndroidComposeRule<ComponentActivity>()

  // --------------------------------------------------------------------------
  // 1. Table cards
  // --------------------------------------------------------------------------

  @Test
  fun formatsTableAsMarkdownForCopyAndRendersCardStackToggle() {
    val headers = listOf("Metric", "Value")
    val rows = listOf(listOf("Throughput", "960 GB/s"), listOf("VRAM", "24 GB"))
    val md = formatTableAsMarkdown(headers, rows)
    assertTrue(md.contains("| Metric | Value |"))
    assertTrue(md.contains("| Throughput | 960 GB/s |"))

    composeRule.setContent {
      OperatorTheme {
        RichTableCard(headers = headers, rows = rows)
      }
    }
    composeRule.onNodeWithText("TABLE").assertIsDisplayed()
    composeRule.onNodeWithText("2×2").assertIsDisplayed()
    composeRule.onNodeWithText("Cards").assertIsDisplayed()
    composeRule.onNodeWithText("Copy").assertIsDisplayed()
    composeRule.onNodeWithText("960 GB/s").assertIsDisplayed()

    // Toggle to Card-Stack layout for 2-column key-value table
    composeRule.onNodeWithText("Cards").performClick()
    composeRule.onNodeWithText("Grid").assertIsDisplayed()
    composeRule.onNodeWithText("Throughput").assertIsDisplayed()
  }

  // --------------------------------------------------------------------------
  // 2. Charts (JSON bar/line/pie & xychart-beta)
  // --------------------------------------------------------------------------

  @Test
  fun parsesJsonAndXyChartSpecsAndRendersCharts() {
    val barJson = """
      {
        "type": "bar",
        "title": "Token Speed",
        "labels": ["Q1", "Q2", "Q3"],
        "values": [42, 68, 95]
      }
    """.trimIndent()
    val barSpec = parseChartSpec(barJson, "chart")
    assertNotNull(barSpec)
    assertEquals(ChartType.BAR, barSpec!!.type)
    assertEquals("Token Speed", barSpec.title)
    assertEquals(listOf("Q1", "Q2", "Q3"), barSpec.labels)
    assertEquals(listOf(42.0, 68.0, 95.0), barSpec.datasets.first().values)

    val lineJson = """
      {
        "type": "line",
        "title": "Latency",
        "labels": ["1s", "2s", "3s"],
        "datasets": [
          { "label": "p50", "data": [12, 15, 11] },
          { "label": "p99", "data": [45, 52, 38] }
        ]
      }
    """.trimIndent()
    val lineSpec = parseChartSpec(lineJson, "chartjs")
    assertNotNull(lineSpec)
    assertEquals(ChartType.LINE, lineSpec!!.type)
    assertEquals(2, lineSpec.datasets.size)

    val pieJson = """{"type":"pie","title":"Mix","labels":["Kotlin","TS"],"values":[70,30]}"""
    val pieSpec = parseChartSpec(pieJson, "json-chart")
    assertNotNull(pieSpec)
    assertEquals(ChartType.PIE, pieSpec!!.type)

    val xy = """
      xychart-beta
        title "Sales"
        x-axis [jan, feb, mar]
        bar [100, 140, 180]
    """.trimIndent()
    val xySpec = parseChartSpec(xy, "xychart-beta")
    assertNotNull(xySpec)
    assertEquals("Sales", xySpec!!.title)
    assertEquals(listOf("jan", "feb", "mar"), xySpec.labels)

    val md = "```chart\n$barJson\n```\n\n```json-chart\n$pieJson\n```"
    val blocks = parseMarkdownBlocks(md)
    assertEquals(2, blocks.size)
    assertTrue(blocks[0] is MarkdownBlock.ChartBlock)
    assertTrue(blocks[1] is MarkdownBlock.ChartBlock)

    composeRule.setContent {
      OperatorTheme {
        Column(Modifier.verticalScroll(rememberScrollState())) {
          MarkdownMessage(md)
        }
      }
    }
    composeRule.onNodeWithText("BAR CHART").assertIsDisplayed()
    composeRule.onNodeWithText("Token Speed").assertIsDisplayed()
    composeRule.onNodeWithText("PIE CHART").assertIsDisplayed()
    composeRule.onNodeWithText("Kotlin").assertIsDisplayed()
    composeRule.onNodeWithText("70%").assertIsDisplayed()
  }

  // --------------------------------------------------------------------------
  // 3. Mermaid native render (flowchart, sequence, state, pie) + Source toggle
  // --------------------------------------------------------------------------

  @Test
  fun parsesAllSupportedMermaidDiagramsAndRendersWithSourceToggle() {
    val flowCode = """
      flowchart LR
        A[Client] -->|HTTP| B{Gateway}
        B -.-> C((LLM))
    """.trimIndent()
    val parsedFlow = parseMermaidDiagram(flowCode) as? ParsedMermaid.Flowchart
    assertNotNull(parsedFlow)
    assertTrue(parsedFlow!!.data.horizontal)
    assertEquals(3, parsedFlow.data.nodes.size)
    assertEquals(MermaidNodeShape.DIAMOND, parsedFlow.data.nodes[1].shape)
    assertEquals(MermaidNodeShape.CIRCLE, parsedFlow.data.nodes[2].shape)
    assertEquals("HTTP", parsedFlow.data.edges[0].label)
    assertTrue(parsedFlow.data.edges[1].dashed)

    val seqCode = """
      sequenceDiagram
        participant U as User
        participant S as Server
        U->>S: Prompt
        S-->>U: Stream
    """.trimIndent()
    val parsedSeq = parseMermaidDiagram(seqCode) as? ParsedMermaid.Sequence
    assertNotNull(parsedSeq)
    assertEquals(2, parsedSeq!!.data.participants.size)
    assertEquals(2, parsedSeq.data.messages.size)
    assertTrue(parsedSeq.data.messages[1].dashed)

    val stateCode = """
      stateDiagram-v2
        [*] --> Idle
        Idle --> Running : start
        Running --> [*]
    """.trimIndent()
    val parsedState = parseMermaidDiagram(stateCode) as? ParsedMermaid.State
    assertNotNull(parsedState)
    assertEquals(3, parsedState!!.data.transitions.size)

    val pieCode = """
      pie
        title Compute Split
        "GPU" : 80
        "CPU" : 20
    """.trimIndent()
    val parsedPie = parseMermaidDiagram(pieCode) as? ParsedMermaid.Pie
    assertNotNull(parsedPie)
    assertEquals(listOf("GPU", "CPU"), parsedPie!!.spec.labels)

    // Unsupported Mermaid type returns null so MermaidOrDiagramCard falls back gracefully
    assertNull(parseMermaidDiagram("gantt\n  title Plan\n  section A"))

    var openedFullscreen: FullscreenMediaContent? = null
    composeRule.setContent {
      OperatorTheme {
        MermaidOrDiagramCard(
          language = "mermaid",
          code = flowCode,
          diagramType = "Flowchart",
          onOpenFullscreen = { openedFullscreen = it }
        )
      }
    }
    composeRule.onNodeWithText("MERMAID · FLOWCHART").assertIsDisplayed()
    composeRule.onNodeWithText("Source").assertIsDisplayed()
    composeRule.onNodeWithText("Source").performClick()
    composeRule.onNodeWithText("Diagram").assertIsDisplayed()
    composeRule.onNodeWithText("⤢").performClick()
    assertTrue(openedFullscreen is FullscreenMediaContent.Diagram)
  }

  // --------------------------------------------------------------------------
  // 4. Callouts
  // --------------------------------------------------------------------------

  @Test
  fun parsesAllFiveCalloutTypesAndPreservesPlainBlockQuote() {
    val md = """
      > [!NOTE]
      > Helpful context here.

      > [!TIP] Pro Tip
      > Use **cached** builds.

      > [!IMPORTANT]
      > Key requirement.

      > [!WARNING]
      > Watch out for limits.

      > [!CAUTION]
      > Destructive action.

      > Plain quote
    """.trimIndent()

    val blocks = parseMarkdownBlocks(md)
    assertEquals(6, blocks.size)
    assertEquals(CalloutType.NOTE, (blocks[0] as MarkdownBlock.Callout).type)
    val tip = blocks[1] as MarkdownBlock.Callout
    assertEquals(CalloutType.TIP, tip.type)
    assertEquals("Pro Tip", tip.title)
    assertEquals(CalloutType.IMPORTANT, (blocks[2] as MarkdownBlock.Callout).type)
    assertEquals(CalloutType.WARNING, (blocks[3] as MarkdownBlock.Callout).type)
    assertEquals(CalloutType.CAUTION, (blocks[4] as MarkdownBlock.Callout).type)
    assertEquals(MarkdownBlock.BlockQuote("Plain quote"), blocks[5])

    composeRule.setContent {
      OperatorTheme {
        Column(Modifier.verticalScroll(rememberScrollState())) {
          MarkdownMessage(md)
        }
      }
    }
    composeRule.onNodeWithText("Note").assertIsDisplayed()
    composeRule.onNodeWithText("Pro Tip").assertIsDisplayed()
    composeRule.onNodeWithText("Warning").assertIsDisplayed()
    composeRule.onNodeWithText("Caution").assertIsDisplayed()
  }

  // --------------------------------------------------------------------------
  // 5. Checklists
  // --------------------------------------------------------------------------

  @Test
  fun parsesChecklistsAndTogglesInUi() {
    val md = """
      - [ ] Unchecked task
      - [x] Completed task
        - [X] Nested done
      - Regular bullet
    """.trimIndent()

    val blocks = parseMarkdownBlocks(md)
    assertEquals(4, blocks.size)
    assertEquals(MarkdownBlock.ChecklistItem(0, false, "Unchecked task"), blocks[0])
    assertEquals(MarkdownBlock.ChecklistItem(0, true, "Completed task"), blocks[1])
    assertEquals(MarkdownBlock.ChecklistItem(1, true, "Nested done"), blocks[2])
    assertEquals(MarkdownBlock.BulletItem(0, "Regular bullet"), blocks[3])

    composeRule.setContent {
      OperatorTheme {
        MarkdownMessage(md)
      }
    }
    composeRule.onNodeWithText("Unchecked task").assertIsDisplayed()
    composeRule.onNodeWithText("Completed task").assertIsDisplayed()
    composeRule.onNodeWithText("Unchecked task").performClick()
  }

  // --------------------------------------------------------------------------
  // 6. Collapsibles
  // --------------------------------------------------------------------------

  @Test
  fun parsesCollapsiblesAndExpandsOnTap() {
    val md = """
      <details>
      <summary>Build Logs</summary>
      All 12 modules compiled cleanly.
      </details>
    """.trimIndent()

    val blocks = parseMarkdownBlocks(md)
    assertEquals(1, blocks.size)
    val c = blocks[0] as MarkdownBlock.Collapsible
    assertEquals("Build Logs", c.summary)
    assertEquals("All 12 modules compiled cleanly.", c.body)
    assertFalse(c.initiallyOpen)

    composeRule.setContent {
      OperatorTheme {
        MarkdownMessage(md)
      }
    }
    composeRule.onNodeWithText("Build Logs").assertIsDisplayed()
    composeRule.onNodeWithText("Build Logs").performClick()
    composeRule.onNodeWithText("All 12 modules compiled cleanly.").assertIsDisplayed()
  }

  // --------------------------------------------------------------------------
  // 7. Syntax highlighting
  // --------------------------------------------------------------------------

  @Test
  fun highlightsMultipleLanguagesWithDistinctSyntaxSpans() {
    val kt = highlightCode("@Composable fun greet(n: Int = 42) = \"hi\" // comment", "kotlin")
    assertTrue(kt.spanStyles.any { it.item.color == SyntaxColors.TypeOrAnn })
    assertTrue(kt.spanStyles.any { it.item.color == SyntaxColors.Keyword })
    assertTrue(kt.spanStyles.any { it.item.color == SyntaxColors.Number })
    assertTrue(kt.spanStyles.any { it.item.color == SyntaxColors.StringLit })
    assertTrue(kt.spanStyles.any { it.item.color == SyntaxColors.Comment && it.item.fontStyle == FontStyle.Italic })

    val json = highlightCode("""{"enabled": true, "count": 7}""", "json")
    assertTrue(json.spanStyles.any { it.item.color == SyntaxColors.Key })
    assertTrue(json.spanStyles.any { it.item.color == SyntaxColors.Keyword })
    assertTrue(json.spanStyles.any { it.item.color == SyntaxColors.Number })

    val py = highlightCode("def run():\n  # note\n  return 'ok'", "python")
    assertTrue(py.spanStyles.any { it.item.color == SyntaxColors.Keyword })
    assertTrue(py.spanStyles.any { it.item.color == SyntaxColors.Comment })
    assertTrue(py.spanStyles.any { it.item.color == SyntaxColors.StringLit })

    val sql = highlightCode("SELECT id FROM users WHERE active = 1 -- filter", "sql")
    assertTrue(sql.spanStyles.any { it.item.color == SyntaxColors.Keyword })
    assertTrue(sql.spanStyles.any { it.item.color == SyntaxColors.Comment })

    val xml = highlightCode("<!-- hdr --><div class=\"card\">ok</div>", "html")
    assertTrue(xml.spanStyles.any { it.item.color == SyntaxColors.Tag })
    assertTrue(xml.spanStyles.any { it.item.color == SyntaxColors.Comment })

    val yaml = highlightCode("name: operator\nenabled: true\n# comment", "yaml")
    assertTrue(yaml.spanStyles.any { it.item.color == SyntaxColors.Key })
    assertTrue(yaml.spanStyles.any { it.item.color == SyntaxColors.Keyword })
  }

  // --------------------------------------------------------------------------
  // 8. Diff rendering
  // --------------------------------------------------------------------------

  @Test
  fun parsesDiffBlockComputesStatsAndRenders() {
    val md = """
      ```diff
      --- a/App.kt
      +++ b/App.kt
      @@ -1,3 +1,3 @@
       fun main() {
      -  println("old")
      +  println("new")
      +  println("extra")
       }
      ```
    """.trimIndent()

    val blocks = parseMarkdownBlocks(md)
    assertEquals(1, blocks.size)
    val diff = blocks[0] as MarkdownBlock.DiffBlock
    val stats = computeDiffStats(diff.code)
    assertEquals(2, stats.additions)
    assertEquals(1, stats.deletions)

    composeRule.setContent {
      OperatorTheme {
        MarkdownMessage(md)
      }
    }
    composeRule.onNodeWithText("DIFF").assertIsDisplayed()
    composeRule.onNodeWithText("+2").assertIsDisplayed()
    composeRule.onNodeWithText("-1").assertIsDisplayed()
    composeRule.onNodeWithText("Copy").assertIsDisplayed()
  }

  // --------------------------------------------------------------------------
  // 9. Math rendering (block + currency-guarded inline + LaTeX-to-Unicode)
  // --------------------------------------------------------------------------

  @Test
  fun formatsLatexMathGuardsCurrencyAndRendersMathBlock() {
    assertEquals("α + β ≤ ∞", formatLatexMath("""\alpha + \beta \leq \infty"""))
    assertEquals("x² + y₀ = √(a/b)", formatLatexMath("""x^2 + y_0 = \sqrt{\frac{a}{b}}"""))
    assertEquals("∑ᵢ xᵢ/n ⇒ μ", formatLatexMath("""\sum_{i} \frac{x_i}{n} \Rightarrow \mu"""))
    assertEquals("(a + b)/(c + d)", formatLatexMath("""\frac{a + b}{c + d}"""))

    // Currency must NOT trigger inline math
    val currency = parseInlineMarkdown("Plan costs $5/mo or $10 and $20 total.")
    assertEquals("Plan costs $5/mo or $10 and $20 total.", currency.text)

    // Inline math DOES format
    val inlineMath = parseInlineMarkdown("Formula \$E = mc^2\$ and \$\\alpha \\neq \\beta\$.")
    assertTrue(inlineMath.text.contains("E = mc²"))
    assertTrue(inlineMath.text.contains("α ≠ β"))

    // Block math
    val md = """
      $$
      \int_0^\infty e^{-x^2} dx = \frac{\sqrt{\pi}}{2}
      $$
    """.trimIndent()
    val blocks = parseMarkdownBlocks(md)
    assertEquals(1, blocks.size)
    assertTrue(blocks[0] is MarkdownBlock.MathBlock)

    composeRule.setContent {
      OperatorTheme {
        MarkdownMessage(md)
      }
    }
    composeRule.onNodeWithText("MATH").assertIsDisplayed()
    composeRule.onNodeWithText("LaTeX").assertIsDisplayed()
  }

  // --------------------------------------------------------------------------
  // 10. Emoji shortcodes
  // --------------------------------------------------------------------------

  @Test
  fun replacesEmojiShortcodesAndPreservesInlineCode() {
    assertEquals("Deploy 🚀 passed ✅ :unknown_code:", replaceEmojiShortcodes("Deploy :rocket: passed :white_check_mark: :unknown_code:"))
    assertTrue(EMOJI_SHORTCODES.size >= 50)

    val annotated = parseInlineMarkdown("Ship :rocket: and keep `:rocket:` literal :sparkles:")
    assertTrue(annotated.text.contains("🚀"))
    assertTrue(annotated.text.contains("✨"))
    assertTrue(annotated.text.contains(":rocket:"))
  }

  // --------------------------------------------------------------------------
  // 11. Link previews
  // --------------------------------------------------------------------------

  @Test
  fun detectsStandaloneLinkPreviewsAndRendersCard() {
    val md = """
      https://developer.android.com/jetpack/compose

      [Kotlin Docs](https://kotlinlang.org/docs/home.html)

      Inline [link](https://example.com) stays in paragraph.
    """.trimIndent()

    val blocks = parseMarkdownBlocks(md)
    assertEquals(3, blocks.size)
    val lp1 = blocks[0] as MarkdownBlock.LinkPreview
    assertEquals("developer.android.com", lp1.domain)
    val lp2 = blocks[1] as MarkdownBlock.LinkPreview
    assertEquals("Kotlin Docs", lp2.title)
    assertEquals("kotlinlang.org", lp2.domain)
    assertTrue(blocks[2] is MarkdownBlock.Paragraph)

    // Unsafe URLs must not become link previews
    assertNull(parseStandaloneLinkPreview("javascript:alert(1)"))

    composeRule.setContent {
      OperatorTheme {
        MarkdownMessage(md)
      }
    }
    composeRule.onNodeWithText("developer.android.com").assertIsDisplayed()
    composeRule.onNodeWithText("Kotlin Docs").assertIsDisplayed()
  }

  // --------------------------------------------------------------------------
  // 12. Image galleries
  // --------------------------------------------------------------------------

  @Test
  fun groupsConsecutiveImagesIntoGalleryAndRendersCountBadge() {
    val svgDataUri = "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2040%2040%22%3E%3Crect%20width%3D%2240%22%20height%3D%2240%22%20fill%3D%22%2310B981%22%2F%3E%3C%2Fsvg%3E"
    val md = """
      ![First]($svgDataUri)
      ![Second]($svgDataUri)
      ![Third]($svgDataUri)

      Text between.

      ![Solo]($svgDataUri)
    """.trimIndent()

    val blocks = parseMarkdownBlocks(md)
    assertEquals(3, blocks.size)
    val gallery = blocks[0] as MarkdownBlock.ImageGallery
    assertEquals(3, gallery.images.size)
    assertTrue(blocks[1] is MarkdownBlock.Paragraph)
    assertTrue(blocks[2] is MarkdownBlock.ImageBlock)

    composeRule.setContent {
      OperatorTheme {
        MarkdownMessage(md)
      }
    }
    composeRule.onNodeWithText("GALLERY · 3").assertIsDisplayed()
    composeRule.onNodeWithText("1/3").assertIsDisplayed()
    composeRule.onNodeWithText("2/3").assertIsDisplayed()
    composeRule.onNodeWithText("3/3").assertIsDisplayed()
  }
}
