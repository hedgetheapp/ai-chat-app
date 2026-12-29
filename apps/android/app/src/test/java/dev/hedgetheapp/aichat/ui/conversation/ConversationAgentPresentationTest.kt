package dev.hedgetheapp.aichat.ui.conversation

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
}
