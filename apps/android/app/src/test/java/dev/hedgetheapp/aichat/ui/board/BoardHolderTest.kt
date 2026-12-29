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

    private class ApproveFixture(
        val store: ApprovalPendingStore = MemoryApprovalPendingStore(),
    ) {
        val guard = BoardWriteGuard()
        var targetField: ApprovalTargetField =
            ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "doc1", 3))
        var status = "waiting_approval"
        var detailError: ApiResult.Err? = null
        val approveCalls = mutableListOf<String>()
        val rejectCalls = mutableListOf<String>()
        var savedAtSend: PendingApprovalLoad? = null
        var approveResponse: suspend () -> ApiResult<ApproveReceipt> =
            { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
        var comparisonResponse: suspend (VerifiedApprovalTarget) -> ApiResult<RevisionComparison> =
            { ApiResult.Ok(RevisionComparison("before", "after"), 200) }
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
            detail = { detailError ?: ApiResult.Ok(detail(), 200) },
            reject = { _, op -> rejectCalls.add(op); ApiResult.Ok(Unit, 200) },
            cancel = { ApiResult.Ok(Unit, 200) },
            approve = { _, op ->
                savedAtSend = store.load("j") // §4-2: the record must exist BEFORE the send.
                approveCalls.add(op); approveResponse()
            },
            comparison = { target, _ -> comparisonResponse(target) },
        )
        fun holder(scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)) =
            BoardHolder(io, "project", guard, scope, store) {}.also { it.open("j") }
        fun bareHolder(scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)) =
            BoardHolder(io, "project", guard, scope, store) {}
    }

    /** Two jobs (a/b) with per-job detail, targets and controllable approve replies. */
    private class MultiApproveFixture {
        val guard = BoardWriteGuard()
        val store = MemoryApprovalPendingStore()
        val statuses = mutableMapOf("a" to "waiting_approval", "b" to "waiting_approval")
        val targets = mutableMapOf(
            "a" to ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "docA", 3)),
            "b" to ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "docB", 5)),
        )
        val approveCalls = mutableListOf<Pair<String, String>>()
        var approveHandler: suspend (String, String) -> ApiResult<ApproveReceipt> =
            { id, _ -> ApiResult.Ok(ApproveReceipt("completed", id, "succ-$id"), 200) }
        var comparisonHandler: suspend (VerifiedApprovalTarget) -> ApiResult<RevisionComparison> =
            { t -> ApiResult.Ok(RevisionComparison("base-${t.document_id}", "prop-${t.document_id}"), 200) }
        private fun detail(id: String) = JobDetail(
            job = Job(id = id, project_id = "project", status = statuses.getValue(id),
                status_label = statuses.getValue(id), job_type = "test", created_at = "v0",
                updated_at = "v1", timing = Timing(), cancel_requested = false,
                conversation_id = "conv-$id", message_id = "orig-$id",
                result_message_id = "req-$id", verified_approval_target = targets.getValue(id)),
            conversation = DetailConversation(id = "conv-$id", scope_type = "main",
                project_id = "project", title = "t"),
            related_tasks = emptyList(), related_notes = emptyList(), arrival_history = emptyList(),
            successor_jobs = emptyList(),
        )
        private val io = BoardIo(
            board = { ApiResult.Ok(Board(BoardProject("project", "p", "active"), "now", 0, columns = emptyList()), 200) },
            cards = { _, _, _, _ -> error("unexpected pagination") },
            detail = { id -> ApiResult.Ok(detail(id), 200) },
            reject = { _, _ -> ApiResult.Ok(Unit, 200) },
            cancel = { ApiResult.Ok(Unit, 200) },
            approve = { id, op -> approveCalls.add(id to op); approveHandler(id, op) },
            comparison = { target, _ -> comparisonHandler(target) },
        )
        fun holder(scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)) =
            BoardHolder(io, "project", guard, scope, store) {}
    }

    private fun conflict(code: String) =
        ApiResult.Err(HttpKind.CONFLICT, 409, """{"error":"$code"}""")

    @Test fun verifiedTargetRequiresStatusIdentityAndStrictTarget() {
        fun detail(
            status: String = "waiting_approval", jobProject: String = "project",
            convId: String? = "conv", convProject: String? = "project",
            resultId: String? = "req", messageId: String? = "orig",
            field: ApprovalTargetField =
                ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "doc1", 3)),
        ) = JobDetail(
            job = Job(id = "j", project_id = jobProject, status = status, status_label = status,
                job_type = "test", created_at = "v0", updated_at = "v1", timing = Timing(),
                cancel_requested = false, conversation_id = "conv", message_id = messageId,
                result_message_id = resultId, verified_approval_target = field),
            conversation = convId?.let {
                DetailConversation(id = it, scope_type = "main", project_id = convProject, title = "t")
            },
            related_tasks = emptyList(), related_notes = emptyList(), arrival_history = emptyList(),
            successor_jobs = emptyList(),
        )
        val expected = VerifiedApprovalTarget("document_revision", "doc1", 3)
        assertEquals(expected, verifiedTarget(detail(), "project"))
        // Status and project identity.
        assertNull(verifiedTarget(detail(status = "running"), "project"))
        assertNull(verifiedTarget(detail(jobProject = "other"), "project"))
        assertNull(verifiedTarget(detail(), "other-project"))
        // Conversation identity: missing, wrong id, wrong project.
        assertNull(verifiedTarget(detail(convId = null), "project"))
        assertNull(verifiedTarget(detail(convId = "other-conv"), "project"))
        assertNull(verifiedTarget(detail(convProject = "other"), "project"))
        // The approval-request message must be identified and distinct.
        assertNull(verifiedTarget(detail(resultId = null), "project"))
        assertNull(verifiedTarget(detail(resultId = "  "), "project"))
        assertNull(verifiedTarget(detail(resultId = "orig"), "project"))
        // Strict target parsing: only an explicit Present target qualifies.
        assertNull(verifiedTarget(detail(field = ApprovalTargetField.ExplicitNull), "project"))
        assertNull(verifiedTarget(detail(field = ApprovalTargetField.Malformed), "project"))
        assertNull(verifiedTarget(detail(field = ApprovalTargetField.Absent), "project"))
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
        // Rejection happens in this sheet; the conversation is for checking
        // the request and re-requesting.
        assertTrue(h.flow.value.approvalNotice!!.contains("差し戻し"))
        assertTrue(h.flow.value.approvalNotice!!.contains("再依頼は元の会話"))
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

    // ---- Review follow-up: attribution (mandatory 1) ----

    @Test fun lateSuccessForJobAIsNotReflectedOnJobBSheet() {
        val f = MultiApproveFixture()
        val replyA = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveHandler = { id, _ ->
            if (id == "a") replyA.await()
            else ApiResult.Ok(ApproveReceipt("completed", id, "succ-$id"), 200)
        }
        val h = f.holder(); h.open("a"); h.approve()
        assertEquals(listOf("a"), f.approveCalls.map { it.first })
        // B has its own outstanding record (state-check-only, so opening B
        // does not itself send anything).
        assertTrue(f.store.save(PendingApproval("b", "op-b", "docB", 5, stateCheckOnly = true)))
        h.open("b")
        assertEquals("b", h.flow.value.detail!!.job.id)
        assertTrue(h.flow.value.approvalPending) // B's suppression is armed
        // A's success arrives late, while B is on screen.
        replyA.complete(ApiResult.Ok(ApproveReceipt("completed", "a", "succ-a"), 200))
        // A's own record is settled persistently…
        assertEquals(PendingApprovalLoad.None, f.store.load("a"))
        // …but nothing of A leaks onto B's sheet, and B stays suppressed.
        assertEquals("b", h.flow.value.detail!!.job.id)
        assertFalse(h.flow.value.approved)
        assertTrue(h.flow.value.approvalPending)
        assertTrue(f.store.load("b") is PendingApprovalLoad.Present)
    }

    @Test fun lateDefinitiveRejectionForJobADoesNotReleaseJobBSuppression() {
        val f = MultiApproveFixture()
        val replyA = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveHandler = { id, _ ->
            if (id == "a") replyA.await()
            else ApiResult.Ok(ApproveReceipt("completed", id, "succ-$id"), 200)
        }
        val h = f.holder(); h.open("a"); h.approve()
        assertTrue(f.store.save(PendingApproval("b", "op-b", "docB", 5, stateCheckOnly = true)))
        h.open("b")
        assertTrue(h.flow.value.approvalPending)
        replyA.complete(conflict("member_not_nominatable"))
        assertEquals(PendingApprovalLoad.None, f.store.load("a")) // A settled
        assertTrue(f.store.load("b") is PendingApprovalLoad.Present) // B untouched
        assertTrue(h.flow.value.approvalPending) // B's suppression NOT released by A
        assertEquals("b", h.flow.value.detail!!.job.id)
        assertFalse(h.flow.value.approved)
    }

    @Test fun lateConflictRefetchForJobAIsNotDisplayedOnJobB() {
        val f = MultiApproveFixture()
        val replyA = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveHandler = { id, _ ->
            if (id == "a") replyA.await()
            else ApiResult.Ok(ApproveReceipt("completed", id, "succ-$id"), 200)
        }
        val h = f.holder(); h.open("a"); h.approve()
        h.open("b")
        f.statuses["a"] = "completed"
        replyA.complete(conflict("invalid_state"))
        // (d) is proven for A and its record ends, but B's sheet is untouched.
        assertEquals(PendingApprovalLoad.None, f.store.load("a"))
        assertEquals("b", h.flow.value.detail!!.job.id)
        assertEquals("waiting_approval", h.flow.value.detail!!.job.status)
    }

    // ---- Review follow-up: comparison attribution (mandatory 2) ----

    @Test fun lateComparisonForJobAIsDiscardedAfterOpeningJobB() {
        val f = MultiApproveFixture()
        val diffA = CompletableDeferred<ApiResult<RevisionComparison>>()
        f.comparisonHandler = { t ->
            if (t.document_id == "docA") diffA.await()
            else ApiResult.Ok(RevisionComparison("base-${t.document_id}", "prop-${t.document_id}"), 200)
        }
        val h = f.holder(); h.open("a"); h.loadComparison()
        h.open("b")
        diffA.complete(ApiResult.Ok(RevisionComparison("base-docA", "prop-docA"), 200))
        // A's diff must not appear under B's document/revision.
        assertNull(h.flow.value.comparison)
        assertFalse(h.flow.value.comparisonLoading)
        // B's own diff still loads normally afterwards.
        h.loadComparison()
        assertEquals(RevisionComparison("base-docB", "prop-docB"), h.flow.value.comparison)
    }

    @Test fun targetChangedDropsOldComparisonAndRefetchesForNewTarget() {
        val f = ApproveFixture()
        val h = f.holder(); h.loadComparison()
        assertEquals(RevisionComparison("before", "after"), h.flow.value.comparison)
        f.comparisonResponse = { t ->
            ApiResult.Ok(RevisionComparison("before-${t.revision}", "after-${t.revision}"), 200)
        }
        f.approveResponse = {
            f.targetField =
                ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "doc1", 4))
            conflict("approval_target_changed")
        }
        h.approve()
        // Termination (c): the saved revision expired, the record ends, the
        // old diff is discarded and the new target's diff is fetched.
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertEquals(RevisionComparison("before-4", "after-4"), h.flow.value.comparison)
    }

    // ---- Review follow-up: terminal statuses (mandatory 3) ----

    @Test fun invalidStateEndsRecordOnlyForTerminalStatuses() {
        for (status in listOf("completed", "cancelled", "failed", "unresumable")) {
            val f = ApproveFixture()
            f.approveResponse = { f.status = status; conflict("invalid_state") }
            val h = f.holder(); h.approve()
            assertEquals("status=$status", PendingApprovalLoad.None, f.store.load("j"))
            assertFalse("status=$status", h.flow.value.approvalPending)
        }
        for (status in listOf("waiting_approval", "running", "queued", "manual_review", "", "mystery")) {
            val f = ApproveFixture()
            f.approveResponse = { f.status = status; conflict("invalid_state") }
            val h = f.holder(); h.approve()
            assertTrue("status=$status must keep the record",
                f.store.load("j") is PendingApprovalLoad.Present)
            assertTrue("status=$status", h.flow.value.approvalPending)
        }
    }

    @Test fun invalidStateWithFailedRefetchKeepsRecord() {
        val f = ApproveFixture()
        f.approveResponse = {
            f.detailError = ApiResult.Err(HttpKind.UNKNOWN, 0, null)
            conflict("invalid_state")
        }
        val h = f.holder(); h.approve()
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        assertTrue(h.flow.value.approvalPending)
    }

    // ---- Review follow-up: resume firing (mandatory 4) ----

    @Test fun resumeSurvivesFailedFirstGetAndFiresOnFirstSuccessfulRefetch() {
        val f = ApproveFixture()
        assertTrue(f.store.save(PendingApproval("j", "op-seeded", "doc1", 3)))
        f.detailError = ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        val h = f.holder() // open(): the first GET fails
        assertTrue(f.approveCalls.isEmpty()) // nothing sent, request not consumed
        f.detailError = null
        h.reread() // connectivity is back; this is the first valid fetch
        assertEquals(listOf("op-seeded"), f.approveCalls)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertTrue(h.flow.value.approved)
    }

    @Test fun conversationReopenResumesOutstandingRecordWithSameId() {
        val f = ApproveFixture()
        assertTrue(f.store.save(PendingApproval("j", "op-conv", "doc1", 3)))
        val h = f.bareHolder() // no detail was opened on this holder
        h.resumePendingForJobs(listOf("j"))
        assertEquals(listOf("op-conv"), f.approveCalls)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        h.resumePendingForJobs(listOf("j")) // already settled: nothing more
        assertEquals(1, f.approveCalls.size)
    }

    @Test fun manualRecheckResendsSameOperationId() {
        val f = ApproveFixture()
        f.approveResponse = { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
        val h = f.holder(); h.approve()
        assertEquals(1, f.approveCalls.size)
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        f.approveResponse = { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
        h.recheckApproval()
        assertEquals(2, f.approveCalls.size)
        assertEquals(f.approveCalls[0], f.approveCalls[1]) // same ID, never a new one
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertTrue(h.flow.value.approved)
    }

    @Test fun resendAfterUnknownCanEndWithDefinitiveRejection() {
        val f = ApproveFixture()
        f.approveResponse = { ApiResult.Err(HttpKind.SERVER_ERROR, 500, null) }
        val s = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val first = f.holder(s); first.approve()
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        s.cancel()
        f.approveResponse = { conflict("settings_require_adjustment") }
        val next = f.holder() // reopen resends the same ID; the recorded rejection ends it
        assertEquals(2, f.approveCalls.size)
        assertEquals(f.approveCalls[0], f.approveCalls[1])
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertFalse(next.flow.value.approvalPending)
    }

    // ---- Review follow-up: target expiry evidence (mandatory 2/3 area) ----

    @Test fun targetChangedWithDifferentRevisionEndsRecord() {
        val f = ApproveFixture()
        f.approveResponse = {
            f.targetField =
                ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "doc1", 4))
            conflict("approval_target_changed")
        }
        val h = f.holder(); h.approve()
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertFalse(h.flow.value.approvalPending)
    }

    @Test fun targetChangedWithMalformedTargetKeepsRecord() {
        val f = ApproveFixture()
        f.approveResponse = {
            f.targetField = ApprovalTargetField.Malformed
            conflict("approval_target_changed")
        }
        val h = f.holder(); h.approve()
        // A parse failure is not an explicit null: expiry is unproven.
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        assertTrue(h.flow.value.approvalPending)
    }

    // ---- Review follow-up: fingerprint_mismatch persistence (mandatory 6) ----

    @Test fun fingerprintMismatchRestrictionSurvivesReopenAndManualRecheck() {
        val f = ApproveFixture()
        f.approveResponse = { conflict("fingerprint_mismatch") }
        val s = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val first = f.holder(s); first.approve()
        assertEquals(1, f.approveCalls.size)
        val stored = (f.store.load("j") as PendingApprovalLoad.Present).record
        assertTrue(stored.stateCheckOnly) // the restriction is persisted on the record
        s.cancel()
        // Reopening must NOT resend approve; it only reconciles state.
        val next = f.holder()
        assertEquals(1, f.approveCalls.size)
        assertTrue(next.flow.value.approvalPending)
        // Manual re-check must NOT resend approve either.
        next.recheckApproval()
        assertEquals(1, f.approveCalls.size)
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        // Mandatory 8 (corrected expectation): a detail GET alone — even one
        // showing a terminal status — is NOT termination evidence for a
        // state-check-only record. §5 (c)/(d) require a corresponding 409
        // for the same operation_id plus the detail evidence, and
        // fingerprint_mismatch is neither. The record is kept.
        f.status = "completed"
        next.recheckApproval()
        assertEquals(1, f.approveCalls.size)
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        assertTrue(next.flow.value.approvalPending)
    }

    // ---- Review follow-up 2: state-check-only GET termination (mandatory 8) ----

    @Test fun stateCheckOnlyRecordSurvivesTerminalAndTargetExpiredGets() {
        val f = ApproveFixture()
        f.approveResponse = { conflict("fingerprint_mismatch") }
        val h = f.holder(); h.approve()
        assertEquals(1, f.approveCalls.size)
        // Terminal status via GET only: kept.
        f.status = "completed"
        h.recheckApproval()
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        assertTrue(h.flow.value.approvalPending)
        // Explicit-null target via GET only: also kept (no 409 (c) was
        // received for this operation_id).
        f.status = "waiting_approval"
        f.targetField = ApprovalTargetField.ExplicitNull
        h.recheckApproval()
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        assertTrue(h.flow.value.approvalPending)
        assertEquals(1, f.approveCalls.size) // approve was never resent
    }

    // ---- Review follow-up 2: restriction save failure (mandatory 6) ----

    @Test fun fingerprintRestrictionSaveFailureKeepsRestrictionAndRecord() {
        // A store that fails ONLY the stateCheckOnly save (the restriction
        // update), delegating everything else to a working memory store.
        val backing = MemoryApprovalPendingStore()
        val selective = object : ApprovalPendingStore {
            override fun load(jobId: String) = backing.load(jobId)
            override fun save(record: PendingApproval) =
                if (record.stateCheckOnly) false else backing.save(record)
            override fun clear(jobId: String, operationId: String) =
                backing.clear(jobId, operationId)
        }
        val f = ApproveFixture(selective)
        f.approveResponse = { conflict("fingerprint_mismatch") }
        val h = f.holder(); h.approve()
        assertEquals(1, f.approveCalls.size)
        // The sent record itself is NOT lost…
        val stored = (f.store.load("j") as PendingApprovalLoad.Present).record
        assertFalse(stored.stateCheckOnly) // …the restriction just never persisted
        assertTrue(h.flow.value.approvalPending)
        // The internal refetch after the 409 already reloaded the original
        // record; the in-memory restriction must survive it. Manual
        // re-check and reopening on the same holder must not resend.
        h.recheckApproval()
        assertEquals(1, f.approveCalls.size)
        h.open("j")
        assertEquals(1, f.approveCalls.size)
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        assertTrue(h.flow.value.approvalPending)
    }

    // ---- Review follow-up 2: same-job generation sync (mandatory 7) ----

    @Test fun rereadDuringApprovalThenLateSuccessSettlesCurrentGeneration() {
        val f = ApproveFixture()
        val reply = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveResponse = { reply.await() }
        val h = f.holder(); h.approve()
        assertTrue(h.flow.value.approving)
        h.reread() // advances the detail generation while the POST is in flight
        assertTrue(h.flow.value.approving) // still in flight, not stranded
        reply.complete(ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200))
        assertFalse(h.flow.value.approving)
        assertFalse(h.flow.value.approvalPending)
        assertTrue(h.flow.value.approved)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
    }

    @Test fun rereadDuringApprovalThenLateFailureReleasesApprovingAndRecheckWorks() {
        val f = ApproveFixture()
        val reply = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveResponse = { reply.await() }
        val h = f.holder(); h.approve()
        h.reread()
        reply.complete(ApiResult.Err(HttpKind.UNKNOWN, 0, null))
        // Not stranded in "approving": the failure is reflected in the
        // current generation and the record stays pending.
        assertFalse(h.flow.value.approving)
        assertTrue(h.flow.value.approvalPending)
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        // Manual re-check is usable again and resends the SAME id.
        f.approveResponse = { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
        h.recheckApproval()
        assertEquals(2, f.approveCalls.size)
        assertEquals(f.approveCalls[0], f.approveCalls[1])
        assertTrue(h.flow.value.approved)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
    }

    @Test fun reopenSameJobDuringApprovalThenLateSuccessClearsPending() {
        val f = ApproveFixture()
        val reply = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveResponse = { reply.await() }
        val h = f.holder(); h.approve()
        h.open("j") // close + reopen the same job while the POST is in flight
        assertTrue(h.flow.value.approvalPending)
        assertTrue(h.flow.value.approving) // the in-flight send owns this sheet
        assertEquals(1, f.approveCalls.size) // no duplicate POST
        reply.complete(ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200))
        // The success must reach the reopened sheet: pending is cleared in
        // the UI too, not only in the store (no dead re-check button).
        assertFalse(h.flow.value.approving)
        assertFalse(h.flow.value.approvalPending)
        assertTrue(h.flow.value.approved)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
    }

    @Test fun reopenSameJobDuringApprovalThenLateFailureKeepsRecheckUsable() {
        val f = ApproveFixture()
        val reply = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveResponse = { reply.await() }
        val h = f.holder(); h.approve()
        h.open("j")
        reply.complete(ApiResult.Err(HttpKind.UNKNOWN, 0, null))
        assertFalse(h.flow.value.approving)
        assertTrue(h.flow.value.approvalPending)
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        f.approveResponse = { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
        h.recheckApproval()
        assertEquals(2, f.approveCalls.size)
        assertEquals(f.approveCalls[0], f.approveCalls[1])
        assertTrue(h.flow.value.approved)
    }

    // ---- Review follow-up 2: conversation recovery driver (mandatory 4) ----

    @Test fun recoveryDriverRetriesBindingAfterFailureAndResumesOnSyncSuccess() {
        val f = ApproveFixture()
        assertTrue(f.store.save(PendingApproval("j", "op-driver", "doc1", 3)))
        var binding: String? = null // first binding GET fails
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val driver = ApprovalRecoveryDriver(scope,
            fetchProjectId = { binding },
            holderFor = { f.bareHolder(scope) })
        driver.onSyncSuccess(listOf("j"))
        assertTrue(f.approveCalls.isEmpty()) // binding failed: nothing sent, request stays armed
        binding = "project" // connectivity is back; the next sync success retries
        driver.onSyncSuccess(listOf("j"))
        assertEquals(listOf("op-driver"), f.approveCalls)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        driver.onSyncSuccess(listOf("j")) // settled: nothing more
        assertEquals(1, f.approveCalls.size)
    }

    // ---- Review follow-up: file-store restored record end to end ----

    @Test fun recordRestoredFromFileStoreResendsAndEndsEndToEnd() {
        val dir = java.nio.file.Files.createTempDirectory("u28-pending").toFile()
        try {
            val writer = FileApprovalPendingStore(dir, "scope")
            assertTrue(writer.save(PendingApproval("j", "op-file", "doc1", 3)))
            // A brand-new store instance over the same directory models a restart.
            val f = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            val h = f.holder() // reopening the detail resumes the restored ID
            assertEquals(listOf("op-file"), f.approveCalls)
            assertEquals(PendingApprovalLoad.None, f.store.load("j"))
            assertTrue(h.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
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
