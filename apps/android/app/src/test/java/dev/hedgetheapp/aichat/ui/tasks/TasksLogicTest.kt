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
        RowPlacement("A", indexInGroup = 0, topPx = 0, heightPx = 100),
        RowPlacement("B", indexInGroup = 1, topPx = 108, heightPx = 40),
        RowPlacement("C", indexInGroup = 2, topPx = 156, heightPx = 100),
    )

    @Test
    fun dragTargetWithUnplacedRowsUsesFullGroupIndex() {
        // Reviewer reproduction: full order [A,B,C,D,E,F], only [A,D,E,F]
        // are placed (B and C are off-screen / unmeasured). Dragging E
        // below F must target full index 5; the old subset-count logic
        // returned 3 with neighbours (C,D).
        val subset = listOf(
            RowPlacement("A", indexInGroup = 0, topPx = 0, heightPx = 50),
            RowPlacement("D", indexInGroup = 3, topPx = 300, heightPx = 50),
            RowPlacement("E", indexInGroup = 4, topPx = 358, heightPx = 50),
            RowPlacement("F", indexInGroup = 5, topPx = 416, heightPx = 50),
        )
        assertEquals(5, dragTargetIndex(subset, "E", 100f))
        // A small drag that does not pass F's centre keeps E at index 4.
        assertEquals(4, dragTargetIndex(subset, "E", 10f))
        // Dragging F up past E's centre only (D's centre not passed) -> 4.
        assertEquals(4, dragTargetIndex(subset, "F", -80f))
    }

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
        val pendings = listOf(
            PendingQuickAdd("buy milk", day, "op-1"),
            PendingQuickAdd("water plants", day, "op-2"),
        )
        assertEquals("op-1", quickAddOperationId(pendings, "buy milk", day) { "op-new" })
        assertEquals("op-2", quickAddOperationId(pendings, "water plants", day) { "op-new" })
        // Different title or different day is a new operation.
        assertEquals("op-new", quickAddOperationId(pendings, "other", day) { "op-new" })
        assertEquals(
            "op-new",
            quickAddOperationId(pendings, "buy milk", day.plusDays(1)) { "op-new" },
        )
        assertEquals("op-new", quickAddOperationId(emptyList(), "buy milk", day) { "op-new" })
    }

    // ---- Required 7: delay until the next Tokyo midnight ----

    @Test
    fun nextTokyoMidnightDelayTargetsComingMidnight() {
        // 2026-12-29T14:30Z = 23:30 Tokyo: 30 minutes to midnight.
        assertEquals(
            30 * 60 * 1000L,
            nextTokyoMidnightDelayMillis(Instant.parse("2026-12-29T14:30:00Z")),
        )
        // Just after Tokyo midnight: almost a full day remains.
        val delay = nextTokyoMidnightDelayMillis(Instant.parse("2026-12-29T15:00:01Z"))
        assertEquals(24 * 60 * 60 * 1000L - 1000L, delay)
    }

    // ---- Required 7 (round 3): the midnight wait is recomputed on resume ----

    @Test
    fun midnightDelayRecomputedAtResumeAfterDeepSleep() {
        // Armed at 23:00 Tokyo for 60 minutes; the device then deep-sleeps
        // ~50 minutes (delay does not count sleep). On resume at 23:50
        // Tokyo the wait must be recomputed as 10 minutes — reusing the
        // pre-sleep remainder would fire at 00:50 instead of midnight.
        assertEquals(
            10 * 60 * 1000L,
            nextTokyoMidnightDelayMillis(Instant.parse("2026-12-29T14:50:00Z")),
        )
    }

    // ---- Required 18: editor reload target after a 409 ----

    @Test
    fun editorReloadDateDistinguishesUnsavedDayChangeFromCommittedMove() {
        val editing = task("A").copy(scheduled_date = "2026-01-01", revision = 1)
        val reapply = PendingEditReapply(
            taskId = "A",
            edit = TaskEdit(
                title = "renamed",
                descriptionMd = "",
                projectId = null,
                day = LocalDate.of(2026, 1, 3),
                deferred = false,
            ),
            dirtyFields = setOf(TaskEditField.TITLE, TaskEditField.DAY),
        )
        // Round 4 premise correction: DAY being among the unsaved fields
        // does NOT mean the move succeeded. When the move was REJECTED
        // (409), the task still lives on 2026-01-01, so the reload must
        // fetch the ORIGINAL date — fetching 2026-01-03 (the old test's
        // premise) can never find the task.
        assertEquals("2026-01-01", editorReloadDate(editing, reapply))
        assertEquals(
            "2026-01-01",
            editorReloadDate(editing, reapply, moveCommitted = false, committedDay = null),
        )
        // A move that was actually COMMITTED: the reload uses the date
        // the Worker returned for the moved task.
        assertEquals(
            "2026-01-03",
            editorReloadDate(
                editing, reapply,
                moveCommitted = true, committedDay = "2026-01-03",
            ),
        )
        // Round 6 (required 18-2): after a move committed to the
        // Worker's returned date, the user may edit the date AGAIN in
        // the sheet (reapply.day now differs from committedDay). The
        // committed location and the unsaved desired date are
        // independent: the reload must still fetch the COMMITTED date,
        // not the stale row date. (Round 5 expected the row date here;
        // that expectation encoded the bug.)
        assertEquals(
            "2026-01-02",
            editorReloadDate(
                editing, reapply,
                moveCommitted = true, committedDay = "2026-01-02",
            ),
        )
        // No day change: reload the task's own current date.
        val titleOnly = reapply.copy(dirtyFields = setOf(TaskEditField.TITLE))
        assertEquals("2026-01-01", editorReloadDate(editing, titleOnly))
        assertEquals("2026-01-01", editorReloadDate(editing, null))
        // A reapply for a DIFFERENT task never redirects the fetch.
        val other = reapply.copy(taskId = "B")
        assertEquals(
            "2026-01-01",
            editorReloadDate(editing, other, moveCommitted = true, committedDay = "2026-01-03"),
        )
    }

    // ---- Required 18 (round 5): 409 current date drives recovery ----

    @Test
    fun editorReloadDateUsesRecoveredCurrentDate() {
        val editing = task("A").copy(scheduled_date = "2026-01-01", revision = 1)
        // No committed move, but a 409 reported the task now lives on
        // 2026-01-05 (moved on the Web): recovery fetches THAT date.
        assertEquals(
            "2026-01-05",
            editorReloadDate(editing, null, recoveredDay = "2026-01-05", hasRecoveredDay = true),
        )
        // Known-undated beats the stale row date too.
        assertNull(
            editorReloadDate(editing, null, recoveredDay = null, hasRecoveredDay = true)
        )
        // Without the knowledge flag, the row date is used as before.
        assertEquals(
            "2026-01-01",
            editorReloadDate(editing, null, recoveredDay = "2026-01-05", hasRecoveredDay = false),
        )
    }

    @Test
    fun parseConflictCurrentDayReadsStaleStateCurrent() {
        val body = """{"error":"stale_state","current":{"id":"A","scheduled_date":"2026-01-05","revision":5}}"""
        assertEquals("2026-01-05", parseConflictCurrentDay(body)?.date)
        // Current task without a date: known-undated (date null, result non-null).
        val undated = """{"error":"stale_state","current":{"id":"A","scheduled_date":null,"revision":5}}"""
        val parsedUndated = parseConflictCurrentDay(undated)
        org.junit.Assert.assertNotNull(parsedUndated)
        assertNull(parsedUndated?.date)
        // No current at all / unparseable: no hint.
        assertNull(parseConflictCurrentDay("""{"error":"stale_state"}"""))
        assertNull(parseConflictCurrentDay("not json"))
        assertNull(parseConflictCurrentDay(null))
    }

    @Test
    fun parseConflictCurrentDayReadsMoveDateShapeAndDistinguishesMissing() {
        // Required 18 (round 6): the MOVE endpoint nests the task
        // (`current.task.scheduled_date`) and adds list versions.
        val moveBody = """{"error":"stale_state","current":{"task":{"id":"A","scheduled_date":"2026-12-30","revision":5},"from_list_version":8,"to_list_version":3}}"""
        assertEquals("2026-12-30", parseConflictCurrentDay(moveBody)?.date)
        // Explicit null inside the nested task: known-undated.
        val moveUndated = """{"error":"stale_state","current":{"task":{"id":"A","scheduled_date":null,"revision":5},"from_list_version":8,"to_list_version":null}}"""
        val parsedMoveUndated = parseConflictCurrentDay(moveUndated)
        org.junit.Assert.assertNotNull(parsedMoveUndated)
        assertNull(parsedMoveUndated?.date)
        // A 409 whose current carries NO date field at all (e.g. only a
        // list version) is UNKNOWN — it must not be read as "undated".
        assertNull(parseConflictCurrentDay("""{"error":"stale_state","current":{"list_version":5}}"""))
        assertNull(parseConflictCurrentDay("""{"error":"stale_state","current":{"task":{"id":"A","revision":5}}}"""))
    }

    // ---- Required 22 (round 5): draft↔request binding by generation ----

    @Test
    fun quickAddDraftBelongsOnlyToItsSubmittingGeneration() {
        val day = LocalDate.of(2026, 12, 29)
        val pending = PendingQuickAdd("日報", day, "op-1")
        // The exact input the request was submitted from.
        org.junit.Assert.assertTrue(
            quickAddDraftBelongsToRequest(pending, "日報", day, "op-1", 3L, 3L)
        )
        // Same title + day, but the user typed since (generation moved
        // on — e.g. re-typed the same text in a new holder): NOT the
        // request's draft, so its confirmation must not clear it.
        org.junit.Assert.assertFalse(
            quickAddDraftBelongsToRequest(pending, "日報", day, "op-1", 3L, 4L)
        )
        // A different request's confirmation never claims the draft.
        org.junit.Assert.assertFalse(
            quickAddDraftBelongsToRequest(pending, "日報", day, "op-2", 3L, 3L)
        )
        // No recorded source (draft typed in a holder that never
        // submitted): never cleared by a confirmation.
        org.junit.Assert.assertFalse(
            quickAddDraftBelongsToRequest(pending, "日報", day, null, -1L, 0L)
        )
    }

    // ---- Required 22: only the matching confirmed add clears the draft ----

    @Test
    fun quickAddDraftMatchesOnlySameTitleAndSameDay() {
        val day = LocalDate.of(2026, 12, 29)
        val pending = PendingQuickAdd("日報", day, "op-1")
        // The draft this request came from: same title, view on its day.
        org.junit.Assert.assertTrue(quickAddDraftMatches(pending, "日報", day))
        org.junit.Assert.assertTrue(quickAddDraftMatches(pending, "  日報 ", day))
        // Same title typed for ANOTHER day is an unrelated draft.
        org.junit.Assert.assertFalse(quickAddDraftMatches(pending, "日報", day.plusDays(1)))
        org.junit.Assert.assertFalse(quickAddDraftMatches(pending, "日報", null))
        // A different draft entirely.
        org.junit.Assert.assertFalse(quickAddDraftMatches(pending, "別のタスク", day))
        org.junit.Assert.assertFalse(quickAddDraftMatches(pending, "", day))
    }

    // ---- Required 5: unsaved fields survive a committed date move ----

    @Test
    fun editReapplyAfterMoveKeepsUnsavedFieldsOnly() {
        // Baseline AFTER the move: new date + new revision, old title/text.
        val moved = task("A").copy(
            title = "old title",
            description_md = "old description",
            scheduled_date = "2026-01-02",
            revision = 2,
        )
        val edit = TaskEdit(
            title = "new title",
            descriptionMd = "new description",
            projectId = null,
            day = LocalDate.of(2026, 1, 2),
            deferred = false,
        )
        val reapply = editReapplyAfterMove("A", moved, edit)
        assertEquals(
            setOf(TaskEditField.TITLE, TaskEditField.DESCRIPTION),
            reapply!!.dirtyFields,
        )
        assertEquals("new title", reapply.edit.title)
        assertEquals("new description", reapply.edit.descriptionMd)

        // Nothing left unsaved -> no reapply.
        val clean = TaskEdit(
            title = "old title",
            descriptionMd = "old description",
            projectId = null,
            day = LocalDate.of(2026, 1, 2),
            deferred = false,
        )
        assertNull(editReapplyAfterMove("A", moved, clean))
    }
}
