package dev.hedgetheapp.aichat.ui.thread

import dev.hedgetheapp.aichat.core.model.Message
import java.io.IOException
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.serialization.json.Json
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
    // U-26 corrected contract: no arbitrary fallback. A user selection is valid
    // only after an active root has first been established.
    @Test fun missingSenderDoesNotFallBackInWireOrder() {
        assertNull(ThreadRules.recipient("missing", members))
        assertNull(ThreadRules.recipient(null, members))
        assertNull(ThreadRules.recipient(" ", members))
    }
    @Test fun archivedRootNeverReceives() { assertNull(ThreadRules.recipient("gone", members)) }
    @Test fun noActiveRecipients() { assertNull(ThreadRules.recipient("gone", listOf(gone))) }

    @Test fun draftRecipientsRequireOriginAndRestoreOnlyEligibleMembers() {
        fun eligible(id: String) = members.any { it.id == id && !it.archived }
        assertNull(ThreadRules.draftRecipients(null, listOf("b"), ::eligible))
        assertEquals(listOf("a"), ThreadRules.draftRecipients("a", emptyList(), ::eligible))
        assertEquals(listOf("b", "a"), ThreadRules.draftRecipients("a", listOf("b", "a"), ::eligible))
        // Any disappeared member marks the whole selection invalid instead of
        // shrinking it to the survivors or falling back to the origin.
        val partial = ThreadRules.draftSelection("a", listOf("b", "gone", "a"), eligible = ::eligible)
        assertEquals(listOf("b", "gone", "a"), partial.ids)
        assertTrue(partial.invalid)
        val gone = ThreadRules.draftSelection("a", listOf("gone", "missing"), eligible = ::eligible)
        assertEquals(listOf("gone", "missing"), gone.ids)
        assertTrue(gone.invalid)
    }

    @Test fun explicitAllSelectionRestoresAsAllNotOrigin() {
        fun eligible(id: String) = members.any { it.id == id && !it.archived }
        val all = ThreadRules.draftSelection("a", emptyList(), allSelected = true, eligible = ::eligible)
        assertEquals(emptyList<String>(), all.ids)
        assertFalse(all.invalid)
        // The persisted form distinguishes explicit all from the origin default.
        val state = ThreadState(root = root(), threadId = "thread", ready = true, draft = "keep",
            members = members, recipientIds = emptyList())
        val data = state.localDraftData(null)
        assertTrue(data.allSelected)
        assertEquals(emptyList<String>(), data.recipients)
        val restored = ThreadRules.draftSelection("a", data.recipients,
            allSelected = data.allSelected, savedInvalid = data.recipientsInvalid, eligible = ::eligible)
        assertEquals(emptyList<String>(), restored.ids)
        assertFalse(restored.invalid)
    }

    @Test fun invalidSelectionBlocksThreadSendUntilReselected() {
        val blocked = ThreadState(root = root(), threadId = "thread", ready = true, draft = "keep",
            members = members, recipientIds = listOf("gone", "b"), recipientsInvalid = true)
        assertFalse(blocked.canSend)
        assertTrue(blocked.sendTargets.isEmpty())
        assertTrue(blocked.localDraftData(null).recipientsInvalid)
        // Toggling a live member re-selects from the resolvable part only.
        val reselected = requireNotNull(blocked.toggleDraftRecipient("a"))
        assertFalse(reselected.recipientsInvalid)
        assertEquals(listOf("b", "a"), reselected.recipientIds)
        assertTrue(reselected.canSend)
        val all = requireNotNull(blocked.selectAllDraftRecipients())
        assertFalse(all.recipientsInvalid)
        assertTrue(all.canSend)
    }

    private fun m(id: String, seq: Long, body: String = id) = Message(
        id = id, conversation_id = "thread", project_id = null, server_seq = seq, turn_seq = 1,
        sender_type = "user", sender_member_id = null, content_md = body, delivery_status = "sent",
        job_id = null, created_at = "x", updated_at = "x",
    )
    private fun root(sender: String? = "a") = m("root", 1).copy(conversation_id = "parent",
        sender_type = "member", sender_member_id = sender)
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
        val ready = ThreadState(root = root(), threadId = "thread", ready = true, draft = "text",
            members = members, recipientIds = listOf("a"))
        assertTrue(ready.canSend)
        assertFalse(ready.copy(threadId = null).canSend)
        assertFalse(ready.copy(ready = false).canSend)
        assertFalse(ready.copy(draft = " ").canSend)
        assertFalse(ready.copy(archived = true).canSend)
        assertFalse(ready.copy(recipientIds = listOf("gone")).canSend)
        assertFalse(ready.copy(sending = true).canSend)
    }

    private fun loadedHistory() = ThreadState(
        root = root(), threadId = "thread", members = members, recipientIds = listOf("a"), draft = "keep",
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


    @Test fun rootGatesExplicitSelectionAndReopenResetsToRoot() {
        val opened = ThreadState(root = root(), threadId = "thread", ready = true, draft = "keep",
            members = members)
        assertEquals(listOf("a"), opened.effectiveRecipientIds)
        val multiple = requireNotNull(opened.toggleDraftRecipient("b"))
        assertEquals(listOf("a", "b"), multiple.recipientIds)
        val changed = requireNotNull(multiple.toggleDraftRecipient("a"))
        assertTrue(changed.canPick && changed.canSend)
        assertEquals(listOf("b"), changed.recipientIds)
        val reopened = changed.copy(recipientIds = null)
        assertEquals(listOf("a"), reopened.effectiveRecipientIds)
        for (invalid in listOf(null, "missing", "gone", " ")) {
            // Even if another active recipient was stored or explicitly supplied, no send.
            val blocked = changed.copy(root = root(invalid))
            assertFalse(blocked.canPick)
            assertFalse(blocked.canSend)
            assertEquals("keep", blocked.draft)
        }
        // Contract change (U-34必須3, decisions.md U-34 / U-25): a thread rooted
        // at the user's own message has no origin recipient, but the Worker
        // allows branching from it, so picking recipients and sending must be
        // possible there too. The previous assertion (canSend == false for a
        // user root) encoded the pre-必須3 gate and is superseded by this one.
        val userRoot = changed.copy(root = root().copy(sender_type = "user", sender_member_id = null))
        assertTrue(userRoot.canPick)
        assertTrue(userRoot.canSend)
        assertEquals(listOf("b"), userRoot.sendTargets)
    }

    @Test fun emptySelectionExpandsToAllEligibleMembersAtSend() = runBlocking {
        val ready = loadedHistory()
        val all = requireNotNull(ready.selectAllDraftRecipients())
        assertEquals(emptyList<String>(), all.recipientIds)
        assertEquals(all, ready.toggleDraftRecipient("a"))
        assertTrue(all.canSend)
        assertEquals(listOf("a", "b"), all.sendTargets)
        assertEquals(listOf("b"), all.toggleDraftRecipient("b")?.sendTargets)
        assertNull(all.toggleDraftRecipient("gone"))
        assertNull(all.copy(ready = false).selectAllDraftRecipients())
        assertEquals(listOf("b"), ready.copy(recipientIds = listOf("gone", "b")).sendTargets)
        val outcome = all.enqueueDraft(null, null, unchanged = { true }) { text, targets ->
            assertEquals("keep", text)
            assertEquals(listOf("a", "b"), targets)
        }
        assertNotNull(outcome)
    }

    @Test fun delayedConfirmedRowAppearsOnceAndOnlyNewTailRequestsFollowing() = runBlocking {
        val state = MutableStateFlow(loadedHistory().copy(paging = false))
        val before = state.value.replies.last().id
        // Local enqueue success changes notice and draft only, not server history or tail.
        state.value = state.value.copy(sendNotice = "送信箱に追加しました", draft = "")
        assertEquals(listOf(before), state.value.replies.map { it.id })
        assertFalse(shouldFollowThreadTail(before, state.value.replies.last().id, true, false))
        val own = m("outbox-id", 90)
        repeat(2) {
            val oldTail = state.value.replies.last().id
            syncThreadHistory(state, "thread",
                after = { ThreadDelta(false, listOf(own), 90L, false) },
                latest = { error("ordinary delta does not reset") })
            assertEquals(listOf(before, own.id), state.value.replies.map { it.id })
            assertEquals(it == 0, shouldFollowThreadTail(oldTail, state.value.replies.last().id, true, false))
        }
        // A new member row while browsing is not grounds to move the viewport.
        assertFalse(shouldFollowThreadTail(own.id, "other", false, false))
        assertFalse(shouldFollowThreadTail(own.id, "other", true, true))
        // Earlier-page insert does not change the logical tail.
        val older = ThreadRules.merge("thread", listOf(m("older", 1)), state.value.replies)
        assertFalse(shouldFollowThreadTail(own.id, older.last().id, true, false))
        assertTrue(atThreadTail(0, 0))
        assertFalse(atThreadTail(0, 1))
        assertFalse(atThreadTail(1, 0))
        assertTrue(shouldFollowThreadTail(null, own.id, true, false))
    }

    @Test fun wireQuoteRelationIsThreeValued() {
        fun relation(raw: String) = replyRelation(Json.parseToJsonElement(raw))
        assertEquals(ReplyRelation.NONE, relation("""{"quote_message_id":null}"""))
        assertEquals(ReplyRelation.REPLY, relation("""{"quote_message_id":"m-1"}"""))
        for (raw in listOf("{}", """{"quote_message_id":""}""",
            """{"quote_message_id":false}""", """{"quote_message_id":42}""", """{"quote_message_id":{}}""")) {
            assertEquals(ReplyRelation.UNKNOWN, relation(raw))
        }
    }

    @Test fun relationsFollowVersionsAndReset() = runBlocking {
        val old = m("discard", 89)
        val state = MutableStateFlow(loadedHistory().copy(paging = false,
            replyRelations = mapOf(old.id to ReplyRelation.NONE)))
        syncThreadHistory(state, "thread",
            after = { ThreadDelta(false, listOf(old.copy(content_md = "updated")), 89L, false) },
            latest = { error("ordinary") })
        assertEquals(ReplyRelation.UNKNOWN, state.value.replyRelations[old.id])
        val newer = m("new", 90)
        syncThreadHistory(state, "thread",
            after = { ThreadDelta(false, listOf(newer), 90L, false,
                mapOf(newer.id to ReplyRelation.REPLY)) },
            latest = { error("ordinary") })
        assertEquals(ReplyRelation.REPLY, state.value.replyRelations[newer.id])
        val older = m("previous", 1)
        val rows = ThreadRules.merge("thread", listOf(older), state.value.replies)
        val withPage = ThreadRules.mergeRelations(rows,
            mapOf(older.id to ReplyRelation.NONE), state.value.replies, state.value.replyRelations)
        assertEquals(ReplyRelation.NONE, withPage[older.id])
        assertEquals(ReplyRelation.UNKNOWN, withPage[old.id])
        assertEquals(ReplyRelation.REPLY, withPage[newer.id])
        assertTrue(state.value.emptyHistory("thread").replyRelations.isEmpty())
    }

    @Test fun groupOnlyKnownOrdinarySameDaySameSpeaker() {
        val day = LocalDate.of(2026, 12, 29)
        val a = RowMeta(false, "a", day, "13:14", ReplyRelation.NONE)
        assertTrue(threadContinuation(a, a))
        assertFalse(threadContinuation(a.copy(relation = ReplyRelation.REPLY), a))
        assertFalse(threadContinuation(a, a.copy(relation = ReplyRelation.REPLY)))
        assertFalse(threadContinuation(a.copy(relation = ReplyRelation.UNKNOWN), a))
        assertFalse(threadContinuation(a, a.copy(relation = ReplyRelation.UNKNOWN)))
        assertFalse(threadContinuation(a.copy(day = day.plusDays(1)), a))
        assertFalse(threadContinuation(a.copy(day = null), a))
        assertFalse(threadContinuation(a.copy(memberId = "b"), a))
        assertFalse(threadContinuation(a.copy(memberId = null), a.copy(memberId = null)))
        assertFalse(threadContinuation(a, null))
        val own = a.copy(self = true, memberId = null)
        assertTrue(threadContinuation(own, own))
        assertFalse(threadContinuation(own, a))
        assertFalse(threadContinuation(own.copy(relation = ReplyRelation.REPLY), own))
    }

    @Test fun originHasTitleSpeakerTimeAndUnabridgedBody() {
        val body = (1..8).joinToString("\n") { "line $it" }
        val msg = root().copy(content_md = body, created_at = "2026-12-29T04:14:00Z")
        val meta = rowMeta(msg, ZoneId.of("Asia/Tokyo"), ReplyRelation.UNKNOWN)
        val origin = threadOrigin(meta, "A", "old A", body)
        assertEquals("スレッド元", origin.title)
        assertEquals("A", origin.speaker)
        assertEquals("13:14", origin.time)
        assertEquals(6, origin.previewMaxLines)
        assertEquals(body, origin.body)
        assertEquals("old A", threadOrigin(meta, null, "old A", body).speaker)
        assertEquals("自分", threadOrigin(meta.copy(self = true), null, null, body).speaker)
        assertEquals("時刻不明", threadOrigin(meta.copy(time = null), null, null, body).time)
    }
}
