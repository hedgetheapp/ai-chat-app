package dev.hedgetheapp.aichat.ui.conversation

import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.model.Sync
import dev.hedgetheapp.aichat.core.model.SyncSummary
import dev.hedgetheapp.aichat.core.network.ApiResult
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class ConversationQuoteTest {
    private fun row(id: String, seq: Long, conversation: String = "c", sender: String = "ai_member",
        member: String? = "m", body: String = "先頭\n続き", quote: String? = null) =
        Message(id, conversation, null, seq, seq, sender, member, body, "completed", null,
            created_at = "", updated_at = "", quote_message_id = quote)
    private val origin = row("origin", 1L)
    private val mine = row("mine", 2L, sender = "user", member = null, body = "自分の発言")

    private class Fake(private val conversation: String, private val rows: List<Message>) : ConversationPort {
        var fail = false
        var entered: CompletableDeferred<Unit>? = null
        var release: CompletableDeferred<Unit>? = null
        val enqueues = mutableListOf<Triple<String, List<String>, String?>>()
        override suspend fun sync(after: Long): ApiResult<Sync> = ApiResult.Ok(
            Sync(conversation, 2L, 2L, false, false, rows, emptyList(), SyncSummary(false, false), emptyList()), 200)
        override suspend fun page(before: Long): ApiResult<OlderPage> = error("no history read")
        var rosterGate: CompletableDeferred<Unit>? = null
        var rosterIds = listOf("m")
        override suspend fun members(): ApiResult<List<Member>> {
            rosterGate?.await()
            return ApiResult.Ok(rosterIds.map { id -> requireNotNull(parseMember(
                Json.parseToJsonElement("""{"id":"$id","name":"$id","is_archived":0}"""))) }, 200)
        }
        override suspend fun enqueue(text: String, recipientIds: List<String>) = enqueue(text, recipientIds, null)
        override suspend fun enqueue(text: String, recipientIds: List<String>, quoteMessageId: String?) {
            entered?.complete(Unit)
            release?.await()
            if (fail) error("store unavailable")
            enqueues += Triple(text, recipientIds, quoteMessageId)
        }
        override fun listen(changed: () -> Unit): () -> Unit = {}
    }

    @Test fun selectExactLoadedMessageRetainOnFailureAndClearOnlyOnDurableEnqueue() = runBlocking {
        val fake = Fake("c", listOf(origin, mine))
        val holder = ConversationHolder("c", fake) {}
        holder.refresh(); holder.loadMembers()
        holder.selectQuote("not-loaded")
        assertNull(holder.state.value.quote)
        holder.selectQuote("origin")
        assertEquals(origin, holder.state.value.quote)
        holder.selectQuote("mine")
        assertEquals(mine, holder.state.value.quote)
        holder.selectQuote("origin")
        holder.edit("返信"); fake.fail = true; holder.send()
        assertEquals(origin, holder.state.value.quote)
        assertEquals("返信", holder.state.value.text)
        assertTrue(Operation.SEND in holder.state.value.failures)
        assertTrue(fake.enqueues.isEmpty())
        fake.fail = false; holder.retry(Operation.SEND)
        assertEquals(listOf(Triple("返信", listOf("m"), "origin")), fake.enqueues)
        assertNull(holder.state.value.quote)
        assertEquals("", holder.state.value.text)
        holder.selectQuote("mine"); holder.clearQuote(); holder.edit("通常"); holder.send()
        assertEquals(Triple("通常", listOf("m"), null), fake.enqueues.last())
        holder.selectQuote("origin")
        val other = ConversationHolder("other", Fake("other", listOf(row("other-id", 1, "other")))) {}
        assertNull(other.state.value.quote)
        other.refresh(); other.selectQuote("origin")
        assertNull(other.state.value.quote)
        assertEquals(origin, holder.state.value.quote)
    }

    @Test fun selectionAndClearCannotChangePendingEnqueue() = runBlocking {
        val fake = Fake("c", listOf(origin, mine))
        fake.entered = CompletableDeferred()
        fake.release = CompletableDeferred()
        val holder = ConversationHolder("c", fake) {}
        holder.refresh(); holder.loadMembers()
        holder.selectQuote("origin"); holder.edit("本文")
        val send = launch { holder.send() }
        withTimeout(5_000L) { fake.entered!!.await() }
        assertTrue(holder.state.value.sending)
        holder.selectQuote("mine"); holder.clearQuote()
        assertEquals(origin, holder.state.value.quote)
        assertTrue(fake.enqueues.isEmpty())
        fake.release!!.complete(Unit); send.join()
        assertEquals(listOf(Triple("本文", listOf("m"), "origin")), fake.enqueues)
        assertNull(holder.state.value.quote)
    }

    @Test fun exactIdAndConversationProjectionAndReverseLayoutJump() {
        val foreign = row("origin", 3, "other")
        val rows = listOf(foreign, mine, origin)
        assertEquals(origin, loadedQuoteSource(rows, "c", "origin"))
        assertNull(loadedQuoteSource(rows, "other", "mine"))
        assertNull(loadedQuoteSource(rows, "c", ""))
        assertNull(loadedQuoteSource(rows, "c", "not-loaded"))
        val projection = quotePresentation("origin", origin, mapOf("m" to "花子"))
        assertEquals(QuotePresentation("origin", "花子", "先頭 続き", "m", true), projection)
        assertEquals("自分", quotePresentation("mine", mine, emptyMap()).speaker)
        assertEquals("話者不明", quotePresentation("origin", origin, emptyMap()).speaker)
        assertFalse(quotePresentation("missing", null, emptyMap()).loaded)
        assertFalse(quotePresentation("origin", mine, emptyMap()).loaded)
        // Reverse-layout index 0 is the auxiliary agent tail; exact ID lookup adds one.
        assertEquals(2, quoteJumpIndex(listOf(mine, origin), "c", "origin"))
        assertNull(quoteJumpIndex(listOf(mine, origin), "c", "missing"))
        assertNull(quoteJumpIndex(listOf(foreign), "c", "origin"))
    }

    @Test fun historyBeforeRosterEnqueuesOnlyQuotedAiAndNeverTheOtherActiveAi() = runBlocking {
        val fake = Fake("c", listOf(origin)).apply {
            rosterIds = listOf("m", "other"); rosterGate = CompletableDeferred()
        }
        val holder = ConversationHolder("c", fake) {}
        val load = launch { holder.loadMembers() }
        holder.refresh(); holder.selectQuote("origin"); holder.edit("返信")
        holder.send()
        assertTrue(fake.enqueues.isEmpty())
        fake.rosterGate!!.complete(Unit); load.join()
        holder.send()
        assertEquals(listOf(Triple("返信", listOf("m"), "origin")), fake.enqueues)
    }

    @Test fun currentSelectionAndQuoteWinOverAnOutstandingRosterRead() = runBlocking {
        val fake = Fake("c", listOf(origin, mine)).apply { rosterIds = listOf("m", "other") }
        val holder = ConversationHolder("c", fake) {}
        holder.refresh(); holder.loadMembers()
        fake.rosterGate = CompletableDeferred()
        val reload = launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) { holder.loadMembers() }
        holder.selectQuote("origin")
        holder.selectAllRecipients() // deliberate manual override of the pending directed reply
        holder.selectQuote("mine"); holder.edit("変更後")
        fake.rosterGate!!.complete(Unit); reload.join(); holder.send()
        assertEquals(listOf(Triple("変更後", listOf("m", "other"), "mine")), fake.enqueues)
    }

    @Test fun unknownQuotedAiDoesNotSilentlyExpandToAllAfterLoad() = runBlocking {
        val fake = Fake("c", listOf(origin)).apply { rosterIds = listOf("other") }
        val holder = ConversationHolder("c", fake) {}
        holder.refresh(); holder.selectQuote("origin"); holder.edit("確認"); holder.loadMembers()
        assertTrue(holder.state.value.recipientsInvalid)
        holder.send(); assertTrue(fake.enqueues.isEmpty())
        holder.toggleRecipient("other"); holder.send()
        assertEquals(listOf(Triple("確認", listOf("other"), "origin")), fake.enqueues)
    }

    @Test fun quoteAutoRecipientsOnlyFromAll() {
        // U-25②/U-34必須2: "all" is the empty selection; quoting an AI member
        // narrows it to that member. Explicit selections and non-member or
        // user-authored sources leave the selection untouched.
        assertEquals(listOf("m"), quoteAutoRecipients(emptyList(), origin, listOf("m", "x")))
        assertEquals(listOf("x"), quoteAutoRecipients(listOf("x"), origin, listOf("m", "x")))
        assertEquals(emptyList<String>(), quoteAutoRecipients(emptyList(), mine, listOf("m", "x")))
        assertEquals(emptyList<String>(), quoteAutoRecipients(emptyList(), origin, listOf("x")))
    }

    @Test fun olderPageDecodesQuoteMissingNullPresentAndStillIgnoresUnknownKeys() {
        val raw = """{"id":"r","conversation_id":"c","project_id":null,"server_seq":1,
            "turn_seq":1,"sender_type":"user","sender_member_id":null,"content_md":"本文",
            "delivery_status":"completed","job_id":null,"created_at":"","updated_at":"","unknown_x":1"""
        for ((suffix, expected) in listOf("}" to null, ",\"quote_message_id\":null}" to null,
            ",\"quote_message_id\":\"source-a\"}" to "source-a")) {
            val page = decodeOlderPage(Json.parseToJsonElement("""{"conversation_id":"c","has_more":false,"messages":[${raw + suffix}]}"""))
            assertEquals(expected, page.messages.single().quote_message_id)
        }
    }
}
