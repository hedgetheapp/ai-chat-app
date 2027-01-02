package dev.hedgetheapp.aichat.ui.notes

import dev.hedgetheapp.aichat.core.model.DocumentAuthor
import dev.hedgetheapp.aichat.core.model.NoteDocument
import dev.hedgetheapp.aichat.core.model.NoteHistoryPage
import dev.hedgetheapp.aichat.core.model.NoteRevisionAuthor
import dev.hedgetheapp.aichat.core.model.NoteRevisionRow
import dev.hedgetheapp.aichat.core.model.NoteRevisionText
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
        val author = NoteRevisionAuthor("user", null, null)
        val versions = mutableMapOf<Long, NoteRevisionText>()
        val reads = mutableListOf<String>()
        val restores = mutableListOf<Pair<Long, Long>>()
        var onRestore: (String, Long, Long) -> ApiResult<NoteDocument> = { id, target, expected ->
            val version = versions.getValue(target)
            val next = details.getValue(id).copy(revision = expected + 1, title = version.title, content_md = version.content_md)
            details[id] = next
            ApiResult.Ok(next, 200)
        }
        val io = NotesIo(
            history = { id, _ ->
                reads += "list"
                val d = details.getValue(id)
                versions[d.revision] = NoteRevisionText(d.revision, d.title, d.content_md, author, null, d.updated_at)
                ApiResult.Ok(NoteHistoryPage(id, d.revision, versions.values.sortedByDescending { it.revision }.map {
                    NoteRevisionRow(it.revision, it.title, 1, 0, it.author, null, it.created_at)
                }, null), 200)
            },
            version = { _, rev ->
                reads += "v$rev"
                versions[rev]?.let { ApiResult.Ok(it, 200) } ?: ApiResult.Err(HttpKind.NOT_FOUND, 404, null)
            },
            restore = { id, target, expected -> restores += target to expected; onRestore(id, target, expected) },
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

    @Test fun oneVersionFullOnlyAndArchivedHistoryCannotWrite() = runBlocking {
        val fake = Fake()
        fake.details["n"] = doc("n", content = "only").copy(doc_status = "archived")
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        try {
            val holder = NotesHolder(fake.io, scope) {}
            holder.open("n"); awaitTrue { holder.flow.value.detail != null }
            holder.openHistory(); awaitTrue { holder.flow.value.history?.busy == false }
            holder.selectVersion(1)
            val only = holder.flow.value.history!!
            assertEquals("only", only.fullVersion?.content_md)
            assertNull(only.before)
            assertFalse(only.canRestore(holder.flow.value.detail))
            holder.leaveHistory(); holder.leaveHistory()
            fake.details["n"] = fake.details.getValue("n").copy(revision = 2, content_md = "new")
            holder.openHistory(); awaitTrue { holder.flow.value.history?.busy == false }
            holder.selectVersion(1); awaitTrue { holder.flow.value.history?.before != null }
            holder.restoreVersion(1, 2)
            assertTrue(fake.restores.isEmpty())
            assertFalse(holder.flow.value.history!!.canRestore(holder.flow.value.detail))
        } finally { scope.cancel() }
    }

    @Test fun historyFlushRequiresConfirmedSaveAndDoesNotDiscardText() = runBlocking {
        val fake = Fake()
        fake.details["n"] = doc("n", content = "first")
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        try {
            val holder = NotesHolder(fake.io, scope) {}
            holder.open("n"); awaitTrue { holder.flow.value.detail != null }
            fake.patchResult = { ApiResult.Err(HttpKind.CONFLICT, 409, null) }
            holder.editContent("local"); holder.openHistory()
            awaitTrue { holder.flow.value.saveState == NoteSaveState.Failed }
            assertEquals("local", holder.flow.value.content)
            assertNull(holder.flow.value.history)
            assertTrue(fake.reads.isEmpty())
            fake.patchResult = { fake.details["n"] = it; ApiResult.Ok(it, 200) }
            holder.retrySave(); awaitTrue { holder.flow.value.saveState == NoteSaveState.Saved }
            holder.editContent("confirmed"); holder.openHistory()
            awaitTrue { holder.flow.value.history?.busy == false }
            assertEquals("confirmed", holder.flow.value.history!!.current!!.content_md)
            assertEquals(listOf("list", "v3"), fake.reads)
        } finally { scope.cancel() }
    }

    @Test fun currentVsPreviousAnd409ReloadWithoutReposting() = runBlocking {
        val fake = Fake()
        fake.details["n"] = doc("n", content = "head", revision = 2)
        fake.versions[1L] = NoteRevisionText(1, "past", "earlier", fake.author, null, "2026-01-01T00:00:00Z")
        val scope = CoroutineScope(coroutineContext + SupervisorJob())
        try {
            val holder = NotesHolder(fake.io, scope) {}
            holder.open("n"); awaitTrue { holder.flow.value.detail != null }
            holder.openHistory(); awaitTrue { holder.flow.value.history?.busy == false }
            holder.selectVersion(2); awaitTrue { holder.flow.value.history?.before != null }
            val current = holder.flow.value.history!!
            assertEquals(1L, current.before?.revision)
            assertEquals("head", current.fullVersion?.content_md)
            assertFalse(current.canRestore(holder.flow.value.detail))
            holder.leaveHistory(); holder.selectVersion(1); awaitTrue { holder.flow.value.history?.before != null }
            assertTrue(holder.flow.value.history!!.canRestore(holder.flow.value.detail))
            val success = fake.onRestore
            fake.onRestore = { id, _, _ ->
                fake.details[id] = fake.details.getValue(id).copy(revision = 3, content_md = "remote")
                ApiResult.Err(HttpKind.CONFLICT, 409, null)
            }
            holder.restoreVersion(1, 2); awaitTrue { holder.flow.value.history?.banner != null }
            assertEquals("他の更新があったため最新を読み込みました", holder.flow.value.history?.banner)
            assertEquals("remote", holder.flow.value.content)
            assertEquals(listOf("list", "v3"), fake.reads.takeLast(2))
            assertEquals(listOf(1L to 2L), fake.restores)
            fake.onRestore = success
            holder.selectVersion(1); awaitTrue { holder.flow.value.history?.before != null }
            holder.restoreVersion(1, 2)
            assertEquals(1, fake.restores.size)
            holder.restoreVersion(1, 3); awaitTrue { holder.flow.value.history == null }
            assertEquals(4L, holder.flow.value.detail?.revision)
            assertEquals("earlier", holder.flow.value.content)
            assertEquals("past", holder.flow.value.title)
            assertEquals(listOf(1L to 2L, 1L to 3L), fake.restores)
        } finally { scope.cancel() }
    }

    @Test fun historyDiffIsLosslessAndFoldsOnlyLongUnchangedRuns() {
        val before = (1..6).joinToString("\n") + "\nold\n\nx"
        val after = (1..6).joinToString("\n") + "\nnew\n\nx"
        val groups = historyRuns(before, after)
        assertEquals(6, groups.single { it.collapsible }.lines.size)
        val all = groups.flatMap { it.lines }
        assertEquals(before, all.filter { it.prefix != '+' }.joinToString("\n") { it.text })
        assertEquals(after, all.filter { it.prefix != '-' }.joinToString("\n") { it.text })
        assertFalse(historyRuns("1\n2\n3\n4\n5", "1\n2\n3\n4\n5").any { it.collapsible })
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
