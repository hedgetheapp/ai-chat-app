package dev.hedgetheapp.aichat.ui.thread

import dev.hedgetheapp.aichat.core.model.Message
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** U-34: thread quotes resolve against the root message and loaded replies only. */
class ThreadQuoteTest {
    private fun row(id: String, seq: Long, conversation: String, quote: String? = null) =
        Message(id, conversation, null, seq, seq, "ai_member", "m", "本文 $id", "completed", null,
            created_at = "", updated_at = "", quote_message_id = quote)

    private val root = row("root", 1L, "parent")
    private val replyA = row("a", 1L, "thread")
    private val replyB = row("b", 2L, "thread", quote = "root")
    private val replies = listOf(replyA, replyB)

    @Test fun rootAndRepliesAreQuoteSources() {
        assertEquals(root, threadQuoteSource(root, replies, "root"))
        assertEquals(replyA, threadQuoteSource(root, replies, "a"))
        assertEquals(replyB, threadQuoteSource(root, replies, "b"))
    }

    @Test fun unknownOrBlankIdsNeverResolve() {
        assertNull(threadQuoteSource(root, replies, "missing"))
        assertNull(threadQuoteSource(root, replies, ""))
        assertNull(threadQuoteSource(root, replies, null))
        assertNull(threadQuoteSource(null, emptyList(), "root"))
    }

    @Test fun selectQuoteStoresTheResolvedSource() {
        val state = ThreadState(root = root, replies = replies)
        assertNull(state.quote)
        assertEquals(root, state.selectQuoteSource("root")?.quote)
        assertEquals(replyB, state.selectQuoteSource("b")?.quote)
        assertNull(state.selectQuoteSource("missing"))
    }

    @Test fun jumpIndexUsesReverseOrderPosition() {
        val ordered = replies.asReversed()
        assertEquals(0, threadQuoteJumpIndex(ordered, "b"))
        assertEquals(1, threadQuoteJumpIndex(ordered, "a"))
        assertNull(threadQuoteJumpIndex(ordered, "root"))
    }
}
