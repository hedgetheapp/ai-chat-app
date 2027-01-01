package dev.hedgetheapp.aichat.ui.conversation

import dev.hedgetheapp.aichat.core.model.*
import dev.hedgetheapp.aichat.core.network.*
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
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
        var display: List<Member> = emptyList()
        // 呼び出し回数つきで差し替えられる宛先取得 (再取得の競合テスト用)
        var rosterCalls = 0
        var rosterImpl: (suspend (Int) -> ApiResult<List<Member>>)? = null
        override suspend fun recipientRoster(): ApiResult<List<Member>> {
            val impl = rosterImpl ?: return ApiResult.Ok(recipients, 200)
            return impl(++rosterCalls)
        }
        // replay=1: 収集側 (watch 内の rosterWatch) の購読開始と tryEmit の競合で
        // 通知を取りこぼさないためのテスト側の固定 (実画面ではホルダーが編成画面より先に購読済み)
        val rosterFlow = MutableSharedFlow<Unit>(replay = 1, extraBufferCapacity = 8)
        override val rosterChanges: Flow<Unit> get() = rosterFlow
        var changed: (() -> Unit)? = null
        val enqueues = mutableListOf<Pair<String, List<String>>>()
        var failSend = false
        override suspend fun sync(after: Long): ApiResult<Sync> { reads += after; return queue.removeFirst() }
        override suspend fun displayMembers(): ApiResult<List<Member>> = ApiResult.Ok(display, 200)
        var completeImpl: (suspend () -> ApiResult<List<Member>>)? = null
        override suspend fun completeMembers(): ApiResult<List<Member>> =
            completeImpl?.invoke() ?: ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        override suspend fun page(before: Long): ApiResult<OlderPage> {
            history += before; return ApiResult.Ok(pageImpl(before), 200)
        }
        override suspend fun members(): ApiResult<List<Member>> = ApiResult.Ok(recipients, 200)
        override suspend fun enqueue(text: String, recipientIds: List<String>) {
            if (failSend) error("store unavailable")
            enqueues += text to recipientIds
        }
        override fun listen(changed: () -> Unit): () -> Unit { this.changed = changed; return { this.changed = null } }
    }
    private fun testMember(id: String, archived: Boolean = false): Member = requireNotNull(parseMember(
        Json.parseToJsonElement("""{"id":"$id","name":"$id","is_archived":$archived}""")))

    @Test fun sendEnqueuesOnlyTheTwoSelectedRecipients() = runBlocking {
        val p = Fake()
        p.recipients = listOf(testMember("a"), testMember("b"), testMember("c"))
        val h = ConversationHolder("c", p) {}
        h.loadMembers()
        h.toggleRecipient("b")
        h.toggleRecipient("a")
        h.toggleRecipient("c")
        h.toggleRecipient("a")
        assertEquals(listOf("b", "c"), h.state.value.recipientIds)
        h.edit("two")
        h.send()
        assertEquals(listOf("two" to listOf("b", "c")), p.enqueues)
    }

    @Test fun emptySelectionEnqueuesAllEligibleRecipientsOnce() = runBlocking {
        val p = Fake()
        p.recipients = listOf(testMember("a"), testMember("old", archived = true), testMember("b"), testMember("a"))
        val h = ConversationHolder("c", p) {}
        h.loadMembers()
        assertTrue(h.state.value.recipientIds.isEmpty())
        h.edit("all")
        h.send()
        assertEquals(listOf("all" to listOf("a", "b")), p.enqueues)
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
        assertTrue(h.state.value.recipientIds.isEmpty())
        h.toggleRecipient("old"); assertTrue(h.state.value.recipientIds.isEmpty())
        h.toggleRecipient("b"); h.edit("hello"); p.failSend = true; h.send()
        assertEquals("hello", h.state.value.text); assertTrue(Operation.SEND in h.state.value.failures)
        p.failSend = false; h.retry(Operation.SEND)
        assertEquals(listOf("hello" to listOf("b")), p.enqueues); assertEquals("", h.state.value.text)
    }
    // U-23 R2 (必須3): 編成変更の確定通知で、維持されているホルダーの宛先一覧が取り直される
    @Test fun rosterChangeSignalReloadsRecipientsWhileHolderStaysAlive() = runBlocking {
        val p = Fake()
        p.recipients = listOf(testMember("a"), testMember("b"), testMember("c"))
        p.queue.add(ok(sync(1)))
        val h = ConversationHolder("c", p) {}
        val watching = launch(start = CoroutineStart.UNDISPATCHED) { h.watch() }
        h.loadMembers()
        assertEquals(listOf("a", "b", "c"), h.state.value.recipients.map { it.id })
        // C の配属が解除された後のサーバ状態。ホルダーは作り直されない。
        p.recipients = listOf(testMember("a"), testMember("b"))
        assertTrue(p.rosterFlow.tryEmit(Unit))
        var reloaded = false
        repeat(100) {
            if (h.state.value.recipients.map { it.id } == listOf("a", "b")) { reloaded = true; return@repeat }
            delay(10)
        }
        assertTrue("roster change signal must reload recipients", reloaded)
        // 全員送信は新しい宛先だけに展開される（C を含む投稿は作られない）
        h.edit("all after change")
        h.send()
        assertEquals(listOf("all after change" to listOf("a", "b")), p.enqueues)
        watching.cancelAndJoin()
    }

    // U-23 R3 (必須3): 編成変更後の再取得が終わるまで・失敗した間は、旧一覧では送信できない。
    // 再取得成功後に初めて、新しい一覧で送信が再開する。
    @Test fun sendStaysBlockedWhileRosterReloadsAndAfterReloadFailure() = runBlocking {
        val p = Fake()
        p.recipients = listOf(testMember("a"), testMember("b"), testMember("c"))
        val h = ConversationHolder("c", p) {}
        h.loadMembers()
        assertTrue(h.state.value.recipientsReady)
        h.edit("reload gate")
        // 再取得が通信中の間は送信できない
        val gate = CompletableDeferred<Unit>()
        p.rosterImpl = { gate.await(); ApiResult.Err(HttpKind.SERVER_ERROR, 503, null) }
        val reloading = launch { h.loadMembers() }
        yield()
        assertFalse(h.state.value.recipientsReady)
        h.send()
        assertTrue(p.enqueues.isEmpty())
        // 再取得が失敗しても旧一覧 (c を含む) では送信できない
        gate.complete(Unit)
        reloading.join()
        assertFalse(h.state.value.recipientsReady)
        h.send()
        assertTrue(p.enqueues.isEmpty())
        // 再取得が成功して初めて、新しい一覧 (c なし) で送信できる
        p.rosterImpl = null
        p.recipients = listOf(testMember("a"), testMember("b"))
        h.loadMembers()
        assertTrue(h.state.value.recipientsReady)
        h.send()
        assertEquals(listOf("reload gate" to listOf("a", "b")), p.enqueues)
    }

    // U-23 R3 (必須3): 取得中に届いた再取得要求は取りこぼさず、進行中の取得の
    // 結果 (変更前の古い一覧) で確定せず、もう一度取得して最新化する。
    @Test fun rosterReloadRequestedDuringInFlightLoadIsNotDropped() = runBlocking {
        val p = Fake()
        val firstGate = CompletableDeferred<Unit>()
        p.rosterImpl = { call ->
            if (call == 1) {
                firstGate.await()
                ApiResult.Ok(listOf(testMember("a"), testMember("b"), testMember("c")), 200)
            } else {
                ApiResult.Ok(listOf(testMember("a"), testMember("b")), 200)
            }
        }
        val h = ConversationHolder("c", p) {}
        val loading = launch { h.loadMembers() }
        yield()
        // 取得中に編成変更の再取得要求が来る (tryLock 失敗で従来は失われていた)
        h.loadMembers()
        firstGate.complete(Unit)
        loading.join()
        assertEquals(2, p.rosterCalls)
        assertEquals(listOf("a", "b"), h.state.value.recipients.map { it.id })
        assertTrue(h.state.value.recipientsReady)
        h.edit("after in-flight change")
        h.send()
        assertEquals(listOf("after in-flight change" to listOf("a", "b")), p.enqueues)
    }

    // U-23 R2 (必須14): 送信候補は有効な配属だけだが、履歴表示用メンバーは分離して残る
    @Test fun displayMembersKeepRemovedMemberForHistoryWhileRecipientsShrink() = runBlocking {
        val p = Fake()
        p.recipients = listOf(testMember("a"), testMember("b"))
        // 名鑑には残っている（配属だけ解除された）メンバー c も表示用には含まれる
        p.display = listOf(testMember("a"), testMember("b"), testMember("c"))
        val h = ConversationHolder("c", p) {}
        h.loadMembers()
        assertEquals(listOf("a", "b"), h.state.value.recipients.map { it.id })
        assertEquals(setOf("a", "b", "c"), h.state.value.displayMembers.keys)
        // 過去の発言者名・引用元の名前解決は表示用マップで c を引ける
        val names = h.state.value.displayMembers.mapValues { it.value.name }
        val past = Message("past", "c", null, 1, 1, "ai_member", "c", "過去の回答", "completed", null,
            created_at = "", updated_at = "")
        val quote = quotePresentation("past", past, names)
        assertEquals("c", quote.speaker)
        // 表示用メンバーは送信候補にはならない
        h.edit("宛先確認")
        h.send()
        assertEquals(listOf("宛先確認" to listOf("a", "b")), p.enqueues)
    }

    // Required 14 (round 6): an INCOMPLETE directory must not be
    // treated as the verified list of existing members. The recipient
    // roster succeeds with A only while the complete directory fetch
    // fails: display names may still resolve, but completeness is false,
    // so the proposal card must keep knownMemberIds = null (B, who
    // really exists, must not be judged nonexistent).
    @Test fun failedCompleteDirectoryIsNotMarkedComplete() = runBlocking {
        val p = Fake()
        p.recipients = listOf(testMember("a"))
        p.display = listOf(testMember("a"))
        p.completeImpl = { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
        val h = ConversationHolder("c", p) {}
        h.loadMembers()
        assertEquals(listOf("a"), h.state.value.recipients.map { it.id })
        assertFalse(h.state.value.displayMembersComplete)
    }

    @Test fun successfulCompleteDirectoryIsMarkedComplete() = runBlocking {
        val p = Fake()
        p.recipients = listOf(testMember("a"))
        p.completeImpl = { ApiResult.Ok(listOf(testMember("a"), testMember("b")), 200) }
        val h = ConversationHolder("c", p) {}
        h.loadMembers()
        assertTrue(h.state.value.displayMembersComplete)
        assertEquals(setOf("a", "b"), h.state.value.displayMembers.keys)
    }

    // Required 14 (round 7): a RELOAD that fails before the complete
    // directory fetch (here the recipient roster itself fails) must
    // invalidate the previous directory's completeness AT REQUEST
    // TIME. Round 6 cleared the flag only after the roster succeeded,
    // so the stale complete list kept judging real members
    // nonexistent until a reload finally went all the way through.
    @Test fun failedReloadInvalidatesPreviousDirectoryCompleteness() = runBlocking {
        val p = Fake()
        p.recipients = listOf(testMember("a"))
        p.completeImpl = { ApiResult.Ok(listOf(testMember("a"), testMember("b")), 200) }
        val h = ConversationHolder("c", p) {}
        h.loadMembers()
        assertTrue(h.state.value.displayMembersComplete)
        // The reload's roster fetch now fails outright.
        p.rosterImpl = { ApiResult.Err(HttpKind.SERVER_ERROR, 503, null) }
        h.loadMembers()
        assertFalse(h.state.value.displayMembersComplete)
    }

    @Test fun supersededDirectorySuccessCannotCertifyALaterFailingRoster() = runBlocking {
        val p = Fake()
        val h = ConversationHolder("c", p) {}
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val second = CompletableDeferred<Unit>()
        val failSecond = CompletableDeferred<Unit>()
        p.rosterImpl = { call -> if (call == 1) ApiResult.Ok(listOf(testMember("old")), 200) else {
            second.complete(Unit); failSecond.await()
            ApiResult.Err(HttpKind.SERVER_ERROR, 503, null)
        } }
        p.completeImpl = {
            entered.complete(Unit); release.await()
            ApiResult.Ok(listOf(testMember("old")), 200)
        }
        val first = launch { h.loadMembers() }
        withTimeout(5_000L) { entered.await() }
        h.loadMembers() // queued while the first complete directory is suspended
        release.complete(Unit)
        withTimeout(5_000L) { second.await() }
        try {
            assertFalse(h.state.value.displayMembersComplete)
            assertFalse(h.state.value.recipientsReady)
        } finally { failSecond.complete(Unit) }
        first.join()
        assertEquals(2, p.rosterCalls)
        assertFalse(h.state.value.displayMembersComplete)
        assertFalse(h.state.value.recipientsReady)
        assertTrue(Operation.MEMBERS in h.state.value.failures)
    }

    @Test fun splitsClosedFencesOnlyAndPreservesUnclosedAndInline() {
        assertEquals(listOf(BodyBlock("before\r\n", false), BodyBlock("val x = 1", true), BodyBlock("after", false)),
            splitBody("before\r\n```kt\r\nval x = 1\r\n```\r\nafter"))
        for (text in listOf("inline `x`", "```kotlin\nunclosed", ""))
            assertEquals(listOf(BodyBlock(text, false)), splitBody(text))
        assertEquals(listOf(BodyBlock("", true)), splitBody("```\n```"))
    }
}
