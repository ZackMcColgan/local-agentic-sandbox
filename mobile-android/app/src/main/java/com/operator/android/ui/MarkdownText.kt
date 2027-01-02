package com.operator.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Block-level markdown AST node rendered by [MarkdownMessage]. */
internal sealed class MarkdownBlock {
  data class Heading(val level: Int, val text: String) : MarkdownBlock()
  data class Paragraph(val text: String) : MarkdownBlock()
  data class BulletItem(val indent: Int, val text: String) : MarkdownBlock()
  data class OrderedItem(val number: String, val indent: Int, val text: String) : MarkdownBlock()
  data class BlockQuote(val text: String) : MarkdownBlock()
  data class Table(val headers: List<String>, val rows: List<List<String>>) : MarkdownBlock()
  data class CodeBlock(val language: String?, val code: String) : MarkdownBlock()
  data class SvgBlock(val svgXml: String, val language: String? = "svg") : MarkdownBlock()
  data class ImageBlock(val alt: String, val url: String) : MarkdownBlock()
  data class ImageGallery(val images: List<ImageBlock>) : MarkdownBlock()
  data class DiagramBlock(val language: String, val code: String, val diagramType: String) : MarkdownBlock()
  data class ChartBlock(val language: String, val code: String, val spec: ChartSpec) : MarkdownBlock()
  data class Callout(val type: CalloutType, val title: String, val body: String) : MarkdownBlock()
  data class ChecklistItem(val indent: Int, val checked: Boolean, val text: String) : MarkdownBlock()
  data class Collapsible(val summary: String, val body: String, val initiallyOpen: Boolean = false) : MarkdownBlock()
  data class DiffBlock(val code: String) : MarkdownBlock()
  data class MathBlock(val latex: String) : MarkdownBlock()
  data class LinkPreview(val title: String, val url: String, val domain: String) : MarkdownBlock()
  data object HorizontalRule : MarkdownBlock()
}

private val HEADING_REGEX = Regex("""^(#{1,6})\s+(.+?)\s*#*$""")
private val HR_REGEX = Regex("""^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$""")
private val BULLET_REGEX = Regex("""^(\s*)[-*+]\s+(.+)$""")
private val ORDERED_REGEX = Regex("""^(\s*)(\d+)\.\s+(.+)$""")
private val BLOCKQUOTE_REGEX = Regex("""^\s*>\s?(.*)$""")
private val TABLE_SEP_REGEX = Regex("""^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$""")
private val IMAGE_MD_REGEX = Regex("""!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)""")
private val INLINE_SVG_OPEN_REGEX = Regex("""<svg(?=\s|>)""", RegexOption.IGNORE_CASE)
private val INLINE_SVG_CLOSE_REGEX = Regex("""</svg\s*>""", RegexOption.IGNORE_CASE)

private fun splitTableRow(line: String): List<String> {
  var trimmed = line.trim()
  if (trimmed.startsWith("|")) trimmed = trimmed.substring(1)
  if (trimmed.endsWith("|")) trimmed = trimmed.dropLast(1)
  return trimmed.split("|").map { it.trim() }
}

/**
 * Parses markdown into block-level nodes, delegating fenced code blocks to [parseBubbleSegments]
 * so streaming/unterminated fences render cleanly as [MarkdownBlock.CodeBlock].
 */
internal fun parseMarkdownBlocks(content: String): List<MarkdownBlock> {
  if (content.isEmpty()) return emptyList()
  val result = mutableListOf<MarkdownBlock>()
  for (segment in parseBubbleSegments(content)) {
    when (segment) {
      is BubbleSegment.CodeSegment -> {
        val lang = segment.language?.trim()?.lowercase()
        when {
          isSvgContent(segment.code, lang) -> {
            result.add(MarkdownBlock.SvgBlock(svgXml = segment.code.trim(), language = segment.language))
          }
          isDiffLanguage(lang) -> {
            result.add(MarkdownBlock.DiffBlock(code = segment.code))
          }
          isChartLanguage(lang, segment.code) -> {
            val spec = parseChartSpec(segment.code, lang)
            if (spec != null) {
              result.add(MarkdownBlock.ChartBlock(language = lang ?: "chart", code = segment.code, spec = spec))
            } else {
              result.add(MarkdownBlock.CodeBlock(segment.language, segment.code))
            }
          }
          isDiagramLanguage(lang) -> {
            val safeLang = lang ?: "diagram"
            result.add(
              MarkdownBlock.DiagramBlock(
                language = safeLang,
                code = segment.code,
                diagramType = detectDiagramType(safeLang, segment.code)
              )
            )
          }
          else -> {
            result.add(MarkdownBlock.CodeBlock(segment.language, segment.code))
          }
        }
      }
      is BubbleSegment.TextSegment -> {
        parseProseBlocks(segment.text, result)
      }
    }
  }
  return groupConsecutiveImages(result)
}

