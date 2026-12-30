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
    // Required 22 (round 5): the draft↔request correspondence. Every
    // text change bumps [quickAddGeneration]; submitting a quick-add
    // records the operation_id and the generation it was submitted
    // from. A CONFIRMED removal may clear the draft only when the
    // source operation matches AND the generation is unchanged — a
    // same-title draft typed later (even if it happens to read the
    // same text again) belongs to a different generation and survives.
    val quickAddGeneration: Long = 0,
    val quickAddSourceOperationId: String? = null,
    val quickAddSourceGeneration: Long = -1,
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
    // Required 18 (round 5): the task's CURRENT date as reported by a
    // 409 response (`current.scheduled_date`) — e.g. the task was moved
    // on the Web while this sheet was open. Recovery fetches must use
    // it instead of the stale list date. [editRecoveredDayKnown]
    // distinguishes "known to be undated" (null date) from "unknown".
    val editRecoveredDay: String? = null,
    val editRecoveredDayKnown: Boolean = false,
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

/** The edit-sheet input a task row initialises the sheet with. */
internal fun editOfTask(task: TaskDto): TaskEdit = TaskEdit(
    title = task.title,
    descriptionMd = task.description_md,
    projectId = task.project_id,
    day = task.scheduled_date?.let { runCatching { LocalDate.parse(it) }.getOrNull() },
    deferred = task.status == "deferred",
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
    // Required 18 (round 5): per-task knowledge of where the task
    // CURRENTLY lives, kept across sheet close/reopen (the state fields
    // are reset per editing session, and the visible list row can be
    // stale). A null VALUE means "known to be undated"; containsKey is
    // what distinguishes known from unknown.
    private val committedMoveDays = mutableMapOf<String, String?>()
    private val recoveredCurrentDays = mutableMapOf<String, String?>()
    // Required 21 (round 6): the SERVER baseline a stored reapply was
    // computed against (the latest task fetched after a conflict). It
    // survives close/reopen like the reapply itself, so reopening from
    // a STALE list row never recomputes the dirty set against that row
    // and silently drops post-conflict edits.
    private val reapplyBaselines = mutableMapOf<String, TaskDto>()
    // Required 18/27/31 (round 7): ONE lifetime for all recovery
    // knowledge of a task. [committedMoveDays], [recoveredCurrentDays]
    // and [reapplyBaselines] are only meaningful while the task has a
    // live reapply (unsaved fields kept for recovery); when that
    // reapply is dropped — a different task is opened, a normal cancel
    // discards it, a save completes — the location/baseline knowledge
    // is dropped with it, so a later, unrelated edit of the same task
    // is never mistaken for a recovery. Location knowledge itself is
    // last-writer-wins: a committed move and a 409-reported current
    // date each CLEAR the other, so a stale committed destination can
    // never outrank a newer 409 current date (required 18).
    private fun noteCommittedLocation(taskId: String, day: String?) {
        committedMoveDays[taskId] = day
        recoveredCurrentDays.remove(taskId)
    }

    private fun noteRecoveredLocation(taskId: String, day: String?) {
        recoveredCurrentDays[taskId] = day
        committedMoveDays.remove(taskId)
    }

    private fun clearRecoveryKnowledge(taskId: String) {
        committedMoveDays.remove(taskId)
        recoveredCurrentDays.remove(taskId)
        reapplyBaselines.remove(taskId)
    }

    // Required 21/30 (round 7): drafts the SHEET itself reports as a
    // result of (re-)initialisation — the baseline's own values when
    // the sheet opens or its baseline is replaced, and those values
    // with the stored reapply applied on top. Such a report is NOT a
    // user edit: the holder must neither recompute the dirty set from
    // it (the stale list row's untouched fields would become "edits"
    // against the latest server baseline — required 30) nor drop
    // fields from it. A draft that matches neither expected report is
    // a genuine user edit, and its dirty set is recomputed FROM
    // SCRATCH against the latest baseline, so a field the user
    // reverted to the baseline value leaves the recovery set
    // (required 21) instead of being merged back in monotonically.
    private var sheetGeneratedDrafts: Set<TaskEdit> = emptySet()

    private fun reappliedDraft(baseline: TaskDto, reapply: PendingEditReapply?): TaskEdit {
        val base = editOfTask(baseline)
        val pending = reapply?.takeIf { it.taskId == baseline.id } ?: return base
        return TaskEdit(
            title = if (TaskEditField.TITLE in pending.dirtyFields) pending.edit.title else base.title,
            descriptionMd = if (TaskEditField.DESCRIPTION in pending.dirtyFields) {
                pending.edit.descriptionMd
            } else base.descriptionMd,
            projectId = if (TaskEditField.PROJECT in pending.dirtyFields) {
                pending.edit.projectId
            } else base.projectId,
            day = if (TaskEditField.DAY in pending.dirtyFields) pending.edit.day else base.day,
            deferred = if (TaskEditField.DEFERRED in pending.dirtyFields) {
                pending.edit.deferred
            } else base.deferred,
        )
    }

    private fun noteSheetSync(baseline: TaskDto, reapply: PendingEditReapply?) {
        sheetGeneratedDrafts = setOf(editOfTask(baseline), reappliedDraft(baseline, reapply))
    }
    // Required 25: at most one coalesced quick-add list refresh is
    // scheduled at a time (see scheduleQuickAddListRefresh).
    private val quickAddRefreshScheduled = java.util.concurrent.atomic.AtomicBoolean(false)

    /**
     * Coalesced list refresh after quick-add confirmations (required
     * 25): waits until the store's removal sequence has been quiet for
     * a short window, then fetches ONCE — a burst of consecutive
     * confirmations costs one list fetch, not one per confirmation.
     */
    private fun scheduleQuickAddListRefresh() {
        val store = quickAddStore ?: return
        if (!quickAddRefreshScheduled.compareAndSet(false, true)) return
        scope.launch {
            try {
                var target = store.currentRemovalSequence()
                while (true) {
                    kotlinx.coroutines.delay(80)
                    val current = store.currentRemovalSequence()
                    if (current == target) break
                    target = current
                }
            } finally {
                quickAddRefreshScheduled.set(false)
            }
            if (!authExpired) readCurrent()
        }
    }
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
            // Required 25: start AFTER the already-processed removal
            // history. The starting sequence is captured HERE, in the
            // (synchronous) constructor — capturing it inside the
            // launched collector would lose removals published between
            // construction and the collector's first run. Replaying
            // every past confirmation on each tab return used to fire
            // one list fetch per past add (12 past adds -> 13 fetches);
            // a new holder only handles removals published from now on,
            // plus the current pending snapshot it was built with.
            val removalStartSequence = store.currentRemovalSequence()
            scope.launch {
                var seen = removalStartSequence
                store.removals.collect { removals ->
                    val fresh = removals.filter { it.sequence > seen }
                    if (fresh.isNotEmpty()) {
                        seen = fresh.maxOf { it.sequence }
                        var anyConfirmed = false
                        for (removal in fresh) {
                            if (removal.kind != QuickAddRemovalKind.CONFIRMED) continue
                            anyConfirmed = true
                            change { s ->
                                // Required 22 (round 5): only the
                                // draft that THIS request was submitted
                                // from (same operation, unchanged input
                                // generation) may be cleared.
                                val belongs = quickAddDraftBelongsToRequest(
                                    removal.pending, s.quickAddText, s.day,
                                    s.quickAddSourceOperationId,
                                    s.quickAddSourceGeneration, s.quickAddGeneration,
                                )
                                s.copy(
                                    quickAddText = if (belongs) "" else s.quickAddText,
                                    quickAddSourceOperationId =
                                        if (belongs) null else s.quickAddSourceOperationId,
                                )
                            }
                        }
                        // Required 25: a burst of confirmations is
                        // coalesced into ONE list refresh (see
                        // scheduleQuickAddListRefresh), not one fetch
                        // per removal.
                        if (anyConfirmed && !authExpired) scheduleQuickAddListRefresh()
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

    /**
     * Required 21 (round 6): the reapply to keep when a reload finishes,
     * WITHOUT losing a stored post-conflict reapply on reopen. When a
     * stored [captured] reapply exists, its dirty set is PRESERVED: the
     * sheet's first draft report after reopening is just the stale list
     * row's own values (the sheet initialises from the row it was
     * opened with), so recomputing dirty fields from that draft against
     * the stale row would erase fields the user changed after the
     * conflict (e.g. a DAY change back to the row's date). Genuine new
     * typing after reopen (draft differs from the row's own values) is
     * folded in, computed against the stored conflict baseline.
     */
    private fun effectiveReapply(
        taskId: String,
        rowBaseline: TaskDto,
        captured: PendingEditReapply?,
    ): PendingEditReapply? {
        if (captured == null) {
            return liveReapply(taskId, reapplyBaselines[taskId] ?: rowBaseline, null)
        }
        val draft = now.editDraft ?: return captured
        // Required 21/30 (round 7): a sheet-generated report (the
        // sheet initialising from its baseline, or re-applying the
        // stored reapply on top of it — including the SECOND report
        // after a reopen) is not a user edit. Keep [captured] exactly;
        // recomputing from it would mark the baseline's untouched
        // fields as edits against the latest server values.
        if (draft in sheetGeneratedDrafts) return captured
        // Legacy guard (sheets that report before [noteSheetSync] ran):
        // the stale row's own values on reopen are not a user edit.
        val baseline = reapplyBaselines[taskId]
        if (baseline != null && baseline != rowBaseline && draft == editOfTask(rowBaseline)) {
            return captured
        }
        // A genuine user edit: recompute the dirty set FROM SCRATCH
        // against the latest baseline. A field the user reverted to
        // the baseline value is NOT dirty any more (required 21) —
        // the round-6 merge (`captured.dirtyFields + newDirty`) only
        // ever grew the set, so a withdrawn change came back.
        val newDirty = dirtyEditFields(baseline ?: rowBaseline, draft)
        if (newDirty.isEmpty()) return null
        return PendingEditReapply(taskId, draft, newDirty)
    }

    private suspend fun rereadForEdit(
        taskId: String,
        fallback: TaskDto,
        reapply: PendingEditReapply? = null,
        currentDateHint: ConflictCurrentDay? = null,
    ) {
        // Required 20: if the sheet is closed or a different task is
        // opened while this reload is in flight, its (late) response
        // must not overwrite the current editing state.
        val session = editSession
        val sequence = ++editReloadSequence
        if (currentDateHint != null) {
            val hintDate = currentDateHint.date
            // Required 18 (round 5): the 409 response carried the task's
            // CURRENT date (e.g. it was moved on the Web). The visible
            // list is the OLD date, so readCurrent() can never find the
            // task — fetch the hinted date's list directly, and remember
            // the hint so later in-sheet reloads keep using it.
            // Required 18 (round 7): this 409 is NEWER location
            // knowledge than any earlier committed move — recording it
            // clears the committed destination, and the session flags
            // follow, so no later reload can prefer the stale move.
            noteRecoveredLocation(taskId, currentDateHint.date)
            change {
                it.copy(
                    editRecoveredDay = currentDateHint.date,
                    editRecoveredDayKnown = true,
                    editMoveCommitted = false,
                    editCommittedDay = null,
                )
            }
            val result = if (currentDateHint.date != null) {
                call { io.tasks.dated(currentDateHint.date) }
            } else {
                call { io.tasks.undated() }
            }
            if (auth(result)) return
            if (session != editSession || sequence != editReloadSequence) return
            if (now.editing?.id != taskId) return
            val effective = effectiveReapply(taskId, fallback, reapply)
            val latest = when (result) {
                is ApiResult.Ok -> when (val v = result.value) {
                    is DatedTasks -> v.tasks.find { it.id == taskId }
                    is UndatedTasks -> v.tasks.find { it.id == taskId }
                    else -> null
                }
                is ApiResult.Err -> null
            }
            if (latest == null) {
                noteSheetSync(fallback, effective)
                change {
                    it.copy(
                        editing = fallback,
                        editReapply = effective,
                        editError = "他の変更と競合しました。最新の内容を取得できなかったため、表示は更新されていません。未保存の変更は保持されています。シート内の「最新の内容を再取得」でもう一度取得してください",
                    )
                }
                return
            }
            // Required 21 (round 6): this fetched task is the baseline
            // the preserved reapply was computed against.
            reapplyBaselines[taskId] = latest
            noteSheetSync(latest, effective)
            change {
                it.copy(
                    editing = latest,
                    editReapply = effective,
                    // Required 28: when the recovered date IS the
                    // displayed day, the fetch above IS the current
                    // list — adopt its tasks and list_version too.
                    // Discarding the version left now.listVersion
                    // stale, so a following date move was rejected
                    // with another 409 on the from-list version.
                    tasks = if (hintDate == it.day?.toString() ||
                        (hintDate == null && it.day == null)
                    ) {
                        when (val v = (result as? ApiResult.Ok)?.value) {
                            is DatedTasks -> v.tasks
                            is UndatedTasks -> v.tasks
                            else -> it.tasks
                        }
                    } else it.tasks,
                    listVersion = if (hintDate != null &&
                        hintDate == it.day?.toString()
                    ) {
                        ((result as? ApiResult.Ok)?.value as? DatedTasks)?.list_version
                            ?: it.listVersion
                    } else it.listVersion,
                    editError = "他の変更と競合しました。最新の内容に更新し、変更した項目だけを残しました。内容を確認して保存し直してください",
                )
            }
            return
        }
        val refreshed = readCurrent()
        if (authExpired) return
        if (session != editSession || sequence != editReloadSequence) return
        if (now.editing?.id != taskId) return
        // Required 21: fold in whatever the user typed after the failed
        // save (and during this fetch), not only the save-time snapshot.
        val effective = effectiveReapply(taskId, fallback, reapply)
        // Only a task from THIS successful response counts as the latest
        // value; on failure the previously held list is stale.
        val latest = if (refreshed) now.tasks.find { it.id == taskId } else null
        if (latest == null) {
            noteSheetSync(fallback, effective)
            change {
                it.copy(
                    editing = fallback,
                    editReapply = effective,
                    // Required 18: do NOT send the user to close/reopen —
                    // that used to discard the reapply. The sheet offers
                    // an in-place reload, and the unsaved fields stay in
                    // [reapply] until a reload succeeds.
                    editError = "他の変更と競合しました。最新の内容を取得できなかったため、表示は更新されていません。未保存の変更は保持されています。シート内の「最新の内容を再取得」でもう一度取得してください",
                )
            }
            return
        }
        reapplyBaselines[taskId] = latest
        noteSheetSync(latest, effective)
        change {
            it.copy(
                editing = latest,
                editReapply = effective,
                editError = "他の変更と競合しました。最新の内容に更新し、変更した項目だけを残しました。内容を確認して保存し直してください",
            )
        }
    }

    fun setQuickAddText(text: String) {
        // Required 22 (round 5): every input change is a new input
        // generation, so a confirmation for an older submission can no
        // longer claim the current text as its own draft.
        change {
            it.copy(quickAddText = text, quickAddGeneration = it.quickAddGeneration + 1)
        }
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
        val target = existing ?: PendingQuickAdd(trimmed, day, UUID.randomUUID().toString())
        // Required 22 (round 5): bind the visible draft to THIS
        // submission (operation + current input generation). Only a
        // confirmation of this operation, arriving while the input is
        // untouched since, may clear the draft.
        change {
            it.copy(
                quickAddSourceOperationId = target.operationId,
                quickAddSourceGeneration = it.quickAddGeneration,
            )
        }
        launchQuickAdd(target)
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
                            // Required 22 (round 5): only THIS
                            // request's confirmed success may clear the
                            // draft, and only when the visible draft is
                            // still the very input this request was
                            // submitted from (same operation_id AND
                            // unchanged input generation) — a same-title
                            // draft typed afterwards, in this or a new
                            // holder, is a different draft and stays.
                            val belongs = quickAddDraftBelongsToRequest(
                                pending, it.quickAddText, it.day,
                                it.quickAddSourceOperationId,
                                it.quickAddSourceGeneration, it.quickAddGeneration,
                            )
                            it.copy(
                                pendingQuickAdds = it.pendingQuickAdds.filterNot { p -> p.operationId == pending.operationId },
                                quickAddText = if (belongs) "" else it.quickAddText,
                                quickAddSourceOperationId =
                                    if (belongs) null else it.quickAddSourceOperationId,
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
        // Required 27 (round 7): opening a DIFFERENT task drops the
        // previous task's reapply (the state holds only one). Its
        // baseline / current-day / committed-move knowledge shares
        // that lifetime and is dropped with it — left behind, it made
        // a later normal cancel of that task look like a recovery.
        now.editReapply?.takeIf { it.taskId != task.id }?.let {
            clearRecoveryKnowledge(it.taskId)
        }
        noteSheetSync(task, keep)
        change {
            it.copy(
                editing = task,
                editError = if (keep != null) it.editError else null,
                editReapply = keep,
                editDraft = null,
                // Required 18 (round 5): a move COMMITTED in an earlier
                // save of THIS task survives close/reopen — resetting it
                // here sent the reopen reload back to the stale list
                // row's date, where the task no longer exists.
                editMoveCommitted = committedMoveDays.containsKey(task.id),
                editCommittedDay = committedMoveDays[task.id],
                editRecoveredDay = recoveredCurrentDays[task.id],
                editRecoveredDayKnown = recoveredCurrentDays.containsKey(task.id),
            )
        }
        if (keep != null) reloadEditorLatest()
    }

    fun closeEditor() {
        if (now.savingEdit) return
        // Required 20: closing the sheet invalidates in-flight reloads.
        editSession++
        // Required 27: a NORMAL cancel must DISCARD the draft. Round 5
        // folded the live draft into a reapply on EVERY close, so edits
        // the user cancelled were restored (and even re-saved) on the
        // next open, with a spurious conflict notice and reload.
        // Required 21 (rounds 5-6): only a RECOVERY state — a conflict /
        // failed save with a stored reapply, a committed-but-unfinished
        // move, or a 409-recovered current date — keeps the latest
        // input as a reapply, folded against the stored conflict
        // baseline (see effectiveReapply), never against a stale row.
        val editing = now.editing
        // Required 27 (round 7): recovery is a property of THIS
        // session only — a live reapply, a move committed in this
        // session, or a current day recovered in this session. The
        // per-task maps no longer count on their own: their lifetime
        // is tied to the reapply (see clearRecoveryKnowledge), and
        // when no reapply survives this close they are cleared below.
        val recoveryActive = editing != null && (
            now.editReapply?.taskId == editing.id ||
                now.editMoveCommitted || now.editRecoveredDayKnown
            )
        val refreshedReapply = if (editing != null && recoveryActive && now.editDraft != null) {
            effectiveReapply(
                editing.id,
                editing,
                now.editReapply?.takeIf { it.taskId == editing.id },
            )
        } else if (editing != null && recoveryActive) {
            now.editReapply?.takeIf { it.taskId == editing.id }
        } else {
            null
        }
        // No reapply survives this close -> the task's recovery
        // knowledge (baseline, current day, committed move) ends here
        // too, whatever path led here.
        if (editing != null && refreshedReapply == null) {
            clearRecoveryKnowledge(editing.id)
        }
        sheetGeneratedDrafts = emptySet()
        // editReapply is deliberately kept (see openEditor): it is only
        // dropped by a successful save/delete, or when a different task
        // is opened.
        change {
            it.copy(
                editing = null, editError = null, editDraft = null,
                editReapply = refreshedReapply,
            )
        }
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
        // Round 6: on REOPEN the sheet's first draft report is the stale
        // row's own values; effectiveReapply keeps the stored reapply
        // for that case instead of recomputing it away.
        val captured = effectiveReapply(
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
            now.editRecoveredDay, now.editRecoveredDayKnown,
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
            // fold the live draft in before applying the response —
            // except the stale row's own initial report on reopen,
            // which effectiveReapply does not treat as a user edit.
            val effective = effectiveReapply(current.id, current, reapply)
            val latest = when (result) {
                is ApiResult.Ok -> when (val v = result.value) {
                    is DatedTasks -> v.tasks.find { it.id == current.id }
                    is UndatedTasks -> v.tasks.find { it.id == current.id }
                    else -> null
                }
                is ApiResult.Err -> null
            }
            if (latest == null) {
                noteSheetSync(current, effective)
                change {
                    it.copy(
                        editReapply = effective,
                        editError = "最新の内容を取得できませんでした。未保存の変更は保持されています。もう一度「最新の内容を再取得」を押してください",
                    )
                }
                return@launch
            }
            reapplyBaselines[current.id] = latest
            noteSheetSync(latest, effective)
            change {
                it.copy(
                    editing = latest,
                    editReapply = effective,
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
                // the Worker commits the move below. Round 5: a move
                // committed by an EARLIER, still-unfinished save of this
                // same task (its entry survives in [committedMoveDays]
                // until a save completes) is restored instead of being
                // discarded, so a re-save after reopening keeps the
                // committed destination as its baseline knowledge.
                editMoveCommitted = committedMoveDays.containsKey(original.id),
                editCommittedDay = committedMoveDays[original.id],
                editDraft = edit,
            )
        }
        scope.launch {
            try {
                var base = original
                val fromDate = base.scheduled_date
                val toDate = edit.day?.toString()

                if (fromDate != toDate) {
                    // Required 28 (round 7): NEVER reuse the displayed
                    // list's version for a date move. The displayed
                    // list may predate a move made elsewhere (the task
                    // was moved INTO the displayed day, bumping its
                    // version, or OUT of the destination day), so both
                    // sides are fetched fresh here — reusing the stale
                    // displayed version for the destination made the
                    // Worker answer 409 forever. Required 31: a fetch
                    // failure keeps the unsaved fields as a reapply, so
                    // closing the sheet after the failure does not lose
                    // them (the save start cleared the old reapply).
                    val failedReapply = PendingEditReapply(original.id, edit, dirty)
                    val fromVersion = if (fromDate == null) {
                        null
                    } else {
                        val r = call { io.tasks.dated(fromDate) }
                        if (auth(r)) return@launch
                        if (r !is ApiResult.Ok) {
                            noteSheetSync(original, failedReapply)
                            change {
                                it.copy(
                                    editReapply = failedReapply,
                                    editError = "保存に失敗しました。もう一度お試しください",
                                )
                            }
                            return@launch
                        }
                        r.value.list_version
                    }

                    val toVersion = if (toDate == null) {
                        null
                    } else {
                        val r = call { io.tasks.dated(toDate) }
                        if (auth(r)) return@launch
                        if (r !is ApiResult.Ok) {
                            noteSheetSync(original, failedReapply)
                            change {
                                it.copy(
                                    editReapply = failedReapply,
                                    editError = "保存に失敗しました。もう一度お試しください",
                                )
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
                            // Required 18 (round 5): remember the
                            // committed destination per task, so it
                            // survives closing and reopening the sheet.
                            // Round 7: this is the newest location
                            // knowledge, so it clears any recovered
                            // current day recorded earlier.
                            noteCommittedLocation(original.id, base.scheduled_date)
                            reapplyBaselines[original.id] = base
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
                            noteSheetSync(base, remaining)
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
                                    editRecoveredDay = null,
                                    editRecoveredDayKnown = false,
                                )
                            }
                        }
                        is ApiResult.Err -> {
                            if (mr.kind == HttpKind.CONFLICT) {
                                rereadForEdit(
                                    original.id,
                                    base,
                                    PendingEditReapply(original.id, edit, dirty),
                                    // Required 18 (round 5): the 409
                                    // may carry the task's current
                                    // date (moved elsewhere).
                                    parseConflictCurrentDay(mr.rawBody),
                                )
                            } else {
                                // Required 31 (round 7): the move
                                // request itself failed in transport —
                                // keep every unsaved field as a reapply
                                // so closing and reopening the sheet
                                // restores them, like a PATCH failure.
                                val failedReapply =
                                    PendingEditReapply(original.id, edit, dirty)
                                noteSheetSync(original, failedReapply)
                                change {
                                    it.copy(
                                        editReapply = failedReapply,
                                        editError = "保存に失敗しました。もう一度お試しください",
                                    )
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
                                rereadForEdit(
                                    original.id, base, reapply,
                                    parseConflictCurrentDay(pr.rawBody),
                                )
                            } else {
                                val keptReapply = editReapplyAfterMove(original.id, base, edit)
                                noteSheetSync(base, keptReapply)
                                change {
                                    it.copy(
                                        // Keep the unsaved fields as a reapply
                                        // against the current baseline so the
                                        // sheet keeps showing them and a
                                        // re-save sends only what is left.
                                        editReapply = keptReapply,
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

                // The save completed: the per-task location knowledge
                // has served its purpose (the refreshed list is now
                // the baseline), so it must not redirect a future,
                // unrelated edit of this task.
                clearRecoveryKnowledge(original.id)
                sheetGeneratedDrafts = emptySet()
                change { it.copy(editing = null, editError = null, editReapply = null, editDraft = null, editMoveCommitted = false, editCommittedDay = null, editRecoveredDay = null, editRecoveredDayKnown = false) }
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
                        clearRecoveryKnowledge(task.id)
                        sheetGeneratedDrafts = emptySet()
                        change { it.copy(editing = null, editError = null, editReapply = null, editDraft = null, editMoveCommitted = false, editCommittedDay = null, editRecoveredDay = null, editRecoveredDayKnown = false) }
                        readCurrent()
                    }
                    is ApiResult.Err -> {
                        if (r.kind == HttpKind.CONFLICT) {
                            rereadForEdit(task.id, task, null, parseConflictCurrentDay(r.rawBody))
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

/**
 * Required 22 (round 5): title + day matching is NOT enough to call a
 * draft "the one this request came from" — the user may have typed the
 * same title again for the same day after submitting (or in a new
 * holder). The draft belongs to the request only when it is still the
 * exact input the request was submitted from: same operation_id as the
 * recorded source AND no input change (generation) since submission.
 */
internal fun quickAddDraftBelongsToRequest(
    pending: PendingQuickAdd,
    draftText: String,
    currentDay: LocalDate?,
    sourceOperationId: String?,
    sourceGeneration: Long,
    currentGeneration: Long,
): Boolean =
    sourceOperationId == pending.operationId &&
        sourceGeneration == currentGeneration &&
        quickAddDraftMatches(pending, draftText, currentDay)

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
    recoveredDay: String? = null,
    hasRecoveredDay: Boolean = false,
): String? =
    if (hasRecoveredDay) {
        // Required 18 (round 7): a 409-reported current date is the
        // NEWEST location knowledge. Round 6 always preferred a
        // committed move, so a task moved again elsewhere after the
        // commit kept being fetched from the old destination. The
        // holder records location knowledge last-writer-wins (a 409
        // hint clears the committed entry and vice versa), so this
        // branch and the committed branch below never hold competing
        // values from different points in time.
        recoveredDay
    } else if (
        // Required 18 (round 6): the server's COMMITTED location and
        // the user's UNSAVED desired date are independent. Once a move
        // committed, the task lives on [committedDay] (null = undated)
        // no matter what date the still-unsaved reapply now asks for —
        // round 5 required reapply.day == committedDay, so editing the
        // date again after a committed move sent the reopen reload back
        // to the stale list row's date, where the task no longer lives.
        // A reapply belonging to a DIFFERENT task never redirects.
        moveCommitted &&
        (reapply == null || reapply.taskId == editing.id)
    ) {
        committedDay
    } else {
        editing.scheduled_date
    }

/**
 * The task's current location as carried by a 409 response
 * (`{error: "stale_state", current: {...}}`). A null [date] inside a
 * non-null result means the current task is UNDATED; a null result
 * means the response carried no usable `current` at all.
 */
internal data class ConflictCurrentDay(val date: String?)

internal fun parseConflictCurrentDay(rawBody: String?): ConflictCurrentDay? {
    if (rawBody.isNullOrBlank()) return null
    val root = runCatching { F3Wire.json.parseToJsonElement(rawBody) }.getOrNull()
        as? kotlinx.serialization.json.JsonObject ?: return null
    val current = root["current"] as? kotlinx.serialization.json.JsonObject ?: return null
    // Required 18 (round 6): the Worker's 409 shapes differ per API.
    // A normal PATCH returns the task itself as `current`
    // (`current.scheduled_date`); a date MOVE returns a snapshot
    // (`current.task.scheduled_date`, plus from/to list versions);
    // reorder/create return `current.task` too or only a list version.
    // A MISSING scheduled_date field means the response carries no
    // usable date at all -> return null (unknown), NOT a known-undated
    // hint. Only an explicit JSON null or a string counts as knowledge.
    val taskObject = (current["task"] as? kotlinx.serialization.json.JsonObject) ?: current
    if ("scheduled_date" !in taskObject) return null
    val element = taskObject["scheduled_date"]
    if (element is kotlinx.serialization.json.JsonNull) return ConflictCurrentDay(null)
    val date = (element as? kotlinx.serialization.json.JsonPrimitive)
        ?.takeIf { it.isString }?.content ?: return null
    return ConflictCurrentDay(date)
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
