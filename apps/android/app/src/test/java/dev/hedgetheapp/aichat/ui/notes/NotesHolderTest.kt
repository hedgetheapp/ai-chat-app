package dev.hedgetheapp.aichat.ui.notes

import dev.hedgetheapp.aichat.core.model.DocumentAuthor
import dev.hedgetheapp.aichat.core.model.NoteDocument
import dev.hedgetheapp.aichat.core.model.ProjectSummary
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class NotesHolderTest {
    private fun doc(
        id: String, title: String = id, content: String = "", fav: Boolean = false,
        pin: Boolean = false, revision: Long = 1, updated: String = "2026-01-01T00:00:00Z",
        project: String? = null,
    ) = NoteDocument(
        id = id, project_id = project, doc_kind = "standalone", title = title, content_md = content,
        author_type = "user", author_member_id = null, doc_status = "draft",
        base_document_id = null, base_document_revision = null,
        is_pinned_context = pin, is_favorite = fav, revision = revision,
        created_at = updated, updated_at = updated,
        author = DocumentAuthor(type = "user"),
    )

    private class Fake {
        var projects: ApiResult<List<ProjectSummary>> = ApiResult.Ok(emptyList(), 200)
        var unaffiliated: List<NoteDocument> = emptyList()
        var byProject: Map<String, List<NoteDocument>> = emptyMap()
        var details = mutableMapOf<String, NoteDocument>()
        var created: NoteDocument? = null
        val patches = mutableListOf<Triple<String, Long, Pair<String?, String?>>>()
        var patchResult: (NoteDocument) -> ApiResult<NoteDocument> = { ApiResult.Ok(it, 200) }
        val io = NotesIo(
            projects = { projects },
            listProject = { ApiResult.Ok(byProject[it] ?: emptyList(), 200) },
            listUnaffiliated = { ApiResult.Ok(unaffiliated, 200) },
            detail = { details[it]?.let { d -> ApiResult.Ok(d, 200) }
                ?: ApiResult.Err(HttpKind.NOT_FOUND, 404, null) },
            create = { _, _, _ -> created?.let { ApiResult.Ok(it, 201) }
                ?: ApiResult.Err(HttpKind.UNKNOWN, 0, null) },
            patch = { id, rev, title, content ->
                patches += Triple(id, rev, title to content)
                val base = details[id]!!
                patchResult(base.copy(
                    title = title ?: base.title, content_md = content ?: base.content_md,
                    revision = rev + 1))
            },
            setPinned = { id, rev, v -> details[id]!!.let {
                ApiResult.Ok(it.copy(is_pinned_context = v, revision = rev + 1), 200) } },
            setFavorite = { id, rev, v -> details[id]!!.let {
                ApiResult.Ok(it.copy(is_favorite = v, revision = rev + 1), 200) } },
        )
    }

    private suspend fun awaitTrue(timeoutMs: Long = 4000, cond: () -> Boolean) {
        val start = System.currentTimeMillis()
        while (!cond()) {
            if (System.currentTimeMillis() - start > timeoutMs) fail("condition not met in time")
            delay(25)
        }
    }

    @Test fun refreshMergesSortsFavoritesFirst() = runBlocking {
        val fake = Fake()
        fake.projects = ApiResult.Ok(listOf(ProjectSummary("p1", "P1")), 200)
        fake.unaffiliated = listOf(doc("a", updated = "2026-01-03T00:00:00Z"))
        fake.byProject = mapOf("p1" to listOf(
            doc("b", fav = true, updated = "2026-01-01T00:00:00Z", project = "p1"),
            doc("a", updated = "2026-01-02T00:00:00Z", project = "p1"), // duplicate id, deduped
        ))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val holder = NotesHolder(fake.io, scope) {}
        holder.refresh()
        awaitTrue { !holder.flow.value.loading }
        assertEquals(listOf("b", "a"), holder.flow.value.notes.map { it.id })
        scope.cancel()
    }

    @Test fun createAutoOpensEditor() = runBlocking {
        val fake = Fake()
        fake.created = doc("new", title = "無題")
        fake.details["new"] = fake.created!!
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val holder = NotesHolder(fake.io, scope) {}
        holder.create()
        awaitTrue { holder.flow.value.openId == "new" }
        assertEquals("new", holder.flow.value.detail?.id)
        assertFalse(holder.flow.value.dirty)
        scope.cancel()
    }

    @Test fun editAutosavesWithRevision() = runBlocking {
        val fake = Fake()
        fake.details["n1"] = doc("n1", title = "旧題", content = "旧文")
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val holder = NotesHolder(fake.io, scope) {}
        holder.open("n1")
        awaitTrue { holder.flow.value.detail?.id == "n1" }
        holder.editContent("新文")
        assertTrue(holder.flow.value.dirty)
        awaitTrue(6000) { holder.flow.value.saveState == NoteSaveState.Saved && fake.patches.isNotEmpty() }
        assertEquals(Triple("n1", 1L, null to "新文"), fake.patches.last())
        assertEquals(2L, holder.flow.value.detail?.revision)
        scope.cancel()
    }

    @Test fun conflictMarksFailedAndRetryUsesFreshRevision() = runBlocking {
        val fake = Fake()
        fake.details["n1"] = doc("n1", title = "題", content = "文")
        var conflict = true
        fake.patchResult = { updated ->
            if (conflict) ApiResult.Err(HttpKind.CONFLICT, 409, null) else ApiResult.Ok(updated, 200)
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val holder = NotesHolder(fake.io, scope) {}
        holder.open("n1")
        awaitTrue { holder.flow.value.detail?.id == "n1" }
        holder.editTitle("新題")
        awaitTrue(6000) { holder.flow.value.saveState == NoteSaveState.Failed }
        // Server moved on: revision is now 5.
        fake.details["n1"] = doc("n1", title = "題", content = "文", revision = 5)
        conflict = false
        holder.retrySave()
        awaitTrue(6000) { holder.flow.value.saveState == NoteSaveState.Saved }
        assertEquals(5L, fake.patches.last().second)
        assertEquals("新題", holder.flow.value.detail?.title)
        scope.cancel()
    }

    @Test fun toggleFavoriteUpdatesDetailAndList() = runBlocking {
        val fake = Fake()
        fake.details["n1"] = doc("n1")
        fake.unaffiliated = listOf(doc("n1"))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val holder = NotesHolder(fake.io, scope) {}
        holder.refresh()
        awaitTrue { !holder.flow.value.loading }
        holder.open("n1")
        awaitTrue { holder.flow.value.detail?.id == "n1" }
        holder.toggleFavorite()
        awaitTrue { holder.flow.value.detail?.is_favorite == true }
        assertTrue(holder.flow.value.notes.first { it.id == "n1" }.is_favorite)
        scope.cancel()
    }

    @Test fun authExpiryStopsAndNotifies() = runBlocking {
        val fake = Fake()
        fake.projects = ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)
        var notified = 0
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val holder = NotesHolder(fake.io, scope) { notified++ }
        holder.refresh()
        awaitTrue { holder.flow.value.expired }
        assertEquals(1, notified)
        scope.cancel()
    }
}
