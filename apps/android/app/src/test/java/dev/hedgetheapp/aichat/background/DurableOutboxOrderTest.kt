package dev.hedgetheapp.aichat.background

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart.UNDISPATCHED
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import org.junit.Assert.*
import org.junit.Test

// Fake durable facts only. No Android, wall clock, real jobs, network or test dispatcher.
class DurableOutboxOrderTest {
    @Test(timeout = 5000) fun firstRowAlreadyHasWakeAtCommitEvenWithoutObserver() = runBlocking {
        var persistedAlarm = false
        var persistedRow = false
        val order = DurableOutboxOrder(Mutex(), { persistedAlarm = true }) {}
        order.write {
            assertTrue(persistedAlarm)
            persistedRow = true
        }
        // Discard the coordinator and all notifications: cold recovery sees these two facts.
        assertTrue(persistedRow && persistedAlarm)
    }

    @Test(timeout = 5000) fun issuingArmIsNotItsCompletion() = runBlocking {
        val persisted = CompletableDeferred<Unit>()
        var inserted = false
        val order = DurableOutboxOrder(Mutex(), { persisted.await() }) {}
        val writing = launch(start = UNDISPATCHED) { order.write { inserted = true } }
        assertFalse(inserted)
        persisted.complete(Unit)
        writing.join()
        assertTrue(inserted)
    }

    @Test(timeout = 5000) fun staleEmptySignalReadsAgainAfterWriterCommits() = runBlocking {
        var rows = 0
        var safety = false
        val mayCommit = CompletableDeferred<Unit>()
        val order = DurableOutboxOrder(Mutex(), { safety = true }) {}
        val writing = launch(start = UNDISPATCHED) { order.write { mayCommit.await(); rows++ } }
        // Previous empty signal delivered now, before the first insert.
        assertEquals(0, rows)
        var read = false
        val oldSignal = launch(start = UNDISPATCHED) {
            order.reconcile<Int>({ read = true; rows }) { if (it == 0) safety = false }
        }
        val readBeforeCommit = read
        mayCommit.complete(Unit)
        writing.join(); oldSignal.join()
        assertFalse(readBeforeCommit); assertEquals(1, rows); assertTrue(read && safety)
    }

    @Test(timeout = 5000) fun alreadyIssuedEmptyCancelMustFinishBeforeNewArm() = runBlocking {
        var rows = 0
        var safety = true
        val applied = CompletableDeferred<Unit>()
        val order = DurableOutboxOrder(Mutex(), { safety = true }) {}
        val clearing = launch(start = UNDISPATCHED) {
            order.reconcile<Int>({ rows }) { if (it == 0) { applied.await(); safety = false } }
        }
        val writing = launch(start = UNDISPATCHED) { order.write { rows++ } }
        assertEquals(0, rows)
        applied.complete(Unit)
        clearing.join(); writing.join()
        assertEquals(1, rows); assertTrue(safety)
    }

    @Test(timeout = 5000) fun failedArmCannotInsert() = runBlocking {
        var inserted = false
        var invalidated = false
        val order = DurableOutboxOrder(Mutex(), { error("arm failed") }) { invalidated = true }
        val failure = runCatching { order.write { inserted = true } }.exceptionOrNull()
        assertTrue(failure is IllegalStateException)
        assertFalse(inserted); assertTrue(invalidated)
    }

    @Test(timeout = 5000) fun cancellationBeforePersistenceCannotSubmitDraft() = runBlocking {
        var inserted = false
        val finishArm = CompletableDeferred<Unit>()
        // Like the real WM operation: cancellation cannot make its completion known early.
        val order = DurableOutboxOrder(Mutex(), {
            kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) { finishArm.await() }
        }) {}
        val writing = launch(start = UNDISPATCHED) { order.write { inserted = true } }
        writing.cancel()
        finishArm.complete(Unit)
        writing.join()
        assertFalse(inserted)
    }

    @Test(timeout = 5000) fun cancellationAfterWriteBeginsCannotReleaseLockBeforeCommit() = runBlocking {
        var rows = 0
        var safety = false
        var observed = -1
        val mayCommit = CompletableDeferred<Unit>()
        val order = DurableOutboxOrder(Mutex(), { safety = true }) {}
        val writing = launch(start = UNDISPATCHED) { order.write { mayCommit.await(); rows++ } }
        writing.cancel()
        val checking = launch(start = UNDISPATCHED) {
            order.reconcile<Int>({ rows }) { observed = it; if (it == 0) safety = false }
        }
        assertEquals(-1, observed)
        mayCommit.complete(Unit); writing.join(); checking.join()
        assertEquals(1, observed); assertTrue(safety)
    }

    @Test(timeout = 5000) fun invalidOrAbsentRowEventuallyClearsUnneededSafety() = runBlocking {
        var safety = false
        var oneShot = true
        val drain = true
        var signal = false
        val order = DurableOutboxOrder(Mutex(), { safety = true }) { signal = true }
        order.write { Unit } // e.g. manualRetry raced with deletion; no Room notification
        assertTrue(safety && signal)
        order.reconcile<Int>({ 0 }) { if (it == 0) { safety = false; oneShot = false } }
        assertFalse(safety); assertFalse(oneShot); assertTrue(drain)
    }
}
