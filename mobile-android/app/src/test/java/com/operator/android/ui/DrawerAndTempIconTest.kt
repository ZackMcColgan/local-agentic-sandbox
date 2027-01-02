package com.operator.android.ui

import androidx.activity.ComponentActivity
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import com.operator.android.data.Session
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxxhdpi")
class DrawerAndTempIconTest {
  @get:Rule val composeRule = createAndroidComposeRule<ComponentActivity>()

  @Test
  fun filterSessionsSortsPinnedToTopPreservingRecencyOrder() {
    val sessions = listOf(
      Session(id = "u1", title = "Newest unpinned", updatedAt = "2026-01-05T10:00:00Z", pinned = false),
      Session(id = "p1", title = "Newer pinned", updatedAt = "2026-01-04T10:00:00Z", pinned = true),
      Session(id = "u2", title = "Older unpinned", updatedAt = "2026-01-03T10:00:00Z", pinned = false),
      Session(id = "p2", title = "Older pinned", updatedAt = "2026-01-02T10:00:00Z", pinned = true)
    )

    val result = filterSessions(sessions, RecentsFilter.All, "")
    assertEquals(listOf("p1", "p2", "u1", "u2"), result.map { it.id })
  }

  @Test
  fun longPressSessionSupportsPinRenameAndDelete() {
    val s1 = Session(id = "t1", title = "Original Thread", status = "idle", pinned = false)
    val s2 = Session(id = "t2", title = "Pinned Thread", status = "idle", pinned = true)
    var pinnedCall: Pair<String, Boolean>? = null
    var renamedCall: Pair<String, String>? = null
    var deletedId: String? = null

    composeRule.setContent {
      OperatorTheme {
        RecentsScreen(
          sessions = listOf(s1, s2),
          loading = false,
          error = null,
          onRefresh = {},
          onOpen = {},
          onPinSession = { session, pinned -> pinnedCall = session.id to pinned },
          onRenameSession = { session, title -> renamedCall = session.id to title },
          onDeleteSession = { session -> deletedId = session.id }
        )
      }
    }

    // Long-press unpinned session -> Pin
    composeRule.onNodeWithText("Original Thread").performTouchInput { longClick() }
    composeRule.onNodeWithText("Pin").assertIsDisplayed().performClick()
    assertEquals("t1" to true, pinnedCall)

    // Long-press pinned session -> Unpin
    composeRule.onNodeWithText("Pinned Thread").performTouchInput { longClick() }
    composeRule.onNodeWithText("Unpin").assertIsDisplayed().performClick()
    assertEquals("t2" to false, pinnedCall)

    // Long-press -> Rename -> edit title -> Save
    composeRule.onNodeWithText("Original Thread").performTouchInput { longClick() }
    composeRule.onNodeWithText("Rename").assertIsDisplayed().performClick()
    composeRule.onNodeWithText("Rename chat").assertIsDisplayed()
    composeRule.onNodeWithTag("session_rename_input")
      .performTextReplacement("Renamed Thread")
    composeRule.onNodeWithText("Save").performClick()
    assertEquals("t1" to "Renamed Thread", renamedCall)

    // Long-press -> Delete
    composeRule.onNodeWithText("Original Thread").performTouchInput { longClick() }
    composeRule.onNodeWithText("Delete").assertIsDisplayed().performClick()
    assertEquals("t1", deletedId)
  }

  @Test
  fun chatHeaderRendersCompactTempChatIconWithoutOldTempPill() {
    var toggled = 0
    composeRule.setContent {
      OperatorTheme {
        PhasedChatContent(
          state = PhasedUiState(isTemporary = true, model = "swift-qwen4-35b-a3b-gsq-iq3_xxs"),
          onApprove = {},
          onDeny = {},
          onAttach = {},
          onMic = {},
          onSend = {},
          onSteer = {},
          onStop = {},
          onLatest = {},
          onToggleTempChat = { toggled += 1 }
        )
      }
    }

    composeRule.onNodeWithText("Temp").assertDoesNotExist()
    composeRule.onNodeWithContentDescription("Exit temporary chat")
      .assertIsDisplayed()
      .performClick()
    assertEquals(1, toggled)
  }

  @Test
  fun drawerRendersSessionsAboveBottomNavAndCompactTempChatIconInHeader() {
    var tempClicks = 0
    composeRule.setContent {
      OperatorTheme {
        OperatorDrawer(
          sessions = listOf(
            Session(id = "t1", title = "Top Session Row", status = "idle", updatedAt = "2026-01-01T00:00:00Z")
          ),
          loading = false,
          error = null,
          onRefresh = {},
          onOpen = {},
          onNewChat = {},
          onTempChat = { tempClicks += 1 },
          onSelectDestination = {}
        )
      }
    }

    // Old big "Temp" pill next to + New chat is gone; compact header icon is present
    composeRule.onNodeWithText("Temp").assertDoesNotExist()
    composeRule.onNodeWithText("+ New chat").assertIsDisplayed()
    composeRule.onNodeWithContentDescription("Temporary chat")
      .assertIsDisplayed()
      .performClick()
    assertEquals(1, tempClicks)

    // Sessions ("Recents" + session row) are positioned above bottom menu nav ("Settings")
    val recentsTop = composeRule.onNodeWithText("Recents").getUnclippedBoundsInRoot().top
    val sessionTop = composeRule.onNodeWithText("Top Session Row").getUnclippedBoundsInRoot().top
    val settingsTop = composeRule.onNodeWithText("Settings").getUnclippedBoundsInRoot().top
    assertTrue("Expected Recents ($recentsTop) above Settings ($settingsTop)", recentsTop < settingsTop)
    assertTrue("Expected session row ($sessionTop) above Settings ($settingsTop)", sessionTop < settingsTop)

    // All 9 destinations are rendered in the bottom nav grid
    OperatorDestination.entries.forEach { dest ->
      composeRule.onNodeWithText(dest.label).assertIsDisplayed()
    }
  }
}
