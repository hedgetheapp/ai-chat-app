package dev.hedgetheapp.aichat.ui.conversation

import dev.hedgetheapp.aichat.core.model.*
import dev.hedgetheapp.aichat.core.network.*
import kotlinx.coroutines.*
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class ConversationHolderTest {
    private fun message(id: String, seq: Long, text: String = id) =
        Message(id, "c", null, seq, seq, "user", null, text, "accepted", null, created_at = "", updated_at = "")
    private fun sync(seq: Long, vararg rows: Message, more: Boolean = false, reset: Boolean = false) =
        Sync("c", seq + 10, seq, more, reset, rows.toList(), emptyList(), SyncSummary(false, false), emptyList())
    private fun ok(s: Sync): ApiResult<Sync> = ApiResult.Ok(s, 200)

    private class Fake : ConversationPort {
        val reads = mutableListOf<Long>()
        val history = mutableListOf<Long>()
        val queue = ArrayDeque<ApiResult<Sync>>()
        var pageImpl: suspend (Long) -> OlderPage = { error("no page") }
        var recipients: List<Member> = emptyList()
        var changed: (() -> Unit)? = null
        val enqueues = mutableListOf<Pair<String, String>>()
        var failSend = false
        override suspend fun sync(after: Long): ApiResult<Sync> { reads += after; return queue.removeFirst() }
        override suspend fun page(before: Long): ApiResult<OlderPage> {
            history += before; return ApiResult.Ok(pageImpl(before), 200)
        }
        override suspend fun members(): ApiResult<List<Member>> = ApiResult.Ok(recipients, 200)
        override suspend fun enqueue(text: String, id: String) {
            if (failSend) error("store unavailable")
            enqueues += text to id
        }
        override fun listen(changed: () -> Unit): () -> Unit { this.changed = changed; return { this.changed = null } }
    }
    @Test fun syncPagesAdvanceByAppliedNotBoundaryAndNewestWins() = runBlocking {
        val p = Fake()
        p.queue.add(ok(sync(3, message("y", 3), message("x", 2, "old"), more = true)))
        p.queue.add(ok(sync(6, message("x", 6, "edited"), message("z", 4))))
        val h = ConversationHolder("c", p) {}
        h.refresh()
        val t = h.state.value.timeline
        assertEquals(listOf(0L, 3L), p.reads)
        assertEquals(listOf("y", "z", "x"), t.messages.map { it.id })
        assertEquals("edited", t.messages.last().content_md)
        assertEquals(6L, t.applied); assertEquals(16L, t.boundary)
    }
    @Test fun resetDropsEverythingEvenIfRefetchFailsAndRetryIsZero() = runBlocking {
        val p = Fake()
        p.queue.add(ok(sync(7, message("old", 7))))
        p.queue.add(ok(sync(0, message("bogus", 5), reset = true)))
        p.queue.add(ApiResult.Err(HttpKind.SERVER_ERROR, 503, null))
        p.queue.add(ok(sync(9, message("new", 9))))
        val h = ConversationHolder("c", p) {}
        h.refresh(); h.refresh()
        assertEquals(Timeline(), h.state.value.timeline)
        assertTrue(Operation.SYNC in h.state.value.failures)
        h.retry(Operation.SYNC)
        assertEquals(listOf(0L, 7L, 0L, 0L), p.reads)
        assertEquals(listOf("new"), h.state.value.timeline.messages.map { it.id })
    }
    @Test fun coalescesConcurrentHistoryAndStopsAtHasMoreFalse() = runBlocking {
        val p = Fake()
        p.queue.add(ok(sync(5, message("middle", 5, "live"))))
        val h = ConversationHolder("c", p) {}; h.refresh()
        val entered = CompletableDeferred<Unit>(); val release = CompletableDeferred<Unit>()
        p.pageImpl = { before -> if (before == 5L) {
            entered.complete(Unit); release.await()
            OlderPage("c", listOf(message("middle", 5, "stale"), message("older", 3)), true)
        } else OlderPage("c", listOf(message("first", 1)), false) }
        val first = launch { h.older() }
        entered.await(); h.older(); release.complete(Unit); first.join()
        h.older(); h.older()
        assertEquals(listOf(5L, 3L), p.history)
        assertEquals(listOf("first", "older", "live"), h.state.value.timeline.messages.map { it.content_md })
        assertFalse(h.state.value.timeline.canLoadOlder)
        assertEquals(5L, h.state.value.timeline.applied)
    }
    @Test fun syncSuccessCallbackFiresOnlyAfterAFullySuccessfulSync() = runBlocking {
        // Mandatory 4 (conversation route): the approval-recovery callback
        // must not fire on a failed sync, and must fire — with that sync's
        // job snapshot — when a retry succeeds.
        val job = JobSnapshot(job_id = "job1", message_id = "m1", turn_seq = 1,
            status = "waiting_approval", cancel_requested = false,
            baton_source_type = "member", baton_source_member_id = null,
            baton_source_job_id = null, result_message_id = null,
            error_code = null, error_message = null, started_at = null,
            ended_at = null, updated_at = "t")
        val withJob = Sync("c", 20, 5, false, false, listOf(message("x", 5)),
            listOf(job), SyncSummary(false, false), emptyList())
        val p = Fake()
        p.queue.add(ApiResult.Err(HttpKind.SERVER_ERROR, 503, null))
        p.queue.add(ok(withJob))
        val calls = mutableListOf<List<String>>()
        val h = ConversationHolder("c", p, onSyncSuccess = { jobs ->
            calls += jobs.map { it.job_id }
        }) {}
        h.refresh() // fails: no recovery firing
        assertTrue(calls.isEmpty())
        assertTrue(Operation.SYNC in h.state.value.failures)
        h.retry(Operation.SYNC) // the retry the user taps after reconnecting
        assertEquals(listOf(listOf("job1")), calls)
    }
    @Test fun syncAccumulatesJobSnapshotsAcrossPagesForRecovery() = runBlocking {
        // Mandatory 4-2 regression: job_snapshot is per sync PAGE. A
        // completed target job that appears only on an early page must
        // still be in the accumulated set handed to approval recovery when
        // the final page's snapshot no longer contains it.
        fun job(id: String, status: String) = JobSnapshot(job_id = id, message_id = "m-$id",
            turn_seq = 1, status = status, cancel_requested = false,
            baton_source_type = "member", baton_source_member_id = null,
            baton_source_job_id = null, result_message_id = null,
            error_code = null, error_message = null, started_at = null,
            ended_at = null, updated_at = "t")
        val page1 = Sync("c", 20, 3, true, false, listOf(message("x", 3)),
            listOf(job("target", "completed")), SyncSummary(false, false), emptyList())
        val page2 = Sync("c", 20, 6, false, false, listOf(message("y", 6)),
            listOf(job("later", "running")), SyncSummary(false, false), emptyList())
        val p = Fake()
        p.queue.add(ok(page1)); p.queue.add(ok(page2))
        val calls = mutableListOf<List<String>>()
        val h = ConversationHolder("c", p, onSyncSuccess = { jobs ->
            calls += jobs.map { it.job_id }
        }) {}
        h.refresh()
        assertEquals(listOf(listOf("target", "later")), calls)
        assertEquals(listOf("target", "later"), h.state.value.timeline.jobs.map { it.job_id })
    }
    @Test fun threadEntryForMissingZeroAndExistingCountHandsOffOnlyTheTouchedRoot() {
        val counts = mapOf("zero" to 0L, "existing" to 4L)
        for ((root, label) in listOf("missing" to "返信する", "zero" to "返信する", "existing" to "返信 4件")) {
            val opened = mutableListOf<String>()
            val entry = ThreadEntry(root, counts[root])
            assertEquals(label, entry.label)
            entry.open { opened += it }
            assertEquals(listOf(root), opened)
        }
    }

    // Literal JSON rows, not Message serialization: missing or renamed wire keys must be visible here.
    private val olderRow = """{"id":"old","conversation_id":"c","project_id":null,"server_seq":2,
        "turn_seq":2,"sender_type":"user","sender_member_id":null,"content_md":"older",
        "delivery_status":"accepted","job_id":null,"created_at":"","updated_at":""}"""
    private val staleRow = """{"id":"current","conversation_id":"c","project_id":null,"server_seq":5,
        "turn_seq":5,"sender_type":"user","sender_member_id":null,"content_md":"stale",
        "delivery_status":"accepted","job_id":null,"created_at":"","updated_at":""}"""

    @Test fun rawPagePreservesLiveOverlapThenEmptyPageEndsHistory() = runBlocking {
        val p = Fake()
        val live = message("current", 5, "live")
        p.queue.add(ok(sync(5, live)))
        val pages = ArrayDeque(listOf(
            """{"conversation_id":"c","messages":[$olderRow,$staleRow],"has_more":true}""",
            """{"conversation_id":"c","messages":[],"has_more":false}"""
        ))
        p.pageImpl = { decodeOlderPage(Json.parseToJsonElement(pages.removeFirst())) }
        val h = ConversationHolder("c", p) {}; h.refresh(); h.older()
        val first = h.state.value.timeline
        assertFalse(Operation.PAGE in h.state.value.failures)
        assertEquals(listOf("old", "current"), first.messages.map { it.id })
        assertEquals("older", first.messages.first().content_md)
        assertEquals(live, first.messages.last())
        assertTrue(first.canLoadOlder)
        h.older(); h.older()
        assertFalse(Operation.PAGE in h.state.value.failures)
        assertEquals(first.copy(canLoadOlder = false), h.state.value.timeline)
        assertEquals(listOf(5L, 2L), p.history)
    }

    @Test fun rawPageRejectsForeignEnvelopeOrRowAtomically() = runBlocking {
        val foreign = olderRow.replace("\"conversation_id\":\"c\"", "\"conversation_id\":\"other\"")
        for (invalid in listOf(
            """{"conversation_id":"other","messages":[$olderRow],"has_more":false}""",
            """{"conversation_id":"c","messages":[$staleRow,$foreign],"has_more":false}"""
        )) {
            val p = Fake()
            p.queue.add(ok(sync(5, message("current", 5, "live"))))
            p.pageImpl = { decodeOlderPage(Json.parseToJsonElement(invalid)) }
            val h = ConversationHolder("c", p) {}; h.refresh()
            val original = h.state.value.timeline
            h.older()
            assertEquals(listOf(5L), p.history)
            assertTrue(Operation.PAGE in h.state.value.failures)
            assertEquals(original, h.state.value.timeline)
            assertFalse(h.state.value.paging)
        }
    }

    @Test fun repeatedResetStopsAndUnauthorizedRequiresAuthentication() = runBlocking {
        val p = Fake(); val h = ConversationHolder("c", p) { p.failSend = true }
        repeat(2) { p.queue.add(ok(sync(0, reset = true))) }
        h.refresh(); assertTrue(Operation.SYNC in h.state.value.failures)
        p.queue.add(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null))
        h.refresh(); assertTrue(p.failSend)
        h.refresh(); assertEquals(listOf(0L, 0L, 0L), p.reads)
    }
    @Test fun visibleCollectorSyncsCurrentCursorAndDetaches() = runBlocking {
        val p = Fake(); val h = ConversationHolder("c", p) {}
        p.queue.add(ok(sync(4))); p.queue.add(ok(sync(8)))
        val active = launch(start = CoroutineStart.UNDISPATCHED) { h.watch() }
        assertEquals(listOf(0L), p.reads)
        p.changed!!.invoke(); yield()
        assertEquals(listOf(0L, 4L), p.reads)
        active.cancelAndJoin(); assertNull(p.changed)
    }
    @Test fun membersFilterDefaultSwitchAndEnqueuePreservesTextOnFailure() = runBlocking {
        fun member(raw: String) = parseMember(Json.parseToJsonElement(raw))
        val p = Fake(); val h = ConversationHolder("c", p) {}
        assertNull(member("""{"id":"bad","is_archived":false}"""))
        assertNull(member("""{"id":"bad","name":1,"is_archived":true}"""))
        assertNull(member("""{"id":"bad","name":"p","is_archived":"0"}"""))
        p.recipients = listOfNotNull(member("""{"id":"old","name":"旧","is_archived":true}"""),
            member("""{"id":"a","name":"A","is_archived":0}"""),
            member("""{"id":"b","name":"B","is_archived":false,"role_title":2}"""))
        h.loadMembers(); assertEquals(listOf("a", "b"), h.state.value.recipients.map { it.id })
        assertEquals("a", h.state.value.recipientId)
        h.select("old"); assertEquals("a", h.state.value.recipientId)
        h.select("b"); h.edit("hello"); p.failSend = true; h.send()
        assertEquals("hello", h.state.value.text); assertTrue(Operation.SEND in h.state.value.failures)
        p.failSend = false; h.retry(Operation.SEND)
        assertEquals(listOf("hello" to "b"), p.enqueues); assertEquals("", h.state.value.text)
    }
    @Test fun splitsClosedFencesOnlyAndPreservesUnclosedAndInline() {
        assertEquals(listOf(BodyBlock("before\r\n", false), BodyBlock("val x = 1", true), BodyBlock("after", false)),
            splitBody("before\r\n```kt\r\nval x = 1\r\n```\r\nafter"))
        for (text in listOf("inline `x`", "```kotlin\nunclosed", ""))
            assertEquals(listOf(BodyBlock(text, false)), splitBody(text))
        assertEquals(listOf(BodyBlock("", true)), splitBody("```\n```"))
    }
}
