package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.*
import dev.hedgetheapp.aichat.core.network.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import java.time.LocalDate
import java.time.ZoneId
import java.util.UUID

internal class TasksIo(val tasks: TasksApi, val projects: ProjectsApi)

internal data class TasksState(
    val day: LocalDate? = null,
    val tasks: List<TaskDto> = emptyList(),
    val listVersion: Long = 0,
    val hasAnyTasks: Boolean = false,
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val error: String? = null,
    val notice: String? = null,
    val writing: Boolean = false,
    val links: Map<String, List<LinkedDocument>> = emptyMap(),
    val doneExpanded: Boolean = false,
    val editing: TaskDto? = null,
    val savingEdit: Boolean = false,
    val editError: String? = null,
    val projects: List<ProjectSummary> = emptyList(),
    // Quick-add draft is held here (not in the composable) so an in-flight or
    // failed add never loses the typed text.
    val quickAddText: String = "",
    // An add whose outcome is unknown (request may have reached the Worker).
    // Retrying must reuse the same title/day/operation_id.
    val pendingQuickAdd: PendingQuickAdd? = null,
    // After an edit conflict, the fields the user actually changed, to be
    // re-applied on top of the latest server values in the sheet.
    val editReapply: PendingEditReapply? = null,
)

internal data class PendingQuickAdd(
    val title: String,
    val day: LocalDate?,
    val operationId: String,
)

internal enum class TaskEditField { TITLE, DESCRIPTION, PROJECT, DAY, DEFERRED }

internal data class PendingEditReapply(
    val taskId: String,
    val edit: TaskEdit,
    val dirtyFields: Set<TaskEditField>,
)

/** Fields of [edit] whose values differ from [base] (what the user changed). */
internal fun dirtyEditFields(base: TaskDto, edit: TaskEdit): Set<TaskEditField> {
    val fields = mutableSetOf<TaskEditField>()
    if (edit.title != base.title) fields += TaskEditField.TITLE
    if (edit.descriptionMd != base.description_md) fields += TaskEditField.DESCRIPTION
    if (edit.projectId != base.project_id) fields += TaskEditField.PROJECT
    if (edit.day?.toString() != base.scheduled_date) fields += TaskEditField.DAY
    if (edit.deferred != (base.status == "deferred")) fields += TaskEditField.DEFERRED
    return fields
}

internal data class TaskEdit(
    val title: String,
    val descriptionMd: String,
    val projectId: String?,
    val day: LocalDate?,
    val deferred: Boolean,
)

