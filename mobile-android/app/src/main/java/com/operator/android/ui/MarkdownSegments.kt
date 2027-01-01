package com.operator.android.ui

/** One rendered piece of chat message content. */
internal sealed class BubbleSegment {
  /** Literal message text outside any fenced block. */
  data class TextSegment(val text: String) : BubbleSegment()

  /** A fenced code block; [language] is the fence info string, may be null. */
  data class CodeSegment(val language: String?, val code: String) : BubbleSegment()
}

/**
 * Splits chat content into prose and fenced ``` code blocks so bubbles render code
 * as copyable [CodeBlockCard]s instead of one flat string. A fence opens on a line
 * whose first non-space characters are ``` (optionally followed by an info string)
 * and closes on a bare ``` line; an unterminated fence at end of content is emitted
 * as-is so a streaming assistant block stays copyable while it arrives. Plain
 * messages without fences parse to a single TextSegment carrying the original text.
 */
internal fun parseBubbleSegments(content: String): List<BubbleSegment> {
  val segments = mutableListOf<BubbleSegment>()
  val prose = mutableListOf<String>()
  val code = mutableListOf<String>()
  var fenceLanguage: String? = null
  var inFence = false

  fun flushProse() {
    if (prose.isNotEmpty()) {
      segments.add(BubbleSegment.TextSegment(prose.joinToString("\n")))
      prose.clear()
    }
  }

  fun closeFence() {
    segments.add(BubbleSegment.CodeSegment(fenceLanguage, code.joinToString("\n")))
    code.clear()
    fenceLanguage = null
    inFence = false
  }

  for (line in content.split("\n")) {
    val trimmed = line.trimStart()
    if (!inFence && trimmed.startsWith("```")) {
      val info = trimmed.removePrefix("```").trim()
      flushProse()
      inFence = true
      fenceLanguage = info.ifEmpty { null }
    } else if (inFence && trimmed.startsWith("```") && trimmed.removePrefix("```").trim().isEmpty()) {
      closeFence()
    } else if (inFence) {
      code.add(line)
    } else {
      prose.add(line)
    }
  }

  if (inFence) closeFence() else flushProse()
  return segments
}
