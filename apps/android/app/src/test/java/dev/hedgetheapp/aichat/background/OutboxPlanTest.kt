package dev.hedgetheapp.aichat.background

import dev.hedgetheapp.aichat.core.outbox.EntryState
import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import dev.hedgetheapp.aichat.core.outbox.OutboxGate
import org.junit.Assert.*
import org.junit.Test

class OutboxPlanTest {
    private val now = 1_000L
    private fun row(seq: Long = 1, at: Long? = null, state: EntryState = EntryState.QUEUED) =
        OutboxEntry(
            enqueueSeq = seq, messageId = "id" + seq, conversationId = "t", contentMd = "x",
            recipientMemberId = "m", recipientMemberIdsJson = "[\"m\"]",
            jobType = null, targetDate = null, crossReferenceProjectId = null,
            enqueuedAt = 1L, nextAttemptAt = at, state = state,
        )

    @Test fun emptyCancelsBoth() {
        val p = outboxPlan(emptyList(), null, now)
        assertFalse(p.periodic); assertNull(p.wakeAt); assertFalse(p.waitForDrain)
    }
    @Test fun nullPastOrExactlyDueWakesImmediately() {
        for (at in listOf(null, now - 1, now)) {
            val p = outboxPlan(listOf(row(at = at)), null, now)
            assertTrue(p.periodic); assertEquals(0L, p.delayMillis(now)!!)
            assertTrue(p.waitForDrain); assertTrue(p.retryAtTimeout)
        }
    }
    @Test fun futureHeadDeterminesDelayEvenWithYoungerDueRow() {
        val rows = listOf(row(2), row(1, 1_400L))
        val p = outboxPlan(rows, null, now)
        assertEquals(400L, p.delayMillis(now)!!); assertTrue(p.anyDue)
        val futureOnly = outboxPlan(rows.drop(1), null, now)
        assertFalse(futureOnly.waitForDrain); assertFalse(futureOnly.retryAtTimeout)
    }
    @Test fun hardGatesNeverSendOrRetryUntilExplicitRelease() {
        val rows = listOf(row(), row(2, state = EntryState.SENDING))
        for (g in listOf(OutboxGate(loggedOut = true), OutboxGate(authPaused = true),
            OutboxGate(prolongedPaused = true), OutboxGate(authPaused = true, rateLimitUntil = 2_000))) {
            val p = outboxPlan(rows, g, now)
            assertTrue(p.periodic); assertNull(p.wakeAt); assertTrue(p.blockedNow)
            assertFalse(p.anyDue); assertFalse(p.waitForDrain); assertFalse(p.retryAtTimeout)
        }
        assertTrue(outboxPlan(rows, OutboxGate(), now).anyDue)
    }
    @Test fun rateLimitHonoursBothClocksAndDoesNotWorkerRetryWhileStopped() {
        val g = OutboxGate(rateLimitUntil = 1_700)
        val p = outboxPlan(listOf(row()), g, now)
        assertEquals(700L, p.delayMillis(now)!!); assertFalse(p.anyDue); assertFalse(p.retryAtTimeout)
        assertEquals(900L, outboxPlan(listOf(row(at = 1_900L)), g, now).delayMillis(now)!!)
        val expired = outboxPlan(listOf(row()), g, 1_700)
        assertEquals(0L, expired.delayMillis(1_700)!!); assertTrue(expired.anyDue)
    }
    @Test fun pausedAndPermanentRemainVisibleButAreNeverAutomaticallySent() {
        val rows = listOf(row(state = EntryState.PAUSED_AUTH), row(2, state = EntryState.FAILED_PERMANENT))
        val p = outboxPlan(rows, null, now)
        assertTrue(p.periodic); assertFalse(p.anyDue); assertFalse(p.waitForDrain); assertNull(p.wakeAt)
    }
    @Test fun transientSendingIsNotProofOfCompletionOrADueQueuedRetry() {
        val p = outboxPlan(listOf(row(state = EntryState.SENDING)), null, now)
        assertTrue(p.periodic); assertTrue(p.waitForDrain); assertFalse(p.retryAtTimeout); assertNull(p.wakeAt)
    }
    @Test fun unchangedDeadlineHasStableAlarmIdentityAcrossObservations() {
        val rows = listOf(row(at = 1_500L))
        val before = outboxPlan(rows, null, now)
        val after = outboxPlan(rows, null, 1_501)
        assertEquals(before.wakeAt, after.wakeAt)
        assertEquals(500L, before.delayMillis(now)!!); assertEquals(0L, after.delayMillis(1_501)!!)
    }
}
