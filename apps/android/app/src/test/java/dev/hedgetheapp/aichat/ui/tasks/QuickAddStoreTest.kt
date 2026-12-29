package dev.hedgetheapp.aichat.ui.tasks

import java.time.LocalDate
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.junit.Assert.assertEquals
import org.junit.Test

class QuickAddStoreTest {

    private val day1 = LocalDate.of(2026, 12, 29)
    private val day2 = LocalDate.of(2026, 12, 30)

    @Test
    fun multiplePendingsCoexistAndSurviveSnapshotReads() {
        val store = QuickAddStore()
        val a = PendingQuickAdd("task A", day1, "op-a")
        val b = PendingQuickAdd("task B", day2, "op-b")
        store.add(a)
        // A second add must not overwrite the first outstanding request.
        store.add(b)
        // A recreated screen's holder reads the same store snapshot.
        assertEquals(listOf(a, b), store.snapshot())
    }

    @Test
    fun removeOnlyClearsTheConfirmedRequest() {
        val store = QuickAddStore()
        val a = PendingQuickAdd("task A", day1, "op-a")
        val b = PendingQuickAdd("task B", day1, "op-b")
        store.add(a)
        store.add(b)
        store.remove("op-a")
        assertEquals(listOf(b), store.snapshot())
    }

    // ---- Required 17: a holder created later keeps following the store ----

    @Test
    fun lateSubscriberSeesRemovalByOlderHolderSend() {
        val store = QuickAddStore()
        val a = PendingQuickAdd("task A", day1, "op-a")
        store.add(a)

        // A NEW holder (after a tab switch) subscribes to the store's
        // flow instead of only reading a one-time snapshot.
        val scope = kotlinx.coroutines.CoroutineScope(
            kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.Unconfined
        )
        var observed: List<PendingQuickAdd> = store.snapshot()
        val job = scope.launch {
            store.pendings.collect { observed = it }
        }
        assertEquals(listOf(a), observed)

        // The OLD holder's in-flight send succeeds and removes the entry:
        // the current holder's observed list follows, so no stale
        // "pending" row remains and the operation_id is free again.
        store.remove("op-a")
        assertEquals(emptyList<PendingQuickAdd>(), observed)
        job.cancel()
        scope.cancel()
    }

    // ---- Required 22: removals carry their outcome ----

    @Test
    fun removalsDistinguishConfirmedFromFailed() {
        val store = QuickAddStore()
        val a = PendingQuickAdd("task A", day1, "op-a")
        val b = PendingQuickAdd("task B", day1, "op-b")
        store.add(a)
        store.add(b)

        store.removeConfirmed("op-a")
        store.removeFailed("op-b")

        // Both leave the pending list, but only A's removal may clear a
        // draft: B's add failed (409), so its input must survive.
        assertEquals(emptyList<PendingQuickAdd>(), store.snapshot())
        val removals = store.removals.value
        assertEquals(2, removals.size)
        assertEquals(a, removals[0].pending)
        assertEquals(QuickAddRemovalKind.CONFIRMED, removals[0].kind)
        assertEquals(b, removals[1].pending)
        assertEquals(QuickAddRemovalKind.FAILED, removals[1].kind)
        org.junit.Assert.assertTrue(removals[0].sequence < removals[1].sequence)
    }

    @Test
    fun removingUnknownOperationPublishesNoRemoval() {
        val store = QuickAddStore()
        store.removeConfirmed("op-missing")
        store.removeFailed("op-missing")
        assertEquals(emptyList<QuickAddRemoval>(), store.removals.value)
    }

    // ---- Required 25: new subscribers start after processed history ----

    @Test
    fun currentRemovalSequenceTracksPublishedRemovals() {
        val store = QuickAddStore()
        assertEquals(0L, store.currentRemovalSequence())
        val a = PendingQuickAdd("task A", day1, "op-a")
        val b = PendingQuickAdd("task B", day1, "op-b")
        store.add(a)
        store.add(b)
        store.removeConfirmed("op-a")
        assertEquals(1L, store.currentRemovalSequence())
        store.removeFailed("op-b")
        assertEquals(2L, store.currentRemovalSequence())
        // A holder created NOW starts at 2: neither removal is replayed
        // to it (each replay used to cost a list fetch).
        store.removeConfirmed("op-missing")
        assertEquals(2L, store.currentRemovalSequence())
    }

    @Test
    fun reAddingSameOperationReplacesInsteadOfDuplicating() {
        val store = QuickAddStore()
        val a = PendingQuickAdd("task A", day1, "op-a")
        store.add(a)
        store.add(a)
        assertEquals(listOf(a), store.snapshot())
    }
}
