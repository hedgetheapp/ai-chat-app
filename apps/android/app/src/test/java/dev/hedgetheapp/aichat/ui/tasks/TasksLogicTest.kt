package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.TaskDto
import java.time.Instant
import java.time.LocalDate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TasksLogicTest {

    private fun task(id: String, status: String = "todo") = TaskDto(
        id = id,
        owner_type = "user",
        title = id,
        status = status,
        source_type = "manual",
        revision = 1,
        created_at = "2026-01-01T00:00:00Z",
        updated_at = "2026-01-01T00:00:00Z",
    )

    // ---- Required 2: neighbours come from the FULL list (cancelled too) ----

    @Test
    fun reorderAdjacentCountsCancelledAtHead() {
        // Real order [X(cancelled), A, B]; moving B to the displayed head
        // must report X as the before-neighbour, not null.
        val all = listOf(task("X", "cancelled"), task("A"), task("B"))
        assertEquals("X" to "A", reorderAdjacent(all, "B", 0))
    }

    @Test
    fun reorderAdjacentCountsCancelledInMiddle() {
        val all = listOf(task("A"), task("X", "cancelled"), task("B"))
        assertEquals("B" to null, reorderAdjacent(all, "A", 1))
    }

    @Test
    fun reorderAdjacentNoMoveAndUnknown() {
        val all = listOf(task("A"), task("B"))
        assertNull(reorderAdjacent(all, "A", 0))
        assertNull(reorderAdjacent(all, "missing", 0))
        assertNull(reorderAdjacent(all, "A", 5))
    }

    // ---- Required 3: drag target from actual row placements ----

    private val placements = listOf(
        RowPlacement("A", topPx = 0, heightPx = 100),
        RowPlacement("B", topPx = 108, heightPx = 40),
        RowPlacement("C", topPx = 156, heightPx = 100),
    )

    @Test
    fun dragTargetUsesActualHeightsNotMovingRowHeight() {
        // Short row B dragged 60px down: its centre (188) has not passed
        // C's centre (206), so it must stay at index 1. Dividing by B's own
        // height (60/40 -> 2 steps) would wrongly send it to the end.
        assertEquals(1, dragTargetIndex(placements, "B", 60f))
        // Dragged further, past C's centre, it does go last.
        assertEquals(2, dragTargetIndex(placements, "B", 100f))
    }

    @Test
    fun dragTargetUpAndNoMove() {
        assertEquals(0, dragTargetIndex(placements, "A", 30f))
        assertEquals(1, dragTargetIndex(placements, "C", -120f))
        assertEquals(0, dragTargetIndex(placements, "C", -300f))
        assertNull(dragTargetIndex(placements, "missing", 0f))
    }

    // ---- Required 7: Tokyo "today" ----

    @Test
    fun todayInTokyoCrossesAtTokyoMidnight() {
        // 2026-12-29T15:30Z is already 2026-12-30 00:30 in Tokyo.
        assertEquals(
            LocalDate.of(2026, 12, 30),
            todayInTokyo(Instant.parse("2026-12-29T15:30:00Z")),
        )
        assertEquals(
            LocalDate.of(2026, 12, 29),
            todayInTokyo(Instant.parse("2026-12-29T14:59:00Z")),
        )
    }

    // ---- Required 4: only actually-edited fields are re-applied ----

    @Test
    fun dirtyEditFieldsDetectsOnlyChangedFields() {
        val base = task("A").copy(
            title = "old title",
            description_md = "old description",
            project_id = "p1",
            scheduled_date = "2026-01-01",
        )
        val onlyTitle = TaskEdit(
            title = "new title",
            descriptionMd = "old description",
            projectId = "p1",
            day = LocalDate.of(2026, 1, 1),
            deferred = false,
        )
        assertEquals(setOf(TaskEditField.TITLE), dirtyEditFields(base, onlyTitle))

        val nothing = TaskEdit(
            title = "old title",
            descriptionMd = "old description",
            projectId = "p1",
            day = LocalDate.of(2026, 1, 1),
            deferred = false,
        )
        assertEquals(emptySet<TaskEditField>(), dirtyEditFields(base, nothing))

        val dayAndProject = TaskEdit(
            title = "old title",
            descriptionMd = "old description",
            projectId = null,
            day = null,
            deferred = true,
        )
        assertEquals(
            setOf(TaskEditField.PROJECT, TaskEditField.DAY, TaskEditField.DEFERRED),
            dirtyEditFields(base, dayAndProject),
        )
    }

    // ---- Required 6: quick-add retry reuses the operation_id ----

    @Test
    fun quickAddOperationIdReuseRules() {
        val day = LocalDate.of(2026, 1, 1)
        val pending = PendingQuickAdd("buy milk", day, "op-1")
        assertEquals("op-1", quickAddOperationId(pending, "buy milk", day) { "op-new" })
        // Different title or different day is a new operation.
        assertEquals("op-new", quickAddOperationId(pending, "other", day) { "op-new" })
        assertEquals(
            "op-new",
            quickAddOperationId(pending, "buy milk", day.plusDays(1)) { "op-new" },
        )
        assertEquals("op-new", quickAddOperationId(null, "buy milk", day) { "op-new" })
    }
}
