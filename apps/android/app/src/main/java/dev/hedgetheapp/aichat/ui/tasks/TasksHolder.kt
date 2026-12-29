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
)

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

    private suspend fun rereadForEdit(taskId: String, fallback: TaskDto) {
        readCurrent()
        if (authExpired) return
        val latest = now.tasks.find { it.id == taskId } ?: fallback
        change {
            it.copy(
                editing = latest,
                editError = "他の変更と競合しました。最新の内容に更新しました。内容を確認して保存し直してください",
            )
        }
    }

    fun quickAdd(title: String) {
        val trimmed = title.trim()
        if (trimmed.isEmpty() || now.writing || authExpired) return
        val operationId = UUID.randomUUID().toString()
        val day = now.day
        change { it.copy(writing = true, notice = null, error = null) }
        scope.launch {
            try {
                val r = call { io.tasks.create(operationId, trimmed, day?.toString()) }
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
        change { it.copy(editing = task, editError = null) }
    }

    fun closeEditor() {
        if (now.savingEdit) return
        change { it.copy(editing = null, editError = null) }
    }

    fun saveEdit(edit: TaskEdit) {
        val original = now.editing ?: return
        if (now.savingEdit || now.writing || authExpired) return
        change { it.copy(savingEdit = true, writing = true, editError = null) }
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
                        is ApiResult.Ok -> base = mr.value.task
                        is ApiResult.Err -> {
                            if (mr.kind == HttpKind.CONFLICT) {
                                rereadForEdit(original.id, base)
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
                                rereadForEdit(original.id, base)
                            } else {
                                change {
                                    it.copy(editError = "保存に失敗しました。もう一度お試しください")
                                }
                            }
                            return@launch
                        }
                    }
                }

                change { it.copy(editing = null, editError = null) }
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
                        change { it.copy(editing = null, editError = null) }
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

internal fun reorderAdjacent(
    all: List<TaskDto>,
    movingId: String,
    targetIndexInGroup: Int,
): Pair<String?, String?>? {
    val moving = all.firstOrNull { it.id == movingId } ?: return null
    val movingDone = moving.status == "done"
    val group = all.filter { (it.status == "done") == movingDone }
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
