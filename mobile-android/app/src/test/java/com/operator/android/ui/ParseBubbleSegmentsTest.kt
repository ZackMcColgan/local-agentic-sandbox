package com.operator.android.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class ParseBubbleSegmentsTest {
  @Test
  fun plainTextIsSingleTextSegment() {
    val segments = parseBubbleSegments("hello there")
    assertEquals(1, segments.size)
    assertEquals(BubbleSegment.TextSegment("hello there"), segments[0])
  }

  @Test
  fun fencedBlockBecomesCodeSegment() {
    val segments = parseBubbleSegments("use this:\n```js\nconst a = 1;\n```\ndone")
    assertEquals(3, segments.size)
    assertEquals(BubbleSegment.TextSegment("use this:"), segments[0])
    assertEquals(BubbleSegment.CodeSegment("js", "const a = 1;"), segments[1])
    assertEquals(BubbleSegment.TextSegment("done"), segments[2])
  }

  @Test
  fun fenceWithoutInfoStringHasNullLanguage() {
    val segments = parseBubbleSegments("```\nabc\n```")
    assertEquals(1, segments.size)
    assertEquals(BubbleSegment.CodeSegment(null, "abc"), segments[0])
  }

  @Test
  fun unterminatedFenceStillEmitsCode() {
    val segments = parseBubbleSegments("look:\n```py\nprint(1)")
    assertEquals(2, segments.size)
    assertEquals(BubbleSegment.TextSegment("look:"), segments[0])
    assertEquals(BubbleSegment.CodeSegment("py", "print(1)"), segments[1])
  }

  @Test
  fun adjacentFencesAreSeparateBlocks() {
    val segments = parseBubbleSegments("```\na\n```\n```\nb\n```")
    assertEquals(2, segments.size)
    assertEquals(BubbleSegment.CodeSegment(null, "a"), segments[0])
    assertEquals(BubbleSegment.CodeSegment(null, "b"), segments[1])
  }

  @Test
  fun emptyContentYieldsOneEmptyTextSegment() {
    val segments = parseBubbleSegments("")
    assertEquals(1, segments.size)
    assertEquals(BubbleSegment.TextSegment(""), segments[0])
  }
}
