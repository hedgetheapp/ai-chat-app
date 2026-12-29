package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.*
import dev.hedgetheapp.aichat.core.network.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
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
    // Adds whose outcome is unknown (request may have reached the Worker).
    // Retrying must reuse the same title/day/operation_id. Several may be
    // outstanding at once; a new add never overwrites an older one.
    val pendingQuickAdds: List<PendingQuickAdd> = emptyList(),
    // After an edit conflict, the fields the user actually changed, to be
    // re-applied on top of the latest server values in the sheet.
    val editReapply: PendingEditReapply? = null,
    // The sheet's CURRENT input, reported on every change (required 21):
    // a reload started after a conflict must carry the edits made since
    // the failed save, not just the snapshot taken at save time.
    val editDraft: TaskEdit? = null,
    // Required 18: a date move that the Worker actually COMMITTED during
    // the current save (and the date it returned). An unsaved DAY change
    // in [editReapply] alone does NOT mean the task moved — a 409 on the
    // move leaves the task on its original date.
    val editMoveCommitted: Boolean = false,
    val editCommittedDay: String? = null,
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
    private val quickAddStore: QuickAddStore? = null,
    // Quick-add sends run on this (process) scope so leaving the tasks
    // screen cannot cancel a request whose outcome must stay tracked.
    private val processScope: CoroutineScope = scope,
    private val onAuthExpired: () -> Unit,
) {
    private val tokyo = ZoneId.of("Asia/Tokyo")
    private val state = MutableStateFlow(
        TasksState(
            day = LocalDate.now(tokyo),
            pendingQuickAdds = quickAddStore?.snapshot() ?: emptyList(),
        )
    )
    val flow: StateFlow<TasksState> = state.asStateFlow()

    private val now get() = state.value

    // State updates go through the atomic StateFlow update: quick-add
    // completions run on the process (IO) scope while screen actions run
    // on the screen scope, and a read-modify-write from two threads
    // could drop one side's change.
    private fun change(f: (TasksState) -> TasksState) {
        state.update(f)
    }

    private var generation = 0L
    private var authExpired = false
    private val linkRevisions = mutableMapOf<String, Long>()
    // Required 20: identifies the current editing session. Reload
    // responses captured under an older session (sheet closed, another
    // task opened) are discarded instead of overwriting the new sheet.
    private var editSession = 0L
    // Monotonic per-holder reload counter: of two overlapping editor
    // reloads, only the LATEST one's response may be applied.
    private var editReloadSequence = 0L

    init {
        // Required 17: keep following the process-scoped quick-add store
        // for this holder's whole lifetime. A holder created after a tab
        // switch must see requests confirmed/removed by an OLDER holder's
        // in-flight send: its snapshot-only read at construction would
        // otherwise keep showing the request as pending forever (and a
        // same-title re-add would reuse the confirmed operation_id).
        val store = quickAddStore
        if (store != null) {
            // Required 17 (round 4): pending-list SYNCHRONISATION is kept
            // separate from the network-bound list refresh. The old
            // single collector awaited readCurrent() inside the collect
            // block, so while a slow list fetch was in flight, a SECOND
            // removal was not applied to this holder's state — and
            // quickAdd() consulted that stale snapshot and reused the
            // already-confirmed operation_id. This collector only mirrors
            // the store's list (no suspension on network calls).
            scope.launch {
                store.pendings.collect { current ->
                    change { s -> s.copy(pendingQuickAdds = current) }
                }
            }
            // Removals (with their outcome) drive the side effects: a
            // CONFIRMED removal may clear the draft it came from
            // (required 22 — a FAILED removal, e.g. a 409, must not) and
            // refreshes the visible list. The refresh runs in its own
            // launched coroutine so it never blocks list synchronisation.
            scope.launch {
                var seen = 0L
                store.removals.collect { removals ->
                    val fresh = removals.filter { it.sequence > seen }
                    if (fresh.isNotEmpty()) {
                        seen = fresh.maxOf { it.sequence }
                        for (removal in fresh) {
                            if (removal.kind != QuickAddRemovalKind.CONFIRMED) continue
                            change { s ->
                                s.copy(
                                    quickAddText = if (
                                        quickAddDraftMatches(removal.pending, s.quickAddText, s.day)
                                    ) "" else s.quickAddText,
                                )
                            }
                            if (!authExpired) scope.launch { readCurrent() }
                        }
                    }
                }
            }
        }
    }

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
            state.update {
                it.copy(
                    loading = false,
                    writing = false,
                    savingEdit = false,
                )
            }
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

    /**
     * Reloads the current list. Returns true only when THIS call's list
     * request succeeded, so callers never mistake the previously held
     * (stale) tasks for a fresh response.
     */
    private suspend fun readCurrent(): Boolean {
        val token = ++generation
        val day = now.day
        change { it.copy(loading = true, error = null) }

        if (day != null) {
            val r = call { io.tasks.dated(day.toString()) }
            if (auth(r) || token != generation) return false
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
                    if (authExpired || token != generation) return true
                    loadLinks(token, v.tasks)
                    return true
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
            if (auth(r) || token != generation) return false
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
                    if (authExpired || token != generation) return true
                    loadLinks(token, v.tasks)
                    return true
                }
                is ApiResult.Err -> change {
                    it.copy(
                        loading = false,
                        error = "通信に失敗しました。もう一度お試しください",
                    )
                }
            }
        }
        return false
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
                    // Do not cache a failure as an empty link list: only
                    // successful results are cached, so a later load can
                    // retry this task's links.
                    change { it.copy(links = it.links + (task.id to emptyList())) }
                }
            }
        }
    }

    private suspend fun rereadWithNotice() {
        val refreshed = readCurrent()
        if (authExpired) return
        if (refreshed) {
            change { it.copy(notice = "他の変更と競合しました。最新の内容に更新しました") }
        } else {
            // The reload failed: the held list is stale and must not be
            // presented as the latest server state.
            change {
                it.copy(
                    notice = null,
                    error = "他の変更と競合しましたが、最新の内容を取得できませんでした。一覧を確認してから操作し直してください",
                )
            }
        }
    }

    /**
     * After a 409, reload the list and point the editor at the latest task.
     * Only the fields the user actually edited ([reapply]) are carried over;
     * untouched fields take the latest server values, so a re-save cannot
     * overwrite changes made elsewhere. If the latest task cannot be found
     * in the reloaded list, the sheet is NOT claimed to be up to date.
     */
    /**
     * The reapply to keep when a reload finishes NOW (required 21): the
     * sheet's live draft may have moved on since the reload started
     * (the user kept typing after the conflict, or even during the
     * fetch). Recompute the dirty fields from the CURRENT draft against
     * [baseline] — the task the sheet was showing — so post-conflict
     * edits survive the reload. Falls back to [captured] when the sheet
     * has not reported a draft.
     */
    private fun liveReapply(
        taskId: String,
        baseline: TaskDto,
        captured: PendingEditReapply?,
    ): PendingEditReapply? {
        val draft = now.editDraft ?: return captured
        val dirty = dirtyEditFields(baseline, draft)
        return if (dirty.isEmpty()) null else PendingEditReapply(taskId, draft, dirty)
    }

    private suspend fun rereadForEdit(
        taskId: String,
        fallback: TaskDto,
        reapply: PendingEditReapply? = null,
    ) {
        // Required 20: if the sheet is closed or a different task is
        // opened while this reload is in flight, its (late) response
        // must not overwrite the current editing state.
        val session = editSession
        val sequence = ++editReloadSequence
        val refreshed = readCurrent()
        if (authExpired) return
        if (session != editSession || sequence != editReloadSequence) return
        if (now.editing?.id != taskId) return
        // Required 21: fold in whatever the user typed after the failed
        // save (and during this fetch), not only the save-time snapshot.
        val effectiveReapply = liveReapply(taskId, fallback, reapply)
        // Only a task from THIS successful response counts as the latest
        // value; on failure the previously held list is stale.
        val latest = if (refreshed) now.tasks.find { it.id == taskId } else null
        if (latest == null) {
            change {
                it.copy(
                    editing = fallback,
                    editReapply = effectiveReapply,
                    // Required 18: do NOT send the user to close/reopen —
                    // that used to discard the reapply. The sheet offers
                    // an in-place reload, and the unsaved fields stay in
                    // [reapply] until a reload succeeds.
                    editError = "他の変更と競合しました。最新の内容を取得できなかったため、表示は更新されていません。未保存の変更は保持されています。シート内の「最新の内容を再取得」でもう一度取得してください",
                )
            }
            return
        }
        change {
            it.copy(
                editing = latest,
                editReapply = effectiveReapply,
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
        // Same title on the same day as an outstanding request reuses that
        // request (same operation_id) instead of registering a duplicate.
        // Required 17 (round 4): the reuse decision reads the STORE's
        // latest snapshot at send time, not this holder's mirrored list —
        // the mirror can lag behind a removal that is still being
        // processed, and reusing a confirmed operation_id would make the
        // Worker replay the old response instead of adding the new task.
        val latestPendings = quickAddStore?.snapshot() ?: now.pendingQuickAdds
        val existing = latestPendings.firstOrNull {
            it.title == trimmed && it.day == day
        }
        launchQuickAdd(existing ?: PendingQuickAdd(trimmed, day, UUID.randomUUID().toString()))
    }

    /** Re-issues the exact stored request (same title, day, operation_id). */
    fun retryPendingQuickAdd(pending: PendingQuickAdd) {
        if (now.writing || authExpired) return
        val latestPendings = quickAddStore?.snapshot() ?: now.pendingQuickAdds
        if (pending !in latestPendings) return
        launchQuickAdd(pending)
    }

    private fun launchQuickAdd(pending: PendingQuickAdd) {
        // Record the request in the process-scoped store BEFORE sending, so
        // it survives this holder (screen transitions) and is never lost or
        // overwritten by another add.
        quickAddStore?.add(pending)
        change {
            it.copy(
                writing = true,
                notice = null,
                error = null,
                pendingQuickAdds = quickAddStore?.snapshot() ?: (it.pendingQuickAdds + pending).distinct(),
            )
        }
        processScope.launch {
            try {
                val r = call {
                    io.tasks.create(pending.operationId, pending.title, pending.day?.toString())
                }
                if (auth(r)) return@launch
                when (r) {
                    is ApiResult.Ok -> {
                        quickAddStore?.removeConfirmed(pending.operationId)
                        change {
                            it.copy(
                                pendingQuickAdds = it.pendingQuickAdds.filterNot { p -> p.operationId == pending.operationId },
                                // Required 22: only THIS request's
                                // confirmed success may clear the draft,
                                // and only when the visible draft is the
                                // one for this request (same title AND
                                // same target day as the current view) —
                                // an unrelated draft typed for another
                                // day stays.
                                quickAddText = if (
                                    quickAddDraftMatches(pending, it.quickAddText, it.day)
                                ) "" else it.quickAddText,
                            )
                        }
                        readCurrent()
                    }
                    is ApiResult.Err -> {
                        if (r.kind == HttpKind.CONFLICT) {
                            // Required 22: a conflicted add created
                            // nothing; the removal is FAILED, so no
                            // holder clears any draft for it.
                            quickAddStore?.removeFailed(pending.operationId)
                            change {
                                it.copy(pendingQuickAdds = it.pendingQuickAdds.filterNot { p -> p.operationId == pending.operationId })
                            }
                            rereadWithNotice()
                        } else {
                            // Outcome unknown: the pending request stays in
                            // the store and can be re-sent from its own
                            // labelled row (target day + title).
                            change {
                                it.copy(error = "通信に失敗しました。追加の結果は未確定です。下の「未確定の追加」から同じ追加を再送信できます")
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
        // Required 20: a new editing session begins; any reload response
        // still in flight for a previous sheet is now stale.
        editSession++
        // Required 18: unsaved fields from a failed (409) save survive
        // closing the sheet. Reopening the SAME task restores them and
        // immediately reloads the latest values from inside the sheet,
        // instead of reopening on the stale list copy.
        val keep = now.editReapply?.takeIf { it.taskId == task.id }
        change {
            it.copy(
                editing = task,
                editError = if (keep != null) it.editError else null,
                editReapply = keep,
                editDraft = null,
                editMoveCommitted = false,
                editCommittedDay = null,
            )
        }
        if (keep != null) reloadEditorLatest()
    }

    fun closeEditor() {
        if (now.savingEdit) return
        // Required 20: closing the sheet invalidates in-flight reloads.
        editSession++
        // editReapply is deliberately kept (see openEditor): it is only
        // dropped by a successful save/delete, or when a different task
        // is opened.
        change { it.copy(editing = null, editError = null, editDraft = null) }
    }

    /**
     * Required 21: the sheet reports its current input on every change,
     * so a reload can carry edits made after a conflict (and during the
     * reload itself) instead of the save-time snapshot.
     */
    fun updateEditDraft(edit: TaskEdit) {
        if (now.editing == null) return
        change { it.copy(editDraft = edit) }
    }

    /**
     * Required 18: reload the edited task's latest values WITHOUT
     * closing the sheet, keeping the unsaved fields ([TasksState.editReapply])
     * until the reload succeeds. When the edit already moved the task to
     * another date, that destination date is the fetch target — the
     * currently displayed list no longer contains the task.
     */
    fun reloadEditorLatest() {
        val current = now.editing ?: return
        if (now.savingEdit || authExpired) return
        // Required 21: capture the sheet's CURRENT input first — edits
        // made after the conflict (title tweaks, added description) are
        // part of the unsaved set, not just the save-time snapshot.
        val captured = liveReapply(
            current.id,
            current,
            now.editReapply?.takeIf { it.taskId == current.id },
        )
        if (captured != now.editReapply) {
            change { it.copy(editReapply = captured) }
        }
        val reapply = captured
        // Required 18: the fetch target follows whether a date move was
        // actually COMMITTED (and the date the Worker returned), not
        // merely whether DAY is among the unsaved fields.
        val targetDate = editorReloadDate(
            current, reapply, now.editMoveCommitted, now.editCommittedDay,
        )
        // Required 20: only the latest reload of the current session may
        // apply its response; earlier / other-sheet responses are dropped.
        val session = editSession
        val sequence = ++editReloadSequence
        if (targetDate == now.day?.toString()) {
            scope.launch { rereadForEdit(current.id, current, reapply) }
            return
        }
        scope.launch {
            val result = if (targetDate != null) {
                call { io.tasks.dated(targetDate) }
            } else {
                call { io.tasks.undated() }
            }
            if (auth(result)) return@launch
            if (session != editSession || sequence != editReloadSequence) return@launch
            if (now.editing?.id != current.id) return@launch
            // The user may have typed more while this fetch was running:
            // fold the live draft in before applying the response.
            val effectiveReapply = liveReapply(current.id, current, reapply)
            val latest = when (result) {
                is ApiResult.Ok -> when (val v = result.value) {
                    is DatedTasks -> v.tasks.find { it.id == current.id }
                    is UndatedTasks -> v.tasks.find { it.id == current.id }
                    else -> null
                }
                is ApiResult.Err -> null
            }
            if (latest == null) {
                change {
                    it.copy(
                        editReapply = effectiveReapply,
                        editError = "最新の内容を取得できませんでした。未保存の変更は保持されています。もう一度「最新の内容を再取得」を押してください",
                    )
                }
                return@launch
            }
            change {
                it.copy(
                    editing = latest,
                    editReapply = effectiveReapply,
                    editError = "最新の内容に更新し、変更した項目だけを残しました。内容を確認して保存し直してください",
                )
            }
        }
    }

    fun saveEdit(edit: TaskEdit) {
        val original = now.editing ?: return
        if (now.savingEdit || now.writing || authExpired) return
        // Fields the user actually changed relative to the current baseline.
        // On a conflict only these are re-applied over the latest values.
        val dirty = dirtyEditFields(original, edit)
        change {
            it.copy(
                savingEdit = true, writing = true, editError = null, editReapply = null,
                // Required 18: this save's date change is UNSAVED until
                // the Worker commits the move below; a previous save's
                // committed move must not leak into this attempt.
                editMoveCommitted = false, editCommittedDay = null,
                editDraft = edit,
            )
        }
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
                            // The still-unsaved fields are carried as a
                            // reapply at the same time: replacing the baseline
                            // re-initialises the sheet inputs, and without the
                            // reapply the typed title/description would be
                            // lost before the PATCH below runs.
                            val remaining = editReapplyAfterMove(original.id, base, edit)
                            change {
                                it.copy(
                                    editing = base,
                                    editReapply = remaining,
                                    // Required 18: record the COMMITTED
                                    // move and the date the Worker
                                    // returned, so a later reload fetches
                                    // the destination — distinct from an
                                    // unsaved DAY change, which must
                                    // fetch the task's original date.
                                    editMoveCommitted = true,
                                    editCommittedDay = base.scheduled_date,
                                )
                            }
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
                                        // Keep the unsaved fields as a reapply
                                        // against the current baseline so the
                                        // sheet keeps showing them and a
                                        // re-save sends only what is left.
                                        editReapply = editReapplyAfterMove(original.id, base, edit),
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

                change { it.copy(editing = null, editError = null, editReapply = null, editDraft = null, editMoveCommitted = false, editCommittedDay = null) }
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
                        change { it.copy(editing = null, editError = null, editReapply = null, editDraft = null, editMoveCommitted = false, editCommittedDay = null) }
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
/**
 * Required 22: a CONFIRMED quick-add may clear the quick-add draft only
 * when the visible draft is the one that request came from — same title
 * AND the view is still on the request's target day. A same-title draft
 * typed for another day, or a draft belonging to a FAILED request, is
 * never cleared.
 */
internal fun quickAddDraftMatches(
    pending: PendingQuickAdd,
    draftText: String,
    currentDay: LocalDate?,
): Boolean = pending.title == draftText.trim() && pending.day == currentDay

internal fun quickAddOperationId(
    pendings: List<PendingQuickAdd>,
    title: String,
    day: LocalDate?,
    newId: () -> String,
): String =
    pendings.firstOrNull { it.title == title && it.day == day }?.operationId ?: newId()

internal val TokyoZoneId: ZoneId = ZoneId.of("Asia/Tokyo")

/**
 * "Today" in Tokyo time for a given instant.
 * Uses [java.time.Instant.atZone] + [java.time.ZonedDateTime.toLocalDate]:
 * `LocalDate.ofInstant` only exists on API 34+, while minSdk is 33.
 */
internal fun todayInTokyo(now: java.time.Instant): LocalDate =
    now.atZone(TokyoZoneId).toLocalDate()

/** Milliseconds from [now] until the next Tokyo midnight (always > 0). */
internal fun nextTokyoMidnightDelayMillis(now: java.time.Instant): Long {
    val zoned = now.atZone(TokyoZoneId)
    val nextMidnight = zoned.toLocalDate().plusDays(1).atStartOfDay(TokyoZoneId)
    return java.time.Duration.between(now, nextMidnight.toInstant()).toMillis().coerceAtLeast(1L)
}

/**
 * The date whose list an editor reload must fetch (required 18).
 *
 * Round 4 correction: an unsaved DAY change in [reapply] does NOT mean
 * the task moved. When the date move itself was rejected with a 409,
 * the task still lives on its ORIGINAL date, and fetching the unsaved
 * destination date can never find it. The destination is used only when
 * a move was actually COMMITTED during this save ([moveCommitted]) —
 * and then the date the Worker returned ([committedDay]) is used, not
 * the typed value. In every other case the task's current scheduled
 * date is the fetch target (null = the undated list).
 */
internal fun editorReloadDate(
    editing: TaskDto,
    reapply: PendingEditReapply?,
    moveCommitted: Boolean = false,
    committedDay: String? = null,
): String? =
    if (
        moveCommitted &&
        reapply != null && reapply.taskId == editing.id &&
        reapply.edit.day?.toString() == committedDay
    ) {
        committedDay
    } else {
        editing.scheduled_date
    }

/**
 * The reapply to keep after a date move has committed (or a later PATCH
 * failed): the fields of [edit] that still differ from the NEW baseline
 * [base]. The day itself is no longer dirty (the move already happened),
 * while unsaved title/description/project/deferred edits survive, so the
 * sheet can re-show them and a re-save sends only what is left.
 */
internal fun editReapplyAfterMove(
    taskId: String,
    base: TaskDto,
    edit: TaskEdit,
): PendingEditReapply? {
    val dirty = dirtyEditFields(base, edit)
    return if (dirty.isEmpty()) null else PendingEditReapply(taskId, edit, dirty)
}

internal data class RowPlacement(
    val id: String,
    /** Index of this row within the FULL displayed group (not the placed subset). */
    val indexInGroup: Int,
    val topPx: Int,
    val heightPx: Int,
)

/**
 * Drop target index (within the displayed group, in display order) for a
 * drag. [placements] comes from the CURRENT layout info
 * (`LazyListState.layoutInfo.visibleItemsInfo`) and may be a SUBSET of the
 * group: rows outside the viewport have no placement. Each placement
 * therefore carries its index within the full group, and the target is
 * computed as movement relative to the moving row's own full index:
 * dragging down adds one for every placed row below whose centre the
 * dragged centre has passed; dragging up subtracts one for every placed
 * row above whose centre it has passed. Unplaced rows never contribute,
 * so a subset can no longer shift the result.
 */
internal fun dragTargetIndex(
    placements: List<RowPlacement>,
    movingId: String,
    dragOffsetPx: Float,
): Int? {
    val moving = placements.firstOrNull { it.id == movingId } ?: return null
    if (moving.heightPx <= 0) return null
    val draggedCenter = moving.topPx + dragOffsetPx + moving.heightPx / 2f
    var target = moving.indexInGroup
    for (row in placements) {
        if (row.id == movingId || row.heightPx <= 0) continue
        val center = row.topPx + row.heightPx / 2f
        if (row.indexInGroup < moving.indexInGroup && center > draggedCenter) target--
        if (row.indexInGroup > moving.indexInGroup && center < draggedCenter) target++
    }
    return target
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
