package dev.hedgetheapp.aichat.ui.frame

import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.SettingsCategory
import org.junit.Assert.*
import org.junit.Test

class DrawerBackPriorityTest {
    private fun owned(
        requested: Boolean = false,
        currentOpen: Boolean = false,
        targetOpen: Boolean = false,
        animating: Boolean = false,
        offset: Float = -280f,
    ) = drawerOwnsBack(requested, currentOpen, targetOpen, animating, offset, 280)

    @Test fun openRequestOwnsBackBeforeDrawerStateChanges() {
        assertTrue(owned(requested = true))
        assertTrue(owned(targetOpen = true))
        assertTrue(owned(animating = true))
        assertTrue(owned(offset = -279f)) // partial opening, below target threshold
        assertTrue(owned(currentOpen = true, offset = 0f))
        assertFalse(owned())
    }

    @Test fun closingKeepsBackUntilFullySettled() {
        assertTrue(owned(requested = true))
        assertTrue(owned(currentOpen = true, targetOpen = false, offset = -200f))
        assertTrue(owned(animating = true, offset = -280f))
        assertTrue(owned(offset = -100f))
        assertFalse(owned())
        assertFalse(owned(offset = Float.NaN))
    }

    @Test fun interruptedOpeningKeepsAccountThenNextBackReturnsToSettings() {
        val account = AppDestination.SettingsDetail(SettingsCategory.Account)
        var nav = FrameNavigation().visit(AppDestination.Conversation("chat"))
            .visit(AppDestination.Settings).visit(account)
        var closes = 0
        fun back(drawerOwned: Boolean) {
            when (frameBackTarget(drawerOwned, settingsDepth(nav.destination), false)) {
                FrameBackTarget.Drawer -> closes++
                FrameBackTarget.Settings -> nav = nav.back()
                FrameBackTarget.Host -> error("unexpected host back")
            }
        }
        back(owned(requested = true, targetOpen = true, animating = true, offset = -200f))
        assertEquals(1, closes)
        assertEquals(account, nav.destination)
        back(owned())
        assertEquals(AppDestination.Settings, nav.destination)
        back(owned())
        assertEquals(AppDestination.Conversation("chat"), nav.destination)
    }

    @Test fun staticBackRoutesAndConfirmationRemainUnchanged() {
        assertEquals(FrameBackTarget.Drawer, frameBackTarget(true, 0, false))
        assertEquals(FrameBackTarget.Settings, frameBackTarget(false, 2, false))
        assertEquals(FrameBackTarget.Settings, frameBackTarget(false, 1, false))
        assertEquals(FrameBackTarget.Host, frameBackTarget(false, 0, false))
        assertEquals(FrameBackTarget.Host, frameBackTarget(true, 2, true))
    }
}
