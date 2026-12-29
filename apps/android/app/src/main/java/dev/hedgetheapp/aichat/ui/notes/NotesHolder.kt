package dev.hedgetheapp.aichat.ui.notes

import dev.hedgetheapp.aichat.core.model.NoteDocument
import dev.hedgetheapp.aichat.core.model.ProjectSummary
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.core.network.ProjectsApi
import java.text.Normalizer
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

internal enum class NoteSaveState { Saved, Saving, Failed }

internal data class NotesState(
    val loading: Boolean = true,
    val error: String? = null,
    val notes: List<NoteDocument> = emptyList(),
    val query: String = "",
    val creating: Boolean = false,
    val openId: String? = null,
    val detail: NoteDocument? = null,
    val detailLoading: Boolean = false,
    val detailError: String? = null,
    val title: String = "",
    val content: String = "",
    val dirty: Boolean = false,
    val saveState: NoteSaveState = NoteSaveState.Saved,
    val expired: Boolean = false,
)

internal fun visibleNotes(notes: List<NoteDocument>, query: String): List<NoteDocument> {
    val normalizedQuery = Normalizer.normalize(query, Normalizer.Form.NFKC).lowercase(Locale.ROOT)
    return notes.filter { note ->
        val normalizedTitle = Normalizer.normalize(note.title, Normalizer.Form.NFKC).lowercase(Locale.ROOT)
        normalizedTitle.contains(normalizedQuery)
    }
}

internal fun sortNotes(notes: List<NoteDocument>): List<NoteDocument> =
    notes.distinctBy { it.id }.sortedWith(
        compareByDescending<NoteDocument> { it.is_favorite }
            .thenByDescending { it.updated_at }
            .thenBy { it.id },
    )

internal class NotesIo(
    val projects: suspend () -> ApiResult<List<ProjectSummary>>,
    val listProject: suspend (String) -> ApiResult<List<NoteDocument>>,
    val listUnaffiliated: suspend () -> ApiResult<List<NoteDocument>>,
    val detail: suspend (String) -> ApiResult<NoteDocument>,
    val create: suspend (String, String, String?) -> ApiResult<NoteDocument>,
    val patch: suspend (String, Long, String?, String?) -> ApiResult<NoteDocument>,
    val setPinned: suspend (String, Long, Boolean) -> ApiResult<NoteDocument>,
    val setFavorite: suspend (String, Long, Boolean) -> ApiResult<NoteDocument>,
) {
    constructor(api: NotesApi, projectsApi: ProjectsApi) : this(
        projects = {
            when (val result = projectsApi.list()) {
                is ApiResult.Ok -> ApiResult.Ok(result.value.projects, result.status)
                is ApiResult.Err -> result
            }
        },
        listProject = { projectId -> api.listProject(projectId) },
        listUnaffiliated = { api.listUnaffiliated() },
        detail = { id -> api.detail(id) },
        create = { title, contentMd, projectId -> api.create(title, contentMd, projectId) },
        patch = { id, expectedRevision, title, contentMd ->
            api.patch(id, expectedRevision, title, contentMd)
        },
        setPinned = { id, expectedRevision, value ->
            api.setPinned(id, expectedRevision, value)
        },
        setFavorite = { id, expectedRevision, value ->
            api.setFavorite(id, expectedRevision, value)
        },
    )
}

private const val AUTOSAVE_DELAY_MS = 900L

