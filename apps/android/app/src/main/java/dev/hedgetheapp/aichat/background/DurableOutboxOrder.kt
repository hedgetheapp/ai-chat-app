package dev.hedgetheapp.aichat.background

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

// Concurrency protocol shared by first writes, manual retries and every alarm reconciliation.
// arm and apply must not return from a mutating operation before it has definitively finished.
internal class DurableOutboxOrder(
    private val serial: Mutex,
    private val arm: suspend () -> Unit,
    private val invalidate: () -> Unit,
) {
    suspend fun <T> write(commit: suspend () -> T): T = serial.withLock {
        try {
            arm()
            // Cancellation while waiting for the reservation must not submit a new draft.
            currentCoroutineContext().ensureActive()
            // Once submitted, do not unlock while the Room write could still commit later.
            withContext(NonCancellable) { commit() }
        } finally {
            // Invalid/no-op/failed writes may cause no Room invalidation at all.
            invalidate()
        }
    }

    suspend fun <T> reconcile(read: suspend () -> T, apply: suspend (T) -> Unit): T =
        serial.withLock {
            val fresh = read() // Never use a snapshot captured before this lock.
            apply(fresh)
            fresh
        }
}