private fun parseProseBlocks(text: String, out: MutableList<MarkdownBlock>) {
  val lines = text.split("\n")
  val paragraph = mutableListOf<String>()

  fun flushParagraph() {
    if (paragraph.isNotEmpty()) {
      val joined = paragraph.joinToString("\n").trim()
      if (joined.isNotEmpty()) out.add(MarkdownBlock.Paragraph(joined))
      paragraph.clear()
    }
  }

  var i = 0
  while (i < lines.size) {
    val line = lines[i]
    val trimmed = line.trim()

    if (trimmed.isEmpty()) {
      flushParagraph()
      i++
      continue
    }

    // Inline <svg ...>...</svg> block (single-line or multi-line).
    // Ignore <svg> tokens that appear inside inline backtick code spans (e.g. "The `<svg>` tag").
    val svgOpen = INLINE_SVG_OPEN_REGEX.find(line)?.takeIf { match ->
      val backticksBefore = line.substring(0, match.range.first).count { it == '`' }
      backticksBefore % 2 == 0
    }
    if (svgOpen != null) {
      val before = line.substring(0, svgOpen.range.first).trim()
      if (before.isNotEmpty()) {
        paragraph.add(before)
      }
      flushParagraph()
      val svgBuilder = StringBuilder()
      var remainderAfterSvg = ""
      var foundClose = false
      var cursorLine = line.substring(svgOpen.range.first)
      var scanIdx = i
      while (true) {
        val closeMatch = INLINE_SVG_CLOSE_REGEX.find(cursorLine)
        if (closeMatch != null) {
          svgBuilder.append(cursorLine.substring(0, closeMatch.range.last + 1))
          remainderAfterSvg = cursorLine.substring(closeMatch.range.last + 1).trim()
          foundClose = true
          break
        }
        svgBuilder.append(cursorLine)
        scanIdx++
        if (scanIdx >= lines.size) break
        svgBuilder.append('\n')
        cursorLine = lines[scanIdx]
      }
      if (foundClose) {
        out.add(MarkdownBlock.SvgBlock(svgXml = svgBuilder.toString().trim(), language = null))
        if (remainderAfterSvg.isNotEmpty()) {
          parseProseBlocks(remainderAfterSvg, out)
        }
        i = scanIdx + 1
      } else {
        // Streaming partial SVG: render safely as an svg code block until </svg> arrives.
        out.add(MarkdownBlock.CodeBlock(language = "svg", code = svgBuilder.toString()))
        i = lines.size
      }
      continue
    }

    // Markdown image syntax: ![alt](url) (standalone or mixed with text on the same line).
    if (IMAGE_MD_REGEX.containsMatchIn(line)) {
      flushParagraph()
      var lastIdx = 0
      for (match in IMAGE_MD_REGEX.findAll(line)) {
        val beforeText = line.substring(lastIdx, match.range.first).trim()
        if (beforeText.isNotEmpty()) {
          out.add(MarkdownBlock.Paragraph(beforeText))
        }
        out.add(
          MarkdownBlock.ImageBlock(
            alt = match.groupValues[1].trim(),
            url = match.groupValues[2].trim()
          )
        )
        lastIdx = match.range.last + 1
      }
      val afterText = line.substring(lastIdx).trim()
      if (afterText.isNotEmpty()) {
        out.add(MarkdownBlock.Paragraph(afterText))
      }
      i++
      continue
    }

    if (HR_REGEX.matches(line)) {
      flushParagraph()
      out.add(MarkdownBlock.HorizontalRule)
      i++
      continue
    }

    val headingMatch = HEADING_REGEX.matchEntire(trimmed)
    if (headingMatch != null) {
      flushParagraph()
      out.add(
        MarkdownBlock.Heading(
          level = headingMatch.groupValues[1].length,
          text = headingMatch.groupValues[2].trim()
        )
      )
      i++
      continue
    }

    // Markdown table: header row containing '|' followed by separator row.
    if (trimmed.contains("|") && i + 1 < lines.size && TABLE_SEP_REGEX.matches(lines[i + 1])) {
      flushParagraph()
      val headers = splitTableRow(line)
      val rows = mutableListOf<List<String>>()
      i += 2
      while (i < lines.size) {
        val rowLine = lines[i].trim()
        if (rowLine.isEmpty() || !rowLine.contains("|")) break
        val cells = splitTableRow(lines[i])
        val normalized = List(headers.size) { idx -> cells.getOrElse(idx) { "" } }
        rows.add(normalized)
        i++
      }
      out.add(MarkdownBlock.Table(headers = headers, rows = rows))
      continue
    }

    // Block math: $$...$$ (single-line or multi-line).
    if (trimmed.startsWith("$$")) {
      flushParagraph()
      val afterOpen = trimmed.substring(2)
      if (afterOpen.endsWith("$$") && afterOpen.length > 2) {
        out.add(MarkdownBlock.MathBlock(afterOpen.dropLast(2).trim()))
        i++
        continue
      }
      val mathLines = mutableListOf<String>()
      if (afterOpen.isNotEmpty()) mathLines.add(afterOpen)
      var scanIdx = i + 1
      var foundClose = false
      while (scanIdx < lines.size) {
        val mLine = lines[scanIdx].trim()
        if (mLine.endsWith("$$")) {
          val before = mLine.dropLast(2).trim()
          if (before.isNotEmpty()) mathLines.add(before)
          foundClose = true
          break
        }
        mathLines.add(lines[scanIdx])
        scanIdx++
      }
      if (foundClose) {
        out.add(MarkdownBlock.MathBlock(mathLines.joinToString("\n").trim()))
        i = scanIdx + 1
        continue
      }
    }

    // Collapsible <details><summary>...</summary>...</details> block.
    if (DETAILS_OPEN_REGEX.containsMatchIn(trimmed)) {
      flushParagraph()
      val detailsBuilder = StringBuilder()
      var scanIdx = i
      var foundClose = false
      while (scanIdx < lines.size) {
        if (scanIdx > i) detailsBuilder.append('\n')
        detailsBuilder.append(lines[scanIdx])
        if (DETAILS_CLOSE_REGEX.containsMatchIn(lines[scanIdx])) {
          foundClose = true
          break
        }
        scanIdx++
      }
      if (foundClose) {
        out.add(parseDetailsBlock(detailsBuilder.toString()))
        i = scanIdx + 1
        continue
      }
    }

    if (BLOCKQUOTE_REGEX.matchEntire(line) != null) {
      flushParagraph()
      val quoteLines = mutableListOf<String>()
      while (i < lines.size) {
        val qm = BLOCKQUOTE_REGEX.matchEntire(lines[i]) ?: break
        quoteLines.add(qm.groupValues[1])
        i++
      }
      val callout = parseCalloutBlock(quoteLines)
      if (callout != null) {
        out.add(callout)
      } else {
        out.add(MarkdownBlock.BlockQuote(quoteLines.joinToString("\n").trim()))
      }
      continue
    }

    val checklistMatch = CHECKLIST_REGEX.matchEntire(line)
    if (checklistMatch != null) {
      flushParagraph()
      val indent = (checklistMatch.groupValues[1].length / 2).coerceAtMost(4)
      val checked = checklistMatch.groupValues[2].equals("x", ignoreCase = true)
      out.add(MarkdownBlock.ChecklistItem(indent = indent, checked = checked, text = checklistMatch.groupValues[3].trim()))
      i++
      continue
    }

    val bulletMatch = BULLET_REGEX.matchEntire(line)
    if (bulletMatch != null) {
      flushParagraph()
      val indent = (bulletMatch.groupValues[1].length / 2).coerceAtMost(4)
      out.add(MarkdownBlock.BulletItem(indent = indent, text = bulletMatch.groupValues[2].trim()))
      i++
      continue
    }

    val orderedMatch = ORDERED_REGEX.matchEntire(line)
    if (orderedMatch != null) {
      flushParagraph()
      val indent = (orderedMatch.groupValues[1].length / 2).coerceAtMost(4)
      out.add(
        MarkdownBlock.OrderedItem(
          number = orderedMatch.groupValues[2],
          indent = indent,
          text = orderedMatch.groupValues[3].trim()
        )
      )
      i++
      continue
    }

    // Standalone URL or [title](https://...) line -> LinkPreview card.
    val linkPreview = parseStandaloneLinkPreview(trimmed)
    if (linkPreview != null) {
      flushParagraph()
      out.add(linkPreview)
      i++
      continue
    }

    paragraph.add(line)
    i++
  }
  flushParagraph()
}

