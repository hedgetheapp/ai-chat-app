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
    private class CaseFixture {
        var row = FactoryCase("case-a", "Example", "m", "awaiting_action", "判断待ち", 2, "self")
        var evidence = Evidence("e", "case-a", "t", null, "a".repeat(40), 1, "PASS", "green",
            listOf("Example"), null, java.time.Instant.EPOCH)
        val writes = mutableListOf<Pair<Decision, Long>>()
        var reads = 0
        var reply: suspend () -> ApiResult<*> = {
            row = row.copy(status = "completed", revision = 3)
            ApiResult.Ok(Unit, 200)
        }
        private val io = CaseIo(
            { project -> check(project == "project"); ApiResult.Ok(listOf(row), 200) },
            { id -> check(id == row.id); reads++; ApiResult.Ok(evidence, 200) },
            { target, d -> writes.add(d to target.revision); reply() },
        )
        val h = CaseBoardHolder(io, "project", CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)) {
            error("unexpected auth")
        }.also { it.refresh(); it.load(row.id) }
    }
    @Test fun caseCardSendsApproveOnceAtDisplayedRevision() {
        val f = CaseFixture()
        val started = f.row
        val response = CompletableDeferred<Unit>()
        f.reply = { response.await(); f.row = started.copy(status = "completed", revision = 3); ApiResult.Ok(Unit, 200) }
        f.h.decide(started, Decision.Approve)
        f.h.decide(started, Decision.Reject)
        assertTrue(f.h.flow.value.busy)
        assertEquals(started, f.h.flow.value.rows.single())
        response.complete(Unit)
        assertEquals(listOf(Decision.Approve to 2L), f.writes)
        assertEquals("completed", f.h.flow.value.rows.single().status)
        assertFalse(f.h.flow.value.ready(started))
    }
    @Test fun caseDetailRejectUsesSameDecisionPathAsCard() {
        val f = CaseFixture()
        f.h.show(f.row.id)
        val s = f.h.flow.value
        f.h.decide(s.rows.single { it.id == s.selected }, Decision.Reject)
        assertEquals(listOf(Decision.Reject to 2L), f.writes)
        assertEquals(2, f.reads)
    }
    @Test fun caseConflictRereadsRevisionAndEvidenceWithoutResubmission() {
        val f = CaseFixture()
        val old = f.row
        f.reply = {
            f.row = old.copy(revision = 4)
            f.evidence = f.evidence.copy(round = 2, lines = listOf("Updated"))
            ApiResult.Err(HttpKind.CONFLICT, 409, null)
        }
        f.h.decide(old, Decision.Approve)
        val s = f.h.flow.value
        assertEquals(4L, s.rows.single().revision)
        assertEquals(listOf("Updated"), s.packs[old.id]!!.lines)
        assertEquals("最新の状態に更新しました", s.notice)
        assertFalse(s.ready(old)); assertTrue(s.ready(f.row))
        f.h.decide(old, Decision.Approve)
        assertEquals(listOf(Decision.Approve to 2L), f.writes)
    }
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
        assertFalse(wait.approve) // An origin message alone never authorizes approval.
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
