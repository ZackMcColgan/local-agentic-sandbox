package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.operator.android.data.MorningSummary
import org.junit.Assert.assertEquals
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
class MorningReportScreenTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  @Test fun parseMorningReportSectionsExtractsTitleLeadAndHeadingCards() {
    val md = """
      # Overnight Morning Report (10:00 PM – 7:00 AM)

      **Total Tasks**: 4 | Completed: 3 | Failed: 1

      ---

      ## 1. What Ran

      | Task ID | Goal | Status |
      | :--- | :--- | :--- |
      | `t-1` | Redesign Morning Report | Completed |
      | `t-2` | Fix flaky test | Failed |

      ### 2. What Needs Attention

      - **FAILED** (`t-2`): Timeout waiting for server
    """.trimIndent()

    val parsed = parseMorningReportSections(md)
    assertEquals("Overnight Morning Report (10:00 PM – 7:00 AM)", parsed.reportTitle)
    assertEquals("**Total Tasks**: 4 | Completed: 3 | Failed: 1", parsed.leadSummary)
    assertEquals(2, parsed.sections.size)

    assertEquals("1. What Ran", parsed.sections[0].title)
    assertEquals(2, parsed.sections[0].level)
    assertEquals(1, parsed.sections[0].blocks.size)
    val table = parsed.sections[0].blocks.first() as MarkdownBlock.Table
    assertEquals(listOf("Task ID", "Goal", "Status"), table.headers)
    assertEquals(2, table.rows.size)
    assertEquals(listOf("`t-1`", "Redesign Morning Report", "Completed"), table.rows[0])