private fun isWordChar(c: Char?): Boolean = c != null && (c.isLetterOrDigit() || c == '_')

private fun isSafeLinkUrl(url: String): Boolean {
  val lower = url.trim().lowercase()
  return lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("mailto:")
}

/**
 * Parses inline markdown (bold, italic, bold+italic, strikethrough, inline code, links)
 * into a Compose [AnnotatedString]. Safe for streaming partial text: unclosed delimiters
 * fall back to literal characters without throwing.
 */
internal fun parseInlineMarkdown(
  text: String,
  codeBg: Color = OperatorPalette.SurfaceHigh,
  codeFg: Color = OperatorPalette.Accent,
  linkColor: Color = OperatorPalette.Accent
): AnnotatedString = buildAnnotatedString {
  var i = 0
  val n = text.length

  while (i < n) {
    val ch = text[i]

    // Backslash escape for markdown punctuation.
    if (ch == '\\' && i + 1 < n && text[i + 1] in "\\`*_~[]()") {
      append(text[i + 1])
      i += 2
      continue
    }

    // Inline code: `code`
    if (ch == '`') {
      val close = text.indexOf('`', startIndex = i + 1)
      if (close > i + 1) {
        val codeText = text.substring(i + 1, close)
        val start = length
        append(" ")
        append(codeText)
        append(" ")
        addStyle(
          SpanStyle(
            fontFamily = FontFamily.Monospace,
            background = codeBg,
            color = codeFg,
            fontSize = 13.sp
          ),
          start,
          length
        )
        i = close + 1
        continue
      }
    }

    // Markdown link: [label](url)
    if (ch == '[') {
      val closeBracket = text.indexOf(']', startIndex = i + 1)
      if (closeBracket > i + 1 && closeBracket + 1 < n && text[closeBracket + 1] == '(') {
        val closeParen = text.indexOf(')', startIndex = closeBracket + 2)
        if (closeParen > closeBracket + 2) {
          val label = text.substring(i + 1, closeBracket)
          val url = text.substring(closeBracket + 2, closeParen).trim()
          val start = length
          append(label)
          if (isSafeLinkUrl(url)) {
            addLink(
              url = LinkAnnotation.Url(
                url = url,
                styles = TextLinkStyles(
                  style = SpanStyle(
                    color = linkColor,
                    textDecoration = TextDecoration.Underline
                  )
                )
              ),
              start = start,
              end = length
            )
          } else {
            addStyle(
              SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline),
              start,
              length
            )
          }
          i = closeParen + 1
          continue
        }
      }
    }

    // Bold + italic: ***text***
    if (text.startsWith("***", i)) {
      val close = text.indexOf("***", startIndex = i + 3)
      if (close > i + 3) {
        val start = length
        append(parseInlineMarkdown(text.substring(i + 3, close), codeBg, codeFg, linkColor))
        addStyle(SpanStyle(fontWeight = FontWeight.Bold, fontStyle = FontStyle.Italic), start, length)
        i = close + 3
        continue
      }
    }

    // Bold: **text** or __text__ (word-boundary guarded for __).
    if (text.startsWith("**", i)) {
      val close = text.indexOf("**", startIndex = i + 2)
      if (close > i + 2) {
        val start = length
        append(parseInlineMarkdown(text.substring(i + 2, close), codeBg, codeFg, linkColor))
        addStyle(SpanStyle(fontWeight = FontWeight.Bold), start, length)
        i = close + 2
        continue
      }
    }
    if (text.startsWith("__", i) && !isWordChar(text.getOrNull(i - 1))) {
      val close = text.indexOf("__", startIndex = i + 2)
      if (close > i + 2 && !isWordChar(text.getOrNull(close + 2))) {
        val start = length
        append(parseInlineMarkdown(text.substring(i + 2, close), codeBg, codeFg, linkColor))
        addStyle(SpanStyle(fontWeight = FontWeight.Bold), start, length)
        i = close + 2
        continue
      }
    }

    // Strikethrough: ~~text~~
    if (text.startsWith("~~", i)) {
      val close = text.indexOf("~~", startIndex = i + 2)
      if (close > i + 2) {
        val start = length
        append(parseInlineMarkdown(text.substring(i + 2, close), codeBg, codeFg, linkColor))
        addStyle(SpanStyle(textDecoration = TextDecoration.LineThrough), start, length)
        i = close + 2
        continue
      }
    }

    // Italic: *text* or _text_ (word-boundary guarded for _ so snake_case stays intact).
    if (ch == '*' && !text.startsWith("**", i) && text.getOrNull(i + 1) != ' ') {
      val close = text.indexOf('*', startIndex = i + 1)
      if (close > i + 1 && text[close - 1] != ' ') {
        val start = length
        append(parseInlineMarkdown(text.substring(i + 1, close), codeBg, codeFg, linkColor))
        addStyle(SpanStyle(fontStyle = FontStyle.Italic), start, length)
        i = close + 1
        continue
      }
    }
    if (ch == '_' && !text.startsWith("__", i) && !isWordChar(text.getOrNull(i - 1))) {
      val close = text.indexOf('_', startIndex = i + 1)
      if (close > i + 1 && !isWordChar(text.getOrNull(close + 1)) && text[close - 1] != ' ') {
        val start = length
        append(parseInlineMarkdown(text.substring(i + 1, close), codeBg, codeFg, linkColor))
        addStyle(SpanStyle(fontStyle = FontStyle.Italic), start, length)
        i = close + 1
        continue
      }
    }

    // Inline math: $...$ (currency-guarded so "$5" or "$5 and $10" stay literal).
    if (ch == '$') {
      val mathMatch = matchInlineMath(text, i)
      if (mathMatch != null) {
        val formatted = formatLatexMath(mathMatch.first)
        val start = length
        append(formatted)
        addStyle(
          SpanStyle(
            fontFamily = FontFamily.Serif,
            fontStyle = FontStyle.Italic,
            color = OperatorPalette.Accent,
            background = OperatorPalette.AccentSoft.copy(alpha = 0.6f)
          ),
          start,
          length
        )
        i = mathMatch.second
        continue
      }
    }

    // Emoji shortcode: :rocket: -> 🚀
    if (ch == ':') {
      val emojiMatch = matchEmojiShortcodeAt(text, i)
      if (emojiMatch != null) {
        append(emojiMatch.first)
        i = emojiMatch.second
        continue
      }
    }

    append(ch)
    i++
  }
}

