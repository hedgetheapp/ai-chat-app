package dev.hedgetheapp.aichat.ui.frame

import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.SettingsCategory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** U-35: drawer only on the four top screens; M-01 durations 180/140. */
class DrawerAvailabilityTest {
    @Test fun drawerOnTopFourScreensOnly() {
        assertTrue(drawerAvailable(null))
        assertTrue(drawerAvailable(AppDestination.Conversation("c")))
        assertTrue(drawerAvailable(AppDestination.Tasks))
        assertTrue(drawerAvailable(AppDestination.Board("p")))
        assertTrue(drawerAvailable(AppDestination.Notes))
    }

    @Test fun noDrawerOnChildScreensOrSheets() {
        assertFalse(drawerAvailable(AppDestination.Settings))
        assertFalse(drawerAvailable(AppDestination.SettingsDetail(SettingsCategory.Members)))
        assertFalse(drawerAvailable(AppDestination.Thread("c", "m")))
        assertFalse(drawerAvailable(AppDestination.ThreadIndex))
        assertFalse(drawerAvailable(AppDestination.Outbox))
    }

    @Test fun drawerDurationsMatchM01() {
        assertEquals(180, drawerMillis(opening = true))
        assertEquals(140, drawerMillis(opening = false))
    }

    @Test fun frameBackFromThreadReturnsToParentConversation() {
        val nav = FrameNavigation().visit(AppDestination.Conversation("main"))
            .visit(AppDestination.Thread("main", "root"))
        assertEquals(AppDestination.Conversation("main"), nav.back().destination)
        val index = FrameNavigation().visit(AppDestination.Conversation("main"))
            .visit(AppDestination.ThreadIndex)
        assertEquals(AppDestination.Conversation("main"), index.back().destination)
    }

    @Test fun frameBackFromThreadIndexWithoutMainConversationFallsBackToTop() {
        // U-35必須9: the main conversation was never loaded (conversationId
        // stays null), so Back must still escape to the top state where the
        // drawer and bottom tabs work, instead of returning the same state.
        val index = FrameNavigation().visit(AppDestination.ThreadIndex)
        val back = index.back()
        assertEquals(null, back.destination)
        assertTrue(drawerAvailable(back.destination))
    }
}
