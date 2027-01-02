package dev.hedgetheapp.aichat.ui.notes

import dev.hedgetheapp.aichat.core.model.NoteDocument
import dev.hedgetheapp.aichat.core.model.NoteHistoryPage
import dev.hedgetheapp.aichat.core.model.NoteRevisionText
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

internal data class NoteHistoryState(
    val page: NoteHistoryPage? = null,
    val current: NoteRevisionText? = null,
    val selected: Long? = null,
    val before: NoteRevisionText? = null,
    val busy: Boolean = true,
    val writing: Boolean = false,
    val reloadConflict: Boolean = false,
    val banner: String? = null,
    val error: String? = null,
) {
    val fullVersion: NoteRevisionText? get() = if (selected == current?.revision) current else before
    fun canRestore(doc: NoteDocument?): Boolean = !busy && error == null && doc != null &&
        doc.doc_status != "archived" && current?.revision == doc.revision &&
        selected != null && selected != doc.revision && before?.revision == selected
}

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
    val history: NoteHistoryState? = null,
    val editorEpoch: Int = 0,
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
    val history: suspend (String, Long?) -> ApiResult<NoteHistoryPage>,
    val version: suspend (String, Long) -> ApiResult<NoteRevisionText>,
    val restore: suspend (String, Long, Long) -> ApiResult<NoteDocument>,
) {
    constructor(api: NotesApi, projectsApi: ProjectsApi) : this(
        projects = {
            when (val result = projectsApi.list()) {
                is ApiResult.Ok -> ApiResult.Ok(result.value.projects, result.status)
                is ApiResult.Err -> result
            }
        },
        history = api::history,
        version = api::version,
        restore = api::restore,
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
    private var openingHistory = false
    private var savesInFlight = 0
    private var historyGeneration = 0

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
                            history = null,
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
        if (state.value.expired || state.value.history?.writing == true || id.isBlank()) return
        saveJob?.cancel()
        saveJob = null
        val token = ++detailGeneration
        state.update {
            it.copy(
                openId = id,
                history = null,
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
        if (state.value.history != null) { leaveHistory(); return }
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
                history = null,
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
        if (current.history != null || current.detail?.doc_status == "archived") return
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
        if (current.history != null || current.detail?.doc_status == "archived") return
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

        val generation = detailGeneration
        savesInFlight++
        val result = try {
            call { io.patch(document.id, document.revision, sendTitle, sendContent) }
        } finally {
            savesInFlight--
        }
        if (auth(result)) return
        if (generation != detailGeneration || state.value.openId != document.id) return

        when (result) {
            is ApiResult.Ok -> {
                val updated = result.value
                if (updated.revision <= document.revision || updated.id != document.id ||
                    updated.title != snapshot.title || updated.content_md != snapshot.content) {
                    state.update { it.copy(saveState = NoteSaveState.Failed) }
                    return
                }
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

    // Flush just the scheduled debounce. Never cancel an operation already on the wire
    // or silently retry an uncertain/failed write to get into the history screen.
    fun openHistory() {
        val s = state.value
        val doc = s.detail ?: return
        if (openingHistory || toggleInFlight || savesInFlight != 0 || s.history != null || s.expired ||
            s.saveState != NoteSaveState.Saved) return
        val generation = detailGeneration
        openingHistory = true
        scope.launch {
            try {
                if (s.dirty) {
                    saveJob?.cancel()
                    saveJob = null
                    saveNow()
                }
                val now = state.value
                if (generation != detailGeneration || now.openId != doc.id || now.dirty ||
                    now.expired || now.saveState != NoteSaveState.Saved) return@launch
                state.update { it.copy(history = NoteHistoryState()) }
                loadHistory()
            } finally { openingHistory = false }
        }
    }

    private fun activeHistory(id: String, generation: Int): Boolean =
        generation == historyGeneration && state.value.openId == id && state.value.history != null && !state.value.expired

    private fun historyError() {
        state.update { it.copy(history = it.history?.copy(busy = false, writing = false,
            before = null, current = null, banner = null, error = "履歴を確認できません。再取得してください")) }
    }

    fun loadHistory() {
        val s = state.value
        val id = s.openId ?: return
        val old = s.history ?: return
        if (old.writing) return
        val gen = ++historyGeneration
        state.update { it.copy(history = NoteHistoryState(reloadConflict = old.reloadConflict)) }
        scope.launch {
            val p = call { io.history(id, null) }
            if (auth(p) || !activeHistory(id, gen)) return@launch
            if (p !is ApiResult.Ok) { historyError(); return@launch }
            var page = p.value
            val cursor = page.next_before_revision
            if (page.revisions.size == 1 && cursor != null) {
                val next = call { io.history(id, cursor) }
                if (auth(next) || !activeHistory(id, gen)) return@launch
                if (next !is ApiResult.Ok || next.value.current_revision != page.current_revision) {
                    historyError(); return@launch
                }
                page = next.value.copy(revisions = page.revisions + next.value.revisions)
            }
            val d = call { io.detail(id) }
            if (auth(d) || !activeHistory(id, gen)) return@launch
            if (d !is ApiResult.Ok || d.value.id != id || d.value.project_id != s.detail?.project_id ||
                d.value.revision < (s.detail?.revision ?: 0L) || d.value.revision != p.value.current_revision) {
                historyError(); return@launch
            }
            val head = call { io.version(id, p.value.current_revision) }
            if (auth(head) || !activeHistory(id, gen)) return@launch
            if (head !is ApiResult.Ok || head.value.revision != d.value.revision ||
                head.value.title != d.value.title || head.value.content_md != d.value.content_md) {
                historyError(); return@launch
            }
            state.update { it.copy(detail = d.value, title = d.value.title, content = d.value.content_md,
                editorEpoch = it.editorEpoch + (if (it.title != d.value.title || it.content != d.value.content_md) 1 else 0),
                notes = sortNotes(it.notes.map { n -> if (n.id == id) d.value else n }),
                history = NoteHistoryState(page = page, current = head.value, busy = false,
                    banner = if (old.reloadConflict) "他の更新があったため最新を読み込みました" else null)) }
        }
    }

    fun moreHistory() {
        val s = state.value
        val id = s.openId ?: return
        val h = s.history ?: return
        val page = h.page ?: return
        val before = page.next_before_revision ?: return
        if (h.busy || h.error != null) return
        val gen = ++historyGeneration
        state.update { it.copy(history = h.copy(busy = true)) }
        scope.launch {
            val result = call { io.history(id, before) }
            if (auth(result) || !activeHistory(id, gen)) return@launch
            if (result !is ApiResult.Ok) { historyError(); return@launch }
            if (result.value.current_revision != page.current_revision) { loadHistory(); return@launch }
            state.update { it.copy(history = h.copy(page = result.value.copy(
                revisions = page.revisions + result.value.revisions), busy = false)) }
        }
    }

    fun selectVersion(revision: Long) {
        val s = state.value
        val id = s.openId ?: return
        val h = s.history ?: return
        val page = h.page ?: return
        if (h.busy || h.error != null || page.revisions.none { it.revision == revision }) return
        val left = if (revision == page.current_revision) page.revisions.getOrNull(1)?.revision else revision
        val gen = ++historyGeneration
        state.update { it.copy(history = h.copy(selected = revision, before = null, busy = left != null)) }
        if (left == null) return
        scope.launch {
            val v = call { io.version(id, left) }
            if (auth(v) || !activeHistory(id, gen)) return@launch
            if (v !is ApiResult.Ok || v.value.revision != left) { historyError(); return@launch }
            state.update { it.copy(history = it.history?.copy(before = v.value, busy = false)) }
        }
    }

    fun leaveHistory() {
        val h = state.value.history ?: return
        if (h.writing) return
        historyGeneration++
        state.update { it.copy(history = if (h.selected == null) null else h.copy(
            selected = null, before = null, busy = false)) }
    }

    fun restoreVersion(confirmedTarget: Long, confirmedHead: Long) {
        val s = state.value
        val doc = s.detail ?: return
        val h = s.history ?: return
        val version = h.before ?: return
        if (!h.canRestore(doc) || s.dirty || version.revision != confirmedTarget || doc.revision != confirmedHead) return
        val gen = ++historyGeneration
        state.update { it.copy(history = h.copy(busy = true, writing = true, banner = null)) }
        scope.launch {
            val r = call { io.restore(doc.id, confirmedTarget, confirmedHead) }
            if (auth(r) || !activeHistory(doc.id, gen)) return@launch
            if (r is ApiResult.Err && r.status == 409) {
                state.update { it.copy(history = NoteHistoryState(reloadConflict = true)) }
                loadHistory()
                return@launch
            }
            if (r !is ApiResult.Ok || r.value.id != doc.id || r.value.project_id != doc.project_id ||
                r.value.revision != confirmedHead + 1 || r.value.title != version.title ||
                r.value.content_md != version.content_md) { historyError(); return@launch }
            state.update { it.copy(history = null, detail = r.value, title = r.value.title,
                content = r.value.content_md, dirty = false, saveState = NoteSaveState.Saved, editorEpoch = it.editorEpoch + 1,
                notes = sortNotes(it.notes.map { n -> if (n.id == doc.id) r.value else n })) }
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
        if (toggleInFlight || openingHistory || state.value.history != null) return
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
        if (toggleInFlight || openingHistory || state.value.history != null) return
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