internal class TasksHolder(
    private val io: TasksIo,
    private val scope: CoroutineScope,
    private val onAuthExpired: () -> Unit,
) {
    private val tokyo = ZoneId.of("Asia/Tokyo")
    private val state = MutableStateFlow(TasksState(day = LocalDate.now(tokyo)))
    val flow: StateFlow<TasksState> = state.asStateFlow()

    private val now get() = state.value
    private fun change(f: (TasksState) -> TasksState) {
        state.value = f(now)
    }

    private var generation = 0L
    private var authExpired = false
    private val linkRevisions = mutableMapOf<String, Long>()

    private suspend fun <T> call(f: suspend () -> ApiResult<T>): ApiResult<T> =
        try {
            f()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        }

    private fun auth(r: ApiResult<*>): Boolean {
        if (r is ApiResult.Err && r.kind == HttpKind.AUTH_REQUIRED && !authExpired) {
            authExpired = true
            generation++
            state.value = state.value.copy(
                loading = false,
                writing = false,
                savingEdit = false,
            )
            onAuthExpired()
        }
        return authExpired
    }

    fun selectDay(day: LocalDate?) {
        if (now.writing || authExpired) return
        generation++
        change {
            it.copy(
                day = day,
                tasks = emptyList(),
                listVersion = 0,
                hasAnyTasks = false,
                loading = false,
                loaded = false,
                error = null,
                notice = null,
                links = emptyMap(),
                doneExpanded = false,
            )
        }
        linkRevisions.clear()
        scope.launch { readCurrent() }
    }

    fun refresh() {
        if (now.writing || authExpired) return
        scope.launch { readCurrent() }
    }

    private suspend fun readCurrent() {
        val token = ++generation
        val day = now.day
        change { it.copy(loading = true, error = null) }

        if (day != null) {
            val r = call { io.tasks.dated(day.toString()) }
            if (auth(r) || token != generation) return
            when (r) {
                is ApiResult.Ok -> {
                    val v = r.value
                    change {
                        it.copy(
                            tasks = v.tasks,
                            listVersion = v.list_version,
                            hasAnyTasks = v.tasks.isNotEmpty(),
                            loading = false,
                            loaded = true,
                            error = null,
                        )
                    }
                    loadProjects(token)
                    if (authExpired || token != generation) return
                    loadLinks(token, v.tasks)
                }
                is ApiResult.Err -> change {
                    it.copy(
                        loading = false,
                        error = "通信に失敗しました。もう一度お試しください",
                    )
                }
            }
        } else {
            val r = call { io.tasks.undated() }
            if (auth(r) || token != generation) return
            when (r) {
                is ApiResult.Ok -> {
                    val v = r.value
                    change {
                        it.copy(
                            tasks = v.tasks,
                            listVersion = 0,
                            hasAnyTasks = v.has_any_tasks,
                            loading = false,
                            loaded = true,
                            error = null,
                        )
                    }
                    loadProjects(token)
                    if (authExpired || token != generation) return
                    loadLinks(token, v.tasks)
                }
                is ApiResult.Err -> change {
                    it.copy(
                        loading = false,
                        error = "通信に失敗しました。もう一度お試しください",
                    )
                }
            }
        }
    }

    private suspend fun loadProjects(token: Long) {
        if (authExpired || token != generation) return
        val r = call { io.projects.list() }
        if (auth(r) || token != generation) return
        when (r) {
            is ApiResult.Ok -> change { it.copy(projects = r.value.projects) }
            is ApiResult.Err -> change { it.copy(projects = emptyList()) }
        }
    }

    private suspend fun loadLinks(token: Long, tasks: List<TaskDto>) {
        if (authExpired || token != generation) return
        val visible = visibleTasks(tasks)
        val ids = visible.map { it.id }.toSet()
        linkRevisions.keys.retainAll(ids)
        change { it.copy(links = it.links.filterKeys { id -> id in ids }) }

        for (task in visible) {
            if (authExpired || token != generation) return
            if (linkRevisions[task.id] == task.revision && state.value.links.containsKey(task.id)) {
                continue
            }
            val r = call { io.tasks.documentLinks(task.id) }
            if (auth(r) || token != generation) return
            when (r) {
                is ApiResult.Ok -> {
                    linkRevisions[task.id] = task.revision
                    change { it.copy(links = it.links + (task.id to r.value.documents)) }
                }
                is ApiResult.Err -> {
                    linkRevisions[task.id] = task.revision
                    change { it.copy(links = it.links + (task.id to emptyList())) }
                }
            }
        }
    }

    private suspend fun rereadWithNotice() {
        readCurrent()
        if (!authExpired) {
            change { it.copy(notice = "他の変更と競合しました。最新の内容に更新しました") }
        }
    }

    /**
     * After a 409, reload the list and point the editor at the latest task.
     * Only the fields the user actually edited ([reapply]) are carried over;
     * untouched fields take the latest server values, so a re-save cannot
     * overwrite changes made elsewhere. If the latest task cannot be found
     * in the reloaded list, the sheet is NOT claimed to be up to date.
     */
    private suspend fun rereadForEdit(
        taskId: String,
        fallback: TaskDto,
        reapply: PendingEditReapply? = null,
    ) {
        readCurrent()
        if (authExpired) return
        val latest = now.tasks.find { it.id == taskId }
        if (latest == null) {
            change {
                it.copy(
                    editing = fallback,
                    editReapply = null,
                    editError = "他の変更と競合しました。最新の内容を取得できなかったため、表示は更新されていません。シートを閉じて開き直してください",
                )
            }
            return
        }
        change {
            it.copy(
                editing = latest,
                editReapply = reapply,
                editError = "他の変更と競合しました。最新の内容に更新し、変更した項目だけを残しました。内容を確認して保存し直してください",
            )
        }
    }

    fun setQuickAddText(text: String) {
        change { it.copy(quickAddText = text) }
    }

    fun quickAdd(title: String) {
        val trimmed = title.trim()
        if (trimmed.isEmpty() || now.writing || authExpired) return
        val day = now.day
        val operationId = quickAddOperationId(now.pendingQuickAdd, trimmed, day) {
            UUID.randomUUID().toString()
        }
        launchQuickAdd(PendingQuickAdd(trimmed, day, operationId))
    }

    /** Re-issues the exact stored request (same title, day, operation_id). */
    fun retryPendingQuickAdd() {
        val pending = now.pendingQuickAdd ?: return
        if (now.writing || authExpired) return
        launchQuickAdd(pending)
    }

    private fun launchQuickAdd(pending: PendingQuickAdd) {
        change {
            it.copy(
                writing = true,
                notice = null,
                error = null,
                pendingQuickAdd = pending,
            )
        }
        scope.launch {
            try {
                val r = call {
                    io.tasks.create(pending.operationId, pending.title, pending.day?.toString())
                }
                if (auth(r)) return@launch
                when (r) {
                    is ApiResult.Ok -> {
                        change {
                            it.copy(
                                pendingQuickAdd = null,
                                quickAddText = if (it.quickAddText.trim() == pending.title) "" else it.quickAddText,
                            )
                        }
                        readCurrent()
                    }
                    is ApiResult.Err -> {
                        if (r.kind == HttpKind.CONFLICT) {
                            change { it.copy(pendingQuickAdd = null) }
                            rereadWithNotice()
                        } else {
                            // Outcome unknown: keep the pending request and
                            // the typed text so the user can retry as-is.
                            change {
                                it.copy(error = "通信に失敗しました。入力内容は保持されています。「再試行」で同じ追加を再送信できます")
                            }
                        }
                    }
                }
            } finally {
                if (!authExpired) change { it.copy(writing = false) }
            }
        }
    }

    fun cycleStatus(task: TaskDto) {
        val next = nextStatus(task.status) ?: return
        if (now.writing || authExpired) return
        change { it.copy(writing = true, notice = null, error = null) }
        scope.launch {
            try {
                val r = call { io.tasks.patch(task.id, task.revision, status = next) }
                if (auth(r)) return@launch
                when (r) {
                    is ApiResult.Ok -> {
                        change { s ->
                            s.copy(
                                tasks = s.tasks.map {
                                    if (it.id == task.id) r.value.task else it
                                },
                                listVersion = r.value.list_version ?: s.listVersion,
                            )
                        }
                    }
                    is ApiResult.Err -> {
                        if (r.kind == HttpKind.CONFLICT) {
                            rereadWithNotice()
                        } else {
                            change {
                                it.copy(error = "通信に失敗しました。もう一度お試しください")
                            }
                        }
                    }
                }
            } finally {
                if (!authExpired) change { it.copy(writing = false) }
            }
        }
    }

    fun toggleDoneExpanded() {
        change { it.copy(doneExpanded = !it.doneExpanded) }
    }

    fun openEditor(task: TaskDto) {
        if (now.writing || authExpired) return
        change { it.copy(editing = task, editError = null, editReapply = null) }
    }

    fun closeEditor() {
        if (now.savingEdit) return
        change { it.copy(editing = null, editError = null, editReapply = null) }
    }

    fun saveEdit(edit: TaskEdit) {
        val original = now.editing ?: return
        if (now.savingEdit || now.writing || authExpired) return
        // Fields the user actually changed relative to the current baseline.
        // On a conflict only these are re-applied over the latest values.
        val dirty = dirtyEditFields(original, edit)
        change { it.copy(savingEdit = true, writing = true, editError = null, editReapply = null) }
        scope.launch {
            try {
                var base = original
                val fromDate = base.scheduled_date
                val toDate = edit.day?.toString()

                if (fromDate != toDate) {
                    val fromVersion = if (fromDate == null) {
                        null
                    } else if (now.day?.toString() == fromDate) {
                        now.listVersion
                    } else {
                        val r = call { io.tasks.dated(fromDate) }
                        if (auth(r)) return@launch
                        if (r !is ApiResult.Ok) {
                            change {
                                it.copy(editError = "保存に失敗しました。もう一度お試しください")
                            }
                            return@launch
                        }
                        r.value.list_version
                    }

                    val toVersion = if (toDate == null) {
                        null
                    } else if (now.day?.toString() == toDate) {
                        now.listVersion
                    } else {
                        val r = call { io.tasks.dated(toDate) }
                        if (auth(r)) return@launch
                        if (r !is ApiResult.Ok) {
                            change {
                                it.copy(editError = "保存に失敗しました。もう一度お試しください")
                            }
                            return@launch
                        }
                        r.value.list_version
                    }

                    val mr = call {
                        io.tasks.moveDate(
                            id = base.id,
                            expectedRevision = base.revision,
                            fromDate = fromDate,
                            toDate = toDate,
                            fromListVersion = fromVersion,
                            toListVersion = toVersion,
                        )
                    }
                    if (auth(mr)) return@launch
                    when (mr) {
                        is ApiResult.Ok -> {
                            base = mr.value.task
                            // The move is committed on the server. Make it the
                            // editing baseline immediately, so a later failure
                            // in this same save (or a re-save) retries from the
                            // new date/revision instead of re-requesting the
                            // already-done move and hitting a 409.
                            change { it.copy(editing = base) }
                        }
                        is ApiResult.Err -> {
                            if (mr.kind == HttpKind.CONFLICT) {
                                rereadForEdit(
                                    original.id,
                                    base,
                                    PendingEditReapply(original.id, edit, dirty),
                                )
                            } else {
                                change {
                                    it.copy(editError = "保存に失敗しました。もう一度お試しください")
                                }
                            }
                            return@launch
                        }
                    }
                }

                val titleChanged = edit.title != base.title
                val descriptionChanged = edit.descriptionMd != base.description_md
                val projectChanged = edit.projectId != base.project_id
                val statusChange = when {
                    edit.deferred && base.status != "deferred" -> "deferred"
                    !edit.deferred && base.status == "deferred" -> "todo"
                    else -> null
                }

                if (titleChanged || descriptionChanged || projectChanged || statusChange != null) {
                    val pr = call {
                        io.tasks.patch(
                            id = base.id,
                            expectedRevision = base.revision,
                            title = if (titleChanged) edit.title else null,
                            descriptionMd = if (descriptionChanged) edit.descriptionMd else null,
                            status = statusChange,
                            projectId = if (projectChanged && edit.projectId != null) edit.projectId else null,
                            clearProject = projectChanged && edit.projectId == null,
                        )
                    }
                    if (auth(pr)) return@launch
                    when (pr) {
                        is ApiResult.Ok -> base = pr.value.task
                        is ApiResult.Err -> {
                            if (pr.kind == HttpKind.CONFLICT) {
                                // Dirty fields are recomputed against the
                                // post-move baseline so the reapply carries
                                // only what still differs.
                                val reapply = PendingEditReapply(
                                    original.id,
                                    edit,
                                    dirtyEditFields(base, edit),
                                )
                                rereadForEdit(original.id, base, reapply)
                            } else {
                                change {
                                    it.copy(
                                        editError = if (base != original) {
                                            // The date move already succeeded and
                                            // the baseline above points at it.
                                            "日付の変更は保存されました。その他の変更の保存に失敗しました。内容を確認して保存し直してください"
                                        } else {
                                            "保存に失敗しました。もう一度お試しください"
                                        },
                                    )
                                }
                            }
                            return@launch
                        }
                    }
                }

                change { it.copy(editing = null, editError = null, editReapply = null) }
                readCurrent()
            } finally {
                if (!authExpired) {
                    change { it.copy(savingEdit = false, writing = false) }
                }
            }
        }
    }

    fun deleteEditing() {
        val task = now.editing ?: return
        if (now.writing || authExpired) return
        change { it.copy(writing = true, editError = null) }
        scope.launch {
            try {
                val r = call { io.tasks.patch(task.id, task.revision, status = "cancelled") }
                if (auth(r)) return@launch
                when (r) {
                    is ApiResult.Ok -> {
                        change { it.copy(editing = null, editError = null, editReapply = null) }
                        readCurrent()
                    }
                    is ApiResult.Err -> {
                        if (r.kind == HttpKind.CONFLICT) {
                            rereadForEdit(task.id, task)
                        } else {
                            change {
                                it.copy(editError = "保存に失敗しました。もう一度お試しください")
                            }
                        }
                    }
                }
            } finally {
                if (!authExpired) change { it.copy(writing = false) }
            }
        }
    }

    fun reorder(task: TaskDto, beforeId: String?, afterId: String?) {
        val day = now.day ?: return
        if (now.writing || authExpired) return
        val listVersion = now.listVersion
        change { it.copy(writing = true, notice = null, error = null) }
        scope.launch {
            try {
                val r = call {
                    io.tasks.reorder(
                        id = task.id,
                        expectedRevision = task.revision,
                        scheduledDate = day.toString(),
                        expectedListVersion = listVersion,
                        beforeTaskId = beforeId,
                        afterTaskId = afterId,
                    )
                }
                if (auth(r)) return@launch
                when (r) {
                    is ApiResult.Ok -> readCurrent()
                    is ApiResult.Err -> {
                        if (r.kind == HttpKind.CONFLICT) {
                            rereadWithNotice()
                        } else {
                            change {
                                it.copy(error = "通信に失敗しました。もう一度お試しください")
                            }
                        }
                    }
                }
            } finally {
                if (!authExpired) change { it.copy(writing = false) }
            }
        }
    }
}

