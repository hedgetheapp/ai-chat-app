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
        /** Snapshot of the detail the fixture would serve right now. */
        fun detailNow(): JobDetail = detail()
        // Per-call detail handlers (mandatory 7): each detail GET consumes
        // the next queued handler, so individual GETs can be delayed and
        // completed out of order. Empty queue = the default detail.
        val detailQueue = ArrayDeque<suspend () -> ApiResult<JobDetail>>()
        private val io = BoardIo(
            board = { ApiResult.Ok(Board(BoardProject("project", "p", "active"), "now", 0, columns = emptyList()), 200) },
            cards = { _, _, _, _ -> error("unexpected pagination") },
            detail = {
                if (detailQueue.isNotEmpty()) detailQueue.removeFirst().invoke()
                else detailError ?: ApiResult.Ok(detail(), 200)
            },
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
        /** Snapshot of the detail the fixture would serve for [id] right now. */
        fun detailNow(id: String): JobDetail = detail(id)
        // Per-job per-call detail handlers (mandatory 7/10): each detail
        // GET for a job consumes that job's next queued handler, so
        // individual GETs can be delayed and completed out of order across
        // jobs. Empty queue = the default detail.
        val detailQueues = mutableMapOf<String, ArrayDeque<suspend () -> ApiResult<JobDetail>>>()
        fun queueDetail(id: String, handler: suspend () -> ApiResult<JobDetail>) {
            detailQueues.getOrPut(id) { ArrayDeque() }.add(handler)
        }
        private val io = BoardIo(
            board = { ApiResult.Ok(Board(BoardProject("project", "p", "active"), "now", 0, columns = emptyList()), 200) },
            cards = { _, _, _, _ -> error("unexpected pagination") },
            detail = { id ->
                val queue = detailQueues[id]
                if (queue != null && queue.isNotEmpty()) queue.removeFirst().invoke()
                else ApiResult.Ok(detail(id), 200)
            },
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

    @Test fun recoverySaveFailureSendsNothingAndReopenDoesNotAutoSend() {
        // Mandatory 13/21-3 (round 13), holder level: both commit
        // channels of the save succeed but the .recovery write fails, so
        // save() reports failure and the holder sends nothing. Round 12
        // left the commit evidence standing, so reopening the detail
        // restored the record as Present and auto-sent the operation
        // the user had been told was never sent. Round 13: the reopen
        // must still send nothing (POST count stays 0).
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r13-" + System.nanoTime()).apply { mkdirs() }
        try {
            val fileStore = FileApprovalPendingStore(dir, "scope",
                markerWriteOp = { f, bytes ->
                    if (f.path.endsWith(".recovery")) false
                    else {
                        val t = java.io.File(f.path + ".tmp")
                        t.writeBytes(bytes); t.renameTo(f)
                    }
                })
            val f = ApproveFixture(fileStore)
            val h = f.holder()
            h.approve()
            assertTrue("save failed, so nothing may be sent", f.approveCalls.isEmpty())
            assertTrue(h.flow.value.approvalNotice!!.contains("保存できなかった"))
            assertTrue("the failed save must not load as sendable, was ${fileStore.load("j")}",
                fileStore.load("j") !is PendingApprovalLoad.Present)
            // Reopening the detail (a fresh holder over the same store)
            // must not auto-send the failed operation either.
            val reopened = f.holder()
            assertTrue("reopen must not auto-send a failed save", f.approveCalls.isEmpty())
            assertFalse(reopened.flow.value.approvalPending &&
                reopened.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun failedSaveWithStuckCommitAndSettledFailureSendsNothingAndReopenDoesNotAutoSend() {
        // Mandatories 13/21 (round 14), holder level — the review's
        // exact remaining combination: .recovery write fails,
        // .committed deletion fails, S: escalation write fails, and
        // the marker/body writes recover afterwards (the round-13
        // outer F: re-creation would have succeeded). The failed save
        // must stay unsendable: POST count stays 0 across reopening
        // the detail with a fresh holder.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r14-" + System.nanoTime()).apply { mkdirs() }
        try {
            val fileStore = FileApprovalPendingStore(dir, "scope",
                markerWriteOp = { f, bytes ->
                    when {
                        f.path.endsWith(".recovery") -> false
                        String(bytes, Charsets.UTF_8).startsWith("S:") -> false
                        else -> {
                            val t = java.io.File(f.path + ".tmp")
                            t.writeBytes(bytes); t.renameTo(f)
                        }
                    }
                },
                deleteOp = { f ->
                    if (f.path.endsWith(".committed")) false else f.delete()
                })
            val f = ApproveFixture(fileStore)
            val h = f.holder()
            h.approve()
            assertTrue("save failed, so nothing may be sent", f.approveCalls.isEmpty())
            assertTrue(h.flow.value.approvalNotice!!.contains("保存できなかった"))
            assertTrue("the failed save must not load as sendable, was ${fileStore.load("j")}",
                fileStore.load("j") !is PendingApprovalLoad.Present)
            val reopened = f.holder()
            assertTrue("reopen must not auto-send a failed save", f.approveCalls.isEmpty())
            assertFalse(reopened.flow.value.approvalPending &&
                reopened.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun disarmUnconfirmableSaveSendsNothingAndReopenDoesNotAutoSend() {
        // Mandatories 12/21 (round 16), holder level: the failed-save
        // tombstone's disarm rename fails (the ".disarmed" target is a
        // non-empty directory) AND the confirming re-read of the armed
        // tombstone fails. Rounds 13-15 reported save success here, so
        // the holder sent the POST and a later load classified the
        // actually-sent operation FailedUnsent. Round 16: POST count
        // stays 0, including across a reopen.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r16-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
            aside.mkdirs()
            java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path.endsWith(".failedsave")) throw java.io.IOException("failedsave read fault")
                    f.readBytes()
                })
            val f = ApproveFixture(faultyStore)
            val h = f.holder()
            h.approve()
            assertTrue("save could not confirm its disarm, so nothing may be sent",
                f.approveCalls.isEmpty())
            assertTrue(h.flow.value.approvalNotice!!.contains("保存できなかった"))
            // Reopening with the same faulty store must not auto-send
            // either; and with a healthy store the record is the
            // failed (never sent) save, not a sendable Present.
            val reopened = f.holder()
            assertTrue("reopen must not auto-send", f.approveCalls.isEmpty())
            assertFalse(reopened.flow.value.approvalPending &&
                reopened.flow.value.approved)
            assertTrue("the unconfirmed save must not load as sendable, was " +
                "${FileApprovalPendingStore(dir, "scope").load("j")}",
                FileApprovalPendingStore(dir, "scope").load("j")
                    !is PendingApprovalLoad.Present)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun disarmSecondChannelPublishWithFailingConfirmReadStaysConsistent() {
        // Mandatories 13/21 (round 17), holder level: the disarm
        // rename fails (non-empty ".disarmed" directory), the armed
        // form is confirmed, and the second channel's verified "C:"
        // rewrite publishes — while the FIRST read of the now-"C:"
        // tombstone content fails (round 16's post-publish confirming
        // re-read). Round 16 judged that Unknown, so save() reported
        // failure ("not sent") while the disk was already disarmed:
        // reopening restored Present and the supposedly-unsent
        // approval was auto-sent. Round 17 trusts the write channel's
        // verified publication, so the save's result and the disk
        // state agree: the approval is sent exactly once, as the
        // legitimate send of a successful save, and reopening with a
        // healthy store sends nothing more.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r17-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val fsPath = mainPath.path + ".failedsave"
            val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
            aside.mkdirs()
            java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
            var cReadFailed = false
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == fsPath && !cReadFailed) {
                        val bytes = f.readBytes()
                        if (bytes.size >= 2 && bytes[0] == 'C'.code.toByte() &&
                            bytes[1] == ':'.code.toByte()) {
                            cReadFailed = true
                            throw java.io.IOException("post-publish confirm fault")
                        }
                        bytes
                    } else f.readBytes()
                })
            val f = ApproveFixture(faultyStore)
            val h = f.holder()
            h.approve()
            assertTrue("the fault must actually have fired on the published C: form",
                cReadFailed)
            assertEquals("a save whose disarm publication was verified sends " +
                "exactly the one legitimate POST", 1, f.approveCalls.size)
            assertFalse("the user must not be told the save failed",
                h.flow.value.approvalNotice?.contains("保存できなかった") == true)
            // Reopening with a healthy store must not send again: the
            // operation was settled by its one legitimate send.
            val reopened = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            val h2 = reopened.holder()
            assertTrue("reopen must not auto-send after the settled send",
                reopened.approveCalls.isEmpty())
            assertFalse(h2.flow.value.approvalPending && h2.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun disarmMismatchPublishPlusVerifyReadFailureSendsNothingAndReopenDoesNotAutoSend() {
        // Mandatories 13/21 (round 18), holder level — the round-18
        // review's exact remaining combination: the disarm rename
        // fails, the second channel publishes MISMATCHED bytes, the
        // armed content cannot be restored, AND the confirming re-read
        // of the actual state fails (staged here by failing every read
        // of the mismatched tombstone content). Round 17 judged that
        // Unknown and reported a handled save failure while the armed
        // tombstone was already destroyed: once reads recovered, the
        // record loaded Present and the approval the user was told
        // was never sent was auto-sent on reopen. Round 18
        // re-establishes the armed tombstone before reporting the
        // failure, so POST count stays 0 across reopening.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r18-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val fsPath = mainPath.path + ".failedsave"
            val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
            aside.mkdirs()
            java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == fsPath) {
                        val bytes = f.readBytes()
                        if (bytes.decodeToString() == "opMismatch") {
                            throw java.io.IOException("post-mismatch verify fault")
                        }
                        bytes
                    } else f.readBytes()
                },
                markerWriteOp = { f, bytes ->
                    if (f.path == fsPath) {
                        f.writeBytes("opMismatch".toByteArray()); true
                    } else {
                        val t = java.io.File(f.path + ".tmp")
                        t.writeBytes(bytes); t.renameTo(f)
                    }
                })
            val f = ApproveFixture(faultyStore)
            val h = f.holder()
            h.approve()
            assertTrue("save failed, so nothing may be sent", f.approveCalls.isEmpty())
            assertTrue(h.flow.value.approvalNotice!!.contains("保存できなかった"))
            assertTrue("the failed save must not load as sendable, was " +
                "${FileApprovalPendingStore(dir, "scope").load("j")}",
                FileApprovalPendingStore(dir, "scope").load("j")
                    !is PendingApprovalLoad.Present)
            // Reopening the detail (a fresh holder over the same store)
            // must not auto-send the failed operation either.
            val reopened = f.holder()
            assertTrue("reopen must not auto-send a failed save", f.approveCalls.isEmpty())
            assertFalse(reopened.flow.value.approvalPending &&
                reopened.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun failedUnsentWithOtherOperationsRestrictedTempKeepsSuppressionAndBlocksReject() {
        // Mandatory 19 (round 18), holder level: an unsent F:A and
        // another operation B's RESTRICTED temp co-exist in the store.
        // A is provably unsent, but B's outcome is undetermined.
        // Rounds 13–17 classified the load FailedUnsent(A); the
        // holder's cleanup refused to delete B's temp, the
        // re-classification still read FailedUnsent, and the sheet
        // freed — a competing rejection POST became possible while
        // B's outcome was undetermined. Round 18: the load stays
        // Unreadable while B's restricted temp stands, the holder
        // keeps the suppression, and the rejection is never sent.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r18-19-" + System.nanoTime()).apply { mkdirs() }
        try {
            val fileStore = FileApprovalPendingStore(dir, "scope")
            val mainPath = fileStore.fileFor("j")
            val recordA = PendingApproval("j", "opA", "doc1", 3)
            val restrictedB = PendingApproval("j", "opB", "doc1", 3, stateCheckOnly = true)
            java.io.File(mainPath.path + ".failed").writeBytes(
                ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
            java.io.File(mainPath.path + ".new").writeBytes(
                PendingApprovalRecord.encode(restrictedB))
            assertEquals(PendingApprovalLoad.Unreadable, fileStore.load("j"))
            val f = ApproveFixture(fileStore)
            val h = f.holder()
            assertTrue("suppression must be kept while B's temp stands",
                h.flow.value.approvalPending)
            assertTrue(h.flow.value.approvalUnreadable)
            h.perform(h.agreed(), Write.Reject)
            assertTrue("no competing rejection may be sent", f.rejectCalls.isEmpty())
            assertTrue("no approval may be sent either", f.approveCalls.isEmpty())
            assertTrue("B's restricted temp must survive",
                java.io.File(mainPath.path + ".new").exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun failedSaveChainEndStateWithSurvivingCommitPairDoesNotAutoSend() {
        // Mandatories 13/21-1 (round 19), holder level: the deepest
        // failure-side chain stage. The disarm rename fails, the
        // second channel publishes mismatched bytes whose restoration
        // fails, the confirming re-read fails, the re-arm fails, and
        // in the failure-side chain the commit files' deletions, the
        // S: escalation and the tombstone re-establishment all fail —
        // while the BODY and MARKER deletions succeed. Rounds 14–18
        // left .committed + .recovery standing with nothing against
        // them, so a healthy reopen restored the failed approval as
        // Present and auto-sent it. Round 19 has the chain establish
        // settled-side evidence (.cleared) before those deletions,
        // so the reopen settles the operation instead: POST stays 0.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r19-13-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val fsPath = mainPath.path + ".failedsave"
            val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
            aside.mkdirs()
            java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
            var mismatchPublished = false
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == fsPath && mismatchPublished &&
                        try { f.readBytes().decodeToString() == "opMismatch" }
                        catch (_: Exception) { false }) {
                        throw java.io.IOException("post-mismatch verify fault")
                    } else f.readBytes()
                },
                markerWriteOp = { f, bytes ->
                    val text = String(bytes, Charsets.UTF_8)
                    when {
                        f.path == fsPath && text.startsWith("C:") -> {
                            mismatchPublished = true
                            f.writeBytes("opMismatch".toByteArray()); true
                        }
                        f.path == fsPath && mismatchPublished -> false
                        text.startsWith("S:") -> false
                        else -> {
                            val t = java.io.File(f.path + ".tmp")
                            t.writeBytes(bytes); t.renameTo(f)
                        }
                    }
                },
                writeOp = { f, bytes ->
                    if (mismatchPublished &&
                        (f.path == fsPath || f.path == fsPath + ".tmp")) false
                    else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                },
                deleteOp = { f ->
                    if (f.path.endsWith(".committed") ||
                        f.path.endsWith(".recovery")) false
                    else f.delete()
                })
            val f = ApproveFixture(faultyStore)
            val h = f.holder()
            h.approve()
            assertTrue("the mismatch stage must actually have been reached",
                mismatchPublished)
            assertTrue("save failed, so nothing may be sent", f.approveCalls.isEmpty())
            assertTrue(h.flow.value.approvalNotice!!.contains("保存できなかった"))
            assertTrue("the failed save must not load as sendable, was " +
                "${FileApprovalPendingStore(dir, "scope").load("j")}",
                FileApprovalPendingStore(dir, "scope").load("j")
                    !is PendingApprovalLoad.Present)
            // Reopening the detail (a fresh holder over a healthy
            // store) must not auto-send the failed operation either.
            val reopened = f.holder()
            assertTrue("reopen must not auto-send a failed save", f.approveCalls.isEmpty())
            assertFalse(reopened.flow.value.approvalPending &&
                reopened.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun failedUnsentWithRestrictedTempWrapperReReadFaultsKeepsSuppression() {
        // Mandatory 19 (round 19), holder level: an unsent F:A and
        // another operation B's RESTRICTED temp co-exist, and the
        // temp reads are staged so that the CLASSIFICATION reads
        // obtain B's restricted record while the round-18 load()
        // wrapper's RE-reads fail (reads #2 and #6 of .new). Round 18
        // judged the wrapper's blocking condition from a fresh temp
        // re-read: each failed re-read threw away the restricted-temp
        // fact the classification had just obtained, FailedUnsent(A)
        // came back, the holder's (correctly refused) cleanup was
        // followed by a re-classification that ALSO read FailedUnsent,
        // and the sheet freed for a competing rejection POST while
        // B's outcome was undetermined. Round 19 completes the
        // judgement from the classification's OWN temp sample — no
        // re-read — so the suppression holds end to end.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r19-19-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val tempPath = mainPath.path + ".new"
            val recordA = PendingApproval("j", "opA", "doc1", 3)
            val restrictedB = PendingApproval("j", "opB", "doc1", 3, stateCheckOnly = true)
            java.io.File(mainPath.path + ".failed").writeBytes(
                ("F:" + PendingApprovalRecord.encode(recordA).decodeToString()).toByteArray())
            java.io.File(tempPath).writeBytes(PendingApprovalRecord.encode(restrictedB))
            var tempReads = 0
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == tempPath) {
                        tempReads++
                        if (tempReads == 2 || tempReads == 6) {
                            throw java.io.IOException("wrapper re-read fault")
                        }
                    }
                    f.readBytes()
                })
            assertEquals("the classification itself must stay fail-closed",
                PendingApprovalLoad.Unreadable, faultyStore.load("j"))
            val f = ApproveFixture(faultyStore)
            val h = f.holder()
            assertTrue("suppression must be kept while B's temp stands",
                h.flow.value.approvalPending)
            assertTrue(h.flow.value.approvalUnreadable)
            h.perform(h.agreed(), Write.Reject)
            assertTrue("no competing rejection may be sent", f.rejectCalls.isEmpty())
            assertTrue("no approval may be sent either", f.approveCalls.isEmpty())
            assertTrue("B's restricted temp must survive",
                java.io.File(tempPath).exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun failedSaveChainGuardTransientReadFaultDoesNotAutoSend() {
        // Mandatories 13/21 (round 20), holder level: the round-19
        // holder staging, plus a lone old .cleared=X (evidence gone)
        // whose read fails TRANSIENTLY at the failure-side chain's
        // guarded .cleared write. Rounds 13–19 refused that write on
        // the failed read and completed the body/marker deletions
        // anyway, so the surviving .committed + .recovery pair
        // restored the failed approval as Present on reopen and it
        // could be auto-sent. Round 20 retries the guard's slot read,
        // establishes the settled evidence, and the reopen settles
        // the operation instead: POST stays 0 in both the detail and
        // the fresh-holder reopen. (Round-20 review, optional 1: the
        // reopen uses a healthy-store fixture directly — no healthy
        // load() is interleaved before it, so the reopen's own first
        // classification is what is verified.)
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r20-13-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val fsPath = mainPath.path + ".failedsave"
            val clearedPath = mainPath.path + ".cleared"
            java.io.File(clearedPath).writeBytes("opX".toByteArray())
            val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
            aside.mkdirs()
            java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
            var mismatchPublished = false
            var guardReadFaultFired = false
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == fsPath && mismatchPublished &&
                        try { f.readBytes().decodeToString() == "opMismatch" }
                        catch (_: Exception) { false }) {
                        throw java.io.IOException("post-mismatch verify fault")
                    }
                    if (f.path == clearedPath && mismatchPublished && !guardReadFaultFired) {
                        guardReadFaultFired = true
                        throw java.io.IOException("guard slot read fault")
                    }
                    f.readBytes()
                },
                markerWriteOp = { f, bytes ->
                    val text = String(bytes, Charsets.UTF_8)
                    when {
                        f.path == fsPath && text.startsWith("C:") -> {
                            mismatchPublished = true
                            f.writeBytes("opMismatch".toByteArray()); true
                        }
                        f.path == fsPath && mismatchPublished -> false
                        text.startsWith("S:") -> false
                        else -> {
                            val t = java.io.File(f.path + ".tmp")
                            t.writeBytes(bytes); t.renameTo(f)
                        }
                    }
                },
                writeOp = { f, bytes ->
                    if (mismatchPublished &&
                        (f.path == fsPath || f.path == fsPath + ".tmp")) false
                    else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                },
                deleteOp = { f ->
                    if (f.path.endsWith(".committed") ||
                        f.path.endsWith(".recovery")) false
                    else f.delete()
                })
            val f = ApproveFixture(faultyStore)
            val h = f.holder()
            h.approve()
            assertTrue("the mismatch stage must actually have been reached",
                mismatchPublished)
            assertTrue("the guard's transient read fault must actually have fired",
                guardReadFaultFired)
            assertTrue("save failed, so nothing may be sent", f.approveCalls.isEmpty())
            assertTrue(h.flow.value.approvalNotice!!.contains("保存できなかった"))
            // Settled evidence was established against the surviving
            // pair despite the transient guard fault.
            assertEquals("settled evidence must name the failed operation",
                java.io.File(mainPath.path + ".committed").readText(),
                java.io.File(clearedPath).readText())
            // Reopening with a fresh holder over a HEALTHY store must
            // not auto-send the failed operation either.
            val healthy = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            val reopened = healthy.holder()
            assertTrue("reopen must not auto-send a failed save",
                healthy.approveCalls.isEmpty())
            assertFalse(reopened.flow.value.approvalPending &&
                reopened.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun failedSaveChainGuardReadFaultContinuingDoesNotAutoSend() {
        // Mandatories 13/21 (round 21), holder level: the round-20
        // holder staging, except the old .cleared=X slot's read fault
        // CONTINUES through the whole failure-side chain — both
        // guarded-write attempts are refused on initial AND retry
        // reads, and the tombstone re-arm fails too. Rounds 19/20
        // ended the chain with body + F:A + .committed + .recovery
        // standing, so a healthy reopen restored the failed approval
        // as Present and auto-sent it. Round 21 judges the chain's
        // end state and exhausts the remaining remedies before
        // ending, so neither reopen path — the detail sheet NOR the
        // conversation resume (round-20 review, optional 2) — sends
        // anything.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r21-13-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val fsPath = mainPath.path + ".failedsave"
            val clearedPath = mainPath.path + ".cleared"
            java.io.File(clearedPath).writeBytes("opX".toByteArray())
            val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
            aside.mkdirs()
            java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
            var mismatchPublished = false
            var guardFaultFired = false
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == fsPath && mismatchPublished &&
                        try { f.readBytes().decodeToString() == "opMismatch" }
                        catch (_: Exception) { false }) {
                        throw java.io.IOException("post-mismatch verify fault")
                    }
                    if (f.path == clearedPath && mismatchPublished) {
                        guardFaultFired = true
                        throw java.io.IOException("continuing guard slot read fault")
                    }
                    f.readBytes()
                },
                markerWriteOp = { f, bytes ->
                    val text = String(bytes, Charsets.UTF_8)
                    when {
                        f.path == fsPath && text.startsWith("C:") -> {
                            mismatchPublished = true
                            f.writeBytes("opMismatch".toByteArray()); true
                        }
                        f.path == fsPath && mismatchPublished -> false
                        text.startsWith("S:") -> false
                        else -> {
                            val t = java.io.File(f.path + ".tmp")
                            t.writeBytes(bytes); t.renameTo(f)
                        }
                    }
                },
                writeOp = { f, bytes ->
                    if (mismatchPublished &&
                        (f.path == fsPath || f.path == fsPath + ".tmp")) false
                    else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                },
                deleteOp = { f ->
                    if (f.path.endsWith(".committed") ||
                        f.path.endsWith(".recovery")) false
                    else f.delete()
                })
            val f = ApproveFixture(faultyStore)
            val h = f.holder()
            h.approve()
            assertTrue("the mismatch stage must actually have been reached",
                mismatchPublished)
            assertTrue("the continuing guard fault must actually have fired",
                guardFaultFired)
            assertTrue("save failed, so nothing may be sent", f.approveCalls.isEmpty())
            assertTrue(h.flow.value.approvalNotice!!.contains("保存できなかった"))
            assertTrue("the failed save must not load as sendable, was " +
                "${FileApprovalPendingStore(dir, "scope").load("j")}",
                FileApprovalPendingStore(dir, "scope").load("j")
                    !is PendingApprovalLoad.Present)
            // Detail reopen over a healthy store must not auto-send.
            val healthy = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            val reopened = healthy.holder()
            assertTrue("detail reopen must not auto-send a failed save",
                healthy.approveCalls.isEmpty())
            assertFalse(reopened.flow.value.approvalPending &&
                reopened.flow.value.approved)
            // Conversation resume over a healthy store must not send
            // it either (the second restoration path, verified
            // independently of the detail path).
            val healthy2 = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            healthy2.bareHolder().resumePendingForJobs(listOf("j"))
            assertTrue("conversation resume must not auto-send a failed save",
                healthy2.approveCalls.isEmpty())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun settledMarkerWithRestrictedTempKeepsSuppressionAndBlocksReject() {
        // Mandatory 19 (round 21), holder level: S:X settled evidence
        // stands beside another operation B's restricted temp, with
        // no read fault anywhere. Rounds 12–20 returned None from
        // the S: cleanup exit, so the sheet freed and a competing
        // rejection POST became possible while B's outcome was
        // undetermined. Round 21 blocks the None release (in
        // loadInternal and at the load() wrapper) while B's
        // restricted temp stands.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r21-19-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val tempPath = mainPath.path + ".new"
            val restrictedB = PendingApproval("j", "opB", "doc1", 3, stateCheckOnly = true)
            java.io.File(mainPath.path + ".failed").writeBytes("S:opX".toByteArray())
            java.io.File(tempPath).writeBytes(PendingApprovalRecord.encode(restrictedB))
            val store = FileApprovalPendingStore(dir, "scope")
            assertEquals("the classification itself must stay fail-closed",
                PendingApprovalLoad.Unreadable, store.load("j"))
            val f = ApproveFixture(store)
            val h = f.holder()
            assertTrue("suppression must be kept while B's temp stands",
                h.flow.value.approvalPending)
            assertTrue(h.flow.value.approvalUnreadable)
            h.perform(h.agreed(), Write.Reject)
            assertTrue("no competing rejection may be sent", f.rejectCalls.isEmpty())
            assertTrue("no approval may be sent either", f.approveCalls.isEmpty())
            assertTrue("B's restricted temp must survive",
                java.io.File(tempPath).exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun settledBodyWithRestrictedTempReadFaultKeepsSuppressionAndBlocksReject() {
        // Mandatory 19 (round 22), holder level: a settled body X
        // with S:X stands beside another operation B's restricted
        // temp, and the temp's first read fails transiently. Round
        // 21's None block covered only a KNOWN restricted temp, so
        // the settled body exit released the suppression as None and
        // a competing rejection POST became possible. Round 22
        // blocks in the load() wrapper on an existing-but-unreadable
        // temp, so the sheet stays suppressed and no rejection is
        // sent.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r22-19-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val tempPath = mainPath.path + ".new"
            val recordX = PendingApproval("j", "opX", "doc1", 3)
            val restrictedB = PendingApproval("j", "opB", "doc1", 3, stateCheckOnly = true)
            fun seed() {
                mainPath.writeBytes(PendingApprovalRecord.encode(recordX))
                java.io.File(mainPath.path + ".failed").writeBytes("S:opX".toByteArray())
                java.io.File(tempPath).writeBytes(
                    PendingApprovalRecord.encode(restrictedB))
            }
            fun faultyStore(counter: IntArray) = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == tempPath) {
                        counter[0]++
                        if (counter[0] == 1) {
                            throw java.io.IOException("temp first read fault")
                        }
                    }
                    f.readBytes()
                })
            // Standalone classification, with its own counter.
            seed()
            val standaloneCounter = intArrayOf(0)
            assertEquals("the classification itself must stay fail-closed",
                PendingApprovalLoad.Unreadable, faultyStore(standaloneCounter).load("j"))
            // Holder run, re-seeded, with a fresh counter.
            seed()
            val holderCounter = intArrayOf(0)
            val f = ApproveFixture(faultyStore(holderCounter))
            val h = f.holder()
            assertTrue("suppression must be kept while B's temp stands unread",
                h.flow.value.approvalPending)
            assertTrue(h.flow.value.approvalUnreadable)
            h.perform(h.agreed(), Write.Reject)
            assertTrue("no competing rejection may be sent", f.rejectCalls.isEmpty())
            assertTrue("no approval may be sent either", f.approveCalls.isEmpty())
            assertTrue("B's restricted temp must survive",
                java.io.File(tempPath).exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun settledBodyWithRestrictedTempReadFaultAndUnknownExistenceBlocksReject() {
        // Mandatory 19 (round 23), holder level: the round-22
        // staging, except the temp's EXISTENCE confirmation degrades
        // to Unknown after its first answer and the temp's read
        // fails throughout. Round 22's load() wrapper collapsed a
        // sampling-time existence re-check to a Boolean, so Unknown
        // lifted the None block, the sheet freed, and a competing
        // rejection POST became possible. Round 23 blocks on the
        // ReadFailed fact alone (readRaw returns it exactly when
        // absence was not confirmed), so the suppression stands.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r23-19-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val tempPath = mainPath.path + ".new"
            val recordX = PendingApproval("j", "opX", "doc1", 3)
            val restrictedB = PendingApproval("j", "opB", "doc1", 3, stateCheckOnly = true)
            fun seed() {
                mainPath.writeBytes(PendingApprovalRecord.encode(recordX))
                java.io.File(mainPath.path + ".failed").writeBytes("S:opX".toByteArray())
                java.io.File(tempPath).writeBytes(
                    PendingApprovalRecord.encode(restrictedB))
            }
            fun faultyStore(counter: IntArray) = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == tempPath) {
                        throw java.io.IOException("temp read fault")
                    }
                    f.readBytes()
                },
                existenceOp = { f ->
                    if (f.path == tempPath) {
                        counter[0]++
                        if (counter[0] == 1) true else null
                    } else f.exists()
                })
            // Standalone classification, with its own counter.
            seed()
            val standaloneCounter = intArrayOf(0)
            assertEquals("the classification itself must stay fail-closed",
                PendingApprovalLoad.Unreadable, faultyStore(standaloneCounter).load("j"))
            // Holder run, re-seeded, with a fresh counter.
            seed()
            val holderCounter = intArrayOf(0)
            val f = ApproveFixture(faultyStore(holderCounter))
            val h = f.holder()
            assertTrue("suppression must be kept while B's temp stands " +
                "with unconfirmed existence", h.flow.value.approvalPending)
            assertTrue(h.flow.value.approvalUnreadable)
            h.perform(h.agreed(), Write.Reject)
            assertTrue("no competing rejection may be sent", f.rejectCalls.isEmpty())
            assertTrue("no approval may be sent either", f.approveCalls.isEmpty())
            assertTrue("B's restricted temp must survive",
                java.io.File(tempPath).exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun settledPairCleanupWithRestrictedTempKeepsSuppressionAndBlocksReject() {
        // Mandatory 19 (round 20), holder level: a settled remnant
        // pair for X (.cleared=X + .committed=X) stands beside
        // another operation B's interrupted restricted temp. The
        // first load that cleans X's pair up must NOT release the
        // suppression as None while B's restricted temp stands —
        // rounds 13–19 re-read the temp during that cleanup and
        // judged the None without B, so the sheet freed and a
        // competing rejection POST became possible while B's outcome
        // was undetermined. Round 20 judges from the classification's
        // single temp sample and counts B's restricted temp against
        // the None release. (Round-20 review, optional 2: the
        // standalone classification and the holder run use SEPARATE
        // fault counters, and the disk state is re-seeded between
        // them, so the holder's staging counts from its own
        // syncPending() start.)
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r20-19-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val tempPath = mainPath.path + ".new"
            val restrictedB = PendingApproval("j", "opB", "doc1", 3, stateCheckOnly = true)
            fun seed() {
                java.io.File(mainPath.path + ".cleared").writeBytes("opX".toByteArray())
                java.io.File(mainPath.path + ".committed").writeBytes("opX".toByteArray())
                java.io.File(tempPath).writeBytes(
                    PendingApprovalRecord.encode(restrictedB))
            }
            fun faultyStore(counter: IntArray) = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == tempPath) {
                        counter[0]++
                        if (counter[0] == 2) {
                            throw java.io.IOException("cleanup temp re-read fault")
                        }
                    }
                    f.readBytes()
                })
            // Standalone classification, with its own counter.
            seed()
            val standaloneCounter = intArrayOf(0)
            assertEquals("the classification itself must stay fail-closed",
                PendingApprovalLoad.Unreadable, faultyStore(standaloneCounter).load("j"))
            // Holder run, re-seeded, with a fresh counter.
            seed()
            val holderCounter = intArrayOf(0)
            val f = ApproveFixture(faultyStore(holderCounter))
            val h = f.holder()
            assertTrue("suppression must be kept while B's temp stands",
                h.flow.value.approvalPending)
            assertTrue(h.flow.value.approvalUnreadable)
            h.perform(h.agreed(), Write.Reject)
            assertTrue("no competing rejection may be sent", f.rejectCalls.isEmpty())
            assertTrue("no approval may be sent either", f.approveCalls.isEmpty())
            assertTrue("B's restricted temp must survive",
                java.io.File(tempPath).exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun failedSaveCleanupAfterRecoveryAllowsNewExplicitApproval() {
        // Mandatory 11-1 (round 15): the round-14 stuck state at holder
        // level — the first save fails (nothing is sent), and after
        // storage recovers a fresh holder must be able to carry a NEW
        // explicit approval (new operation_id) all the way to a send.
        // Round 14's cleanup refused on the surviving commit evidence
        // forever, so the reopened sheet freed visually but approve()
        // could never proceed. (This also strengthens the round-14
        // optional-3 assertion: not merely "no auto-POST", but "a new
        // explicit approval DOES post after recovery".)
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r15-" + System.nanoTime()).apply { mkdirs() }
        try {
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                markerWriteOp = { f, bytes ->
                    when {
                        f.path.endsWith(".recovery") -> false
                        String(bytes, Charsets.UTF_8).startsWith("S:") -> false
                        else -> {
                            val t = java.io.File(f.path + ".tmp")
                            t.writeBytes(bytes); t.renameTo(f)
                        }
                    }
                },
                deleteOp = { f ->
                    if (f.path.endsWith(".committed")) false else f.delete()
                })
            val f1 = ApproveFixture(faultyStore)
            val h1 = f1.holder()
            h1.approve()
            assertTrue("save failed, so nothing may be sent", f1.approveCalls.isEmpty())
            assertTrue(h1.flow.value.approvalNotice!!.contains("保存できなかった"))
            // Storage recovered: a fresh holder over a healthy store on
            // the same directory. The user approves again explicitly.
            val f2 = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            // Round 16 (optional 2): capture the FAILED operation's id
            // now, before the new approval replaces its record.
            val failedOp = (faultyStore.load("j") as? PendingApprovalLoad.FailedUnsent)
                ?.record?.operationId
            assertTrue("the failed operation's id must be recoverable for comparison",
                failedOp != null)
            val h2 = f2.holder()
            assertFalse("the failed save must not suppress the sheet forever",
                h2.flow.value.approvalPending)
            h2.approve()
            assertEquals("the new explicit approval must be sent exactly once",
                1, f2.approveCalls.size)
            assertTrue("the new operation must use a fresh operation_id " +
                "(the failed operation was $failedOp)",
                f2.approveCalls[0] != failedOp)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun priorRemnantlessFailedSaveDoesNotShadowLaterRemnantCleanup() {
        // Mandatory 11-3 (round 25): TWO witnessed failed saves for
        // the same job in one process. The FIRST (A) fails at the
        // recovery write, before any commit channel — it leaves no
        // remnant at all (body + F: marker, which the normal
        // FailedUnsent cleanup removes), but its registry entry
        // stays. The SECOND (B) fails into the round-24 remnant
        // shape (opMismatch + lone .committed=B). Round 24's
        // job-level registry lookup returned only the FIRST entry,
        // so every cleanup attempt asked the store for A, was
        // refused on the .committed mismatch, and never reached B —
        // the job stayed suppressed forever even though B's witness
        // knowledge was registered and storage had recovered.
        // Round 25 scans every registration for the job: A's stale
        // entry does not block B's cleanup, and once the job reads
        // None the stale entry is dropped.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r25-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val fsPath = mainPath.path + ".failedsave"
            val clearedPath = mainPath.path + ".cleared"
            val failedPath = mainPath.path + ".failed"
            // --- Operation A: the recovery write fails after the
            // body is published, before any commit channel — the
            // save fails with body + F: marker standing, which
            // classifies FailedUnsent (never a remnant shape: no
            // .committed, no tombstone mismatch). Its registry
            // entry stays, because the holder's immediate remnant
            // cleanup only erases the lone-.committed shape and the
            // job does not read None.
            val markerFailingStore = FileApprovalPendingStore(dir, "scope",
                markerWriteOp = { f, bytes ->
                    val text = String(bytes, Charsets.UTF_8)
                    when {
                        f.path == mainPath.path + ".recovery" -> false
                        f.path == failedPath && text.startsWith("C:") -> false
                        f.path == mainPath.path + ".committed" -> false
                        else -> {
                            val t = java.io.File(f.path + ".tmp")
                            t.writeBytes(bytes); t.renameTo(f)
                        }
                    }
                })
            val fA = ApproveFixture(markerFailingStore)
            val hA = fA.holder()
            hA.approve()
            assertTrue("A's save failed, so nothing may be sent",
                fA.approveCalls.isEmpty())
            val opA = (markerFailingStore.load("j") as? PendingApprovalLoad.FailedUnsent)
                ?.record?.operationId
            assertTrue("A must classify FailedUnsent (body + F: " +
                "marker, no remnant), was ${markerFailingStore.load("j")}", opA != null)
            assertFalse("A must leave no .committed behind",
                java.io.File(mainPath.path + ".committed").exists())
            // --- Operation B: the round-24 remnant shape. The
            // .cleared=opX tombstone and the disarm blocker are
            // staged only AFTER B's holder has opened (its opening
            // cleanup erases A's FailedUnsent record, and would
            // drop a foreign .cleared whose evidence is gone) —
            // they must be in place when B's SAVE runs, which is
            // what approve() triggers.
            var mismatchPublished = false
            var bodyDeleteAttempts = 0
            var bodyDeleted = false
            var markerFaultFired = false
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == fsPath && mismatchPublished &&
                        try { f.readBytes().decodeToString() == "opMismatch" }
                        catch (_: Exception) { false }) {
                        throw java.io.IOException("post-mismatch verify fault")
                    }
                    if (f.path == clearedPath && mismatchPublished) {
                        throw java.io.IOException("continuing guard slot read fault")
                    }
                    if (f.path == failedPath && bodyDeleted && !markerFaultFired) {
                        markerFaultFired = true
                        throw java.io.IOException("marker read fault right after body deletion")
                    }
                    f.readBytes()
                },
                markerWriteOp = { f, bytes ->
                    val text = String(bytes, Charsets.UTF_8)
                    when {
                        f.path == fsPath && text.startsWith("C:") -> {
                            mismatchPublished = true
                            f.writeBytes("opMismatch".toByteArray()); true
                        }
                        f.path == fsPath && mismatchPublished -> false
                        text.startsWith("S:") -> false
                        else -> {
                            val t = java.io.File(f.path + ".tmp")
                            t.writeBytes(bytes); t.renameTo(f)
                        }
                    }
                },
                writeOp = { f, bytes ->
                    if (mismatchPublished &&
                        (f.path == fsPath || f.path == fsPath + ".tmp" ||
                            f.path == failedPath)) false
                    else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                },
                deleteOp = { f ->
                    when {
                        f.path.endsWith(".committed") -> false
                        // The staged body-deletion failures count
                        // only B's own save (post-mismatch): A's
                        // FailedUnsent cleanup at this holder's
                        // opening deletes A's body through the same
                        // seam and must not consume the staging.
                        f.path == mainPath.path && mismatchPublished -> {
                            bodyDeleteAttempts++
                            if (bodyDeleteAttempts <= 3) false
                            else {
                                val deleted = f.delete()
                                if (deleted) bodyDeleted = true
                                deleted
                            }
                        }
                        else -> f.delete()
                    }
                })
            val fB = ApproveFixture(faultyStore)
            val hB = fB.holder()
            java.io.File(clearedPath).writeBytes("opX".toByteArray())
            val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
            aside.mkdirs()
            java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
            hB.approve()
            assertTrue("B's save failed, so nothing may be sent",
                fB.approveCalls.isEmpty())
            assertTrue("the mismatch stage must actually have been reached",
                mismatchPublished)
            val opB = java.io.File(mainPath.path + ".committed").readText()
            assertTrue("B must be a different operation than A",
                opB != opA)
            assertEquals("opMismatch", java.io.File(fsPath).readText())
            assertEquals(PendingApprovalLoad.Unreadable,
                FileApprovalPendingStore(dir, "scope").load("j"))
            // --- Storage recovered: a fresh holder must clean B's
            // remnant despite A's earlier registration, and free
            // the job for a new explicit approval.
            val f2 = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            val h2 = f2.holder()
            assertFalse("B's remnant must be cleaned even though A's " +
                "remnant-less registration came first",
                h2.flow.value.approvalPending)
            assertEquals(PendingApprovalLoad.None,
                FileApprovalPendingStore(dir, "scope").load("j"))
            h2.approve()
            assertEquals("the new explicit approval must be sent exactly once",
                1, f2.approveCalls.size)
            assertTrue("the new operation must use a fresh operation_id " +
                "(A was $opA, B was $opB)",
                f2.approveCalls[0] != opA && f2.approveCalls[0] != opB)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun holderDoesNotCallMarkRestrictedWhenReloadShowsDifferentOperation() {
        // Optional 1 (round 13): the store-level refusal of the
        // alternative restriction save is also verified through the
        // real holder — after a fingerprint_mismatch, when the holder's
        // verification load confirms a DIFFERENT operation's Present,
        // markRestricted must not be called at all (round 12 holder
        // fix), so the other operation's evidence cannot be hidden.
        var mismatchSeen = false
        var markRestrictedCalls = 0
        val counting = object : ApprovalPendingStore {
            val mem = MemoryApprovalPendingStore()
            override fun load(jobId: String): PendingApprovalLoad =
                if (mismatchSeen) PendingApprovalLoad.Present(
                    PendingApproval(jobId, "opB", "doc1", 3))
                else mem.load(jobId)
            override fun save(record: PendingApproval): Boolean =
                if (record.stateCheckOnly) false else mem.save(record)
            override fun clear(jobId: String, operationId: String) = mem.clear(jobId, operationId)
            override fun markRestricted(record: PendingApproval): Boolean {
                markRestrictedCalls++
                return true
            }
        }
        val f = ApproveFixture(counting)
        f.approveResponse = { mismatchSeen = true; conflict("fingerprint_mismatch") }
        val h = f.holder()
        h.approve()
        assertEquals(1, f.approveCalls.size) // only the original send
        assertEquals("markRestricted must not run over another operation's Present",
            0, markRestrictedCalls)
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

    @Test fun post409RefetchApplyingDetailBeforeReopenGetRestoresSuppression() {
        // Mandatory 5-2 (round 10 regression table): A is in flight; the
        // same job is reopened (GET② starts and stays in flight); A's
        // approval_target_changed 409 arrives and its refetch GET③
        // applies a NON-terminating detail (same target, still
        // waiting_approval) BEFORE GET② returns. Round 9 applied GET③
        // outside readDetail() without syncPending, so the sheet showed
        // approvalPending=false while A's record was still
        // unconfirmed — a tap minted operation B over it (and reject
        // was re-enabled). Round 10: applying GET③ re-syncs the
        // unconfirmed state, and GET②'s later stale discard cannot
        // lift it either.
        val f = ApproveFixture()
        val replyA = CompletableDeferred<ApiResult<ApproveReceipt>>()
        var approveCount = 0
        f.approveResponse = {
            if (++approveCount == 1) replyA.await()
            else ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200)
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val h = f.holder(scope) // GET① applies the default detail
        h.approve() // A saved and sent; its response is still in flight
        assertEquals(1, f.approveCalls.size)
        val opA = f.approveCalls.single()
        // Reopen the same job: open() resets the sheet flags and starts
        // GET②, which stays in flight behind a deferred.
        val get2 = CompletableDeferred<ApiResult<JobDetail>>()
        f.detailQueue.add { get2.await() } // GET②
        f.detailQueue.add { ApiResult.Ok(f.detailNow(), 200) } // GET③ (post-409 refetch)
        h.open("j")
        assertFalse(h.flow.value.approvalPending) // reset by the reopen
        // A's 409 arrives; GET③ runs and applies the non-terminating
        // detail first.
        replyA.complete(conflict("approval_target_changed"))
        assertEquals("j", h.flow.value.detail!!.job.id)
        assertTrue("GET③ must restore the unconfirmed state, sheet was ${h.flow.value}",
            h.flow.value.approvalPending)
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        // Neither a new approval (operation B) nor a rejection may go out.
        h.approve()
        assertEquals(listOf(opA), f.approveCalls)
        h.perform(h.flow.value.detail!!.job.target(), Write.Reject)
        assertTrue(f.rejectCalls.isEmpty())
        // GET② finally returns and is discarded as stale; suppression stays.
        get2.complete(ApiResult.Ok(f.detailNow(), 200))
        assertTrue(h.flow.value.approvalPending)
        assertEquals(listOf(opA), f.approveCalls)
        scope.cancel()
    }

    @Test fun loneCommitEvidenceRecoversAndResendsSameOperationOnReopen() {
        // Mandatory 21 (round 11 regression table): A's save committed
        // and its POST response was lost; the body and the marker file
        // were then lost too, leaving a lone commit channel. Before
        // round 11 this loaded Unreadable forever: no resend, no manual
        // re-check, no termination outcome was reachable from a fresh
        // process. The recovery copy written at the commit point now
        // restores the record, so reopening resends the SAME
        // operation_id and the success response settles it (§5 (a)).
        val dir = java.nio.file.Files.createTempDirectory("u28-r21").toFile()
        val fileStore = FileApprovalPendingStore(dir, "scope")
        val recordA = PendingApproval("j", "opA", "doc1", 3)
        assertTrue(fileStore.save(recordA))
        assertTrue(fileStore.fileFor("j").delete())
        assertTrue(java.io.File(fileStore.fileFor("j").path + ".failed").delete())
        assertEquals(PendingApprovalLoad.Present(recordA), fileStore.load("j"))
        val f = ApproveFixture(store = fileStore)
        f.approveResponse = { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
        val h = f.holder() // reopening the detail auto-resends the SAME operation_id
        assertEquals(listOf("opA"), f.approveCalls)
        assertEquals(PendingApprovalLoad.None, fileStore.load("j"))
        assertTrue(h.flow.value.approved)
        dir.deleteRecursively()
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
        var binding: ProjectBinding = ProjectBinding.Unknown // first binding GET fails
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val driver = ApprovalRecoveryDriver(scope,
            fetchProjectId = { binding },
            holderFor = { f.bareHolder(scope) })
        driver.onSyncSuccess(listOf("j"))
        assertTrue(f.approveCalls.isEmpty()) // binding failed: nothing sent, request stays armed
        binding = ProjectBinding.Known("project") // connectivity is back; the next sync success retries
        driver.onSyncSuccess(listOf("j"))
        assertEquals(listOf("op-driver"), f.approveCalls)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        driver.onSyncSuccess(listOf("j")) // settled: nothing more
        assertEquals(1, f.approveCalls.size)
    }

    // ---- Review follow-up 3: driver in-flight sync (mandatory 4-1) ----

    @Test fun syncSuccessDuringFailedBindingFetchIsRetriedWithoutAnotherSync() {
        // Mandatory 4-1 regression: a sync success arrives WHILE the
        // project-binding GET is in flight; that GET then fails (the
        // earlier conversation GET timing out after connectivity came
        // back). The driver must retry the fetch from the remembered sync
        // success — no further sync event exists in a quiet conversation.
        val f = ApproveFixture()
        assertTrue(f.store.save(PendingApproval("j", "op-driver2", "doc1", 3)))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val firstFetch = CompletableDeferred<ProjectBinding>()
        var fetches = 0
        lateinit var driver: ApprovalRecoveryDriver
        driver = ApprovalRecoveryDriver(scope,
            fetchProjectId = {
                fetches++
                if (fetches == 1) firstFetch.await()
                else ProjectBinding.Known("project")
            },
            holderFor = { f.bareHolder(scope) })
        driver.onSyncSuccess(listOf("j")) // starts fetch #1 (suspended)
        driver.onSyncSuccess(listOf("j")) // sync success DURING the fetch
        assertTrue(f.approveCalls.isEmpty())
        firstFetch.complete(ProjectBinding.Unknown) // the in-flight GET fails late
        // The during-fetch sync success alone drives the retry and resume.
        assertEquals(2, fetches)
        assertEquals(listOf("op-driver2"), f.approveCalls)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
    }

    @Test fun jobIdsAccumulateAcrossSyncsWhileBindingIsPending() {
        // Mandatory 4-2 (driver side): a target seen on an early sync must
        // not be dropped when a later sync's snapshot no longer contains
        // it (per-page job_snapshot replacement).
        val f = ApproveFixture()
        assertTrue(f.store.save(PendingApproval("j", "op-driver3", "doc1", 3)))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val gate = CompletableDeferred<ProjectBinding>()
        var fetches = 0
        val driver = ApprovalRecoveryDriver(scope,
            fetchProjectId = { fetches++; if (fetches == 1) gate.await() else ProjectBinding.Known("project") },
            holderFor = { f.bareHolder(scope) })
        driver.onSyncSuccess(listOf("j")) // target present on this sync
        driver.onSyncSuccess(listOf("other")) // later sync no longer lists it
        gate.complete(ProjectBinding.Known("project"))
        assertEquals(listOf("op-driver3"), f.approveCalls)
    }

    @Test fun verifiedProjectlessBindingIsNotRefetchedOnEverySync() {
        // Optional 1: project_id: null verified from the server is a final
        // answer, not a fetch failure — no repeated recovery GETs.
        var fetches = 0
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val driver = ApprovalRecoveryDriver(scope,
            fetchProjectId = { fetches++; ProjectBinding.Known(null) },
            holderFor = { error("no holder for a project-less conversation") })
        driver.onSyncSuccess(listOf("j"))
        driver.onSyncSuccess(listOf("j"))
        driver.onSyncSuccess(emptyList())
        assertEquals(1, fetches)
    }

    // ---- Review follow-up 3: stale detail GETs (mandatory 7) ----

    @Test fun staleGetStartedBeforeApprovalSuccessCannotRewindDetail() {
        // Mandatory 7 regression, GET-vs-GET reverse order:
        // ① a refetch GET starts while the POST is in flight and is delayed
        //    (it carries the pre-approval waiting_approval detail),
        // ② the POST succeeds and its own refetch GET returns completed,
        // ③ the delayed GET① arrives last — it must NOT rewind the sheet.
        val f = ApproveFixture()
        val h = f.holder()
        val post = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveResponse = { post.await() }
        h.approve()
        assertTrue(h.flow.value.approving)
        val waitingDetail = f.detailNow() // GET①'s payload: pre-approval state
        val get1 = CompletableDeferred<ApiResult<JobDetail>>()
        f.detailQueue.add { get1.await() } // GET① (from reread)
        f.detailQueue.add { ApiResult.Ok(f.detailNow(), 200) } // GET② (post-success refetch)
        h.reread() // starts GET①, which stays in flight
        f.status = "completed" // the server state GET② will observe
        post.complete(ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200))
        // Success settled and GET② applied the completed detail.
        assertTrue(h.flow.value.approved)
        assertEquals("completed", h.flow.value.detail!!.job.status)
        get1.complete(ApiResult.Ok(waitingDetail, 200)) // GET① arrives last
        assertEquals("completed", h.flow.value.detail!!.job.status)
        assertTrue(h.flow.value.approved)
        assertFalse(h.flow.value.approvalPending)
    }

    @Test fun staleGetAfterTargetChangedCannotResurrectExpiredTarget() {
        // Mandatory 7 regression: a GET started before the
        // approval_target_changed 409, arriving after the post-409 refetch
        // proved the target expired, must not bring the expired target (or
        // an enabled approve) back.
        val f = ApproveFixture()
        val h = f.holder()
        val post = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveResponse = { post.await() }
        h.approve()
        val staleDetail = f.detailNow() // old, still-valid target
        val get1 = CompletableDeferred<ApiResult<JobDetail>>()
        f.detailQueue.add { get1.await() } // GET① (from reread)
        f.detailQueue.add { ApiResult.Ok(f.detailNow(), 200) } // post-409 refetch
        h.reread() // GET① in flight
        f.targetField = ApprovalTargetField.ExplicitNull // target expired server-side
        post.complete(conflict("approval_target_changed"))
        // The 409 handler's refetch proved expiry and ended the record.
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertEquals(ApprovalTargetField.ExplicitNull,
            h.flow.value.detail!!.job.verified_approval_target)
        get1.complete(ApiResult.Ok(staleDetail, 200)) // GET① arrives last
        assertEquals(ApprovalTargetField.ExplicitNull,
            h.flow.value.detail!!.job.verified_approval_target)
        assertNull(verifiedTarget(h.flow.value.detail!!, "project"))
        assertFalse(h.flow.value.approvalPending)
    }

    // ---- Review follow-up 3: restriction across holders (mandatory 6) ----

    @Test fun fingerprintRestrictionSurvivesHolderRecreationWhenRestrictedSaveFails() {
        // Mandatory 6 regression: the restricted SAVE fails, but the
        // store's independent restriction channel persists it. A NEW
        // holder (board re-entry) and the conversation route must both
        // reconcile-only, never resend — and the record must not vanish.
        val backing = MemoryApprovalPendingStore()
        val failingRestrictedSave = object : ApprovalPendingStore {
            override fun load(jobId: String) = backing.load(jobId)
            override fun save(record: PendingApproval) =
                if (record.stateCheckOnly) false else backing.save(record)
            override fun clear(jobId: String, operationId: String) = backing.clear(jobId, operationId)
            override fun markRestricted(record: PendingApproval) = backing.markRestricted(record)
        }
        val f = ApproveFixture(failingRestrictedSave)
        f.approveResponse = { conflict("fingerprint_mismatch") }
        val s = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val first = f.holder(s); first.approve()
        assertEquals(1, f.approveCalls.size)
        val stored = (backing.load("j") as PendingApprovalLoad.Present).record
        assertTrue(stored.stateCheckOnly) // restriction persisted via the side channel
        s.cancel()
        // A brand-new holder over the same store (holder recreation).
        val next = f.holder()
        assertEquals(1, f.approveCalls.size) // reopening did NOT resend
        assertTrue(next.flow.value.approvalPending)
        next.recheckApproval()
        assertEquals(1, f.approveCalls.size)
        // The conversation route on yet another holder: reconcile only.
        val headless = f.bareHolder()
        headless.resumePendingForJobs(listOf("j"))
        assertEquals(1, f.approveCalls.size)
        assertTrue(backing.load("j") is PendingApprovalLoad.Present)
    }

    @Test fun restrictedRecordSurvivesMainFileLossAndReopenOnSameHolder() {
        // Mandatory 6, None sub-case: during the restriction update the
        // main file was deleted (mandatory-5 mismatch branch). The
        // restriction sidecar revives the record as state-check-only, so a
        // reopen on the SAME holder keeps suppression instead of the
        // open()-time reset silently lifting it.
        val dir = java.nio.file.Files.createTempDirectory("u28-restricted").toFile()
        try {
            val fileStore = FileApprovalPendingStore(dir, "scope")
            val f = ApproveFixture(fileStore)
            f.approveResponse = { conflict("fingerprint_mismatch") }
            val h = f.holder(); h.approve()
            assertEquals(1, f.approveCalls.size)
            // Simulate the main file having been lost in the failed update.
            assertTrue(fileStore.fileFor("j").delete())
            assertTrue(fileStore.load("j") is PendingApprovalLoad.Present)
            h.open("j") // reopen: must reconcile only, never resend
            assertEquals(1, f.approveCalls.size)
            assertTrue(h.flow.value.approvalPending)
            val loaded = (fileStore.load("j") as PendingApprovalLoad.Present).record
            assertTrue(loaded.stateCheckOnly)
        } finally {
            dir.deleteRecursively()
        }
    }

    // ---- Review follow-up 3: settled clear lag (mandatory 9) ----

    private fun faultyReadStore(dir: java.io.File, fault: () -> Boolean) =
        FileApprovalPendingStore(dir, "scope", readOp = { file ->
            // Only the main record file faults (its name is exactly the
            // bare hash name, no suffix); temp/sidecar/marker reads keep
            // working so save-verification stages stay meaningful.
            if (fault() && file.name.matches(Regex("pending-approval-v1-[0-9a-f]+")))
                throw java.io.IOException("read fault")
            file.readBytes()
        })

    @Test fun settledSuccessDoesNotResurfaceAsUnconfirmedWhileReadFaultLasts() {
        // Mandatory 9 regression (success): the read fault starts before
        // the save's read-back (save still commits at the rename), lasts
        // through the success settlement's clear(), then recovers. The
        // settled operation must never come back as unconfirmed.
        val dir = java.nio.file.Files.createTempDirectory("u28-settled-ok").toFile()
        try {
            var fault = false
            val f = ApproveFixture(faultyReadStore(dir) { fault })
            val h = f.holder()
            fault = true // fault active from save read-back through clear()
            h.approve()
            assertEquals(1, f.approveCalls.size)
            assertTrue(h.flow.value.approved)
            assertFalse(h.flow.value.approvalPending) // not resurrected by the post-success refetch
            fault = false // reads recover
            h.reread()
            assertFalse(h.flow.value.approvalPending)
            assertTrue(h.flow.value.approved)
            assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun settledDefinitiveRejectionDoesNotResurfaceAsUnconfirmedWhileReadFaultLasts() {
        // Mandatory 9 regression (definitive rejection): same fault
        // window; after recovery the suppression must stay lifted and a
        // genuinely new approval must be possible.
        val dir = java.nio.file.Files.createTempDirectory("u28-settled-ng").toFile()
        try {
            var fault = false
            val f = ApproveFixture(faultyReadStore(dir) { fault })
            f.approveResponse = { conflict("member_not_nominatable") }
            val h = f.holder()
            fault = true
            h.approve()
            assertEquals(1, f.approveCalls.size)
            assertFalse(h.flow.value.approvalPending)
            fault = false
            h.reread()
            assertFalse(h.flow.value.approvalPending) // suppression stays lifted
            assertEquals(PendingApprovalLoad.None, f.store.load("j"))
            // A new approval (new operation_id) is sendable again.
            f.approveResponse = { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
            h.approve()
            assertEquals(2, f.approveCalls.size)
            assertNotEquals(f.approveCalls[0], f.approveCalls[1])
            assertTrue(h.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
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

    // ---- Review follow-up 4: per-job barriers (mandatory 7/10) ----

    @Test fun crossJobLateGetsDoNotRewindAnotherJobsBarrier() {
        // Mandatory 7 regression, the exact cross-job interleaving:
        // ① A's post-409 detail GET starts (seq low) and is delayed,
        // ② B is opened, B's approval POST starts, B's older GET① starts,
        // ③ B's POST succeeds and its refetch GET② applies `completed`
        //    (B's barrier is now at GET①'s sequence),
        // ④ A's old post-409 GET finally arrives — with a single global
        //    barrier it ASSIGNED the barrier back down to its own low
        //    sequence, after which ⑤ B's stale GET① passed the barrier
        //    and rewound B's sheet to waiting_approval.
        // Per-job monotonic barriers: A's settlement touches only A.
        val f = MultiApproveFixture()
        val h = f.holder()
        val postB = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveHandler = { id, _ ->
            if (id == "a") conflict("invalid_state") else postB.await()
        }
        h.open("a")
        val getA409 = CompletableDeferred<ApiResult<JobDetail>>()
        f.queueDetail("a") { getA409.await() } // A's post-409 GET, delayed
        h.approve() // A: POST 409 -> handler starts the delayed GET
        assertEquals(listOf("a"), f.approveCalls.map { it.first })
        // B: open, approve (POST in flight), then the older GET① via reread.
        h.open("b")
        val waitingB = f.detailNow("b") // GET①'s payload: pre-approval state
        val getB1 = CompletableDeferred<ApiResult<JobDetail>>()
        f.queueDetail("b") { getB1.await() } // GET① (reread), delayed
        f.queueDetail("b") { ApiResult.Ok(f.detailNow("b"), 200) } // GET② (post-success)
        h.approve()
        h.reread() // starts GET①
        f.statuses["b"] = "completed"
        postB.complete(ApiResult.Ok(ApproveReceipt("completed", "b", "succ-b"), 200))
        assertTrue(h.flow.value.approved)
        assertEquals("completed", h.flow.value.detail!!.job.status)
        // ④ A's old post-409 GET arrives (A ended terminally server-side).
        f.statuses["a"] = "completed"
        getA409.complete(ApiResult.Ok(f.detailNow("a"), 200))
        assertEquals(PendingApprovalLoad.None, f.store.load("a")) // A's own record ended
        assertEquals("completed", h.flow.value.detail!!.job.status) // B untouched
        // ⑤ B's stale GET① arrives last: B's barrier must still reject it.
        getB1.complete(ApiResult.Ok(waitingB, 200))
        assertEquals("completed", h.flow.value.detail!!.job.status)
        assertTrue(h.flow.value.approved)
        assertFalse(h.flow.value.approvalPending)
    }

    @Test fun jobAApprovalSuccessDoesNotInvalidateJobBFirstGet() {
        // Mandatory 10 regression: B is opened while A's approve POST is
        // still in flight, and B's FIRST detail GET is delayed. A's success
        // then arrives first. With a global barrier raised to the shared
        // fetch counter, B's healthy GET was discarded and the sheet hung
        // in the loading state forever; per-job barriers leave B's GET
        // alone.
        val f = MultiApproveFixture()
        val h = f.holder()
        h.open("a")
        val postA = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveHandler = { _, _ -> postA.await() }
        h.approve()
        val getB = CompletableDeferred<ApiResult<JobDetail>>()
        f.queueDetail("b") { getB.await() } // B's first GET, delayed
        h.open("b")
        assertNull(h.flow.value.detail)
        postA.complete(ApiResult.Ok(ApproveReceipt("completed", "a", "succ-a"), 200))
        assertEquals(PendingApprovalLoad.None, f.store.load("a")) // A settled
        assertNull(h.flow.value.detail) // B's GET still in flight, not discarded yet
        getB.complete(ApiResult.Ok(f.detailNow("b"), 200))
        assertEquals("b", h.flow.value.detail!!.job.id)
        assertNull(h.flow.value.detailError)
    }

    // ---- Review follow-up 4: sheet/internal suppression sync (mandatory 9-1) ----

    @Test fun definitiveRejectionAfterUnreadableRefetchStillAllowsRejection() {
        // Mandatory 9-1 regression: while the approve POST is in flight, a
        // refetch hits a store read fault and sets the internal
        // pendingUnreadable suppression. The definitive rejection then
        // settles the record (its internal refetch still faults, so the
        // sheet is settled via the settled-operation path). The sheet
        // shows rejection enabled — the internal flag must agree, or
        // perform() silently swallows the user's rejection.
        val dir = java.nio.file.Files.createTempDirectory("u28-sync91").toFile()
        try {
            var fault = false
            val f = ApproveFixture(faultyReadStore(dir) { fault })
            val post = CompletableDeferred<ApiResult<ApproveReceipt>>()
            f.approveResponse = { post.await() }
            val h = f.holder()
            fault = true
            h.approve() // save commits at the rename; POST in flight
            assertEquals(1, f.approveCalls.size)
            h.reread() // GET succeeds, store load is Unreadable under the fault
            assertTrue(h.flow.value.approvalUnreadable)
            post.complete(conflict("member_not_nominatable")) // definitive rejection
            assertFalse(h.flow.value.approvalPending)
            assertFalse(h.flow.value.approvalUnreadable)
            // The rejection the sheet offers must actually be sent.
            h.perform(h.flow.value.detail!!.job.target(), Write.Reject)
            assertEquals(1, f.rejectCalls.size)
        } finally {
            dir.deleteRecursively()
        }
    }

    // ---- Review follow-up 4: failed save recovery (mandatory 11) ----

    @Test fun failedSaveRecoveryAllowsNewExplicitOperationsAfterRestart() {
        // Mandatory 11 regression, end to end: the first approval's save
        // fails (content mismatch after the rename, deletions refused) so
        // approve is never sent. After the fault clears and the app
        // restarts (fresh store + fresh holder over the same directory),
        // the failed operation must NOT be auto-sent, must NOT suppress
        // the job forever, and the user's NEW explicit rejection and
        // approval must both go through.
        val dir = java.nio.file.Files.createTempDirectory("u28-unsent").toFile()
        try {
            var renames = 0
            var mainReads = 0
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                renameOp = { from, to ->
                    renames++
                    if (renames == 1) from.renameTo(to) else false
                },
                readOp = { file ->
                    // Only reads of an EXISTING main file count (round 7:
                    // save() classifies the prior state first, and its
                    // read of the still-absent body must not consume the
                    // mismatching read-back).
                    if (file.exists() && file.name.matches(Regex("pending-approval-v1-[0-9a-f]+"))) {
                        mainReads++
                        if (mainReads == 1) byteArrayOf(9, 9, 9) // mismatching read-back
                        else file.readBytes()
                    } else file.readBytes()
                },
                deleteOp = { false })
            val f1 = ApproveFixture(faultyStore)
            val h1 = f1.holder()
            h1.approve()
            assertTrue(f1.approveCalls.isEmpty()) // save failed: nothing was sent
            assertFalse(h1.flow.value.approvalPending)
            // Restart with healthy storage over the same directory.
            val f2 = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            val h2 = f2.holder() // reopening must NOT auto-send the failed op
            assertTrue(f2.approveCalls.isEmpty())
            assertFalse(h2.flow.value.approvalPending)
            assertFalse(h2.flow.value.approvalUnreadable)
            // A new explicit rejection is possible…
            h2.perform(h2.flow.value.detail!!.job.target(), Write.Reject)
            assertEquals(1, f2.rejectCalls.size)
            // …and a new explicit approval (fresh operation_id) is too.
            // Optional follow-up: rejection and approval are verified from
            // SEPARATE equivalent recovered states — in the real Worker a
            // successful rejection makes the job `cancelled`, so approving
            // the same sheet afterwards would not be a valid sequence.
            val f3 = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            val h3 = f3.holder()
            assertTrue(f3.approveCalls.isEmpty())
            h3.approve()
            assertEquals(1, f3.approveCalls.size)
            assertTrue(h3.flow.value.approved)
            assertEquals(PendingApprovalLoad.None, f3.store.load("j"))
        } finally {
            dir.deleteRecursively()
        }
    }

    // ---- Review follow-up 5: rounds for mandatories 5/6/7/9/11/12 ----

    @Test fun stalePost409GetDoesNotOverwriteNewerManualGet() {
        // Mandatory 7, round 5: the post-409 GET (started first) is
        // delayed; meanwhile the user rejects the job on Web and a manual
        // Android GET already applied the resulting `cancelled` detail.
        // When the stale post-409 GET finally arrives with its older
        // waiting_approval / explicit-null payload, it must neither
        // overwrite the newer detail nor terminate the record on stale
        // evidence.
        val f = ApproveFixture()
        val h = f.holder()
        // Capture the stale payload (waiting + explicit null target).
        f.targetField = ApprovalTargetField.ExplicitNull
        val stale = f.detailNow()
        f.targetField = ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "doc1", 3))
        val get409 = CompletableDeferred<ApiResult<JobDetail>>()
        f.detailQueue.add { get409.await() } // the post-409 GET, delayed
        f.approveResponse = { conflict("approval_target_changed") }
        h.approve() // POST -> 409 -> post-409 GET starts and stalls
        assertEquals(1, f.approveCalls.size)
        // Web rejection lands; the manual Android GET applies `cancelled`.
        // The Worker returns verified_approval_target explicitly (null)
        // for every non-waiting_approval status, so the fixture uses
        // ExplicitNull here — Absent is not a value the real contract
        // produces for a cancelled job (mandatory 7, round 6).
        f.status = "cancelled"; f.targetField = ApprovalTargetField.ExplicitNull
        val cancelled = f.detailNow()
        f.detailQueue.add { ApiResult.Ok(cancelled, 200) }
        h.reread()
        assertEquals("cancelled", h.flow.value.detail!!.job.status)
        // The stale GET arrives last: the DISPLAY must not rewind.
        get409.complete(ApiResult.Ok(stale, 200))
        assertEquals("cancelled", h.flow.value.detail!!.job.status)
        // Termination itself is governed by the mandatory-7 round-6 test
        // below: the NEWER applied GET (cancelled + explicit null) is
        // post-409 evidence satisfying (c)/(d), so the record has ended —
        // what the stale GET must never do is resurrect the old detail.
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertFalse(h.flow.value.approvalPending)
    }

    @Test fun newerGetWithExplicitNullEndsRecordAfterStalePost409Get() {
        // Mandatory 7, round 6: the post-409 GET① is delayed; a manual
        // GET② (started after the 409) returns waiting_approval with an
        // explicit null target — termination condition (c) is satisfied
        // by GET②'s evidence. When GET① finally arrives (also explicit
        // null, but stale), the record must already be ended and the
        // suppression lifted; GET① must not overwrite GET②'s detail.
        val f = ApproveFixture()
        val h = f.holder()
        val get409 = CompletableDeferred<ApiResult<JobDetail>>()
        f.detailQueue.add { get409.await() } // GET①, delayed
        f.approveResponse = { conflict("approval_target_changed") }
        h.approve() // POST -> 409 -> GET① starts and stalls
        assertEquals(1, f.approveCalls.size)
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        // GET②: the user re-fetches; the server explicitly reports the
        // target as gone while the job still waits.
        f.targetField = ApprovalTargetField.ExplicitNull
        val newer = f.detailNow()
        f.detailQueue.add { ApiResult.Ok(newer, 200) }
        h.reread()
        // (c) is satisfied by the applied GET②: the record ends.
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertFalse(h.flow.value.approvalPending)
        assertFalse(h.flow.value.approvalUnreadable)
        // GET① arrives last with its older payload: no display rewind,
        // no resurrection of the record.
        f.targetField =
            ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "doc1", 3))
        get409.complete(ApiResult.Ok(f.detailNow(), 200))
        assertEquals(ApprovalTargetField.ExplicitNull,
            h.flow.value.detail!!.job.verified_approval_target)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        // Suppression is lifted: rejection from this sheet is sendable.
        h.perform(h.flow.value.detail!!.job.target(), Write.Reject)
        assertEquals(1, f.rejectCalls.size)
    }

    @Test fun newerGetWithTerminalStatusEndsRecordAfterInvalidState409() {
        // Mandatory 7, round 6 (invalid_state variant): the post-409
        // GET① is delayed; a manual GET② shows a terminal status (with
        // the Worker's explicit-null target for non-waiting jobs) —
        // termination condition (d). The stale GET① must not rewind the
        // display or resurrect the record.
        val f = ApproveFixture()
        val h = f.holder()
        val get409 = CompletableDeferred<ApiResult<JobDetail>>()
        f.detailQueue.add { get409.await() } // GET①, delayed
        f.approveResponse = { conflict("invalid_state") }
        h.approve()
        assertEquals(1, f.approveCalls.size)
        f.status = "cancelled"; f.targetField = ApprovalTargetField.ExplicitNull
        val newer = f.detailNow()
        f.detailQueue.add { ApiResult.Ok(newer, 200) }
        h.reread()
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertFalse(h.flow.value.approvalPending)
        f.status = "waiting_approval"
        f.targetField =
            ApprovalTargetField.Present(VerifiedApprovalTarget("document_revision", "doc1", 3))
        get409.complete(ApiResult.Ok(f.detailNow(), 200)) // stale GET①
        assertEquals("cancelled", h.flow.value.detail!!.job.status)
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
    }

    @Test fun committedReadFailureKeepsSentRecordRecoverableWithSameId() {
        // Mandatory 12, round 6 (holder level): the save committed via
        // the .committed channel and the POST's response was lost. On
        // reopen, ONLY the .committed read fails: the record must not be
        // classified/erased as known-unsent. Once reads recover, the
        // SAME operation_id is resumed and settles.
        val dir = java.nio.file.Files.createTempDirectory("u28-commit12r6").toFile()
        try {
            var failCommittedRead = false
            fun channelStore() = FileApprovalPendingStore(dir, "scope",
                readOp = { file ->
                    if (failCommittedRead && file.path.endsWith(".committed"))
                        throw java.io.IOException("committed read fault")
                    file.readBytes()
                },
                markerWriteOp = { file, bytes ->
                    when {
                        file.path.endsWith(".committed") -> {
                            val tmpF = java.io.File(file.path + ".tmp")
                            tmpF.writeBytes(bytes); tmpF.renameTo(file)
                        }
                        String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                        else -> {
                            val tmpF = java.io.File(file.path + ".tmp")
                            tmpF.writeBytes(bytes); tmpF.renameTo(file)
                        }
                    }
                })
            val f1 = ApproveFixture(channelStore())
            f1.approveResponse = { ApiResult.Err(HttpKind.UNKNOWN, 0, null) } // response lost
            val s = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
            val first = f1.holder(s); first.approve()
            assertEquals(1, f1.approveCalls.size)
            s.cancel()
            // Reopen under the committed-read fault: suppressed as
            // unreadable, never erased, never resent under a new ID.
            failCommittedRead = true
            val f2 = ApproveFixture(channelStore())
            val second = f2.holder()
            assertTrue(second.flow.value.approvalUnreadable)
            assertTrue(f2.approveCalls.isEmpty())
            assertTrue(FileApprovalPendingStore(dir, "scope").load("j")
                is PendingApprovalLoad.Present)
            // Reads recover: reopening the detail (the §5 recovery route)
            // resumes the same operation_id and settles it.
            failCommittedRead = false
            f2.approveResponse = { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
            second.open("j")
            assertEquals(listOf(f1.approveCalls.single()), f2.approveCalls)
            assertEquals(PendingApprovalLoad.None, f2.store.load("j"))
            assertTrue(second.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun saveFailureThenSameHolderRetrySucceedsAfterStorageRecovers() {
        // Mandatory 14: both committed channels fail before publishing,
        // so the first approve() sends nothing and reports the save
        // failure. After storage recovers, pressing approve AGAIN on the
        // SAME holder (no recreation, no manual clear by the test) must
        // go through with a fresh operation_id.
        val dir = java.nio.file.Files.createTempDirectory("u28-retry14").toFile()
        try {
            val failing = FileApprovalPendingStore(dir, "scope",
                markerWriteOp = { file, bytes ->
                    when {
                        file.path.endsWith(".committed") -> false
                        String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                        else -> {
                            val tmpF = java.io.File(file.path + ".tmp")
                            tmpF.writeBytes(bytes); tmpF.renameTo(file)
                        }
                    }
                })
            val swap = SwappableStore(failing)
            val f = ApproveFixture(swap)
            val h = f.holder()
            h.approve()
            assertTrue("save failed: nothing may be sent", f.approveCalls.isEmpty())
            assertFalse(h.flow.value.approving)
            // Storage recovers; the same holder retries.
            swap.delegate = FileApprovalPendingStore(dir, "scope")
            h.approve()
            assertEquals(1, f.approveCalls.size)
            assertTrue(h.flow.value.approved)
            assertEquals(PendingApprovalLoad.None, swap.load("j"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun targetChangedAfterReadFaultReleasesSheetSuppression() {
        // Mandatory 9-2, round 5: during the approve POST a refetch hits
        // a store read fault, so pendingRecord becomes null and both
        // suppression flags turn on. The POST then returns
        // approval_target_changed and the post-409 GET confirms an
        // explicit null target. Termination must reconcile the sheet AND
        // the internal suppression even though pendingRecord is null —
        // rejection must actually be sendable afterwards.
        val dir = java.nio.file.Files.createTempDirectory("u28-sync92").toFile()
        try {
            var fault = false
            val f = ApproveFixture(faultyReadStore(dir) { fault })
            val post = CompletableDeferred<ApiResult<ApproveReceipt>>()
            f.approveResponse = { post.await() }
            val h = f.holder()
            h.approve()
            assertEquals(1, f.approveCalls.size)
            fault = true
            h.reread() // GET succeeds, store load is Unreadable under the fault
            assertTrue(h.flow.value.approvalUnreadable)
            assertTrue(h.flow.value.approvalPending)
            fault = false
            f.targetField = ApprovalTargetField.ExplicitNull
            post.complete(conflict("approval_target_changed"))
            assertEquals(PendingApprovalLoad.None, f.store.load("j"))
            assertFalse(h.flow.value.approvalPending)
            assertFalse(h.flow.value.approvalUnreadable)
            // The rejection the sheet offers must actually be sent.
            h.perform(h.flow.value.detail!!.job.target(), Write.Reject)
            assertEquals(1, f.rejectCalls.size)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun settledOperationSurvivesClearFailureAcrossHolders() {
        // Mandatory 9-1, round 5 (holder level): at success-settle time
        // the main deletion fails AND the tombstone write fails (a
        // directory sits at .cleared). The holder retries the clear and
        // the store's fallback settled evidence keeps the operation
        // settled; a NEW holder over recovered storage must not resend it.
        val dir = java.nio.file.Files.createTempDirectory("u28-settled91").toFile()
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            assertTrue(java.io.File(mainPath.path + ".cleared").mkdir())
            val faulty = FileApprovalPendingStore(dir, "scope",
                deleteOp = { file -> if (file == mainPath) false else file.delete() })
            val f1 = ApproveFixture(faulty)
            val h1 = f1.holder()
            h1.approve()
            assertEquals(1, f1.approveCalls.size)
            assertTrue(h1.flow.value.approved)
            // New holder, healthy storage, same directory.
            val f2 = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            val h2 = f2.holder()
            assertTrue("settled operation must not be resent", f2.approveCalls.isEmpty())
            assertFalse(h2.flow.value.approvalPending)
            assertEquals(PendingApprovalLoad.None, f2.store.load("j"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun restrictionFromMarkerEvidenceIsReconciledNotResentOnConversationRecovery() {
        // Mandatory 6, round 5 (holder/conversation level): the
        // restriction update fails on both the main rename and the
        // sidecar creation, but the marker evidence saved. A fresh
        // holder's conversation recovery must restore the record as
        // state-check-only and reconcile it — never resend approve.
        val dir = java.nio.file.Files.createTempDirectory("u28-restr6").toFile()
        try {
            val original = PendingApproval("j", "op-r", "doc1", 3)
            assertTrue(FileApprovalPendingStore(dir, "scope").save(original))
            val failing = FileApprovalPendingStore(dir, "scope",
                renameOp = { _, _ -> false },
                writeOp = { file, bytes ->
                    if (file.path.contains(".restricted")) false
                    else try { file.writeBytes(bytes); true } catch (_: Exception) { false }
                })
            assertFalse(failing.save(original.copy(stateCheckOnly = true)))
            val f = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            val h = f.bareHolder()
            h.resumePendingForJobs(listOf("j"))
            assertTrue("restricted record must not be resent", f.approveCalls.isEmpty())
            assertEquals(
                PendingApprovalLoad.Present(original.copy(stateCheckOnly = true)),
                f.store.load("j"))
        } finally {
            dir.deleteRecursively()
        }
    }

    // ---- Review follow-up 7: rounds for mandatories 6/7/14 ----

    @Test fun getStartedBefore409CannotEndRecordEvenWithTerminatingPayload() {
        // Mandatory 7 (round 7 regression table): GET(1) starts BEFORE
        // the 409 is received; the 409 handler's own GET(2) is delayed
        // and then fails. GET(1) finally arrives carrying an explicit
        // null target — a payload that WOULD satisfy termination (c) —
        // but it started before the 409, so it is not post-409 evidence:
        // the record must NOT end on it. Only a GET started after the
        // 409 (GET(3)) may end the record.
        val f = ApproveFixture()
        val h = f.holder()
        val post = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveResponse = { post.await() }
        h.approve() // POST in flight
        assertEquals(1, f.approveCalls.size)
        // GET(1): a manual refetch started while the POST is in flight.
        val get1 = CompletableDeferred<ApiResult<JobDetail>>()
        f.detailQueue.add { get1.await() }
        h.reread()
        // The 409 arrives; the handler's GET(2) starts and stalls.
        val get2 = CompletableDeferred<ApiResult<JobDetail>>()
        f.detailQueue.add { get2.await() }
        post.complete(conflict("approval_target_changed"))
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        // GET(1) arrives with the terminating payload (explicit null).
        f.targetField = ApprovalTargetField.ExplicitNull
        get1.complete(ApiResult.Ok(f.detailNow(), 200))
        // NOT ended: GET(1) predates the 409.
        assertTrue("pre-409 GET must not end the record, was ${f.store.load("j")}",
            f.store.load("j") is PendingApprovalLoad.Present)
        assertTrue(h.flow.value.approvalPending)
        // GET(2) fails: still nothing may end the record.
        get2.complete(ApiResult.Err(HttpKind.UNKNOWN, 0, null))
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        // GET(3), started after the 409, with the same payload: ends it.
        h.reread()
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertFalse(h.flow.value.approvalPending)
        assertFalse(h.flow.value.approvalUnreadable)
    }

    @Test fun getStartedBeforeInvalidState409CannotEndRecordWithTerminalPayload() {
        // Mandatory 7 (round 7, invalid_state variant): same ordering as
        // above, with a terminal-status payload on the pre-409 GET.
        val f = ApproveFixture()
        val h = f.holder()
        val post = CompletableDeferred<ApiResult<ApproveReceipt>>()
        f.approveResponse = { post.await() }
        h.approve()
        assertEquals(1, f.approveCalls.size)
        val get1 = CompletableDeferred<ApiResult<JobDetail>>()
        f.detailQueue.add { get1.await() }
        h.reread() // GET(1) started before the 409
        val get2 = CompletableDeferred<ApiResult<JobDetail>>()
        f.detailQueue.add { get2.await() }
        post.complete(conflict("invalid_state")) // handler GET(2) stalls
        // GET(1) arrives showing a terminal status.
        f.status = "cancelled"; f.targetField = ApprovalTargetField.ExplicitNull
        get1.complete(ApiResult.Ok(f.detailNow(), 200))
        assertTrue("pre-409 GET must not end the record, was ${f.store.load("j")}",
            f.store.load("j") is PendingApprovalLoad.Present)
        assertTrue(h.flow.value.approvalPending)
        get2.complete(ApiResult.Err(HttpKind.UNKNOWN, 0, null))
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
        // A post-409 GET with the terminal status ends the record.
        h.reread()
        assertEquals(PendingApprovalLoad.None, f.store.load("j"))
        assertFalse(h.flow.value.approvalPending)
    }

    @Test fun settledRemnantAllowsNewApprovalOnSameHolderAfterStorageRecovers() {
        // Mandatory 14 (round 7 regression table): A is definitively
        // rejected; the body deletion and the tombstone write fail, so
        // the S: fallback settles it while body + S:A remain on disk.
        // After storage recovers, pressing approve AGAIN on the SAME
        // holder (no refetch, no recreation) must go through with a new
        // operation_id — save() completes the settled cleanup itself.
        val dir = java.nio.file.Files.createTempDirectory("u28-settled14").toFile()
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            fun atomic(f: java.io.File, bytes: ByteArray): Boolean {
                val tmpF = java.io.File(f.path + ".tmp")
                tmpF.writeBytes(bytes); return tmpF.renameTo(f)
            }
            val faulty = FileApprovalPendingStore(dir, "scope",
                deleteOp = { file -> if (file == mainPath) false else file.delete() },
                markerWriteOp = { file, bytes ->
                    if (file.path.endsWith(".cleared")) false else atomic(file, bytes)
                })
            val swap = SwappableStore(faulty)
            val f = ApproveFixture(swap)
            f.approveResponse = { conflict("member_not_nominatable") }
            val h = f.holder()
            h.approve()
            assertEquals(1, f.approveCalls.size)
            assertFalse(h.flow.value.approvalPending) // settled via S:
            assertTrue(mainPath.exists()) // body remnant still on disk
            assertTrue(java.io.File(mainPath.path + ".failed").readBytes()
                .decodeToString().startsWith("S:"))
            // Storage recovers; the SAME holder approves again.
            swap.delegate = FileApprovalPendingStore(dir, "scope")
            f.approveResponse = { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
            h.approve()
            assertEquals(2, f.approveCalls.size)
            assertTrue("the retry must use a NEW operation_id",
                f.approveCalls[0] != f.approveCalls[1])
            assertTrue(h.flow.value.approved)
            assertEquals(PendingApprovalLoad.None, swap.load("j"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun restrictionSurvivesHolderRecreationWhenEveryPersistentChannelFails() {
        // Mandatory 6 (round 7): the fingerprint_mismatch restriction
        // cannot be persisted through ANY channel (restricted save,
        // marker evidence and sidecar all fail, and loads keep returning
        // the original resendable record). The restriction must still
        // bind a REPLACEMENT holder in the same process (the
        // conversation recovery route): the record is reconciled as
        // state-check-only, never resent.
        val backing = MemoryApprovalPendingStore()
        val store = object : ApprovalPendingStore {
            override fun load(jobId: String) = backing.load(jobId)
            override fun save(record: PendingApproval) =
                if (record.stateCheckOnly) false else backing.save(record)
            override fun clear(jobId: String, operationId: String) =
                backing.clear(jobId, operationId)
            override fun markRestricted(record: PendingApproval) = false
        }
        val f1 = ApproveFixture(store)
        f1.approveResponse = { conflict("fingerprint_mismatch") }
        val h1 = f1.holder()
        h1.approve()
        assertEquals(1, f1.approveCalls.size)
        // A different holder (conversation route) over the same store:
        // the record loads as the unrestricted original, yet it must
        // not be resent.
        val f2 = ApproveFixture(store)
        val h2 = f2.bareHolder()
        h2.resumePendingForJobs(listOf("j"))
        assertTrue("restricted record must not be resent by a new holder",
            f2.approveCalls.isEmpty())
        assertTrue(f2.store.load("j") is PendingApprovalLoad.Present)
    }

    @Test fun refusedUnsentCleanupKeepsHolderSuppressionWhenRecordReclassifiesPresent() {
        // Mandatory 12 (round 8 regression table): the record first
        // loads as FailedUnsent, but by the time the unsent cleanup
        // re-verifies, the committed-evidence fault has cleared and the
        // record is Present (possibly sent). The store refuses the
        // cleanup — and the HOLDER must honour that refusal: the
        // re-classified record is reflected in the sheet and new
        // approvals/rejections stay suppressed while it stands.
        val record = PendingApproval("j", "op1", "doc1", 3)
        var loads = 0
        val store = object : ApprovalPendingStore {
            override fun load(jobId: String): PendingApprovalLoad {
                loads++
                return if (loads == 1) PendingApprovalLoad.FailedUnsent(record)
                else PendingApprovalLoad.Present(record)
            }
            override fun save(record: PendingApproval) = true
            override fun clear(jobId: String, operationId: String) = true
            override fun clearFailedUnsent(jobId: String, operationId: String) = false
        }
        val f = ApproveFixture(store)
        val h = f.holder()
        assertTrue("cleanup refusal must keep the sheet suppressed",
            h.flow.value.approvalPending)
        assertFalse(h.flow.value.approvalUnreadable)
        // No NEW operation may be sent while the possibly-sent record stands.
        h.approve()
        assertTrue(f.approveCalls.isEmpty())
        assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
    }

    /** A store whose delegate can be swapped mid-test (fault -> recovered). */
    private class SwappableStore(var delegate: ApprovalPendingStore) : ApprovalPendingStore {
        override fun load(jobId: String) = delegate.load(jobId)
        override fun save(record: PendingApproval) = delegate.save(record)
        override fun clear(jobId: String, operationId: String) = delegate.clear(jobId, operationId)
        override fun clearFailedUnsent(jobId: String, operationId: String) =
            delegate.clearFailedUnsent(jobId, operationId)
        override fun markRestricted(record: PendingApproval) = delegate.markRestricted(record)
    }

    @Test fun failedUnsentTempCleanupViaConversationThenDetailReopenAllowsExplicitOps() {
        // Mandatory 11, round 5 (holder level): a save fails at the
        // rename AND the temp deletion, leaving `.new` + F: marker and
        // no body. After recovery, the conversation route cleans the
        // known-unsent operation up (temp included), and reopening the
        // detail must NOT be permanently suppressed: a new explicit
        // approval goes through.
        val dir = java.nio.file.Files.createTempDirectory("u28-unsent11").toFile()
        try {
            val faulty = FileApprovalPendingStore(dir, "scope",
                renameOp = { _, _ -> false }, deleteOp = { false })
            assertFalse(faulty.save(PendingApproval("j", "op-old", "doc1", 3)))
            val swap = SwappableStore(FileApprovalPendingStore(dir, "scope"))
            val f = ApproveFixture(swap)
            val h = f.bareHolder()
            h.resumePendingForJobs(listOf("j")) // conversation recovery: cleanup, never a send
            assertTrue(f.approveCalls.isEmpty())
            assertEquals(PendingApprovalLoad.None, swap.load("j"))
            h.open("j") // detail reopen: no permanent suppression
            assertFalse(h.flow.value.approvalPending)
            assertFalse(h.flow.value.approvalUnreadable)
            h.approve() // a new explicit approval is possible
            assertEquals(1, f.approveCalls.size)
            assertTrue(h.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun commitMarkerFailureStillRecoversSameIdAfterResponseLoss() {
        // Mandatory 12 (holder level): the F: -> C: marker rewrite fails
        // (injected), but the committed-evidence channel is durable, so
        // the save succeeds and the POST starts. The response is then
        // lost; after a restart (fresh holder + fresh store instance)
        // the SAME operation_id is resumed and settles.
        val dir = java.nio.file.Files.createTempDirectory("u28-commit12").toFile()
        try {
            fun commitFailingStore() = FileApprovalPendingStore(dir, "scope",
                markerWriteOp = { file, bytes ->
                    when {
                        file.path.endsWith(".committed") -> { file.writeBytes(bytes); true }
                        String(bytes, Charsets.UTF_8).startsWith("C:") -> false
                        else -> {
                            val tmpF = java.io.File(file.path + ".tmp")
                            tmpF.writeBytes(bytes); tmpF.renameTo(file)
                        }
                    }
                })
            val f = ApproveFixture(commitFailingStore())
            val s = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
            f.approveResponse = { ApiResult.Err(HttpKind.UNKNOWN, 0, null) } // response lost
            val first = f.holder(s); first.approve()
            assertEquals(1, f.approveCalls.size)
            assertTrue(f.store.load("j") is PendingApprovalLoad.Present)
            s.cancel()
            // Restart: fresh store instance (same marker seam) + holder.
            val f2 = ApproveFixture(commitFailingStore())
            f2.approveResponse = { ApiResult.Ok(ApproveReceipt("completed", "j", "succ"), 200) }
            val next = f2.holder()
            assertEquals(1, f2.approveCalls.size) // one resumed send in the new holder
            assertEquals(f.approveCalls.single(), f2.approveCalls.single()) // SAME operation_id
            assertEquals(PendingApprovalLoad.None, f2.store.load("j"))
            assertTrue(next.flow.value.approved)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun failedSaveRemnantOpMismatchLoneCommittedAllowsNewHolderOperation() {
        // Mandatory 11-3 (round 24): the failed-save chain's fault
        // end state — body and F: marker gone, a lone .committed=<op>
        // beside .failedsave="opMismatch" (a complete FOREIGN armed
        // form) and a leftover .cleared=opX. load() must keep that
        // shape Unreadable (round 17), and round 23's only cleanup
        // was a direct store.clear() call with an externally
        // supplied operation id — no real holder path could reach
        // it, because the failed save's holder never registered the
        // record as pending. Round 24: the holder whose save failed
        // registers its witnessed never-sent operation; after
        // storage recovers, a FRESH holder cleans exactly that
        // remnant through the store's shape-verifying entry point
        // (no direct clear() call) and a new explicit approval can
        // be sent.
        val dir = java.io.File(System.getProperty("java.io.tmpdir"),
            "u28-r24-" + System.nanoTime()).apply { mkdirs() }
        try {
            val probe = FileApprovalPendingStore(dir, "scope")
            val mainPath = probe.fileFor("j")
            val fsPath = mainPath.path + ".failedsave"
            val clearedPath = mainPath.path + ".cleared"
            val failedPath = mainPath.path + ".failed"
            java.io.File(clearedPath).writeBytes("opX".toByteArray())
            val aside = java.io.File(mainPath.path + ".failedsave.disarmed")
            aside.mkdirs()
            java.io.File(aside, "blocker").writeBytes(byteArrayOf(1))
            var mismatchPublished = false
            var bodyDeleteAttempts = 0
            var bodyDeleted = false
            var markerFaultFired = false
            val faultyStore = FileApprovalPendingStore(dir, "scope",
                readOp = { f ->
                    if (f.path == fsPath && mismatchPublished &&
                        try { f.readBytes().decodeToString() == "opMismatch" }
                        catch (_: Exception) { false }) {
                        throw java.io.IOException("post-mismatch verify fault")
                    }
                    if (f.path == clearedPath && mismatchPublished) {
                        throw java.io.IOException("continuing guard slot read fault")
                    }
                    if (f.path == failedPath && bodyDeleted && !markerFaultFired) {
                        markerFaultFired = true
                        throw java.io.IOException("marker read fault right after body deletion")
                    }
                    f.readBytes()
                },
                markerWriteOp = { f, bytes ->
                    val text = String(bytes, Charsets.UTF_8)
                    when {
                        f.path == fsPath && text.startsWith("C:") -> {
                            mismatchPublished = true
                            f.writeBytes("opMismatch".toByteArray()); true
                        }
                        f.path == fsPath && mismatchPublished -> false
                        text.startsWith("S:") -> false
                        else -> {
                            val t = java.io.File(f.path + ".tmp")
                            t.writeBytes(bytes); t.renameTo(f)
                        }
                    }
                },
                writeOp = { f, bytes ->
                    if (mismatchPublished &&
                        (f.path == fsPath || f.path == fsPath + ".tmp" ||
                            f.path == failedPath)) false
                    else try { f.writeBytes(bytes); true } catch (_: Exception) { false }
                },
                deleteOp = { f ->
                    when {
                        f.path.endsWith(".committed") -> false
                        f.path == mainPath.path -> {
                            bodyDeleteAttempts++
                            if (bodyDeleteAttempts <= 3) false
                            else {
                                val deleted = f.delete()
                                if (deleted) bodyDeleted = true
                                deleted
                            }
                        }
                        else -> f.delete()
                    }
                })
            val f1 = ApproveFixture(faultyStore)
            val h1 = f1.holder()
            h1.approve()
            assertTrue("save failed, so nothing may be sent", f1.approveCalls.isEmpty())
            assertTrue(h1.flow.value.approvalNotice!!.contains("保存できなかった"))
            assertTrue("the mismatch stage must actually have been reached",
                mismatchPublished)
            // The fault end state: lone .committed + foreign armed
            // tombstone, no body / marker / recovery.
            assertFalse(mainPath.exists())
            assertFalse(java.io.File(failedPath).exists())
            val failedOp = java.io.File(mainPath.path + ".committed").readText()
            assertEquals("opMismatch", java.io.File(fsPath).readText())
            assertEquals(PendingApprovalLoad.Unreadable,
                FileApprovalPendingStore(dir, "scope").load("j"))
            // Storage recovered: a fresh holder over a healthy store
            // on the same directory. Opening the detail must clean
            // the witnessed remnant and free the job — without any
            // direct clear() call from the test.
            val f2 = ApproveFixture(FileApprovalPendingStore(dir, "scope"))
            val h2 = f2.holder()
            assertFalse("the failed-save remnant must not suppress the " +
                "sheet forever", h2.flow.value.approvalPending)
            assertEquals(PendingApprovalLoad.None,
                FileApprovalPendingStore(dir, "scope").load("j"))
            h2.approve()
            assertEquals("the new explicit approval must be sent exactly once",
                1, f2.approveCalls.size)
            assertTrue("the new operation must use a fresh operation_id " +
                "(the failed operation was $failedOp)",
                f2.approveCalls[0] != failedOp)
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