    assertEquals("2. What Needs Attention", parsed.sections[1].title)
    assertEquals(3, parsed.sections[1].level)
    assertTrue(parsed.sections[1].blocks.first() is MarkdownBlock.BulletItem)
  }

  @Test fun parseMorningReportSectionsHandlesPlainSummaryWithoutDuplicatingIntoSections() {
    val parsed = parseMorningReportSections("Overnight build finished 9 of 12 tasks cleanly.")
    assertNull(parsed.reportTitle)
    assertEquals("Overnight build finished 9 of 12 tasks cleanly.", parsed.leadSummary)
    assertTrue(parsed.sections.isEmpty())
  }

  @Test fun parseMorningReportSectionsHandlesBlankMarkdown() {
    val parsed = parseMorningReportSections("   \n  ")
    assertNull(parsed.reportTitle)
    assertNull(parsed.leadSummary)
    assertTrue(parsed.sections.isEmpty())
  }

  @Test fun summaryCardRendersAboveStatChipsAndAllFourChipsDisplayCounts() {
    composeRule.setContent {
      OperatorTheme {
        MorningScreenContent(
          report = MorningSummary(
            totalTasks = 12,
            completed = 9,
            active = 2,
            failed = 1,
            summaryText = "Overnight build finished 9 of 12 tasks cleanly; 1 retry queued."
          ),
          loading = false,
          error = null,
          onOpenDrawer = {},
          onRefresh = {}
        )
      }
    }

    composeRule.onNodeWithTag("morning_summary_card").assertIsDisplayed()
    composeRule.onNodeWithText("SUMMARY").assertIsDisplayed()
    composeRule.onNodeWithText("Needs Attention").assertIsDisplayed()
    composeRule.onNodeWithText("Overnight build finished 9 of 12 tasks cleanly; 1 retry queued.")
      .assertIsDisplayed()

    composeRule.onNodeWithTag("morning_stat_chips").assertIsDisplayed()
    composeRule.onNodeWithText("TOTAL").assertIsDisplayed()
    composeRule.onNodeWithText("12").assertIsDisplayed()
    composeRule.onNodeWithText("DONE").assertIsDisplayed()
    composeRule.onNodeWithText("9").assertIsDisplayed()
    composeRule.onNodeWithText("ACTIVE").assertIsDisplayed()
    composeRule.onNodeWithText("2").assertIsDisplayed()
    composeRule.onNodeWithText("FAILED").assertIsDisplayed()
    composeRule.onNodeWithText("1").assertIsDisplayed()

    // Verify Summary card appears vertically above the Stat Chips grid.
    val summaryBounds = composeRule.onNodeWithTag("morning_summary_card").getUnclippedBoundsInRoot()
    val chipsBounds = composeRule.onNodeWithTag("morning_stat_chips").getUnclippedBoundsInRoot()
    assertTrue(
      "Expected summary card (${summaryBounds.bottom}) to render above stat chips (${chipsBounds.top})",
      summaryBounds.bottom <= chipsBounds.top
    )
  }

  @Test fun markdownHeadingsAndTablesRenderAsCardsNotRawSyntax() {
    val reportMarkdown = """
      # Overnight Morning Report

      Completed 2 tasks overnight with clean builds.

      ---

      ## 1. What Ran

      | Task ID | Goal | Status |
      | :--- | :--- | :--- |
      | `task-101` | Polish Morning UI | Completed |
      | `task-102` | Run regression suite | Completed |

      ## 2. Highlights

      - Shipped **card-based** markdown rendering
    """.trimIndent()

    composeRule.setContent {
      OperatorTheme {
        MorningScreenContent(
          report = MorningSummary(
            totalTasks = 2,
            completed = 2,
            active = 0,
            failed = 0,
            summaryText = reportMarkdown
          ),
          loading = false,
          error = null,
          onOpenDrawer = {},
          onRefresh = {}
        )
      }
    }

    composeRule.onNodeWithText("Overnight Morning Report").assertIsDisplayed()
    composeRule.onNodeWithText("Completed 2 tasks overnight with clean builds.").assertIsDisplayed()
    composeRule.onNodeWithText("All Clear").assertIsDisplayed()

    // Section cards rendered for each heading without raw `##` prefixes.
    assertEquals(2, composeRule.onAllNodesWithTag("morning_section_card").fetchSemanticsNodes().size)
    composeRule.onNodeWithText("1. What Ran").assertIsDisplayed()
    composeRule.onNodeWithText("2. Highlights").assertExists()
    composeRule.onNodeWithText("## 1. What Ran", substring = true).assertDoesNotExist()
    composeRule.onNodeWithText("## 2. Highlights", substring = true).assertDoesNotExist()

    // Table rendered as stacked row cards without raw pipe separator syntax.
    assertEquals(2, composeRule.onAllNodesWithTag("morning_table_row_card").fetchSemanticsNodes().size)
    composeRule.onNodeWithText("Polish Morning UI").assertIsDisplayed()
    composeRule.onNodeWithText("Run regression suite").assertIsDisplayed()
    composeRule.onNodeWithText("| :---", substring = true).assertDoesNotExist()
    composeRule.onNodeWithText("|---", substring = true).assertDoesNotExist()
  }

  @Test fun emptyStateRendersCleanlyAndTriggersRefresh() {
    var refreshed = false
    composeRule.setContent {
      OperatorTheme {
        MorningScreenContent(
          report = MorningSummary(
            totalTasks = 0,
            completed = 0,
            active = 0,
            failed = 0,
            summaryText = "No overnight tasks recorded yet."
          ),
          loading = false,
          error = null,
          onOpenDrawer = {},
          onRefresh = { refreshed = true }
        )
      }
    }

    composeRule.onNodeWithTag("morning_empty_card").assertIsDisplayed()
    composeRule.onNodeWithText("No overnight tasks yet").assertIsDisplayed()
    composeRule.onNodeWithText("Refresh").performClick()
    assertTrue(refreshed)
  }

  @Test fun errorStateSupportsRetryAndDismiss() {
    var retried = false
    var dismissed = false
    composeRule.setContent {
      OperatorTheme {
        MorningScreenContent(
          report = null,
          loading = false,
          error = "Connection refused by host",
          onOpenDrawer = {},
          onRefresh = { retried = true },
          onDismissError = { dismissed = true }
        )
      }
    }

    composeRule.onNodeWithTag("morning_error_card").assertIsDisplayed()
    composeRule.onNodeWithText("Unable to load report").assertIsDisplayed()
    composeRule.onNodeWithText("Connection refused by host").assertIsDisplayed()

    composeRule.onNodeWithText("Retry").performClick()
    assertTrue(retried)

    composeRule.onNodeWithText("Dismiss").performClick()
    assertTrue(dismissed)
    composeRule.onNodeWithTag("morning_error_card").assertDoesNotExist()
  }

  @Test fun loadingStateRendersCleanCard() {
    composeRule.setContent {
      OperatorTheme {
        MorningScreenContent(
          report = null,
          loading = true,
          error = null,
          onOpenDrawer = {},
          onRefresh = {}
        )
      }
    }

    composeRule.onNodeWithTag("morning_loading_card").assertIsDisplayed()
    composeRule.onNodeWithText("Loading morning report…").assertIsDisplayed()
  }
}