/**
 * Same title on the same day as an outcome-unknown add reuses its
 * operation_id, so the Worker can deduplicate instead of creating a
 * second copy. Anything else is a new operation.
 */
internal fun quickAddOperationId(
    pending: PendingQuickAdd?,
    title: String,
    day: LocalDate?,
    newId: () -> String,
): String =
    if (pending != null && pending.title == title && pending.day == day) {
        pending.operationId
    } else {
        newId()
    }

internal val TokyoZoneId: ZoneId = ZoneId.of("Asia/Tokyo")

/** "Today" in Tokyo time for a given instant (re-evaluated on resume). */
internal fun todayInTokyo(now: java.time.Instant): LocalDate =
    LocalDate.ofInstant(now, TokyoZoneId)

internal data class RowPlacement(
    val id: String,
    val topPx: Int,
    val heightPx: Int,
)

/**
 * Drop target index (within the displayed group, in display order) for a
 * drag, derived from the ACTUAL placed position of every row — rows have
 * varying heights (multi-line titles, linked notes), so dividing the drag
 * distance by the moving row's own height lands on the wrong row.
 * The target is the number of other rows whose centre is above the
 * dragged row's centre, which is the moving row's final index.
 */
internal fun dragTargetIndex(
    placements: List<RowPlacement>,
    movingId: String,
    dragOffsetPx: Float,
): Int? {
    val moving = placements.firstOrNull { it.id == movingId } ?: return null
    if (moving.heightPx <= 0) return null
    val draggedCenter = moving.topPx + dragOffsetPx + moving.heightPx / 2f
    return placements.count { row ->
        row.id != movingId && row.topPx + row.heightPx / 2f < draggedCenter
    }.coerceIn(0, (placements.size - 1).coerceAtLeast(0))
}

