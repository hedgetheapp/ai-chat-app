package dev.hedgetheapp.aichat.ui.frame

import androidx.activity.ComponentActivity
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/**
 * Inject real touches into the same FrameDrawerSurface that owns NavigationFrame's
 * Scaffold, scrim and sheet. No calls to dragBy/settle impersonate pointer events.
 */
@OptIn(ExperimentalFoundationApi::class)
class FrameDrawerGestureTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private class Fixture {
        val motion = DrawerMotion()
        lateinit var scroll: ScrollState
        var pxPerDp = 0f
        var bodyTaps = 0
        var tabTaps = 0
        var longPresses = 0
        var horizontalMoves = 0
        var consumedHorizontalMoves = 0
    }

    private fun showFrame(): Fixture {
        val f = Fixture()
        ui.setContent {
            MaterialTheme {
                val scroll = rememberScrollState()
                val pxPerDp = with(LocalDensity.current) { 1.dp.toPx() }
                SideEffect {
                    f.scroll = scroll
                    f.pxPerDp = pxPerDp
                }
                FrameDrawerSurface(
                    motion = f.motion,
                    drawerOn = true,
                    modifier = Modifier.testTag("drawer-frame"),
                    drawerContent = { Text("drawer-sheet") },
                ) {
                    Scaffold(
                        // A passive descendant records Final delivery without
                        // consuming anything. It detects an excluded swipe
                        // being improperly consumed by the frame ancestor.
                        modifier = Modifier.pointerInput(Unit) {
                            awaitEachGesture {
                                val down = awaitFirstDown(
                                    requireUnconsumed = false,
                                    pass = PointerEventPass.Final,
                                )
                                while (true) {
                                    val event = awaitPointerEvent(PointerEventPass.Final)
                                    val c = event.changes.firstOrNull { it.id == down.id }
                                        ?: break
                                    if (c.position.x != c.previousPosition.x) {
                                        f.horizontalMoves++
                                        if (c.isConsumed) f.consumedHorizontalMoves++
                                    }
                                    if (!c.pressed) break
                                }
                            }
                        },
                        topBar = {
                            Button(
                                modifier = Modifier.testTag("menu-button"),
                                onClick = { f.motion.request(DrawerCommand.Open) },
                            ) { Text("Menu") }
                        },
                        bottomBar = {
                            Button(
                                modifier = Modifier.testTag("tab-button"),
                                onClick = { f.tabTaps++ },
                            ) { Text("Tab") }
                        },
                    ) { insets ->
                        Column(
                            Modifier.fillMaxSize().padding(insets)
                                .testTag("body-scroll").verticalScroll(scroll),
                        ) {
                            Button(
                                modifier = Modifier.testTag("body-button"),
                                onClick = { f.bodyTaps++ },
                            ) { Text("Body action") }
                            Box(
                                Modifier.fillMaxWidth().height(80.dp)
                                    .testTag("long-press")
                                    .combinedClickable(
                                        onClick = {},
                                        onLongClick = { f.longPresses++ },
                                    ),
                                contentAlignment = Alignment.Center,
                            ) { Text("Long press") }
                            repeat(36) { index ->
                                Text("Row $index", Modifier.height(56.dp).fillMaxWidth())
                            }
                        }
                    }
                }
            }
        }
        ui.waitForIdle()
        return f
    }

    private fun width(f: Fixture): Float = ui.runOnIdle {
        assertTrue(f.motion.widthPx > 0f)
        f.motion.widthPx
    }

    @Test
    fun closedFrameStillDeliversTapsLongPressAndVerticalScrollToScaffold() {
        val f = showFrame()
        // Touch injection, not semantics performClick().
        ui.onNodeWithTag("body-button").performTouchInput { click() }
        ui.onNodeWithTag("tab-button").performTouchInput { click() }
        ui.onNodeWithTag("long-press").performTouchInput { longClick() }
        ui.onNodeWithTag("body-scroll").performTouchInput { swipeUp() }
        ui.runOnIdle {
            assertEquals(1, f.bodyTaps)
            assertEquals(1, f.tabTaps)
            assertEquals(1, f.longPresses)
            assertTrue(f.scroll.value > 0)
            assertEquals(0f, f.motion.fraction, 0.001f)
        }
        ui.onNodeWithTag("menu-button").performTouchInput { click() }
        ui.runOnIdle { assertEquals(1f, f.motion.fraction, 0.001f) }
        // Outside the sheet, the same surface's real scrim tap still closes.
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            click(Offset(center.x * 2f - 2f, center.y))
        }
        ui.runOnIdle { assertEquals(0f, f.motion.fraction, 0.001f) }
    }

    @Test
    fun openingDragContinuesAcrossSheetAppearanceAndSettlesOnRelease() {
        val f = showFrame()
        val drawerWidth = width(f)
        val startX = 40f * f.pxPerDp
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            down(Offset(startX, center.y))
            moveBy(delta = Offset(drawerWidth * 0.27f, 0f))
        }
        val first = ui.runOnIdle {
            val fraction = f.motion.fraction
            assertTrue("sheet must already have appeared", fraction > 0f && fraction < 0.5f)
            fraction
        }
        // The second block continues the *same* DOWN; recomposition between
        // blocks must not lose the original detector or start a second one.
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            moveBy(delta = Offset(drawerWidth * 0.53f, 0f))
        }
        ui.runOnIdle {
            assertTrue(f.motion.fraction > first && f.motion.fraction > 0.5f)
            assertTrue("still finger-follow, not yet settled", f.motion.fraction < 1f)
        }
        ui.onNodeWithTag("drawer-frame").performTouchInput { up() }
        ui.runOnIdle { assertEquals(1f, f.motion.fraction, 0.001f) }
    }

    @Test
    fun closingDragContinuesFromEitherSheetOrScrim() {
        val f = showFrame()
        val drawerWidth = width(f)
        ui.onNodeWithTag("menu-button").performTouchInput { click() }
        ui.runOnIdle { assertEquals(1f, f.motion.fraction, 0.001f) }
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            down(Offset(drawerWidth * 0.84f, center.y))
            moveBy(delta = Offset(-drawerWidth * 0.37f, 0f))
        }
        ui.runOnIdle {
            assertTrue("sheet follows the same original DOWN", f.motion.fraction in 0.5f..0.9f)
        }
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            moveBy(delta = Offset(-drawerWidth * 0.35f, 0f))
            up()
        }
        ui.runOnIdle { assertEquals(0f, f.motion.fraction, 0.001f) }

        ui.onNodeWithTag("menu-button").performTouchInput { click() }
        ui.runOnIdle { assertEquals(1f, f.motion.fraction, 0.001f) }
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            // DOWN is on the scrim, not on the initially open sheet.
            val scrimX = (drawerWidth + center.x * 2f) / 2f
            down(Offset(scrimX, center.y))
            moveBy(delta = Offset(-drawerWidth * 0.4f, 0f))
        }
        ui.runOnIdle { assertTrue(f.motion.fraction in 0.5f..0.9f) }
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            moveBy(delta = Offset(-drawerWidth * 0.35f, 0f))
            up()
        }
        ui.runOnIdle { assertEquals(0f, f.motion.fraction, 0.001f) }
    }

    @Test
    fun shortDragSettlesClosedAndFastOpeningReleaseUsesLastMovement() {
        val f = showFrame()
        val drawerWidth = width(f)
        val startX = 40f * f.pxPerDp
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            down(Offset(startX, center.y))
            moveBy(delta = Offset(drawerWidth * 0.23f, 0f))
            up()
        }
        ui.runOnIdle { assertEquals(0f, f.motion.fraction, 0.001f) }

        // DOWN, movement and UP without a separate observation frame:
        // settlement must use the last synchronous finger position.
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            down(Offset(startX, center.y))
            moveBy(delta = Offset(drawerWidth * 0.78f, 0f))
            up()
        }
        ui.runOnIdle { assertEquals(1f, f.motion.fraction, 0.001f) }
    }

    @Test
    fun downInsideSystemBackBandIsNotClaimedWhenCrossingOutward() {
        val f = showFrame()
        val drawerWidth = width(f)
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            down(Offset(20f * f.pxPerDp, center.y))
            moveBy(delta = Offset(drawerWidth * 0.77f, 0f))
        }
        ui.runOnIdle { assertEquals(0f, f.motion.fraction, 0.001f) }
        ui.onNodeWithTag("drawer-frame").performTouchInput { up() }
        ui.runOnIdle {
            assertEquals(0f, f.motion.fraction, 0.001f)
            assertTrue("movement reached the content hit path", f.horizontalMoves > 0)
            assertEquals("the frame must not consume this excluded drag", 0, f.consumedHorizontalMoves)
        }
    }

    @Test
    fun downOutsideSystemBackBandRemainsEligibleWhenCrossingInward() {
        val f = showFrame()
        val drawerWidth = width(f)
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            // Leftward recognition happens inside 24dp, despite DOWN
            // outside. Then reverse this same continuous horizontal drag.
            down(Offset(29f * f.pxPerDp, center.y))
            moveTo(position = Offset(5f * f.pxPerDp, center.y))
        }
        ui.runOnIdle { assertEquals(0f, f.motion.fraction, 0.001f) }
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            moveBy(delta = Offset(drawerWidth * 0.76f, 0f))
        }
        ui.runOnIdle { assertTrue(f.motion.fraction > 0.5f) }
        ui.onNodeWithTag("drawer-frame").performTouchInput { up() }
        ui.runOnIdle { assertEquals(1f, f.motion.fraction, 0.001f) }
    }

    @Test
    fun backCloseWhileFingerIsStillDownCannotBeReopenedByItsStaleRelease() {
        val f = showFrame()
        val drawerWidth = width(f)
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            down(Offset(40f * f.pxPerDp, center.y))
            moveBy(delta = Offset(drawerWidth * 0.45f, 0f))
        }
        ui.runOnIdle {
            assertTrue(f.motion.fraction > 0f)
            assertTrue(f.motion.ownsBack())
            f.motion.request(DrawerCommand.BackClose)
        }
        ui.onNodeWithTag("drawer-frame").performTouchInput {
            moveBy(delta = Offset(drawerWidth * 0.25f, 0f))
            up()
        }
        ui.runOnIdle { assertEquals(0f, f.motion.fraction, 0.001f) }
    }
}
