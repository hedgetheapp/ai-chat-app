package dev.hedgetheapp.aichat.ui.conversation

import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.model.Sync
import dev.hedgetheapp.aichat.core.model.SyncSummary
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.ui.draft.DraftCell
import dev.hedgetheapp.aichat.ui.draft.DraftData
import dev.hedgetheapp.aichat.ui.draft.DraftEditor
import dev.hedgetheapp.aichat.ui.thread.ThreadRules
import java.util.concurrent.Executor
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class ConversationDraftRestoreTest {
    private class Fixture(initial: DraftData) {
        var disk = initial
        val cell = DraftCell(disk, true, Executor { it.run() }) { disk = it }
        var members = listOf(member("B"))
        var rows = emptyList<Message>()
        val enqueues = mutableListOf<Triple<String, List<String>, String?>>()
        var onEnqueue: suspend () -> Unit = {}

        fun holder(freshDisk: Boolean = false): ConversationHolder {
            val source = if (freshDisk) DraftCell(disk, true, Executor { it.run() }) { disk = it } else cell
            val port = object : ConversationPort {
                override val drafts = DraftEditor(source) { true }
                override suspend fun sync(after: Long): ApiResult<Sync> =
                    ApiResult.Ok(Sync("conversation", 2L, 2L, false, false, rows,
                        emptyList(), SyncSummary(false, false), emptyList()), 200)
                override suspend fun page(before: Long): ApiResult<OlderPage> = error("not requested")
                override suspend fun members(): ApiResult<List<Member>> = ApiResult.Ok(this@Fixture.members, 200)
                override suspend fun enqueue(text: String, recipientIds: List<String>) = enqueue(text, recipientIds, null)
                override suspend fun enqueue(text: String, recipientIds: List<String>, quoteMessageId: String?) {
                    enqueues += Triple(text, recipientIds, quoteMessageId)
                    onEnqueue()
                }
                override fun listen(changed: () -> Unit): () -> Unit = {}
            }
            return ConversationHolder("conversation", port) { error("unexpected expiry") }
        }

        companion object {
            private fun member(id: String): Member = requireNotNull(parseMember(
                Json.parseToJsonElement("""{"id":"$id","name":"Member $id","is_archived":0}""")))
        }
    }

    @Test fun invalidSavedRecipientsArePrunedToAllEligibleRecipients() = runBlocking {
        val f = Fixture(DraftData("pending", listOf("A")))
        val h = f.holder(freshDisk = true)
        assertEquals("pending", h.state.value.text)
        assertEquals(listOf("A"), h.state.value.recipientIds)
        h.loadMembers()
        assertEquals(listOf("B"), h.state.value.recipients.map { it.id })
        assertTrue(h.state.value.recipientIds.isEmpty())
        assertEquals(DraftData("pending", listOf("A")), f.disk)
        h.edit("updated")
        assertEquals(DraftData("updated"), f.disk)
        h.send()
        assertEquals(listOf(Triple("updated", listOf("B"), null)), f.enqueues)
        assertEquals(DraftData(), f.disk)
    }

    @Test fun restoredQuoteMustBeLoadedFromSameConversationThenOriginalIdIsSentOnce() = runBlocking {
        val source = Message("quoted", "conversation", null, 1L, 1L, "ai_member", "B",
            "source", "completed", null, created_at = "", updated_at = "", quote_message_id = null)
        val f = Fixture(DraftData("reply", listOf("A", "B"), source))
        val h = f.holder()
        h.loadMembers()
        assertEquals(listOf("B"), h.state.value.recipientIds)
        assertEquals("quoted", h.state.value.quote?.id)
        assertTrue(h.state.value.timeline.messages.isEmpty())
        h.send()
        assertTrue(f.enqueues.isEmpty())
        assertEquals("quoted", f.disk.quote?.id)
        f.rows = listOf(source)
        h.refresh()
        assertEquals(listOf("quoted"), h.state.value.timeline.messages.map { it.id })
        h.send()
        assertEquals(listOf(Triple("reply", listOf("B"), "quoted")), f.enqueues)
        assertEquals(DraftData(), f.disk)
        assertNull(h.state.value.quote)
    }

    @Test fun actualHolderOldAcceptedBeforeFirstNewEditDoesNotLoseNewDraftOrDuplicateOldOne() = runBlocking {
        val f = Fixture(DraftData("old", listOf("B")))
        val old = f.holder()
        old.loadMembers()
        val permit = CompletableDeferred<Unit>()
        f.onEnqueue = { permit.await() }
        val first = launch(start = CoroutineStart.UNDISPATCHED) { old.send() }
        assertEquals(listOf(Triple("old", listOf("B"), null)), f.enqueues)
        val waiting = f.holder()
        waiting.loadMembers()
        assertEquals("old", waiting.state.value.text)
        waiting.send() // same generation in-flight: must not enter enqueue
        assertEquals(1, f.enqueues.size)
        permit.complete(Unit)
        first.join()
        // No watch collector or forced reopening: the first explicit edit must work.
        waiting.edit("new")
        assertEquals(DraftData("new", listOf("B")), f.disk)
        val reopened = f.holder(freshDisk = true)
        reopened.loadMembers()
        assertEquals("new", reopened.state.value.text)
        reopened.send()
        assertEquals(listOf(Triple("old", listOf("B"), null), Triple("new", listOf("B"), null)), f.enqueues)
        assertEquals(DraftData(), f.disk)
    }

    @Test fun actualHolderRecipientOnlyEditAndSendCannotResurrectAcceptedBodyOrQuote() = runBlocking {
        val source = Message("q", "conversation", null, 1L, 1L, "ai_member", "B", "source",
            "completed", null, created_at = "", updated_at = "", quote_message_id = null)
        val f = Fixture(DraftData("old quote reply", quote = source))
        f.rows = listOf(source)
        val old = f.holder()
        val waiting = f.holder()
        old.loadMembers(); old.refresh()
        waiting.loadMembers()
        old.send()
        assertEquals(listOf(Triple("old quote reply", listOf("B"), "q")), f.enqueues)
        waiting.toggleRecipient("B") // a field-only edit must start from the empty accepted successor
        assertEquals("", waiting.state.value.text)
        assertNull(waiting.state.value.quote)
        assertEquals(DraftData(recipients = listOf("B")), f.disk)
        waiting.send()
        assertEquals(1, f.enqueues.size)
        waiting.edit("new body")
        waiting.send()
        assertEquals(listOf(Triple("old quote reply", listOf("B"), "q"), Triple("new body", listOf("B"), null)), f.enqueues)
    }

    @Test fun actualHolderReopensSavedTextAndNeverQueuesAnUnverifiedRecipient() = runBlocking {
        val f = Fixture(DraftData())
        f.holder().edit("pending")
        val h = f.holder(freshDisk = true)
        assertEquals("pending", h.state.value.text)
        h.send() // no members read yet
        assertTrue(f.enqueues.isEmpty())
        assertEquals("pending", f.disk.text)
    }

    @Test fun acceptanceOfOldHolderCannotClearNewerExplicitEditThatReturnsToOldText() = runBlocking {
        val f = Fixture(DraftData("A", listOf("B")))
        val x = f.holder(); x.loadMembers()
        val permit = CompletableDeferred<Unit>()
        f.onEnqueue = { permit.await() }
        val first = launch(start = CoroutineStart.UNDISPATCHED) { x.send() }
        val y = f.holder(); y.loadMembers()
        y.edit("B")
        y.edit("A")
        permit.complete(Unit)
        first.join()
        assertEquals(DraftData("A", listOf("B")), f.disk)
        assertEquals("A", y.state.value.text)
        // Old screen cannot send or overwrite the newer generation.
        x.send()
        assertEquals(1, f.enqueues.size)
        y.send()
        assertEquals(listOf(Triple("A", listOf("B"), null), Triple("A", listOf("B"), null)), f.enqueues)
        assertEquals(DraftData(), f.disk)
    }

    @Test fun onlyVerifiedEligibleSavedThreadRecipientOverridesDefaultOrigin() {
        val active: (String) -> Boolean = { it == "root-member" || it == "previous" }
        assertEquals(listOf("root-member"), ThreadRules.draftRecipients("root-member", emptyList(), active))
        assertEquals(listOf("previous"), ThreadRules.draftRecipients("root-member", listOf("previous"), active))
        assertEquals(listOf("root-member"), ThreadRules.draftRecipients("root-member", listOf("archived"), active))
        assertNull(ThreadRules.draftRecipients(null, listOf("previous"), active))
    }

    @Test fun reselectAndAlreadyClearQuoteWhileOldAcceptanceWaitsCannotCreateAnotherGeneration() = runBlocking {
        val initial = DraftData("old")
        val f = Fixture(initial)
        val x = f.holder(); x.loadMembers()
        val permit = CompletableDeferred<Unit>()
        f.onEnqueue = { permit.await() }
        val first = launch(start = CoroutineStart.UNDISPATCHED) { x.send() }
        assertEquals(listOf(Triple("old", listOf("B"), null)), f.enqueues)
        val y = f.holder(); y.loadMembers()
        val v = f.cell.current
        assertTrue(y.state.value.recipientIds.isEmpty())
        y.selectAllRecipients()
        y.clearQuote() // already null
        assertEquals(v.id, f.cell.current.id)
        assertEquals(initial, f.disk)
        y.send()
        assertEquals(1, f.enqueues.size)
        permit.complete(Unit)
        first.join()
        y.send() // direct accepted successor has cleared the old text
        assertEquals("", y.state.value.text)
        assertNull(y.state.value.quote)
        assertEquals(1, f.enqueues.size)
        assertEquals(DraftData(), f.disk)
        y.toggleRecipient("B") // real persistence of a recipient on the new empty generation
        assertEquals(DraftData(recipients = listOf("B")), f.disk)
        y.edit("new")
        y.send()
        assertEquals(listOf(Triple("old", listOf("B"), null), Triple("new", listOf("B"), null)), f.enqueues)
    }

    @Test fun equalLoadedQuoteAndRecipientReselectionWhileOldAcceptanceWaitsCannotRequeue() = runBlocking {
        val source = Message("q", "conversation", null, 1L, 1L, "ai_member", "B", "source",
            "completed", null, created_at = "", updated_at = "", quote_message_id = null)
        val initial = DraftData("reply", quote = source)
        val f = Fixture(initial)
        f.rows = listOf(source.copy())
        val old = f.holder(); old.loadMembers(); old.refresh()
        val permit = CompletableDeferred<Unit>()
        f.onEnqueue = { permit.await() }
        val first = launch(start = CoroutineStart.UNDISPATCHED) { old.send() }
        assertEquals(listOf(Triple("reply", listOf("B"), "q")), f.enqueues)
        val y = f.holder(); y.loadMembers(); y.refresh()
        val v = f.cell.current
        y.selectQuote("q") // same complete Message value, a separately loaded instance
        y.selectAllRecipients()
        assertEquals(v.id, f.cell.current.id)
        assertEquals(initial, f.disk)
        y.send()
        assertEquals(1, f.enqueues.size)
        permit.complete(Unit)
        first.join()
        y.send()
        assertEquals("", y.state.value.text)
        assertNull(y.state.value.quote)
        assertEquals(DraftData(), f.disk)
        assertEquals(1, f.enqueues.size)
    }

    @Test fun actualDifferentQuoteAndClearAdvanceOnlyFromImmediatePredecessor() = runBlocking {
        val a = Message("a", "conversation", null, 1L, 1L, "ai_member", "B", "source a",
            "completed", null, created_at = "", updated_at = "", quote_message_id = null)
        val b = a.copy(id = "b", server_seq = 2L, turn_seq = 2L, content_md = "source b")
        val f = Fixture(DraftData("reply", listOf("B"), a))
        f.rows = listOf(a, b)
        val h = f.holder(); h.loadMembers(); h.refresh()
        val a1 = f.cell.current.id
        h.selectQuote("a")
        assertEquals(a1, f.cell.current.id)
        h.selectQuote("b")
        val b1 = f.cell.current.id
        assertNotEquals(a1, b1)
        h.selectQuote("a")
        val a2 = f.cell.current.id
        assertNotEquals(a1, a2)
        assertNotEquals(b1, a2)
        assertEquals(a, f.disk.quote)
        h.clearQuote()
        val blank = f.cell.current.id
        assertNotEquals(a2, blank)
        h.clearQuote()
        assertEquals(blank, f.cell.current.id)
        assertNull(f.disk.quote)
    }

    @Test fun oldAcceptanceThenNewHolderSendMustNotQueueTheSameReselectedBodyAgain() = runBlocking {
        val f = Fixture(DraftData("old"))
        val x = f.holder(); x.loadMembers()
        val permit = CompletableDeferred<Unit>()
        f.onEnqueue = { permit.await() }
        val first = launch(start = CoroutineStart.UNDISPATCHED) { x.send() }
        val y = f.holder(); y.loadMembers()
        y.selectAllRecipients()
        // Let the first acceptance finish before trying the second send. Do not
        // stop early merely on a UUID difference: directly fix the duplicate.
        permit.complete(Unit)
        first.join()
        y.send()
        assertEquals(listOf(Triple("old", listOf("B"), null)), f.enqueues)
        assertEquals("", y.state.value.text)
        assertEquals(DraftData(), f.disk)
    }
}
