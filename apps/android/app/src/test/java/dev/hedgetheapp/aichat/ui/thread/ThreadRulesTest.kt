package dev.hedgetheapp.aichat.ui.thread

import dev.hedgetheapp.aichat.core.model.Message
import java.io.IOException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class ThreadRulesTest {
    private val a = ThreadMember("a", "A", false)
    private val b = ThreadMember("b", "B", false)
    private val gone = ThreadMember("gone", "Gone", true)
    private val members = listOf(gone, a, b)

    @Test fun activeRootSenderWins() { assertEquals("b", ThreadRules.recipient("b", members)) }
    @Test fun missingSenderFallsBackInWireOrder() {
        assertEquals("a", ThreadRules.recipient("missing", members))
        assertEquals("a", ThreadRules.recipient(null, members))
    }
    @Test fun archivedRootNeverReceives() { assertEquals("a", ThreadRules.recipient("gone", members)) }
    @Test fun noActiveRecipients() { assertNull(ThreadRules.recipient("gone", listOf(gone))) }

    private fun m(id: String, seq: Long, body: String = id) = Message(
        id = id, conversation_id = "thread", project_id = null, server_seq = seq, turn_seq = 1,
        sender_type = "user", sender_member_id = null, content_md = body, delivery_status = "sent",
        job_id = null, created_at = "x", updated_at = "x",
    )
    @Test fun syncReplacesSameIdAndSortsByServerSequence() {
        val result = ThreadRules.merge("thread", listOf(m("second", 20), m("first", 4)),
            listOf(m("third", 32), m("second", 20, "edited"), m("first", 4)))
        assertEquals(listOf("first", "second", "third"), result.map { it.id })
        assertEquals("edited", result[1].content_md)
        assertEquals(result, ThreadRules.merge("thread", result, result))
    }
    @Test fun olderSnapshotsDoNotReplaceLiveVersions() {
        val page = listOf(m("two", 2, "old"), m("one", 1))
        val result = ThreadRules.merge("thread", page, listOf(m("two", 2, "live")))
        assertEquals(listOf("one", "live"), result.map { it.content_md })
    }
    @Test(expected = IllegalArgumentException::class) fun foreignConversationRejected() {
        ThreadRules.merge("thread", emptyList(), listOf(m("x", 1).copy(conversation_id = "parent")))
    }
    @Test fun unresolvedArchivedAndBlankDraftCannotSend() {
        val ready = ThreadState(threadId = "thread", ready = true, draft = "text", members = members, recipient = "a")
        assertTrue(ready.canSend)
        assertFalse(ready.copy(threadId = null).canSend)
        assertFalse(ready.copy(ready = false).canSend)
        assertFalse(ready.copy(draft = " ").canSend)
        assertFalse(ready.copy(archived = true).canSend)
        assertFalse(ready.copy(recipient = "gone").canSend)
        assertFalse(ready.copy(sending = true).canSend)
    }

    private fun loadedHistory() = ThreadState(
        threadId = "thread", members = members, recipient = "a", draft = "keep",
        replies = listOf(m("discard", 89)), syncCursor = 89L, historyEpoch = 4L,
        ready = true, more = true, paging = true,
    )

    private fun assertResetClosed(s: ThreadState) {
        assertTrue(s.replies.isEmpty())
        assertEquals(0L, s.syncCursor)
        assertFalse(s.more)
        assertFalse(s.paging)
        assertFalse(s.ready)
        assertFalse(s.canSend)
        assertEquals("thread", s.resetFor)
    }

    @Test fun resetFailedPageThenRetryPublishesOnlyRebuiltRows() = runBlocking {
        val state = MutableStateFlow(loadedHistory())
        val oldEpoch = state.value.historyEpoch
        assertTrue(state.value.ownsOlder("thread", oldEpoch))
        assertTrue(state.value.canSend)
        try {
            syncThreadHistory(state, "thread", after = { cursor ->
                assertEquals(89L, cursor)
                ThreadDelta(true, listOf(m("ignored-reset-row", 90)), 90L, false)
            }, latest = {
                // Observed at the first point at which the replacement read could suspend.
                assertResetClosed(state.value)
                assertFalse(state.value.ownsOlder("thread", oldEpoch))
                throw IOException("page unavailable")
            })
            fail("page failure must propagate to the existing retry/error handler")
        } catch (e: IOException) {
            assertEquals("page unavailable", e.message)
        }
        assertResetClosed(state.value)
        assertEquals("keep", state.value.draft)

        // Same-identity restart after parent/thread verification, as in ThreadHolder.start().
        state.value = state.value.emptyHistory(state.value.resetFor).copy(busy = true)
        val cursors = mutableListOf<Long>()
        var pages = 0
        syncThreadHistory(state, "thread", after = { cursor ->
            assertResetClosed(state.value) // neither the page nor intermediate deltas leak
            cursors.add(cursor)
            when (cursor) {
                10L -> ThreadDelta(false, listOf(m("update", 11)), 11L, true)
                11L -> ThreadDelta(false, listOf(m("tail", 12)), 12L, false)
                else -> throw AssertionError("stale or unexpected cursor: " + cursor)
            }
        }, latest = {
            pages++
            assertResetClosed(state.value)
            ThreadPage(listOf(m("new-page", 10)), has_more = true)
        })
        assertEquals(1, pages)
        assertEquals(listOf(10L, 11L), cursors)
        with(state.value) {
            assertEquals(listOf("new-page", "update", "tail"), replies.map { it.id })
            assertEquals(12L, syncCursor)
            assertTrue(ready && canSend && more)
            assertNull(resetFor)
            assertFalse(paging)
            assertFalse(copy(paging = true).ownsOlder("thread", oldEpoch))
            assertTrue(copy(paging = true).ownsOlder("thread", historyEpoch))
        }
    }

    @Test fun secondResetNeverPublishesEvenTheProvisionalPage() = runBlocking {
        val state = MutableStateFlow(loadedHistory())
        val cursors = mutableListOf<Long>()
        var pages = 0
        try {
            syncThreadHistory(state, "thread", after = { cursor ->
                cursors.add(cursor)
                ThreadDelta(true, emptyList(), null, false)
            }, latest = {
                pages++
                assertResetClosed(state.value)
                ThreadPage(listOf(m("unconfirmed", 7)), has_more = false)
            })
            fail("repeated reset must stop rather than loop or declare success")
        } catch (e: IllegalStateException) {
            assertEquals("Repeated thread history reset", e.message)
        }
        assertEquals(1, pages)
        assertEquals(listOf(89L, 7L), cursors)
        assertResetClosed(state.value)
    }

    @Test fun ordinarySyncKeepsExistingRowsAndDoesNotReadTheResetPage() = runBlocking {
        val state = MutableStateFlow(loadedHistory().copy(paging = false))
        syncThreadHistory(state, "thread", after = { cursor ->
            assertEquals(89L, cursor)
            ThreadDelta(false, listOf(m("addition", 92)), null, false)
        }, latest = { throw AssertionError("unexpected reset page") })
        assertEquals(listOf("discard", "addition"), state.value.replies.map { it.id })
        assertEquals(92L, state.value.syncCursor)
        assertEquals(4L, state.value.historyEpoch)
        assertTrue(state.value.canSend)
    }

}
