package dev.hedgetheapp.aichat.ui

import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.ui.frame.DrawerPriorityBackCallback
import dev.hedgetheapp.aichat.ui.thread.LocalThreadBackIntercept
import dev.hedgetheapp.aichat.ui.thread.ThreadSystemBack
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

class Au12WindowTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    @Test fun safeTopAndSideAndBottomConsumedOnceWithinRealRootWrapper() {
        lateinit var outer: Rect
        lateinit var inside: Rect
        var px = 0
        ui.setContent {
            px = with(LocalDensity.current) { 12.dp.roundToPx() }
            val edge = WindowInsets(12.dp, 12.dp, 12.dp, 12.dp)
            Box(Modifier.requiredSize(180.dp).onGloballyPositioned { outer = it.boundsInRoot() }) {
                SafeAppContents(insets = edge) {
                    Box(Modifier.fillMaxSize().windowInsetsPadding(edge).onGloballyPositioned { inside = it.boundsInRoot() })
                }
            }
        }
        ui.runOnIdle {
            assertEquals(px.toFloat(), inside.left - outer.left, 1f)
            assertEquals(px.toFloat(), inside.top - outer.top, 1f)
            assertEquals(px.toFloat(), outer.right - inside.right, 1f)
            assertEquals(px.toFloat(), outer.bottom - inside.bottom, 1f)
        }
    }

    @Test fun lateThreadCallbackStillGivesAnOpeningDrawerAndConfirmationOneBackEach() {
        val events = mutableListOf<String>()
        var confirm = false
        var drawer = false
        val dispatcher = ui.activity.onBackPressedDispatcher
        val top = DrawerPriorityBackCallback(dispatcher,
            { if (confirm) { confirm = false; events += "confirm"; true } else false },
            { drawer }, { drawer = false; events += "drawer" })
        val tab = object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { events += "tab" }
        }
        ui.runOnUiThread { dispatcher.addCallback(tab); dispatcher.addCallback(top) }
        ui.setContent {
            CompositionLocalProvider(LocalThreadBackIntercept provides top::consumeTop) {
                ThreadSystemBack { events += "thread" }
            }
        }
        try {
            ui.runOnIdle {
                // No recomposition between ownership changes and dispatch.
                confirm = true; drawer = true
                dispatcher.onBackPressed()
                dispatcher.onBackPressed()
                dispatcher.onBackPressed()
                assertEquals(listOf("confirm", "drawer", "thread"), events)
            }
        } finally { ui.runOnUiThread { tab.remove(); top.remove() } }
    }
}
