package dev.hedgetheapp.aichat.ui.board

import dev.hedgetheapp.aichat.core.model.*
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import org.junit.Assert.*
import org.junit.Test

class BoardHolderTest {
    private fun card(id: String, title: String = id) = Card(
        status = "running", status_label = "実行中", created_at = "2026-01-01T00:00:00Z",
        updated_at = "2026-01-01T00:00:00Z", card_type = "job", card_key = id,
        member_id = "member", group = "working", title = title, linked_tasks = emptyList(), related_notes = emptyList()
    )
    private fun page(cards: List<Card>, more: Boolean, next: String?) = CardsPage("member", "working", cards, more, next)

    @Test fun mergeRetainsExistingRowsAndFirstSeenOrder() {
        val a = card("a"); val b = card("b"); val c = card("c")
        assertEquals(listOf(a,b,c), mergeCards(listOf(a,a,b), listOf(card("b","changed"), c,c)))
        assertEquals(emptyList<Card>(), mergeCards(emptyList(), emptyList()))
    }
    @Test fun paginationRetainsOpaqueCursorAndStopsAtTerminalPage() {
        val start = slice(listOf(card("a")), true, "x+%/=")
        val second = extend(start, page(listOf(card("a"), card("b")), true, "next"), "x+%/=")
        assertEquals("next", second.next)
        assertEquals(setOf("x+%/="), second.used)
        val end = extend(second, page(listOf(card("b"), card("c")), false, null), "next")
        assertEquals(listOf("a","b","c"), end.cards.map { it.card_key })
        assertFalse(end.more); assertNull(end.next); assertFalse(end.invalid)
    }
    @Test fun refusesBrokenMissingOrRepeatedCursorWithoutLosingPriorRows() {
        val a = card("a")
        assertTrue(slice(listOf(a), true, "").invalid)
        assertTrue(slice(listOf(a), false, "unexpected").invalid)
        val start = slice(listOf(a), true, "1")
        val second = extend(start, page(emptyList(), true, "2"), "1")
        for (p in listOf(page(listOf(card("b")), true, "1"), page(emptyList(), true, null),
                         page(emptyList(), false, "3"), page(emptyList(), true, "2"))) {
            val refused = extend(second, p, "2")
            assertTrue(refused.invalid); assertEquals(listOf(a), refused.cards)
        }
    }
    @Test fun onlyApprovalWaitShowsApprovalAndReturnActions() {
        val wait = choices("waiting_approval", false)
        assertTrue(wait.approvalRow); assertTrue(wait.reject)
        // Status opens the possibility only: actual enablement additionally
        // requires a verified target + identity match (verifiedTarget tests).
        assertTrue(wait.approve)
        for (status in listOf("running", "queued", "manual_review", "handoff", "failed", "completed", "unknown")) {
            val other = choices(status, false)
            assertFalse(other.approvalRow); assertFalse(other.approve); assertFalse(other.reject)
        }
        assertTrue(choices("running", false).stop)
        assertFalse(choices("running", true).stop)
        assertFalse(choices("handoff", false).stop)
    }
    @Test fun conflictAndAmbiguousWritesRequireReadbackNotResend() {
        assertEquals(Disposition.Conflict, disposition(ApiResult.Err(HttpKind.CONFLICT, 409, null)))
        assertEquals(Disposition.Auth, disposition(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)))
        assertEquals(Disposition.Reconcile, disposition(ApiResult.Ok(Unit, 200)))
        for (kind in listOf(HttpKind.UNKNOWN, HttpKind.SERVER_ERROR, HttpKind.CLIENT_ERROR, HttpKind.FORBIDDEN)) {
            assertEquals(Disposition.Unknown, disposition(ApiResult.Err(kind, 0, null)))
        }
    }

    // No Android APIs, network or coroutine-test clock: Unconfined runs inline until the explicit
    // deferred. New scope + new holder + same guard models replacement while AppServices survives.
    private class Fixture(status: String = "waiting_approval") {
        val guard = BoardWriteGuard()
        val key = BoardWriteGuard.Key("project", "j")
        var latest = JobDetail(
            job = Job(id = "j", project_id = "project", status = status, status_label = status,
                job_type = "test", created_at = "v0", updated_at = "v1", timing = Timing(),
                cancel_requested = false),
            related_tasks = emptyList(), related_notes = emptyList(), arrival_history = emptyList(),
            successor_jobs = emptyList(),
        )
        var readFailure: ApiResult.Err? = null
        var reads = 0
        var expired = 0
        val writes = mutableListOf<Pair<Write, String?>>()
        var response: suspend () -> ApiResult<*> = { ApiResult.Ok(Unit, 200) }
        private val io = BoardIo(
            board = { ApiResult.Ok(Board(BoardProject("project", "p", "active"), "now", 0, columns = emptyList()), 200) },
            cards = { _, _, _, _ -> error("unexpected pagination") },
            detail = { reads++; readFailure ?: ApiResult.Ok(latest, 200) },
            reject = { _, op ->
                check(guard.current(key)?.requestId == op)
                writes.add(Write.Reject to op); response()
            },
            cancel = { _ ->
                check(guard.current(key)?.action == Write.Cancel)
                writes.add(Write.Cancel to null); response()
            },
        )
        fun holder(scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)) =
            BoardHolder(io, "project", guard, scope) { expired++ }.also { it.open("j") }
        fun update(transform: (Job) -> Job) { latest = latest.copy(job = transform(latest.job)) }
    }
    private fun BoardHolder.agreed() = flow.value.detail!!.job.target()

    @Test fun onlyVersionChangedShowsNewDetailAndRequiresAnotherConfirmation() {
        val f = Fixture(); val h = f.holder()
        val agreed = h.agreed(); f.update { it.copy(updated_at = "v2") }
        h.perform(agreed, Write.Reject)
        assertEquals(2, f.reads); assertTrue(f.writes.isEmpty())
        assertEquals("v2", h.agreed().version); assertNotNull(h.flow.value.notice)
        h.perform(agreed, Write.Reject); assertTrue(f.writes.isEmpty())
        h.perform(h.agreed(), Write.Reject)
        assertEquals(1, f.writes.size)
    }
    @Test fun alreadyRequestedStopEvenWithUnchangedVersionCannotSend() {
        val f = Fixture("running"); val h = f.holder(); val agreed = h.agreed()
        f.update { it.copy(cancel_requested = true) }
        h.perform(agreed, Write.Cancel)
        assertTrue(f.writes.isEmpty()); assertTrue(h.agreed().cancelRequested)
        assertFalse(choices(h.agreed().status, h.agreed().cancelRequested).stop)
    }
    @Test fun authFailureOnPreflightExpiresWithoutMarkOrPost() {
        val f = Fixture(); val h = f.holder(); val agreed = h.agreed()
        f.readFailure = ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)
        h.perform(agreed, Write.Reject)
        assertEquals(2, f.reads); assertEquals(1, f.expired); assertTrue(h.flow.value.expired)
        assertTrue(f.writes.isEmpty()); assertNull(f.guard.current(f.key))
    }
    @Test fun failedFetchAndForeignIdOrProjectDoNotExposeOrWrite() {
        for (branch in 0..2) {
            val f = Fixture(); val h = f.holder(); val agreed = h.agreed()
            when (branch) {
                0 -> f.readFailure = ApiResult.Err(HttpKind.UNKNOWN, 0, null)
                1 -> f.update { it.copy(id = "other") }
                2 -> f.update { it.copy(project_id = "other") }
            }
            h.perform(agreed, Write.Reject)
            assertTrue(f.writes.isEmpty()); assertNull(h.flow.value.detail)
            assertNotNull(h.flow.value.detailError); assertFalse(h.flow.value.writing)
        }
    }
    @Test fun differentStatusWithoutVersionChangeAlsoRequiresNewConfirmation() {
        val f = Fixture(); val h = f.holder(); val agreed = h.agreed()
        f.update { it.copy(status = "running") }; h.perform(agreed, Write.Reject)
        assertTrue(f.writes.isEmpty()); assertEquals("running", h.agreed().status)
    }
    @Test fun unchangedDetailSendsOnceAfterPreflightOnBothRoutes() {
        for (action in listOf(Write.Reject, Write.Cancel)) {
            val f = Fixture(if (action == Write.Reject) "waiting_approval" else "running")
            f.response = {
                assertEquals(2, f.reads); assertEquals(action, f.guard.current(f.key)?.action)
                ApiResult.Ok(Unit, 200)
            }
            val h = f.holder(); h.perform(h.agreed(), action)
            assertEquals(listOf(action), f.writes.map { it.first })
            assertEquals(3, f.reads); assertNull(f.guard.current(f.key)); assertFalse(h.flow.value.writing)
        }
    }
    @Test fun lostResponseRetainsRequestIdAndDoesNotResendAfterRecreation() {
        val f = Fixture(); f.response = { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
        val s = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val first = f.holder(s); first.perform(first.agreed(), Write.Reject)
        val op = f.writes.single().second!!; s.cancel()
        val next = f.holder(); next.perform(next.agreed(), Write.Reject)
        f.update { it.copy(updated_at = "v2") }; next.reread(); next.perform(next.agreed(), Write.Reject)
        assertEquals(op, f.guard.current(f.key)?.requestId); assertEquals(1, f.writes.size)
        f.update { it.copy(status = "completed", updated_at = "v3") }; next.reread()
        assertEquals("completed", next.agreed().status); assertNull(f.guard.current(f.key))
        assertEquals(1, f.writes.size)
    }
    @Test fun destructionAfterDispatchBeforeReplyLeavesGuardForNextHolder() {
        val f = Fixture(); val reply = CompletableDeferred<ApiResult<*>>()
        f.response = { reply.await() }
        val s = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val outgoing = f.holder(s); outgoing.perform(outgoing.agreed(), Write.Reject)
        val op = f.writes.single().second!!
        // A different holder already sees the in-flight entry, before the first scope dies.
        val overlapping = f.holder(); overlapping.perform(overlapping.agreed(), Write.Reject)
        assertEquals(false, f.guard.current(f.key)?.awaitingEvidence); s.cancel()
        val next = f.holder(); next.perform(next.agreed(), Write.Reject)
        assertEquals(true, f.guard.current(f.key)?.awaitingEvidence)
        assertEquals(op, f.guard.current(f.key)?.requestId); assertEquals(1, f.writes.size)
        reply.complete(ApiResult.Ok(Unit, 200))
        assertEquals(op, f.guard.current(f.key)?.requestId)
    }
    @Test fun unknownCancelSurvivesStatusChangeAndBlocksRejectFromReplacementHolder() {
        val f = Fixture("running")
        f.response = { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val first = f.holder(scope)
        first.perform(first.agreed(), Write.Cancel)
        val pending = requireNotNull(f.guard.current(f.key))
        assertEquals(Write.Cancel, pending.action)
        assertTrue(pending.awaitingEvidence)
        assertEquals(listOf(Write.Cancel), f.writes.map { it.first })
        scope.cancel()

        f.update { it.copy(status = "waiting_approval", updated_at = "v2") }
        val next = f.holder() // open() reads canonical detail with the same process guard
        val target = next.agreed()
        assertEquals("waiting_approval", target.status)
        assertFalse(target.cancelRequested)
        assertTrue(choices(target.status, target.cancelRequested).reject)
        val writesBefore = f.writes.size
        next.perform(target, Write.Reject)
        assertEquals(0, f.writes.size - writesBefore)
        assertSame(pending, f.guard.current(f.key))

        f.update { it.copy(cancel_requested = true) }
        next.reread()
        assertTrue(next.agreed().cancelRequested)
        assertNull(f.guard.current(f.key))
        assertEquals(0, f.writes.size - writesBefore) // confirmation itself never retries
        f.response = { ApiResult.Ok(Unit, 200) }
        next.perform(next.agreed(), Write.Reject) // only a new explicit confirmation writes
        assertEquals(listOf(Write.Cancel, Write.Reject), f.writes.map { it.first })
    }
    @Test fun conflictStaysLockedUntilConfirmedStopEvenWithSameRunningStatus() {
        val f = Fixture("running"); f.response = { ApiResult.Err(HttpKind.CONFLICT, 409, null) }
        val h = f.holder(); h.perform(h.agreed(), Write.Cancel)
        val next = f.holder(); next.perform(next.agreed(), Write.Cancel)
        assertNotNull(f.guard.current(f.key)); assertEquals(1, f.writes.size)
        f.update { it.copy(cancel_requested = true) }; next.reread()
        assertTrue(next.agreed().cancelRequested); assertNull(f.guard.current(f.key))
        assertEquals(1, f.writes.size)
    }
    // ---- U-28 instant approval (§8-3) ----

    private class ApproveFixture {
        val guard = BoardWriteGuard()
        val store = MemoryApprovalPendingStore()
        var targetField: ApprovalTargetField =
            ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "doc1", 3))
        var status = "waiting_approval"
        val approveCalls = mutableListOf<String>()
        val rejectCalls = mutableListOf<String>()
        var savedAtSend: PendingApprovalLoad? = null
        var approveResponse: suspend () -> ApiResult<ApproveReceipt> =
            { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
        private fun detail() = JobDetail(
            job = Job(id = "j", project_id = "project", status = status, status_label = status,
                job_type = "test", created_at = "v0", updated_at = "v1", timing = Timing(),
                cancel_requested = false, conversation_id = "conv", message_id = "orig",
                result_message_id = "req", verified_approval_target = targetField),
            conversation = DetailConversation(id = "conv", scope_type = "main",
                project_id = "project", title = "t"),
            related_tasks = emptyList(), related_notes = emptyList(), arrival_history = emptyList(),
            successor_jobs = emptyList(),
        )
        private val io = BoardIo(
            board = { ApiResult.Ok(Board(BoardProject("project", "p", "active"), "now", 0, columns = emptyList()), 200) },
            cards = { _, _, _, _ -> error("unexpected pagination") },
            detail = { ApiResult.Ok(detail(), 200) },
            reject = { _, op -> rejectCalls.add(op); ApiResult.Ok(Unit, 200) },
            cancel = { ApiResult.Ok(Unit, 200) },
            approve = { _, op ->
                savedAtSend = store.load("j") // §4-2: the record must exist BEFORE the send.
                approveCalls.add(op); approveResponse()
            },
        )
        fun holder(scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)) =
            BoardHolder(io, "project", guard, scope, store) {}.also { it.open("j") }
    }

    private fun conflict(code: String) =
        ApiResult.Err(HttpKind.CONFLICT, 409, """{"error":"$code"}""")

    @Test fun verifiedTargetRequiresStatusIdentityAndStrictTarget() {
        val f = ApproveFixture(); val h = f.holder()
        assertEquals(VerifiedApprovalTarget("document_revision", "doc1", 3),
            verifiedTarget(h.flow.value.detail!!, "project"))
        f.targetField = ApprovalTargetField.ExplicitNull
        assertNull(verifiedTarget(f.holder().flow.value.detail!!, "project"))
        f.targetField = ApprovalTargetField.Malformed
        assertNull(verifiedTarget(f.holder().flow.value.detail!!, "project"))
    }

    @Test fun approveSavesRecordBeforeSendAndClearsOnSuccess() {
        val f = ApproveFixture(); val h = f.holder()
        h.approve()
        assertEquals(1, f.approveCalls.size)
        val sent = (f.savedAtSend as PendingApprovalLoad.Present).record
        assertEquals(f.approveCalls.single(), sent.operationId)
        assertEquals("doc1", sent.documentId); assertEquals(3L, sent.revision)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertTrue(h.flow.value.approved); assertFalse(h.flow.value.approving)
        assertFalse(h.flow.value.approvalPending)
    }

    @Test fun saveFailureSendsNothing() {
        val f = ApproveFixture()
        val failing = object : ApprovalPendingStore {
            override fun load(jobId: String) = f.store.load(jobId)
            override fun save(record: PendingApproval) = false
            override fun clear(jobId: String, operationId: String) = f.store.clear(jobId, operationId)
        }
        val io = BoardIo(
            board = { ApiResult.Ok(Board(BoardProject("project", "p", "active"), "now", 0, columns = emptyList()), 200) },
            cards = { _, _, _, _ -> error("unexpected pagination") },
            detail = { ApiResult.Ok(f.run {
                JobDetail(job = Job(id = "j", project_id = "project", status = "waiting_approval",
                    status_label = "w", job_type = "test", created_at = "v0", updated_at = "v1",
                    timing = Timing(), cancel_requested = false, conversation_id = "conv",
                    message_id = "orig", result_message_id = "req",
                    verified_approval_target = f.targetField),
                    conversation = DetailConversation(id = "conv", scope_type = "main",
                        project_id = "project", title = "t"),
                    related_tasks = emptyList(), related_notes = emptyList(),
                    arrival_history = emptyList(), successor_jobs = emptyList()) }, 200) },
            reject = { _, _ -> ApiResult.Ok(Unit, 200) },
            cancel = { ApiResult.Ok(Unit, 200) },
            approve = { _, op -> f.approveCalls.add(op); f.approveResponse() },
        )
        val h = BoardHolder(io, "project", f.guard,
            CoroutineScope(SupervisorJob() + Dispatchers.Unconfined), failing) {}.also { it.open("j") }
        h.approve()
        assertTrue(f.approveCalls.isEmpty())
        assertFalse(h.flow.value.approving)
        assertTrue(h.flow.value.approvalNotice!!.contains("保存できなかった"))
    }

    @Test fun acceptanceRejectionIsDefinitiveAndClearsRecord() {
        val f = ApproveFixture()
        f.approveResponse = { conflict("member_not_nominatable") }
        val h = f.holder(); h.approve()
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertFalse(h.flow.value.approvalPending)
        assertTrue(h.flow.value.approvalNotice!!.contains("条件が変わったため承認できませんでした"))
    }

    @Test fun unknownOutcomeKeepsRecordSuppressesRejectAndResendsSameIdOnReopen() {
        val f = ApproveFixture()
        f.approveResponse = { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
        val s = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val first = f.holder(s); first.approve()
        assertEquals(1, f.approveCalls.size)
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        assertTrue(first.flow.value.approvalPending)
        first.perform(first.flow.value.detail!!.job.target(), Write.Reject)
        assertTrue(f.rejectCalls.isEmpty()) // §5 suppression while unconfirmed
        s.cancel()
        f.approveResponse = { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
        val next = f.holder() // reopening the detail auto-resends the SAME operation_id
        assertEquals(2, f.approveCalls.size)
        assertEquals(f.approveCalls[0], f.approveCalls[1])
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertTrue(next.flow.value.approved)
    }

    @Test fun invalidStateWithTerminalDetailEndsRecord() {
        val f = ApproveFixture()
        f.approveResponse = { f.status = "completed"; conflict("invalid_state") }
        val h = f.holder(); h.approve()
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertFalse(h.flow.value.approvalPending)
        assertTrue(h.flow.value.approvalNotice!!.contains("状態が変わっていました"))
    }

    @Test fun targetChangedWithExplicitNullEndsRecordAndGuidesToRejection() {
        val f = ApproveFixture()
        f.approveResponse = {
            f.targetField = ApprovalTargetField.ExplicitNull; conflict("approval_target_changed")
        }
        val h = f.holder(); h.approve()
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertTrue(h.flow.value.approvalNotice!!.contains("却下・再依頼"))
    }

    @Test fun targetChangedWithSameTargetKeepsRecord() {
        val f = ApproveFixture()
        f.approveResponse = { conflict("approval_target_changed") }
        val h = f.holder(); h.approve()
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        assertTrue(h.flow.value.approvalPending)
    }

    @Test fun fingerprintMismatchKeepsRecordAndNeverMintsNewOperationId() {
        val f = ApproveFixture()
        f.approveResponse = { conflict("fingerprint_mismatch") }
        val h = f.holder(); h.approve()
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        assertEquals(1, f.approveCalls.size)
        assertTrue(h.flow.value.approvalPending)
    }

    @Test fun staleReadAndOverlappingPreflightCannotSettleOrSendNewAttempt() {
        val g = BoardWriteGuard(); val k = BoardWriteGuard.Key("p", "j")
        val t = Target("j", "p", "1", "running", false)
        val ep = g.ifIdle(k)!!; val e = g.begin(k, ep, t, Write.Cancel)!!
        g.awaitEvidence(e); g.reconcile(e, t.copy(cancelRequested = true))
        assertNotNull(g.current(k)) // observed before outcome became unknown
        val waiting = g.current(k)!!
        g.reconcile(waiting, t.copy(project = "elsewhere", cancelRequested = true))
        assertSame(waiting, g.current(k))
        g.reconcile(waiting, t.copy(cancelRequested = true)); assertNull(g.current(k))
        assertNull(g.begin(k, ep, t, Write.Cancel)) // stale preflight from before e started
        val newer = g.begin(k, g.ifIdle(k)!!, t, Write.Cancel)!!
        g.reconcile(waiting, t.copy(cancelRequested = true)); assertSame(newer, g.current(k))
    }
}
