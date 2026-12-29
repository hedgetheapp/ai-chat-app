package dev.hedgetheapp.aichat.ui.conversation

import org.junit.Assert.*
import org.junit.Test

class MessageActionMenuTest {
    @Test fun actionOrderDoesNotDependOnSpeakerOrReplyCount() {
        assertEquals(listOf("引用して返信", "スレッドで話す", "全文コピー", "テキストを選択"),
            messageActions.map { it.label })
        assertEquals(300L, MENU_HOLD_MS)
    }

    @Test fun oneOwnRowOnlyWhileActionMenuIsOpen() {
        val p = ActionPanel("a")
        assertTrue(highlightOwnRow(p, "a", true))
        assertFalse(highlightOwnRow(p, "a", false))
        assertFalse(highlightOwnRow(p, "b", true))
        assertFalse(highlightOwnRow(p.copy(selecting = true), "a", true))
        assertFalse(highlightOwnRow(null, "a", true))
    }

    @Test fun onlySelectionTransitionsToASecondPanel() {
        val p = ActionPanel("a")
        assertEquals(ActionPanel("a", selecting = true), nextPanel(p, MessageAction.Select))
        for (a in listOf(MessageAction.Thread, MessageAction.Quote, MessageAction.Copy))
            assertNull(nextPanel(p, a))
    }

    private data class Row(val id: String, val body: String)

    @Test fun targetUsesIdNotIndexAndDisappearingTargetIsNotReplaced() {
        val first = Row("a", "same")
        val second = Row("b", "same")
        assertSame(first, findTarget(listOf(second, first), "a") { it.id })
        assertNull(findTarget(listOf(second), "a") { it.id })
        assertNull(findTarget(listOf(second), null) { it.id })
    }

    @Test fun threadAlwaysUsesTheSameRootId() {
        for (count in listOf(null, 0L, 7L)) {
            val routed = mutableListOf<String>()
            ThreadEntry("original", count).open { routed.add(it) }
            assertEquals(listOf("original"), routed)
        }
    }

    @Test fun compactEntryOnlyForPositiveCountsAndBoundToTheRoot() {
        val counts = mutableMapOf<String, Long>("zero" to 0L, "one" to 1L, "many" to 7L)
        fun row(id: String) = threadEntryFor(id, counts::get)
        assertNull(row("missing").compactLabel)
        assertNull(row("zero").compactLabel)
        assertEquals("返信 1件", row("one").compactLabel)
        assertEquals("返信 7件", row("many").compactLabel)
        counts["zero"] = 1L
        counts["one"] = 8L
        counts.remove("many")
        val ids = listOf("many", "one", "missing", "zero") // changed order, not list indices
        assertEquals(listOf(null, "返信 8件", null, "返信 1件"), ids.map { row(it).compactLabel })
        val routed = mutableListOf<String>()
        row("one").open { routed.add(it) }
        row("zero").open { routed.add(it) }
        assertEquals(listOf("one", "zero"), routed)
    }

    @Test fun stationaryHoldRequestsOneHapticAndOpensOnce() {
        val gate = MenuHoldGate()
        val calls = mutableListOf<String>()
        assertTrue(gate.observe(true, true, true, 0f, 8f, false))
        assertTrue(gate.observe(true, true, true, 2f, 8f, false))
        assertTrue(calls.isEmpty()) // observation is not the 300ms expiry
        fun fire() = gate.timeout({ calls.add("haptic") }, { calls.add("open") })
        assertTrue(fire())
        assertFalse(fire())
        assertFalse(gate.observe(true, true, true, 0f, 8f, false))
        assertEquals(listOf("haptic", "open"), calls)
    }

    @Test fun releaseSlopExitCancellationOrConsumedMotionNeverFire() {
        fun cancelled(single: Boolean = true, pressed: Boolean = true, inside: Boolean = true,
            distance: Float = 0f, consumed: Boolean = false) {
            val gate = MenuHoldGate()
            assertFalse(gate.observe(single, pressed, inside, distance, 8f, consumed))
            // Returning to the original position cannot resurrect a cancelled touch.
            assertFalse(gate.observe(true, true, true, 0f, 8f, false))
            assertFalse(gate.timeout({ fail("unexpected haptic") }, { fail("unexpected menu") }))
        }
        cancelled(pressed = false)   // up / released before expiry
        cancelled(distance = 8.01f) // scroll beyond slop
        cancelled(inside = false)
        cancelled(single = false)   // lost pointer / multi-touch
        cancelled(distance = 1f, consumed = true)
    }
}
