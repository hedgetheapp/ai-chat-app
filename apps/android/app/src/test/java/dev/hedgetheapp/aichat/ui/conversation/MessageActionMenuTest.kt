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
}
