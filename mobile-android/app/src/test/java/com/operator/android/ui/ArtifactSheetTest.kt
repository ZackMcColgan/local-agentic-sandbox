package com.operator.android.ui

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.operator.android.data.MessageDiff
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class ArtifactSheetTest {
  @get:Rule val composeRule = createComposeRule()

  @Test fun diffBasenameHandlesPosixAndWindowsPaths() {
    assertEquals("tokenEconomics.ts", diffBasename("web-ui/lib/tokenEconomics.ts"))
    assertEquals("MainActivity.kt", diffBasename("C:\\repo\\mobile-android\\MainActivity.kt"))
    assertEquals("README.md", diffBasename("README.md"))
  }

  @Test fun countDiffLinesExcludesFileHeaders() {
    val diff = """
      --- a/app.kt
      +++ b/app.kt
      @@ -1,3 +1,4 @@
       fun main() {
      -  println("old")
      +  println("new")
      +  println("extra")
       }
    """.trimIndent()
    val (added, removed) = countDiffLines(diff)
    assertEquals(2, added)
    assertEquals(1, removed)
  }

  @Test fun parseDiffRowsAssignsLineNumbersAndKinds() {
    val diff = """
      @@ -10,2 +10,3 @@
       keep
      -drop
      +add1
      +add2
    """.trimIndent()
    val rows = parseDiffRows(diff)
    assertEquals(DiffRowKind.HUNK, rows[0].kind)
    assertEquals(DiffRowKind.CONTEXT, rows[1].kind)
    assertEquals(10, rows[1].lineNumber)
    assertEquals(DiffRowKind.DEL, rows[2].kind)
    assertEquals(11, rows[2].lineNumber)
    assertEquals(DiffRowKind.ADD, rows[3].kind)
    assertEquals(11, rows[3].lineNumber)
    assertEquals(DiffRowKind.ADD, rows[4].kind)
    assertEquals(12, rows[4].lineNumber)
  }

  @Test fun artifactDiffDoorCardShowsTotalsAndOpens() {
    var opened = 0
    val diffs = listOf(
      MessageDiff(path = "a/foo.kt", diff = "+line1\n+line2\n-old"),
      MessageDiff(path = "b/bar.kt", diff = "+line3")
    )
    composeRule.setContent {
      OperatorTheme {
        ArtifactDiffDoorCard(diffs = diffs, onOpen = { opened++ })
      }
    }
    composeRule.onNodeWithText("2 files changed").assertIsDisplayed()
    composeRule.onNodeWithText("+3").assertIsDisplayed()
    composeRule.onNodeWithText("−1").assertIsDisplayed()
    composeRule.onNodeWithText("View diff ›").performClick()
    assertEquals(1, opened)
  }

  @Test fun artifactSheetSwitchesFilesAndShowsCodeMode() {
    var doneClicks = 0
    val diffs = listOf(
      MessageDiff(path = "src/first.kt", diff = "@@ -1,1 +1,1 @@\n-oldFirst\n+newFirst", addedLines = 1, removedLines = 1),
      MessageDiff(path = "src/second.kt", diff = "@@ -1,1 +1,1 @@\n-oldSecond\n+newSecond", addedLines = 1, removedLines = 1)
    )
    composeRule.setContent {
      OperatorTheme {
        ArtifactSheetContent(
          artifact = SheetArtifact.Diff(title = "Changes", files = diffs),
          onDone = { doneClicks++ }
        )
      }
    }
    composeRule.onNodeWithText("first.kt").assertIsDisplayed()
    composeRule.onNodeWithText("second.kt").performClick()
    composeRule.onNodeWithText("src/second.kt").assertIsDisplayed()
    composeRule.onNodeWithText("Done").performClick()
    assertTrue(doneClicks == 1)
  }

  @Test fun artifactSheetCodeModeRendersLinesAndCopies() {
    composeRule.setContent {
      OperatorTheme {
        ArtifactSheetContent(
          artifact = SheetArtifact.Code(
            title = "deploy.sh",
            language = "bash",
            content = "echo hello\nexit 0"
          ),
          onDone = {}
        )
      }
    }
    composeRule.onNodeWithText("deploy.sh").assertIsDisplayed()
    composeRule.onNodeWithText("bash").assertIsDisplayed()
    composeRule.onNodeWithText("Copy").performClick()
    composeRule.onNodeWithText("Copied").assertIsDisplayed()
  }
}
