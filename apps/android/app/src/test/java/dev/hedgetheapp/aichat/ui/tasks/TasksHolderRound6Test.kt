package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.TaskDto
import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ProjectsApi
import dev.hedgetheapp.aichat.core.network.TasksApi
import dev.hedgetheapp.aichat.core.session.AtomicCookieStore
import dev.hedgetheapp.aichat.core.session.StoredCookie
import java.time.LocalDate
import java.time.ZoneId
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Round-6 regressions: required 18 (move-date 409 shape; committed
 * location vs unsaved desired date), 21 (post-conflict edits survive a
 * reopen whose sheet reports the stale row's values), 27 (a normal
 * cancel discards the draft) and 28 (409 recovery refreshes the
 * displayed list version).
 */
class TasksHolderRound6Test {

    private class MemoryStore : AtomicCookieStore() {
        override suspend fun readRecords(host: String): List<StoredCookie> = emptyList()
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) = Unit
    }

    private val tokyo: ZoneId = ZoneId.of("Asia/Tokyo")
    private val today: LocalDate get() = LocalDate.now(tokyo)

    private fun taskJson(id: String, title: String, date: String?, revision: Long): String =
        """{"id":"$id","owner_type":"user","title":"$title","status":"todo",""" +
            """"source_type":"manual","revision":$revision,""" +
            (if (date != null) """"scheduled_date":"$date",""" else """"scheduled_date":null,""") +
            """"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}"""

    private fun datedJson(date: String, tasks: List<String>, version: Long = 1): String =
        """{"date":"$date","list_version":$version,"tasks":[${tasks.joinToString(",")}]}"""

    private fun json(body: String): MockResponse =
        MockResponse().setResponseCode(200).setBody(body)
            .addHeader("Content-Type", "application/json")

    private fun newScope(): CoroutineScope =
        CoroutineScope(SupervisorJob() + Dispatchers.Default)

    private fun newHolder(server: MockWebServer, scope: CoroutineScope): TasksHolder {
        val client = ApiClient(server.url("/").toString(), MemoryStore())
        return TasksHolder(
            io = TasksIo(TasksApi(client), ProjectsApi(client)),
            scope = scope,
            quickAddStore = null,
            processScope = scope,
            onAuthExpired = {},
        )
    }

    private fun awaitTrue(timeoutMs: Long = 5000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return
            Thread.sleep(25)
        }
        assertTrue("condition not met within ${timeoutMs}ms", condition())
    }

    private fun task(id: String, title: String, date: LocalDate?, revision: Long) = TaskDto(
        id = id,
        owner_type = "user",
        title = title,
        status = "todo",
        source_type = "manual",
        revision = revision,
        scheduled_date = date?.toString(),
        created_at = "2026-01-01T00:00:00Z",
        updated_at = "2026-01-01T00:00:00Z",
    )

    // ---- Required 27: a normal cancel discards the draft ----

    @Test
    fun normalCancelDiscardsDraftAndDoesNotRestoreOnReopen() {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.startsWith("/api/v1/tasks/dates/") ->
                            json(datedJson(today.toString(), emptyList()))
                        path == "/api/v1/projects" -> json("""{"projects":[]}""")
                        else -> MockResponse().setResponseCode(404).setBody("{}")
                    }
                }
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope)
                val row = task("task-a", "元のタイトル", today, 1)
                holder.openEditor(row)
                // The user edits title and date, then presses CANCEL
                // (closeEditor with no conflict / failure in progress).
                holder.updateEditDraft(
                    TaskEdit("キャンセルしたタイトル", "", null, today.plusDays(3), false)
                )
                holder.closeEditor()
                // Nothing may be carried over the close.
                assertNull(holder.flow.value.editReapply)
                // Reopening the same task must not restore the cancelled
                // edits either.
                holder.openEditor(row)
                Thread.sleep(400)
                assertNull(holder.flow.value.editReapply)
                assertNull(holder.flow.value.editError)
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 18-1 + 28: move-date 409 shape, list version refresh ----

    @Test
    fun moveDateConflictRecoveryUsesNestedTaskDateAndRefreshesListVersion() {
        val from = today
        val to = today.plusDays(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.contains("/move-date") -> MockResponse().setResponseCode(409).setBody(
                            """{"error":"stale_state","current":{"task":${taskJson("task-a", "Webで変更", from.toString(), 5)},"from_list_version":11,"to_list_version":3}}"""
                        )
                        path == "/api/v1/tasks/dates/$from" -> json(
                            datedJson(
                                from.toString(),
                                listOf(taskJson("task-a", "Webで変更", from.toString(), 5)),
                                version = 11,
                            )
                        )
                        path == "/api/v1/tasks/dates/$to" -> json(
                            datedJson(to.toString(), emptyList(), version = 3)
                        )
                        path == "/api/v1/projects" -> json("""{"projects":[]}""")
                        else -> MockResponse().setResponseCode(404).setBody("{}")
                    }
                }
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope)
                holder.openEditor(task("task-a", "元のタイトル", from, 1))
                // Move to tomorrow; the Worker 409s in the MOVE shape.
                holder.saveEdit(TaskEdit("元のタイトル", "", null, to, false))
                // Recovery must read the nested task date (still today),
                // find revision 5 on today's list, and adopt that list's
                // version (11) so a following move is not rejected again.
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                assertEquals(from.toString(), holder.flow.value.editing?.scheduled_date)
                awaitTrue { holder.flow.value.listVersion == 11L }
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 21: reopen + stale sheet draft keeps post-conflict DAY ----

    @Test
    fun postConflictDayChangeSurvivesReopenWithStaleSheetDraft() {
        val d0 = today.plusDays(7)
        val d1 = d0.plusDays(1)
        val datedD1Calls = AtomicInteger(0)
        val reopenFetchEntered = CountDownLatch(1)
        val reopenFetchRelease = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.startsWith("/api/v1/tasks/") && request.method == "PATCH" ->
                            MockResponse().setResponseCode(409).setBody(
                                """{"error":"stale_state","current":${taskJson("task-a", "サーバー側タイトル", d1.toString(), 5)}}"""
                            )
                        path == "/api/v1/tasks/dates/$d1" -> {
                            if (datedD1Calls.incrementAndGet() >= 2) {
                                // The reopen reload: hold the response
                                // until the test has replayed the sheet's
                                // initial (stale-row) draft report.
                                reopenFetchEntered.countDown()
                                reopenFetchRelease.await(15, TimeUnit.SECONDS)
                            }
                            json(
                                datedJson(
                                    d1.toString(),
                                    listOf(taskJson("task-a", "サーバー側タイトル", d1.toString(), 5))
                                )
                            )
                        }
                        path == "/api/v1/tasks/dates/$d0" -> json(
                            datedJson(
                                d0.toString(),
                                listOf(taskJson("task-a", "元のタイトル", d0.toString(), 1))
                            )
                        )
                        path == "/api/v1/projects" -> json("""{"projects":[]}""")
                        else -> MockResponse().setResponseCode(404).setBody("{}")
                    }
                }
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope)
                val stale = task("task-a", "元のタイトル", d0, 1)
                holder.openEditor(stale)
                // Title save conflicts: the Web had moved the task to d1.
                holder.saveEdit(TaskEdit("Androidで変更", "", null, d0, false))
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                assertEquals(d1.toString(), holder.flow.value.editing?.scheduled_date)
                // Round 7 (optional): also wait for the save to fully
                // finish — closeEditor() is ignored while savingEdit.
                awaitTrue { !holder.flow.value.savingEdit }
                // The user changes the date BACK to d0 in the sheet, then closes.
                holder.updateEditDraft(TaskEdit("Androidで変更", "", null, d0, false))
                holder.closeEditor()
                assertEquals(
                    setOf(TaskEditField.TITLE, TaskEditField.DAY),
                    holder.flow.value.editReapply?.dirtyFields,
                )
                // A reopen from the stale row renders the retained baseline
                // and delta, without generating a user edit.
                holder.openEditor(stale)
                assertTrue(reopenFetchEntered.await(10, TimeUnit.SECONDS))
                val opened = holder.flow.value
                assertEquals("Androidで変更", opened.visibleDraft(opened.editing!!).title)
                assertEquals(d0, opened.visibleDraft(opened.editing!!).day)
                assertNull(opened.editDraft)
                reopenFetchRelease.countDown()
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                Thread.sleep(300)
                val reapply = holder.flow.value.editReapply
                assertEquals(
                    setOf(TaskEditField.TITLE, TaskEditField.DAY),
                    reapply?.dirtyFields,
                )
                assertEquals(d0, reapply?.edit?.day)
                assertEquals("Androidで変更", reapply?.edit?.title)
            } finally {
                reopenFetchRelease.countDown()
                scope.cancel()
            }
        }
    }

    // ---- Required 18-2: committed move, then a further unsaved date edit ----

    @Test
    fun committedMoveReloadUsesCommittedDateAfterFurtherDateEdit() {
        val from = today
        val to = today.plusDays(1)
        val later = today.plusDays(5)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.contains("/move-date") -> json(
                            """{"task":${taskJson("task-a", "元のタイトル", to.toString(), 2)},"from_list_version":2,"to_list_version":2}"""
                        )
                        path.startsWith("/api/v1/tasks/") && request.method == "PATCH" ->
                            MockResponse().setResponseCode(500).setBody("{}")
                        path == "/api/v1/tasks/dates/$from" -> json(
                            datedJson(
                                from.toString(),
                                listOf(taskJson("task-a", "元のタイトル", from.toString(), 1))
                            )
                        )
                        path == "/api/v1/tasks/dates/$to" -> json(
                            datedJson(
                                to.toString(),
                                listOf(taskJson("task-a", "元のタイトル", to.toString(), 2))
                            )
                        )
                        path == "/api/v1/tasks/dates/$later" -> json(
                            datedJson(later.toString(), emptyList())
                        )
                        path == "/api/v1/projects" -> json("""{"projects":[]}""")
                        else -> MockResponse().setResponseCode(404).setBody("{}")
                    }
                }
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope)
                val stale = task("task-a", "元のタイトル", from, 1)
                holder.openEditor(stale)
                // Move to `to` commits; the follow-up PATCH fails.
                holder.saveEdit(TaskEdit("新しいタイトル", "", null, to, false))
                awaitTrue { !holder.flow.value.savingEdit && holder.flow.value.editReapply != null }
                // In the sheet the user now picks yet another date
                // (unsaved), then closes and reopens the stale row.
                holder.updateEditDraft(TaskEdit("新しいタイトル", "", null, later, false))
                holder.closeEditor()
                holder.openEditor(stale)
                // The reload must fetch the COMMITTED destination (`to`),
                // not the stale row date and not the unsaved `later`.
                awaitTrue { holder.flow.value.editing?.revision == 2L }
                assertEquals(to.toString(), holder.flow.value.editing?.scheduled_date)
                // The unsaved further date edit is still carried.
                assertEquals(later, holder.flow.value.editReapply?.edit?.day)
            } finally {
                scope.cancel()
            }
        }
    }
}
