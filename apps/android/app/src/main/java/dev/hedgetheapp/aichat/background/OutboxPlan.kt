package dev.hedgetheapp.aichat.background

import dev.hedgetheapp.aichat.core.outbox.EntryState
import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import dev.hedgetheapp.aichat.core.outbox.OutboxGate

internal data class OutboxPlan(
    val periodic: Boolean,
    // Absolute epoch millis; 0 = immediately eligible, null = no timer.
    val wakeAt: Long?,
    val blockedNow: Boolean,
    val anyDue: Boolean,
    val inFlight: Boolean,
) {
    fun delayMillis(now: Long): Long? = wakeAt?.let { if (it <= now) 0L else it - now }
    val waitForDrain: Boolean get() = !blockedNow && (anyDue || inFlight)
    val retryAtTimeout: Boolean get() = !blockedNow && anyDue
}

internal fun outboxPlan(entries: List<OutboxEntry>, stored: OutboxGate?, now: Long): OutboxPlan {
    val gate = stored ?: OutboxGate() // Exactly claim()'s missing-row default.
    val paused = gate.loggedOut || gate.authPaused || gate.prolongedPaused
    val blocked = paused || gate.rateLimitUntil > now
    val queued = entries.filter { it.state == EntryState.QUEUED }
    // claim() cannot skip a future head in favour of an already-due younger row.
    val head = queued.minByOrNull { it.enqueueSeq }
    val wakeAt = if (paused || head == null) null
        else maxOf(0L, head.nextAttemptAt ?: 0L, gate.rateLimitUntil)
    return OutboxPlan(
        periodic = entries.isNotEmpty(),
        wakeAt = wakeAt,
        blockedNow = blocked,
        anyDue = !blocked && queued.any { (it.nextAttemptAt ?: 0L) <= now },
        inFlight = entries.any { it.state == EntryState.SENDING },
    )
}