internal class NotesHolder(
    private val io: NotesIo,
    private val scope: CoroutineScope,
    private val onAuthExpired: () -> Unit,
) {
    private val state = MutableStateFlow(NotesState())
    val flow: StateFlow<NotesState> = state.asStateFlow()

    private var listGeneration = 0
    private var detailGeneration = 0
    private var saveJob: Job? = null
    private var toggleInFlight = false

    private suspend fun <T> call(f: suspend () -> ApiResult<T>): ApiResult<T> =
        try {
            f()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        }

    private fun auth(result: ApiResult<*>): Boolean {
        if (result is ApiResult.Err && result.kind == HttpKind.AUTH_REQUIRED) {
            if (!state.value.expired) {
                listGeneration++
                detailGeneration++
                state.value = NotesState(loading = false, expired = true)
                onAuthExpired()
            }
            return state.value.expired
        }
        return false
    }

    fun refresh() {
        if (state.value.expired) return
        scope.launch {
            val token = ++listGeneration
            state.update { it.copy(loading = true, error = null) }

            val projectsResult = call { io.projects() }
            if (auth(projectsResult)) return@launch
            if (token != listGeneration) return@launch

            val projects = when (projectsResult) {
                is ApiResult.Ok -> projectsResult.value
                is ApiResult.Err -> {
                    state.update {
                        it.copy(
                            error = "ノートを取得できませんでした",
                            loading = false,
                        )
                    }
                    return@launch
                }
            }

            val all = mutableListOf<NoteDocument>()

            val unaffiliatedResult = call { io.listUnaffiliated() }
            if (auth(unaffiliatedResult)) return@launch
            if (token != listGeneration) return@launch
            when (unaffiliatedResult) {
                is ApiResult.Ok -> all.addAll(unaffiliatedResult.value)
                is ApiResult.Err -> {
                    state.update {
                        it.copy(
                            error = "ノートを取得できませんでした",
                            loading = false,
                        )
                    }
                    return@launch
                }
            }

            for (project in projects) {
                val projectResult = call { io.listProject(project.id) }
                if (auth(projectResult)) return@launch
                if (token != listGeneration) return@launch
                when (projectResult) {
                    is ApiResult.Ok -> all.addAll(projectResult.value)
                    is ApiResult.Err -> {
                        state.update {
                            it.copy(
                                error = "ノートを取得できませんでした",
                                loading = false,
                            )
                        }
                        return@launch
                    }
                }
            }

            if (token != listGeneration) return@launch
            state.update {
                it.copy(
                    notes = sortNotes(all),
                    loading = false,
                    error = null,
                )
            }
        }
    }

    fun setQuery(q: String) {
        state.update { it.copy(query = q) }
    }

    fun create() {
        if (state.value.creating || state.value.expired) return
        state.update { it.copy(creating = true) }
        scope.launch {
            val result = call { io.create("無題", "", null) }
            state.update { it.copy(creating = false) }
            if (auth(result)) return@launch

            when (result) {
                is ApiResult.Ok -> {
                    val created = result.value
                    saveJob?.cancel()
                    saveJob = null
                    detailGeneration++
                    state.update {
                        it.copy(
                            notes = sortNotes(listOf(created) + it.notes),
                            openId = created.id,
                            detail = created,
                            title = created.title,
                            content = created.content_md,
                            dirty = false,
                            saveState = NoteSaveState.Saved,
                            detailError = null,
                            detailLoading = false,
                        )
                    }
                }
                is ApiResult.Err -> {
                    state.update { it.copy(error = "ノートを作成できませんでした") }
                }
            }
        }
    }

    fun open(id: String) {
        if (state.value.expired || id.isBlank()) return
        saveJob?.cancel()
        saveJob = null
        val token = ++detailGeneration
        state.update {
            it.copy(
                openId = id,
                detail = null,
                detailLoading = true,
                detailError = null,
                title = "",
                content = "",
                dirty = false,
                saveState = NoteSaveState.Saved,
            )
        }
        scope.launch {
            val result = call { io.detail(id) }
            if (auth(result)) return@launch
            if (token != detailGeneration || state.value.openId != id) return@launch

            when (result) {
                is ApiResult.Ok -> {
                    val document = result.value
                    state.update {
                        it.copy(
                            detail = document,
                            title = document.title,
                            content = document.content_md,
                            detailLoading = false,
                            detailError = null,
                            dirty = false,
                            saveState = NoteSaveState.Saved,
                        )
                    }
                }
                is ApiResult.Err -> {
                    state.update {
                        it.copy(
                            detailError = "ノートを開けませんでした",
                            detailLoading = false,
                        )
                    }
                }
            }
        }
    }

    fun close() {
        val snapshot = state.value
        val pendingSave = saveJob?.isActive == true
        saveJob?.cancel()
        saveJob = null
        detailGeneration++

        if (pendingSave && snapshot.detail != null && snapshot.dirty) {
            val document = snapshot.detail
            val title = snapshot.title
            val content = snapshot.content
            scope.launch {
                val sendTitle = title.takeIf { it != document.title }
                val sendContent = content.takeIf { it != document.content_md }
                if (sendTitle == null && sendContent == null) return@launch
                val result = call {
                    io.patch(document.id, document.revision, sendTitle, sendContent)
                }
                if (auth(result)) return@launch
                if (result is ApiResult.Ok) {
                    val updated = result.value
                    state.update { current ->
                        current.copy(
                            notes = current.notes.map { note ->
                                if (note.id == updated.id) updated else note
                            },
                        )
                    }
                }
            }
        }

        state.update {
            it.copy(
                openId = null,
                detail = null,
                detailLoading = false,
                title = "",
                content = "",
                dirty = false,
                saveState = NoteSaveState.Saved,
                detailError = null,
            )
        }
        refresh()
    }

    fun editTitle(s: String) {
        val current = state.value
        val document = current.detail ?: return
        val dirty = s != document.title || current.content != document.content_md
        if (dirty) {
            state.update { it.copy(title = s, dirty = true) }
            scheduleSave()
        } else {
            saveJob?.cancel()
            saveJob = null
            state.update {
                it.copy(
                    title = s,
                    dirty = false,
                    saveState = if (it.saveState == NoteSaveState.Saving) {
                        NoteSaveState.Saving
                    } else {
                        NoteSaveState.Saved
                    },
                )
            }
        }
    }

    fun editContent(s: String) {
        val current = state.value
        val document = current.detail ?: return
        val dirty = current.title != document.title || s != document.content_md
        if (dirty) {
            state.update { it.copy(content = s, dirty = true) }
            scheduleSave()
        } else {
            saveJob?.cancel()
            saveJob = null
            state.update {
                it.copy(
                    content = s,
                    dirty = false,
                    saveState = if (it.saveState == NoteSaveState.Saving) {
                        NoteSaveState.Saving
                    } else {
                        NoteSaveState.Saved
                    },
                )
            }
        }
    }

    private fun scheduleSave() {
        saveJob?.cancel()
        saveJob = scope.launch {
            delay(AUTOSAVE_DELAY_MS)
            saveNow()
        }
    }

    private suspend fun saveNow() {
        saveJob = null
        val snapshot = state.value
        val document = snapshot.detail ?: return
        if (!snapshot.dirty) return

        state.update { it.copy(saveState = NoteSaveState.Saving) }
        val sendTitle = snapshot.title.takeIf { it != document.title }
        val sendContent = snapshot.content.takeIf { it != document.content_md }
        if (sendTitle == null && sendContent == null) {
            state.update { it.copy(dirty = false, saveState = NoteSaveState.Saved) }
            return
        }

        val result = call {
            io.patch(document.id, document.revision, sendTitle, sendContent)
        }
        if (auth(result)) return
        if (state.value.openId != document.id) return

        when (result) {
            is ApiResult.Ok -> {
                val updated = result.value
                val stillDirty = state.value.title != updated.title ||
                    state.value.content != updated.content_md
                state.update {
                    it.copy(
                        detail = updated,
                        notes = it.notes.map { note ->
                            if (note.id == updated.id) updated else note
                        },
                        dirty = stillDirty,
                        saveState = if (stillDirty) {
                            NoteSaveState.Saving
                        } else {
                            NoteSaveState.Saved
                        },
                    )
                }
                if (stillDirty) scheduleSave()
            }
            is ApiResult.Err -> {
                state.update { it.copy(saveState = NoteSaveState.Failed) }
            }
        }
    }

    fun retrySave() {
        if (state.value.saveState != NoteSaveState.Failed) return
        val document = state.value.detail ?: return
        val token = detailGeneration
        scope.launch {
            val freshResult = call { io.detail(document.id) }
            if (auth(freshResult)) return@launch
            if (token != detailGeneration
                || state.value.openId != document.id
            ) return@launch

            when (freshResult) {
                is ApiResult.Ok -> {
                    val fresh = freshResult.value
                    state.update {
                        it.copy(
                            detail = fresh,
                            dirty = it.title != fresh.title || it.content != fresh.content_md,
                        )
                    }
                    if (state.value.dirty) {
                        saveNow()
                    } else {
                        state.update { it.copy(saveState = NoteSaveState.Saved) }
                    }
                }
                is ApiResult.Err -> {
                    state.update { it.copy(saveState = NoteSaveState.Failed) }
                }
            }
        }
    }

    fun toggleFavorite() {
        if (toggleInFlight) return
        val document = state.value.detail ?: return
        toggleInFlight = true
        scope.launch {
            try {
                val result = call {
                    io.setFavorite(document.id, document.revision, !document.is_favorite)
                }
                if (auth(result)) return@launch
                if (state.value.openId != document.id) return@launch
                when (result) {
                    is ApiResult.Ok -> {
                        val updated = result.value
                        state.update {
                            it.copy(
                                detail = updated,
                                notes = it.notes.map { note ->
                                    if (note.id == updated.id) updated else note
                                },
                            )
                        }
                    }
                    is ApiResult.Err -> {
                        val freshResult = call { io.detail(document.id) }
                        if (auth(freshResult)) return@launch
                        if (state.value.openId != document.id) return@launch
                        when (freshResult) {
                            is ApiResult.Ok -> {
                                val fresh = freshResult.value
                                state.update {
                                    it.copy(
                                        detail = fresh,
                                        dirty = it.title != fresh.title ||
                                            it.content != fresh.content_md,
                                    )
                                }
                            }
                            is ApiResult.Err -> Unit
                        }
                    }
                }
            } finally {
                toggleInFlight = false
            }
        }
    }

    fun togglePinned() {
        if (toggleInFlight) return
        val document = state.value.detail ?: return
        toggleInFlight = true
        scope.launch {
            try {
                val result = call {
                    io.setPinned(
                        document.id,
                        document.revision,
                        !document.is_pinned_context,
                    )
                }
                if (auth(result)) return@launch
                if (state.value.openId != document.id) return@launch
                when (result) {
                    is ApiResult.Ok -> {
                        val updated = result.value
                        state.update {
                            it.copy(
                                detail = updated,
                                notes = it.notes.map { note ->
                                    if (note.id == updated.id) updated else note
                                },
                            )
                        }
                    }
                    is ApiResult.Err -> {
                        val freshResult = call { io.detail(document.id) }
                        if (auth(freshResult)) return@launch
                        if (state.value.openId != document.id) return@launch
                        when (freshResult) {
                            is ApiResult.Ok -> {
                                val fresh = freshResult.value
                                state.update {
                                    it.copy(
                                        detail = fresh,
                                        dirty = it.title != fresh.title ||
                                            it.content != fresh.content_md,
                                    )
                                }
                            }
                            is ApiResult.Err -> Unit
                        }
                    }
                }
            } finally {
                toggleInFlight = false
            }
        }
    }
}