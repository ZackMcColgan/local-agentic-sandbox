package com.operator.android.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class RichRenderingTest {

  @Test
  fun parsesFencedSvgAndXmlSvgAsSvgBlocks() {
    val md = """
      Here is a vector icon:

      ```svg
      <svg viewBox="0 0 100 50" xmlns="http://www.w3.org/2000/svg">
        <rect width="100" height="50" fill="#10B981" />
      </svg>
      ```

      ```xml
      <?xml version="1.0" encoding="UTF-8"?>
      <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>
      ```
    """.trimIndent()

    val blocks = parseMarkdownBlocks(md)
    assertEquals(3, blocks.size)
    assertTrue(blocks[0] is MarkdownBlock.Paragraph)
    val svg1 = blocks[1] as MarkdownBlock.SvgBlock
    assertEquals("svg", svg1.language)
    assertTrue(svg1.svgXml.startsWith("<svg"))
    val svg2 = blocks[2] as MarkdownBlock.SvgBlock
    assertEquals("xml", svg2.language)
    assertTrue(svg2.svgXml.contains("<circle"))
  }

  @Test
  fun parsesInlineSingleLineMultiLineAndStreamingSvg() {
    val inline = """
      Before <svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="18" fill="#10B981"/></svg> After

      <svg viewBox="0 0 120 40">
        <rect x="2" y="2" width="116" height="36" rx="8" fill="#0F2922"/>
      </svg>
    """.trimIndent()

    val blocks = parseMarkdownBlocks(inline)
    assertEquals(4, blocks.size)
    assertEquals(MarkdownBlock.Paragraph("Before"), blocks[0])
    assertTrue(blocks[1] is MarkdownBlock.SvgBlock)
    assertEquals(MarkdownBlock.Paragraph("After"), blocks[2])
    assertTrue(blocks[3] is MarkdownBlock.SvgBlock)

    // Unclosed streaming SVG falls back safely to a code block instead of crashing or dropping text.
    val streaming = "Working:\n<svg viewBox=\"0 0 100 100\"><rect width=\"50\""
    val streamBlocks = parseMarkdownBlocks(streaming)
    assertEquals(2, streamBlocks.size)
    assertEquals(MarkdownBlock.Paragraph("Working:"), streamBlocks[0])
    assertTrue(streamBlocks[1] is MarkdownBlock.CodeBlock)
  }

  @Test
  fun sanitizesDangerousSvgMarkupAndRendersBitmap() {
    val dirty = """
      <!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
      <svg viewBox="0 0 160 80" onload="alert(1)" xmlns="http://www.w3.org/2000/svg">
        <script>alert('xss')</script>
        <foreignObject><body xmlns="http://www.w3.org/1999/xhtml">bad</body></foreignObject>
        <a href="javascript:alert(2)"><rect width="160" height="80" fill="#10B981"/></a>
      </svg>
    """.trimIndent()

    val clean = sanitizeSvgXml(dirty)
    assertFalse(clean.contains("<!DOCTYPE", ignoreCase = true))
    assertFalse(clean.contains("<!ENTITY", ignoreCase = true))
    assertFalse(clean.contains("<script", ignoreCase = true))
    assertFalse(clean.contains("<foreignObject", ignoreCase = true))
    assertFalse(clean.contains("onload", ignoreCase = true))
    assertFalse(clean.contains("javascript:", ignoreCase = true))
    assertEquals("160×80", extractSvgDimensionsLabel(clean))

    val bmp = renderSvgToBitmap(clean)
    assertNotNull("Expected AndroidSVG to render sanitized SVG to Bitmap", bmp)
    assertTrue(bmp!!.width >= 32)
    assertTrue(bmp.height >= 32)
  }

  @Test
  fun parsesMarkdownImagesAndValidatesUrls() {
    val md = """
      Check this chart:
      ![Latency Plot](https://example.com/chart.png)
      Inline ![Badge](/api/files?path=uploads/badge.svg) done.
    """.trimIndent()

    val blocks = parseMarkdownBlocks(md)
    assertEquals(MarkdownBlock.Paragraph("Check this chart:"), blocks[0])
    assertEquals(MarkdownBlock.ImageBlock("Latency Plot", "https://example.com/chart.png"), blocks[1])
    assertEquals(MarkdownBlock.Paragraph("Inline"), blocks[2])
    assertEquals(MarkdownBlock.ImageBlock("Badge", "/api/files?path=uploads/badge.svg"), blocks[3])
    assertEquals(MarkdownBlock.Paragraph("done."), blocks[4])

    assertTrue(isSafeImageUrl("https://example.com/a.png"))
    assertTrue(isSafeImageUrl("http://192.168.50.254/api/files?path=a.svg"))
    assertTrue(isSafeImageUrl("/api/files?path=uploads/a.png"))
    assertTrue(isSafeImageUrl("data:image/png;base64,iVBORw0KGgo="))
    assertFalse(isSafeImageUrl("javascript:alert(1)"))
    assertFalse(isSafeImageUrl("file:///etc/passwd"))
    assertFalse(isSafeImageUrl("/api/files?path=../../secret"))
  }

  @Test
  fun parsesMermaidAndDiagramFallbacksWithStructuredSummary() {
    val md = """
      ```mermaid
      flowchart LR
        Client[Android App] --> Gateway[Sandbox API]
        Gateway --> Engine[Local LLM]
      ```

      ```plantuml
      @startuml
      Alice -> Bob: Hello
      @enduml
      ```
    """.trimIndent()

    val blocks = parseMarkdownBlocks(md)
    assertEquals(2, blocks.size)
    val mermaid = blocks[0] as MarkdownBlock.DiagramBlock
    assertEquals("mermaid", mermaid.language)
    assertEquals("Flowchart", mermaid.diagramType)

    val summary = summarizeDiagram(mermaid.language, mermaid.code)
    assertEquals("Flowchart", summary.kind)
    assertTrue(summary.highlights.any { it.contains("→") })

    val puml = blocks[1] as MarkdownBlock.DiagramBlock
    assertEquals("plantuml", puml.language)
    assertEquals("PlantUML", puml.diagramType)
  }

  @Test
  fun parsesAttachedFileRefsAndSameOriginAuth() {
    val raw = "[Attached file: uploads/123-screenshot.png]\n[Attached file: uploads/124-notes.txt]\n\nPlease inspect these."
    val (attachments, body) = parseAttachedFileRefs(raw)
    assertEquals(2, attachments.size)
    assertEquals("123-screenshot.png", attachments[0].name)
    assertTrue(attachments[0].isImage)
    assertEquals("124-notes.txt", attachments[1].name)
    assertFalse(attachments[1].isImage)
    assertEquals("Please inspect these.", body)

    val resolver = RichMediaResolver(baseUrl = "http://192.168.50.254:3000", authToken = "secret-token")
    assertEquals(
      "http://192.168.50.254:3000/api/files?path=a.svg",
      resolver.resolve("/api/files?path=a.svg")
    )
    assertTrue(resolver.isSameOrigin("http://192.168.50.254:3000/api/files?path=a.svg"))
    assertFalse(resolver.isSameOrigin("https://evil.example.com/a.png"))
  }

  @Test
  fun rendersLiveGeneratedGradientAndMarkerSvg() {
    val liveSvg = """
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 160" width="960" height="160" role="img" aria-label="Pipeline diagram: Input to Agent to Output to Verify">
        <defs>
          <marker id="arrowhead" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#059669"/>
          </marker>
          <linearGradient id="emeraldFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#34d399"/>
            <stop offset="100%" stop-color="#059669"/>
          </linearGradient>
        </defs>
        <line x1="206" y1="80" x2="270" y2="80" stroke="#059669" stroke-width="3" marker-end="url(#arrowhead)"/>
        <rect x="40" y="40" width="160" height="80" rx="14" ry="14" fill="url(#emeraldFill)"/>
        <text x="120" y="80" text-anchor="middle" dominant-baseline="central" font-size="17" fill="#ffffff">Input</text>
        <rect x="280" y="40" width="160" height="80" rx="14" ry="14" fill="url(#emeraldFill)"/>
        <text x="360" y="80" text-anchor="middle" dominant-baseline="central" font-size="17" fill="#ffffff">Verify</text>
      </svg>
    """.trimIndent()
    assertTrue(isSvgContent(liveSvg, "svg"))
    assertEquals("960×160", extractSvgDimensionsLabel(liveSvg))
    val bmp = renderSvgToBitmap(liveSvg)
    assertNotNull("Expected live gradient/marker SVG to render via AndroidSVG", bmp)
    assertTrue(bmp!!.width > bmp.height)
  }
}
