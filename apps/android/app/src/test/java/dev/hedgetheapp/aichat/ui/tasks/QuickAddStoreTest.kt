package dev.hedgetheapp.aichat.ui.tasks

import java.time.LocalDate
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

    @Test
    fun reAddingSameOperationReplacesInsteadOfDuplicating() {
        val store = QuickAddStore()
        val a = PendingQuickAdd("task A", day1, "op-a")
        store.add(a)
        store.add(a)
        assertEquals(listOf(a), store.snapshot())
    }
}
