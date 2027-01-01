package dev.hedgetheapp.aichat.ui.frame

import androidx.activity.OnBackPressedCallback
import androidx.activity.OnBackPressedDispatcher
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

    // Use the real AndroidX dispatcher and the same callback class the frame registers.
    // No recomposition/observer update is performed when the fake sheet begins moving.
    private class DispatchFixture(initial: AppDestination) {
        private val original = AppDestination.Conversation("chat")
        var nav = FrameNavigation().visit(original).visit(initial)
            private set
        var offset = -280f
        var closing = false
            private set
        var closes = 0
            private set
        var hostBacks = 0
            private set
        var settingsBacks = 0
            private set
        var confirming = false
        var confirmationDismissals = 0
            private set
        val events = mutableListOf<String>()
        private val dispatcher = OnBackPressedDispatcher(Runnable {
            hostBacks++
            events.add("host")
        })
        private val settings = object : OnBackPressedCallback(settingsDepth(nav.destination) > 0) {
            override fun handleOnBackPressed() {
                settingsBacks++
                events.add("settings")
                nav = nav.back()
                isEnabled = settingsDepth(nav.destination) > 0
            }
        }
        val drawer = DrawerPriorityBackCallback(
            dispatcher,
            confirmationBack = {
                if (confirming) {
                    confirming = false
                    confirmationDismissals++
                    events.add("confirmation")
                    true
                } else false
            },
            drawerOwned = { drawerOwnsBack(closing, false, false, false, offset, 280) },
            closeDrawer = {
                closes++
                events.add("drawer")
                closing = true
            },
        )
        init {
            dispatcher.addCallback(settings)
            dispatcher.addCallback(drawer)
        }
        fun dispatch() = dispatcher.onBackPressed()
        fun settleClosed() { offset = -280f; closing = false }
    }

    @Test fun dispatcherReceivesPartialDragBeforeAnyUpdateAtDepthZero() {
        for (initial in listOf(AppDestination.Tasks, AppDestination.Notes)) {
            val f = DispatchFixture(initial)
            assertTrue(f.drawer.isEnabled) // completely closed, before first drag
            f.offset = -279f // only the library's position changed
            f.dispatch()
            assertEquals(listOf("drawer"), f.events)
            assertTrue(f.closing)
            assertEquals(initial, f.nav.destination)
            assertEquals(0, f.hostBacks)
            assertEquals(0, f.settingsBacks)
            assertTrue(f.drawer.isEnabled)
            f.settleClosed()
            f.dispatch()
            assertEquals(listOf("drawer", "host"), f.events)
            assertEquals(1, f.hostBacks)
            assertTrue(f.drawer.isEnabled)
            // Another drag immediately after delegation still reaches the same receiver.
            f.offset = -279f
            f.dispatch()
            assertEquals(listOf("drawer", "host", "drawer"), f.events)
        }
    }

    @Test fun dispatcherReceivesPartialDragInAccountAndOnlySettledBackNavigates() {
        val account = AppDestination.SettingsDetail(SettingsCategory.Account)
        val f = DispatchFixture(account)
        assertTrue(f.drawer.isEnabled)
        f.offset = -279f
        f.dispatch()
        assertEquals(listOf("drawer"), f.events)
        assertEquals(account, f.nav.destination)
        // An additional Back while closing is also kept above settings.
        f.offset = -280f
        f.dispatch()
        assertEquals(listOf("drawer", "drawer"), f.events)
        assertEquals(account, f.nav.destination)
        f.settleClosed()
        f.dispatch()
        assertEquals(listOf("drawer", "drawer", "settings"), f.events)
        assertEquals(1, f.settingsBacks)
        assertEquals(0, f.hostBacks)
        assertEquals(AppDestination.Settings, f.nav.destination)
        assertTrue(f.drawer.isEnabled)
        f.dispatch()
        assertEquals(2, f.settingsBacks)
        assertEquals(AppDestination.Conversation("chat"), f.nav.destination)
        assertTrue(f.drawer.isEnabled)
    }

    @Test fun completelyClosedBackDelegatesExactlyOnceAndRestoresEvenIfLowerThrows() {
        val dispatcher = OnBackPressedDispatcher()
        var lowerCalls = 0
        val boom = IllegalStateException("lower")
        lateinit var receiver: DrawerPriorityBackCallback
        dispatcher.addCallback(object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                assertFalse(receiver.isEnabled)
                lowerCalls++
                throw boom
            }
        })
        receiver = DrawerPriorityBackCallback(dispatcher, { false }, { false }, { fail("closed drawer") })
        dispatcher.addCallback(receiver)
        for (i in 1..2) {
            assertTrue(receiver.isEnabled)
            try {
                dispatcher.onBackPressed()
                fail("expected lower exception")
            } catch (e: IllegalStateException) {
                assertSame(boom, e)
            }
            assertEquals(i, lowerCalls)
            assertTrue(receiver.isEnabled)
        }
    }

    @Test fun confirmationPrecedesDrawerEvenIfBackStillReachesFrame() {
        val account = AppDestination.SettingsDetail(SettingsCategory.Account)
        val f = DispatchFixture(account)
        f.confirming = true
        f.offset = -279f
        f.dispatch()
        assertEquals(listOf("confirmation"), f.events)
        assertEquals(1, f.confirmationDismissals)
        assertEquals(account, f.nav.destination)
        assertTrue(f.drawer.isEnabled)
        f.dispatch()
        assertEquals(listOf("confirmation", "drawer"), f.events)
    }
}