/**
 * Full rich-markdown renderer for assistant replies (streaming and history):
 * headings, bold/italic/strikethrough, inline code, clickable links, bullet &
 * ordered lists, blockquotes, tables, copyable fenced [CodeBlockCard]s,
 * inline & fenced SVG rendering, image markdown `![alt](url)`, and Mermaid/diagram fallbacks.
 */
@Composable
fun MarkdownMessage(
  content: String,
  modifier: Modifier = Modifier,
  onOpenFullscreen: ((FullscreenMediaContent) -> Unit)? = null
) {
  val blocks = remember(content) { parseMarkdownBlocks(content) }
  if (blocks.isEmpty()) return
  var localFullscreen by remember { mutableStateOf<FullscreenMediaContent?>(null) }
  val openFullscreen: (FullscreenMediaContent) -> Unit = onOpenFullscreen ?: { localFullscreen = it }

  localFullscreen?.let { media ->
    FullscreenMediaDialog(media = media, onDismiss = { localFullscreen = null })
  }

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    blocks.forEach { block ->
      when (block) {
        is MarkdownBlock.Heading -> {
          val style = when (block.level) {
            1 -> MaterialTheme.typography.titleLarge
            2 -> MaterialTheme.typography.titleMedium
            3 -> MaterialTheme.typography.titleSmall
            else -> MaterialTheme.typography.bodyLarge
          }
          val annotated = remember(block.text) { parseInlineMarkdown(block.text) }
          Text(
            text = annotated,
            style = style.copy(fontWeight = FontWeight.SemiBold),
            color = OperatorPalette.TextPrimary,
            modifier = Modifier
              .fillMaxWidth()
              .padding(top = if (block.level <= 2) 4.dp else 2.dp)
          )
        }
        is MarkdownBlock.Paragraph -> {
          val annotated = remember(block.text) { parseInlineMarkdown(block.text) }
          Text(
            text = annotated,
            style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
            color = OperatorPalette.TextPrimary,
            modifier = Modifier.fillMaxWidth()
          )
        }
        is MarkdownBlock.BulletItem -> {
          val annotated = remember(block.text) { parseInlineMarkdown(block.text) }
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .padding(start = (block.indent * 14).dp),
            verticalAlignment = Alignment.Top
          ) {
            Text(
              text = "•",
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.Accent,
              modifier = Modifier.width(16.dp)
            )
            Text(
              text = annotated,
              style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
              color = OperatorPalette.TextPrimary,
              modifier = Modifier.weight(1f)
            )
          }
        }
        is MarkdownBlock.OrderedItem -> {
          val annotated = remember(block.text) { parseInlineMarkdown(block.text) }
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .padding(start = (block.indent * 14).dp),
            verticalAlignment = Alignment.Top
          ) {
            Text(
              text = "${block.number}.",
              style = MaterialTheme.typography.bodyMedium,
              color = OperatorPalette.TextSecondary,
              modifier = Modifier.widthIn(min = 22.dp)
            )
            Spacer(Modifier.width(4.dp))
            Text(
              text = annotated,
              style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
              color = OperatorPalette.TextPrimary,
              modifier = Modifier.weight(1f)
            )
          }
        }
        is MarkdownBlock.BlockQuote -> {
          val annotated = remember(block.text) { parseInlineMarkdown(block.text) }
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .height(IntrinsicSize.Min)
          ) {
            Box(
              modifier = Modifier
                .width(3.dp)
                .fillMaxHeight()
                .background(OperatorPalette.AccentBorder, RoundedCornerShape(2.dp))
            )
            Spacer(Modifier.width(10.dp))
            Text(
              text = annotated,
              style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 21.sp),
              color = OperatorPalette.TextSecondary,
              modifier = Modifier
                .weight(1f)
                .padding(vertical = 2.dp)
            )
          }
        }
        is MarkdownBlock.Table -> {
          RichTableCard(headers = block.headers, rows = block.rows)
        }
        is MarkdownBlock.CodeBlock -> {
          CodeBlockCard(language = block.language, code = block.code)
        }
        is MarkdownBlock.SvgBlock -> {
          SvgRenderCard(
            svgXml = block.svgXml,
            title = if (block.language.isNullOrBlank()) "SVG" else block.language.uppercase(),
            onOpenFullscreen = openFullscreen
          )
        }
        is MarkdownBlock.ImageBlock -> {
          MarkdownImageCard(
            alt = block.alt,
            url = block.url,
            onOpenFullscreen = openFullscreen
          )
        }
        is MarkdownBlock.ImageGallery -> {
          ImageGalleryCard(
            images = block.images,
            onOpenFullscreen = openFullscreen
          )
        }
        is MarkdownBlock.DiagramBlock -> {
          MermaidOrDiagramCard(
            language = block.language,
            code = block.code,
            diagramType = block.diagramType,
            onOpenFullscreen = openFullscreen
          )
        }
        is MarkdownBlock.ChartBlock -> {
          RichChartCard(spec = block.spec, rawCode = block.code)
        }
        is MarkdownBlock.Callout -> {
          CalloutCard(type = block.type, title = block.title, body = block.body)
        }
        is MarkdownBlock.ChecklistItem -> {
          ChecklistItemRow(indent = block.indent, checked = block.checked, text = block.text)
        }
        is MarkdownBlock.Collapsible -> {
          CollapsibleCard(
            summary = block.summary,
            body = block.body,
            initiallyOpen = block.initiallyOpen,
            onOpenFullscreen = openFullscreen
          )
        }
        is MarkdownBlock.DiffBlock -> {
          DiffBlockCard(code = block.code)
        }
        is MarkdownBlock.MathBlock -> {
          MathBlockCard(latex = block.latex)
        }
        is MarkdownBlock.LinkPreview -> {
          LinkPreviewCard(title = block.title, url = block.url, domain = block.domain)
        }
        MarkdownBlock.HorizontalRule -> {
          HorizontalDivider(
            thickness = 0.5.dp,
            color = OperatorPalette.Hairline,
            modifier = Modifier.padding(vertical = 4.dp)
          )
        }
      }
    }
  }
}
