package com.operator.android.ui

import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownTextTest {
  @Test
  fun parsesHeadingsListsQuotesTablesAndFencedCode() {
    val md = """
      ## Summary
      Intro paragraph with **bold** and `inline_code`.

      - First bullet
      - Second bullet

      1. Step one
      2. Step two

      > Important note

      | GPU | Bandwidth |
      | --- | --- |
      | 7900 XTX | 960 GB/s |
      | 9070 XT | 896 GB/s |

      ```kotlin
      val ok = true
      ```
    """.trimIndent()

    val blocks = parseMarkdownBlocks(md)
    assertEquals(MarkdownBlock.Heading(2, "Summary"), blocks[0])
    assertEquals(MarkdownBlock.Paragraph("Intro paragraph with **bold** and `inline_code`."), blocks[1])
    assertEquals(MarkdownBlock.BulletItem(0, "First bullet"), blocks[2])
    assertEquals(MarkdownBlock.BulletItem(0, "Second bullet"), blocks[3])
    assertEquals(MarkdownBlock.OrderedItem("1", 0, "Step one"), blocks[4])
    assertEquals(MarkdownBlock.OrderedItem("2", 0, "Step two"), blocks[5])
    assertEquals(MarkdownBlock.BlockQuote("Important note"), blocks[6])
    assertEquals(
      MarkdownBlock.Table(
        headers = listOf("GPU", "Bandwidth"),
        rows = listOf(listOf("7900 XTX", "960 GB/s"), listOf("9070 XT", "896 GB/s"))
      ),
      blocks[7]
    )
    assertEquals(MarkdownBlock.CodeBlock("kotlin", "val ok = true"), blocks[8])
  }

  @Test
  fun parsesInlineStylesAndSafeLinksOnly() {
    val annotated = parseInlineMarkdown(
      "Use **bold**, *italic*, ~~old~~, `cmd`, [Docs](https://example.com), and [Bad](javascript:alert(1))."
    )
    assertTrue(annotated.text.contains("bold"))
    assertTrue(annotated.spanStyles.any { it.item.fontWeight == FontWeight.Bold })
    assertTrue(annotated.spanStyles.any { it.item.fontStyle == FontStyle.Italic })
    assertTrue(annotated.spanStyles.any { it.item.textDecoration == TextDecoration.LineThrough })
    assertTrue(annotated.spanStyles.any { it.item.fontFamily == FontFamily.Monospace })

    val links = annotated.getLinkAnnotations(0, annotated.length)
    assertEquals(1, links.size)
    assertEquals("https://example.com", (links.first().item as LinkAnnotation.Url).url)
  }

  @Test
  fun preservesSnakeCaseIdentifiersAndHandlesStreamingUnclosedMarkers() {
    val snake = parseInlineMarkdown("Call fetch_webpage_markdown on swift_qwen4")
    assertEquals("Call fetch_webpage_markdown on swift_qwen4", snake.text)
    assertTrue(snake.spanStyles.none { it.item.fontStyle == FontStyle.Italic })

    val streaming = parseInlineMarkdown("Streaming **unclosed bold and `unclosed code")
    assertEquals("Streaming **unclosed bold and `unclosed code", streaming.text)
  }
}
