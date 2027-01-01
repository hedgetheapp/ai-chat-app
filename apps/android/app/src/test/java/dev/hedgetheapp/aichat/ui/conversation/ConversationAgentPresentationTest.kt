package dev.hedgetheapp.aichat.ui.conversation

import dev.hedgetheapp.aichat.core.model.JobSnapshot
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.model.Sync
import dev.hedgetheapp.aichat.core.model.SyncSummary
import dev.hedgetheapp.aichat.core.network.ApiResult
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationAgentPresentationTest {
    @Test fun board_status_groups_are_not_inferred_from_elapsed_or_an_error() {
        assertEquals(AgentKind.Waiting, agentKind("queued"))
        for (status in listOf("running", "handoff")) assertEquals(AgentKind.Running, agentKind(status))
        for (status in listOf("waiting_approval", "manual_review", "unresumable", "failed",
            "completed", "cancelled", "paused_auth", "unknown", "", "RUNNING")) {
            assertEquals(AgentKind.Hidden, agentKind(status))
        }
    }

    @Test fun reverse_tail_does_not_move_the_old_history_trigger() {
        for (n in 1..12) {
            assertFalse(messageNearTop(0, n))
            for (original in 0 until n) {
                assertEquals(original >= n - 2, messageNearTop(original + 1, n))
            }
        }
        assertFalse(messageNearTop(0, 0))
    }

    private fun row(id: String = "job-a", result: String? = null, status: String = "queued",
                    requested: Boolean = false) =
        AgentRow(id, "member-a", status, result, requested, null, null, null, null, null)

    @Test fun state_wording_uses_the_web_contract() {
        assertEquals("待機中", row().label)
        assertEquals("作業中", row(status = "running").label)
        assertEquals("AI 間連携中", row(status = "handoff").label)
        assertEquals("停止要求中", row(requested = true).label)
    }

    @Test fun parallel_results_match_job_or_explicit_result_not_member_name_or_latest_message() {
        val first = row(result = "msg-a")
        val second = row(id = "job-b", result = "msg-b")
        assertTrue(resultBelongsTo(ConfirmedAgentBody("msg-a", "job-a"), first))
        assertTrue(resultBelongsTo(ConfirmedAgentBody("msg-a", null), first))
        assertFalse(resultBelongsTo(ConfirmedAgentBody("msg-a", "job-b"), first))
        assertFalse(resultBelongsTo(ConfirmedAgentBody("msg-a", "job-a"), second))
        assertFalse(resultBelongsTo(ConfirmedAgentBody("msg-other", "job-a"), first))
        assertTrue(resultBelongsTo(ConfirmedAgentBody("msg-new", "job-a"), row()))
        assertFalse(resultBelongsTo(ConfirmedAgentBody("msg-new", null), row()))
    }

    @Test fun actual_running_bar_heading_preserves_status_precedence() {
        assertEquals("花子 が対応中", runningBarHeading(row(status = "running"), "花子", false))
        assertEquals("花子 AI 間連携中", runningBarHeading(row(status = "handoff"), "花子", false))
        assertEquals("花子 停止要求中", runningBarHeading(row(status = "running", requested = true), "花子", false))
        assertEquals("花子 状態を確認できません",
            runningBarHeading(row(status = "handoff", requested = true), "花子", true))
    }

    private val firstStart = "2026-12-29T01:00:00Z"
    private val secondStart = "2026-12-29T02:00:00Z"
    private fun snapshot(id: String, start: String?, result: String? = null, status: String = "running") =
        JobSnapshot(job_id = id, message_id = "input", turn_seq = 1L, status = status,
            cancel_requested = false, baton_source_type = "user", baton_source_member_id = null,
            baton_source_job_id = null, result_message_id = result, error_code = null,
            error_message = null, started_at = start, ended_at = null,
            updated_at = start ?: firstStart, target_member_id = "member-a")

    private fun msg(id: String, seq: Long, job: String? = null, time: String = firstStart) =
        Message(id = id, conversation_id = "c", project_id = null, server_seq = seq, turn_seq = seq,
            sender_type = if (job == null) "user" else "ai_member",
            sender_member_id = if (job == null) null else "member-a", content_md = id,
            delivery_status = if (job == null) "accepted" else "completed", job_id = job,
            created_at = time, updated_at = time)

    private fun page(at: Long, jobs: List<JobSnapshot>, vararg messages: Message,
                     more: Boolean = false, reset: Boolean = false) =
        Sync(conversation_id = "c", boundary_seq = at, applied_last_seq = at,
            has_more = more, reset_required = reset, messages = messages.toList(), job_snapshot = jobs,
            summary = SyncSummary(false, false), thread_reply_counts = emptyList())

    private class ForwardPort : ConversationPort {
        val pages = ArrayDeque<Sync>()
        val cursors = mutableListOf<Long>()
        override suspend fun sync(after: Long): ApiResult<Sync> {
            cursors += after
            return ApiResult.Ok(pages.removeFirst(), 200)
        }
        override suspend fun page(before: Long): ApiResult<OlderPage> = error("unexpected history read")
        override suspend fun members(): ApiResult<List<Member>> = error("unexpected member read")
        override suspend fun enqueue(text: String, recipientIds: List<String>): Unit = error("unexpected enqueue")
        override suspend fun enqueue(text: String, recipientIds: List<String>, quoteMessageId: String?): Unit =
            error("unexpected enqueue")
        override fun listen(changed: () -> Unit): () -> Unit = {}
    }

    @Test fun ordered_forward_sync_late_link_and_replay_do_not_revive_the_confirmed_attempt() = runBlocking {
        val p = ForwardPort()
        val h = ConversationHolder("c", p) {}
        val a = snapshot("A", firstStart)
        val b = snapshot("B", null, status = "queued")
        val m = msg("M", 2, "A")
        val later = msg("end", 3)
        suspend fun send(next: Sync): ConversationState {
            p.pages.addLast(next); h.refresh()
            return h.state.value.also { assertTrue(it.failures.isEmpty()) }
        }
        fun checkConfirmed(s: ConversationState, promotion: AgentArrival) {
            assertEquals(listOf("begin", "M", "end"), s.timeline.messages.map { it.id })
            assertEquals(listOf("B"), s.agents.active.map { it.id })
            // An unexpired marker may survive an empty page; recreating or doubling it is not valid.
            assertTrue(s.agents.arrivals.size <= 1)
            assertTrue(s.agents.arrivals.all { it === promotion })
        }
        assertEquals(listOf("A", "B"), send(page(1, listOf(a,b), msg("begin", 1))).agents.active.map { it.id })
        val result = send(page(3, listOf(a,b), later, m)) // deliberately out of wire order
        val promotion = result.agents.arrivals.single()
        assertEquals("M", promotion.messageId)
        checkConfirmed(result, promotion)
        val enriched = a.copy(result_message_id = "M")
        checkConfirmed(send(page(3, listOf(enriched,b))), promotion)
        checkConfirmed(send(page(3, listOf(enriched,b), m)), promotion)
        checkConfirmed(send(page(3, listOf(b))), promotion) // no snapshot of A on this page
        checkConfirmed(send(page(3, listOf(enriched.copy(status = "handoff"),b))), promotion)

        val retry = snapshot("A", secondStart)
        val next = send(page(3, listOf(retry,b), m))
        assertEquals(listOf("A", "B"), next.agents.active.map { it.id })
        assertEquals(listOf("begin", "M", "end"), next.timeline.messages.map { it.id })
        val finished = send(page(4, listOf(retry,b), msg("M2", 4, "A", secondStart)))
        assertEquals(listOf("B"), finished.agents.active.map { it.id })
        assertEquals(listOf("begin", "M", "end", "M2"), finished.timeline.messages.map { it.id })
        assertEquals(1, finished.agents.arrivals.count { it.messageId == "M2" })
        assertEquals(listOf(0L, 1L, 3L, 3L, 3L, 3L, 3L, 3L), p.cursors)
    }

    @Test fun initial_forward_pages_reconcile_existing_body_without_animating_it() = runBlocking {
        // Check both initial job-only linkage and a known exact result ID, split across backfill pages.
        for (id in listOf<String?>(null, "M")) {
            val p = ForwardPort(); val h = ConversationHolder("c", p) {}
            val a = snapshot("A", firstStart, id)
            val b = snapshot("B", null, status = "queued")
            p.pages.addLast(page(2, emptyList(), msg("begin", 1), msg("M", 2, "A"), more = true))
            p.pages.addLast(page(3, listOf(a,b), msg("end", 3)))
            h.refresh()
            var s = h.state.value
            assertTrue(s.failures.isEmpty()); assertTrue(s.initialReady)
            assertEquals(listOf("begin", "M", "end"), s.timeline.messages.map { it.id })
            assertEquals(listOf("B"), s.agents.active.map { it.id })
            assertTrue(s.agents.arrivals.isEmpty())
            p.pages.addLast(page(3, listOf(a.copy(result_message_id = "M"), b), msg("M", 2, "A")))
            h.refresh(); s = h.state.value
            assertTrue(s.failures.isEmpty()); assertTrue(s.agents.arrivals.isEmpty())
            assertEquals(listOf("B"), s.agents.active.map { it.id })
            assertEquals(listOf("begin", "M", "end"), s.timeline.messages.map { it.id })
            assertEquals(listOf(0L, 2L, 3L), p.cursors)
        }
    }

    @Test fun earlier_result_at_initial_load_does_not_hide_a_later_execution() = runBlocking {
        val p = ForwardPort(); val h = ConversationHolder("c", p) {}
        p.pages.addLast(page(1, listOf(snapshot("A", secondStart)), msg("old", 1, "A", firstStart)))
        h.refresh()
        val s = h.state.value
        assertTrue(s.failures.isEmpty())
        assertEquals(listOf("A"), s.agents.active.map { it.id })
        assertTrue(s.agents.arrivals.isEmpty())
    }

    @Test fun earlier_result_at_initial_load_and_reset_does_not_hide_a_queued_retry() = runBlocking {
        val p = ForwardPort(); val h = ConversationHolder("c", p) {}
        val a = snapshot("A", null, status = "queued")
        val b = snapshot("B", null, status = "queued")
        val old = msg("old", 1, "A", firstStart)
        val both = listOf(a, b)
        fun queuedVisible() {
            val s = h.state.value
            assertTrue(s.failures.isEmpty()); assertTrue(s.initialReady)
            assertEquals(listOf("old"), s.timeline.messages.map { it.id })
            assertEquals(listOf("A", "B"), s.agents.active.map { it.id })
            assertTrue(s.agents.active.all { it.kind == AgentKind.Waiting })
            assertTrue(s.agents.arrivals.isEmpty())
        }
        suspend fun forward(s: Sync) {
            p.pages.addLast(s); h.refresh(); queuedVisible()
        }
        forward(page(1, both, old)) // initial owner/settled are empty
        forward(page(1, both)) // no new body
        forward(page(1, both, old)) // old body replayed
        p.pages.addLast(page(0, emptyList(), reset = true))
        forward(page(1, both, old)) // refresh handles reset, then a real cursor-0 reload
        forward(page(1, both, old))
        forward(page(1, both))
        assertEquals(listOf(0L, 1L, 1L, 1L, 0L, 1L, 1L), p.cursors)

        // The now-started attempt must not inherit the old queued body's success either.
        val started = snapshot("A", secondStart)
        p.pages.addLast(page(1, listOf(started, b))); h.refresh()
        assertTrue(h.state.value.failures.isEmpty())
        assertEquals(listOf("A", "B"), h.state.value.agents.active.map { it.id })
        assertEquals(listOf("old"), h.state.value.timeline.messages.map { it.id })
        // Once a provable new result appears, settle only A; leave B and both real messages.
        p.pages.addLast(page(2, listOf(started, b), msg("new", 2, "A", secondStart))); h.refresh()
        assertTrue(h.state.value.failures.isEmpty())
        assertEquals(listOf("B"), h.state.value.agents.active.map { it.id })
        assertEquals(listOf("old", "new"), h.state.value.timeline.messages.map { it.id })
        assertEquals(listOf("new"), h.state.value.agents.arrivals.map { it.messageId })
    }

    @Test fun exact_current_result_with_no_start_is_suppressed_but_not_a_new_queued_retry() = runBlocking {
        val p = ForwardPort(); val h = ConversationHolder("c", p) {}
        val a = snapshot("A", null, "current", status = "queued")
        val b = snapshot("B", null, status = "queued")
        val old = msg("old", 1, "A", firstStart)
        val current = msg("current", 2, "A", secondStart)
        suspend fun forward(s: Sync, expected: List<String>) {
            p.pages.addLast(s); h.refresh()
            val state = h.state.value
            assertTrue(state.failures.isEmpty()); assertTrue(state.initialReady)
            assertEquals(listOf("old", "current"), state.timeline.messages.map { it.id })
            assertEquals(expected, state.agents.active.map { it.id })
            assertTrue(state.agents.arrivals.isEmpty())
        }
        forward(page(2, listOf(a, b), old, current), listOf("B")) // exact ID, not job-only
        forward(page(2, listOf(a, b)), listOf("B"))
        forward(page(2, listOf(a, b), current), listOf("B"))
        // No start and no current result ID: cannot carry a (job, null) settlement forward.
        val retry = a.copy(result_message_id = null)
        forward(page(2, listOf(retry, b)), listOf("A", "B"))
        forward(page(2, listOf(retry, b), current), listOf("A", "B"))
        // If the same exact ID is now observed with a start time, refine the verified
        // result's identity; do not replay the promotion or let a subsequent empty page revive it.
        val started = a.copy(status = "running", started_at = secondStart)
        forward(page(2, listOf(started, b), current), listOf("B"))
        forward(page(2, listOf(started.copy(result_message_id = null), b)), listOf("B"))
        forward(page(2, listOf(retry, b)), listOf("A", "B"))
        p.pages.addLast(page(0, emptyList(), reset = true))
        forward(page(2, listOf(retry, b), old, current), listOf("A", "B"))
        forward(page(2, listOf(a, b)), listOf("B")) // exact link can also arrive after reset
    }

    @Test fun job_only_link_needs_comparable_time_but_an_exact_id_can_resolve_it() = runBlocking {
        val p = ForwardPort(); val h = ConversationHolder("c", p) {}
        val a = snapshot("A", secondStart)
        val unknownTime = msg("M", 1, "A", "")
        p.pages.addLast(page(1, listOf(a), unknownTime)); h.refresh()
        assertTrue(h.state.value.failures.isEmpty())
        assertEquals(listOf("A"), h.state.value.agents.active.map { it.id })
        p.pages.addLast(page(1, listOf(a.copy(result_message_id = "M")))); h.refresh()
        assertTrue(h.state.value.failures.isEmpty())
        assertTrue(h.state.value.agents.active.isEmpty())
        assertEquals(listOf("M"), h.state.value.timeline.messages.map { it.id })
        assertTrue(h.state.value.agents.arrivals.isEmpty())
    }
}
