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

    private val members = listOf(ThreadMember("m", "花子", false), ThreadMember("x", "次郎", false))

    @Test fun quoteAutoSelectsSourceMemberOnlyFromAll() {
        // U-25②/U-34必須2: explicit "all" (empty selection) narrows to the source.
        val all = ThreadState(root = root, replies = replies, members = members,
            recipientIds = emptyList())
        assertEquals(listOf("m"), all.withQuoteAutoRecipient(replyA).recipientIds)
        // The origin-only default and an explicit selection are untouched.
        val originDefault = ThreadState(root = root, replies = replies, members = members,
            recipientIds = null)
        assertEquals(null, originDefault.withQuoteAutoRecipient(replyA).recipientIds)
        val explicit = ThreadState(root = root, replies = replies, members = members,
            recipientIds = listOf("x"))
        assertEquals(listOf("x"), explicit.withQuoteAutoRecipient(replyA).recipientIds)
        // A user-authored quote source never auto-selects.
        val mine = Message("mine", "thread", null, 3L, 3L, "user", null, "自分", "completed", null,
            created_at = "", updated_at = "")
        assertEquals(emptyList<String>(), all.withQuoteAutoRecipient(mine).recipientIds)
    }

    @Test fun staleReplyCannotSetAQuoteBeforeRosterAndResolvedQuoteEnqueuesOnlyItsAuthor() =
        kotlinx.coroutines.runBlocking {
            val pending = ThreadState(root = root, replies = replies, draft = "返信",
                quote = replyB, recipientIds = emptyList())
            assertNull(pending.selectDraftQuote("a"))
            assertEquals(replyB, pending.quote)
            val loaded = pending.copy(threadId = "thread", ready = true, members = members)
            val quoted = requireNotNull(loaded.selectDraftQuote("a"))
            val sent = mutableListOf<List<String>>()
            quoted.enqueueDraft(null, null, { true }) { _, ids -> sent.add(ids) }
            assertEquals(listOf(listOf("m")), sent)
            assertEquals(replyA, quoted.quote)
            val manual = loaded.copy(recipientIds = listOf("x"))
            assertEquals(listOf("x"), manual.selectDraftQuote("a")?.sendTargets)
        }

    @Test fun userRootThreadCanPickAndSend() {
        // U-34必須3: the user's own message as root has no origin recipient,
        // yet picking recipients and sending must be possible.
        val mine = Message("mine", "parent", null, 1L, 1L, "user", null, "自分", "completed", null,
            created_at = "", updated_at = "")
        val state = ThreadState(root = mine, members = members, threadId = "thread",
            ready = true, draft = "返信")
        assertEquals(null, state.rootRecipient)
        assertEquals(true, state.canPick)
        assertEquals(true, state.canSend)
        // Default destination is "all" active members.
        assertEquals(listOf("m", "x"), state.sendTargets)
    }

    @Test fun quoteRidesTheThreadDraftAndAdvancesTheEditGeneration() {
        // U-34必須4・5: the quote is part of the persisted draft data, and a
        // quote-only change advances draftEdits.count, so a send being
        // accepted cannot clear a quote picked in the meantime.
        val base = ThreadState(root = root, replies = replies, members = members,
            recipientIds = emptyList(), draft = "本文")
        val quoted = base.copy(quote = replyB)
        assertEquals(replyB, quoted.localDraftData(null).quote)
        assertEquals("本文", quoted.localDraftData(null).text)
        val edits = ThreadDraftEdits()
        assertEquals(true, edits.change(base, quoted, null))
        assertEquals(1L, edits.count)
        assertEquals(true, edits.change(quoted, quoted.copy(quote = null), null))
        assertEquals(2L, edits.count)
    }
}
