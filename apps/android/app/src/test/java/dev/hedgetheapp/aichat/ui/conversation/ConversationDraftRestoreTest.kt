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
        val enqueues = mutableListOf<Triple<String, String, String?>>()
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
                override suspend fun enqueue(text: String, id: String) = enqueue(text, id, null)
                override suspend fun enqueue(text: String, id: String, quoteMessageId: String?) {
                    enqueues += Triple(text, id, quoteMessageId)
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

    @Test fun actualHolderNeverSilentlyRedirectsInvalidSavedRecipientAndAllowsExplicitB() = runBlocking {
        val f = Fixture(DraftData("pending", "A"))
        val h = f.holder(freshDisk = true)
        assertEquals("pending", h.state.value.text)
        h.loadMembers()
        assertEquals(listOf("B"), h.state.value.recipients.map { it.id })
        assertNull(h.state.value.recipientId)
        h.send()
        assertTrue(f.enqueues.isEmpty())
        assertEquals(DraftData("pending", "A"), f.disk)
        h.select("B")
        h.send()
        assertEquals(listOf(Triple("pending", "B", null)), f.enqueues)
        assertEquals(DraftData(), f.disk)
    }

    @Test fun restoredQuoteMustBeLoadedFromSameConversationThenOriginalIdIsSentOnce() = runBlocking {
        val source = Message("quoted", "conversation", null, 1L, 1L, "ai_member", "B",
            "source", "completed", null, created_at = "", updated_at = "", quote_message_id = null)
        val f = Fixture(DraftData("reply", "B", source))
        val h = f.holder()
        h.loadMembers()
        assertEquals("B", h.state.value.recipientId)
        assertEquals("quoted", h.state.value.quote?.id)
        assertTrue(h.state.value.timeline.messages.isEmpty())
        h.send()
        assertTrue(f.enqueues.isEmpty())
        assertEquals("quoted", f.disk.quote?.id)
        f.rows = listOf(source)
        h.refresh()
        assertEquals(listOf("quoted"), h.state.value.timeline.messages.map { it.id })
        h.send()
        assertEquals(listOf(Triple("reply", "B", "quoted")), f.enqueues)
        assertEquals(DraftData(), f.disk)
        assertNull(h.state.value.quote)
    }

    @Test fun actualHolderOldAcceptedBeforeFirstNewEditDoesNotLoseNewDraftOrDuplicateOldOne() = runBlocking {
        val f = Fixture(DraftData("old", "B"))
        val old = f.holder()
        old.loadMembers()
        val permit = CompletableDeferred<Unit>()
        f.onEnqueue = { permit.await() }
        val first = launch(start = CoroutineStart.UNDISPATCHED) { old.send() }
        assertEquals(listOf(Triple("old", "B", null)), f.enqueues)
        val waiting = f.holder()
        waiting.loadMembers()
        assertEquals("old", waiting.state.value.text)
        waiting.send() // same generation in-flight: must not enter enqueue
        assertEquals(1, f.enqueues.size)
        permit.complete(Unit)
        first.join()
        // No watch collector or forced reopening: the first explicit edit must work.
        waiting.edit("new")
        assertEquals(DraftData("new", "B"), f.disk)
        val reopened = f.holder(freshDisk = true)
        reopened.loadMembers()
        assertEquals("new", reopened.state.value.text)
        reopened.send()
        assertEquals(listOf(Triple("old", "B", null), Triple("new", "B", null)), f.enqueues)
        assertEquals(DraftData(), f.disk)
    }

    @Test fun actualHolderRecipientOnlyEditAndSendCannotResurrectAcceptedBodyOrQuote() = runBlocking {
        val source = Message("q", "conversation", null, 1L, 1L, "ai_member", "B", "source",
            "completed", null, created_at = "", updated_at = "", quote_message_id = null)
        val f = Fixture(DraftData("old quote reply", "B", source))
        f.rows = listOf(source)
        val old = f.holder()
        val waiting = f.holder()
        old.loadMembers(); old.refresh()
        waiting.loadMembers()
        old.send()
        assertEquals(listOf(Triple("old quote reply", "B", "q")), f.enqueues)
        waiting.select("B") // a field-only edit must start from the empty accepted successor
        assertEquals("", waiting.state.value.text)
        assertNull(waiting.state.value.quote)
        assertEquals(DraftData(recipient = "B"), f.disk)
        waiting.send()
        assertEquals(1, f.enqueues.size)
        waiting.edit("new body")
        waiting.send()
        assertEquals(listOf(Triple("old quote reply", "B", "q"), Triple("new body", "B", null)), f.enqueues)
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
        val f = Fixture(DraftData("A", "B"))
        val x = f.holder(); x.loadMembers()
        val permit = CompletableDeferred<Unit>()
        f.onEnqueue = { permit.await() }
        val first = launch(start = CoroutineStart.UNDISPATCHED) { x.send() }
        val y = f.holder(); y.loadMembers()
        y.edit("B")
        y.edit("A")
        permit.complete(Unit)
        first.join()
        assertEquals(DraftData("A", "B"), f.disk)
        assertEquals("A", y.state.value.text)
        // Old screen cannot send or overwrite the newer generation.
        x.send()
        assertEquals(1, f.enqueues.size)
        y.send()
        assertEquals(listOf(Triple("A", "B", null), Triple("A", "B", null)), f.enqueues)
        assertEquals(DraftData(), f.disk)
    }

    @Test fun onlyVerifiedEligibleSavedThreadRecipientOverridesDefaultOrigin() {
        val active: (String) -> Boolean = { it == "root-member" || it == "previous" }
        assertEquals("root-member", ThreadRules.draftRecipient("root-member", null, active))
        assertEquals("previous", ThreadRules.draftRecipient("root-member", "previous", active))
        assertNull(ThreadRules.draftRecipient("root-member", "archived", active))
        assertNull(ThreadRules.draftRecipient(null, "previous", active))
    }
}
