package dev.hedgetheapp.aichat.ui.draft

import java.io.IOException
import java.util.concurrent.Executor
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class DraftRevisionTest {
    private val immediate = Executor { it.run() }

    @Test fun editsWhileAcceptedCannotEraseEvenIfTheTextReturnsToA() {
        val cell = DraftCell(DraftData(), true, immediate) {}
        val editor = DraftEditor(cell) { true }
        val a = DraftData("A", "alice")
        assertTrue(editor.change(a))
        val sent = editor.version
        assertTrue(editor.currentForSend(sent))
        assertTrue(editor.change(DraftData("B", "bob")))
        assertTrue(editor.change(a))
        assertNull(editor.clearAccepted(sent))
        assertEquals(a, cell.current.data)
        assertNotEquals(sent.id, cell.current.id)
    }

    @Test fun anotherHolderCanContinueButOldCompletionCannotClearItsRecipient() {
        val cell = DraftCell(DraftData(), true, immediate) {}
        val first = DraftEditor(cell) { true }
        first.change(DraftData("msg", "one"))
        val sent = first.version
        val reopened = DraftEditor(cell) { true }
        assertTrue(reopened.change(DraftData("msg", "two")))
        assertNull(first.clearAccepted(sent))
        assertFalse(first.change(DraftData("stale")))
        assertEquals("two", cell.current.data.recipient)
    }

    @Test fun rejectionDoesNotAdvanceOrClearAcceptanceTicket() = runBlocking {
        val cell = DraftCell(DraftData(), true, immediate) {}
        val e = DraftEditor(cell) { true }
        val draft = DraftData("後で送る", "member")
        e.change(draft)
        val captured = e.version
        try {
            val enqueue: () -> Unit = { throw IOException("rejected") }
            enqueue()
            e.clearAccepted(captured)
        } catch (_: IOException) { }
        assertSame(captured, e.version)
        assertEquals(draft, e.version.data)
        val removed = checkNotNull(e.clearAccepted(captured))
        assertTrue(removed.written.await())
        assertEquals(DraftData(), cell.current.data)
    }

    @Test fun principalSwapBlocksWritesAndSendButCannotRedirectPreviousAcceptedCleanup() {
        val old = DraftCell(DraftData("a"), true, immediate) {}
        val other = DraftCell(DraftData("b"), true, immediate) {}
        var signedIn = true
        val editor = DraftEditor(old) { signedIn }
        val sent = editor.version
        signedIn = false
        assertFalse(editor.currentForSend(sent))
        assertFalse(editor.change(DraftData("cross")))
        assertNotNull(editor.clearAccepted(sent))
        assertEquals("b", other.current.data.text)
    }

    @Test fun queueSkipsSupersededValueAndNeverSilentlyOverwritesUnreadableRecord() = runBlocking {
        val pending = mutableListOf<Runnable>()
        val retained = mutableListOf<DraftData>()
        val queue = Executor { pending.add(it) }
        val cell = DraftCell(DraftData(), true, queue) { retained.add(it) }
        val e = DraftEditor(cell) { true }
        e.change(DraftData("old")); val old = e.version
        e.change(DraftData("new")); val latest = e.version
        pending.forEach { it.run() }
        assertFalse(old.written.await())
        assertTrue(latest.written.await())
        assertEquals(listOf(DraftData("new")), retained)
        val unreadable = DraftCell(DraftData(), false, immediate) { error("no writes") }
        assertFalse(DraftEditor(unreadable) { true }.change(DraftData("overwrite")))
        val broken = DraftEditor(DraftCell(DraftData(), true, immediate) { throw IOException() }) { true }
        assertTrue(broken.change(DraftData("in memory only")))
        assertFalse(broken.version.written.await())
        assertTrue(broken.failure.value)
    }
}