internal fun nextStatus(status: String): String? = when (status) {
    "todo" -> "in_progress"
    "in_progress" -> "done"
    "done" -> "todo"
    "deferred" -> "todo"
    "cancelled" -> null
    else -> null
}

internal fun visibleTasks(tasks: List<TaskDto>): List<TaskDto> =
    tasks.filter { it.status != "cancelled" }

/**
 * Adjacent ids for a reorder. [all] must be the FULL list for the day,
 * including `cancelled` tasks: the Worker computes neighbours over the
 * full order, so a cancelled task sitting at the head is the real
 * neighbour even though it is never displayed. [targetIndexInGroup] is
 * the index within the displayed (non-cancelled) group of the moving
 * task's done-ness.
 */
internal fun reorderAdjacent(
    all: List<TaskDto>,
    movingId: String,
    targetIndexInGroup: Int,
): Pair<String?, String?>? {
    val moving = all.firstOrNull { it.id == movingId } ?: return null
    val movingDone = moving.status == "done"
    val group = all.filter { it.status != "cancelled" && (it.status == "done") == movingDone }
    val currentIndex = group.indexOfFirst { it.id == movingId }
    if (currentIndex < 0) return null
    if (targetIndexInGroup !in group.indices) return null
    if (targetIndexInGroup == currentIndex) return null

    val remainingGroup = group.filter { it.id != movingId }
    val remainingAll = all.filter { it.id != movingId }.toMutableList()
    val insertIndex = targetIndexInGroup

    val insertPos = if (insertIndex < remainingGroup.size) {
        val nextSame = remainingGroup[insertIndex]
        val idx = remainingAll.indexOfFirst { it.id == nextSame.id }
        if (idx < 0) return null
        idx
    } else {
        val prevSame = remainingGroup.lastOrNull() ?: return null
        val idx = remainingAll.indexOfFirst { it.id == prevSame.id }
        if (idx < 0) return null
        idx + 1
    }

    remainingAll.add(insertPos, moving)
    val newIndex = remainingAll.indexOfFirst { it.id == movingId }
    if (newIndex < 0) return null

    val before = remainingAll.getOrNull(newIndex - 1)?.id
    val after = remainingAll.getOrNull(newIndex + 1)?.id
    return before to after
}
