package dev.hedgetheapp.aichat.ui.thread

import dev.hedgetheapp.aichat.core.model.Message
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
}
