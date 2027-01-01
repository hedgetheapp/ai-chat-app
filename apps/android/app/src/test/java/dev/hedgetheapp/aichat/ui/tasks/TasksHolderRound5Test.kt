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
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Round-5 holder-level regressions: required 18 (committed move and
 * 409-current recovery), 21 (post-conflict edits survive close/reopen),
 * 22 (draft↔request generation binding) and 25 (no replay of processed
 * quick-add history, coalesced refreshes).
 */
class TasksHolderRound5Test {

    private class MemoryStore : AtomicCookieStore() {
        override suspend fun readRecords(host: String): List<StoredCookie> = emptyList()
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) = Unit
    }

    private val tokyo: ZoneId = ZoneId.of("Asia/Tokyo")
    private val today: LocalDate get() = LocalDate.now(tokyo)

    private fun taskJson(id: String, title: String, date: String?, revision: Long): String =
        """{"id":"$id","owner_type":"user","title":"$title","status":"todo",""" +
            """"source_type":"manual","revision":$revision,""" +
            (if (date != null) """"scheduled_date":"$date",""" else "") +
            """"created_at":"2026-01-01T00:00:00Z","updated_at":"2026-01-01T00:00:00Z"}"""

    private fun datedJson(date: String, tasks: List<String>): String =
        """{"date":"$date","list_version":1,"tasks":[${tasks.joinToString(",")}]}"""

    private fun json(body: String): MockResponse =
        MockResponse().setResponseCode(200).setBody(body)
            .addHeader("Content-Type", "application/json")

    private fun newScope(): CoroutineScope =
        CoroutineScope(SupervisorJob() + Dispatchers.Default)

    private fun newHolder(server: MockWebServer, scope: CoroutineScope, store: QuickAddStore?): TasksHolder {
        val client = ApiClient(server.url("/").toString(), MemoryStore())
        return TasksHolder(
            io = TasksIo(TasksApi(client), ProjectsApi(client)),
            scope = scope,
            quickAddStore = store,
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

    private fun task(id: String, title: String, date: LocalDate, revision: Long) = TaskDto(
        id = id,
        owner_type = "user",
        title = title,
        status = "todo",
        source_type = "manual",
        revision = revision,
        scheduled_date = date.toString(),
        created_at = "2026-01-01T00:00:00Z",
        updated_at = "2026-01-01T00:00:00Z",
    )

    // ---- Required 25: processed history is not replayed ----

    @Test
    fun newHolderDoesNotReplayProcessedRemovalHistory() {
        val store = QuickAddStore()
        // Twelve adds succeeded and were confirmed BEFORE this holder
        // exists (the tab-return scenario of required 25).
        repeat(12) { i ->
            store.add(PendingQuickAdd("タスク$i", today, "op-$i"))
            store.removeConfirmed("op-$i")
        }
        val datedCalls = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.startsWith("/api/v1/tasks/dates/") -> {
                            datedCalls.incrementAndGet()
                            json(datedJson(today.toString(), emptyList()))
                        }
                        path == "/api/v1/projects" -> json("""{"projects":[]}""")
                        else -> MockResponse().setResponseCode(404).setBody("{}")
                    }
                }
            }
            server.start()
            val scope = newScope()
            try {
                newHolder(server, scope, store)
                // Give the collectors ample time to (wrongly) replay.
                Thread.sleep(800)
                assertEquals(0, datedCalls.get())

                // A burst of three NEW confirmations is coalesced into
                // a single list refresh.
                repeat(3) { i ->
                    store.add(PendingQuickAdd("新規$i", today, "op-new-$i"))
                }
                repeat(3) { i -> store.removeConfirmed("op-new-$i") }
                awaitTrue { datedCalls.get() >= 1 }
                Thread.sleep(500)
                assertEquals(1, datedCalls.get())
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 22: a later same-title draft is not the request's ----

    @Test
    fun confirmationDoesNotClearDraftTypedInNewHolder() {
        val store = QuickAddStore()
        store.add(PendingQuickAdd("日報", today, "op-old"))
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
                // A NEW holder (tab return): the user types the same
                // title for the same day as a brand-new task.
                val holder = newHolder(server, scope, store)
                holder.setQuickAddText("日報")
                // The OLD request's confirmation arrives now. It is not
                // the source of this holder's draft, so the input stays.
                store.removeConfirmed("op-old")
                Thread.sleep(600)
                assertEquals("日報", holder.flow.value.quickAddText)
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun confirmationDoesNotClearRetypedSameText() {
        val postEntered = CountDownLatch(1)
        val postRelease = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path == "/api/v1/tasks" && request.method == "POST" -> {
                            postEntered.countDown()
                            postRelease.await(15, TimeUnit.SECONDS)
                            json(
                                """{"task":${taskJson("task-new", "日報", today.toString(), 1)},"list_version":2}"""
                            )
                        }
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
                val holder = newHolder(server, scope, QuickAddStore())
                holder.setQuickAddText("日報")
                holder.quickAdd("日報")
                assertTrue(postEntered.await(10, TimeUnit.SECONDS))
                // While the request is in flight, the user edits the
                // input away and back to the exact same text. That is a
                // NEW draft (new generation), not the submitted one.
                holder.setQuickAddText("日報を提出")
                holder.setQuickAddText("日報")
                postRelease.countDown()
                awaitTrue { !holder.flow.value.writing }
                Thread.sleep(300)
                assertEquals("日報", holder.flow.value.quickAddText)
            } finally {
                postRelease.countDown()
                scope.cancel()
            }
        }
    }

    @Test
    fun confirmationClearsTheDraftItWasSubmittedFrom() {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path == "/api/v1/tasks" && request.method == "POST" ->
                            json(
                                """{"task":${taskJson("task-new", "日報", today.toString(), 1)},"list_version":2}"""
                            )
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
                val holder = newHolder(server, scope, QuickAddStore())
                holder.setQuickAddText("日報")
                holder.quickAdd("日報")
                // Untouched since submission: the confirmation clears it.
                awaitTrue { holder.flow.value.quickAddText.isEmpty() }
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 21: post-conflict edits survive close + reopen ----

    @Test
    fun postConflictEditsSurviveCloseAndReopen() {
        val day = today.plusDays(7)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.startsWith("/api/v1/tasks/dates/") ->
                            json(
                                datedJson(
                                    day.toString(),
                                    listOf(taskJson("task-a", "サーバー側タイトル", day.toString(), 2))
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
                val holder = newHolder(server, scope, null)
                holder.openEditor(task("task-a", "元のタイトル", day, 1))
                // First post-conflict edit (title only), captured by a reload.
                holder.updateEditDraft(TaskEdit("first", "", null, day, false))
                holder.reloadEditorLatest()
                awaitTrue { holder.flow.value.editing?.revision == 2L }
                assertEquals(
                    setOf(TaskEditField.TITLE),
                    holder.flow.value.editReapply?.dirtyFields,
                )
                // The user edits FURTHER (new title + a description),
                // then closes the sheet and reopens the same task.
                holder.updateEditDraft(TaskEdit("second", "local", null, day, false))
                holder.closeEditor()
                holder.openEditor(task("task-a", "元のタイトル", day, 1))
                awaitTrue { holder.flow.value.editing?.revision == 2L }
                Thread.sleep(300)
                val reapply = holder.flow.value.editReapply
                assertEquals("task-a", reapply?.taskId)
                assertEquals(
                    setOf(TaskEditField.TITLE, TaskEditField.DESCRIPTION),
                    reapply?.dirtyFields,
                )
                assertEquals("second", reapply?.edit?.title)
                assertEquals("local", reapply?.edit?.descriptionMd)
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 18 (1): committed move survives close + reopen ----

    @Test
    fun committedMoveTargetSurvivesCloseAndReopen() {
        val from = today
        val to = today.plusDays(1)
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
                        path == "/api/v1/projects" -> json("""{"projects":[]}""")
                        else -> MockResponse().setResponseCode(404).setBody("{}")
                    }
                }
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope, null)
                val stale = task("task-a", "元のタイトル", from, 1)
                holder.openEditor(stale)
                // Move to tomorrow + retitle: the move commits, the
                // follow-up PATCH fails with a transport-level error.
                holder.saveEdit(TaskEdit("新しいタイトル", "", null, to, false))
                awaitTrue { !holder.flow.value.savingEdit && holder.flow.value.editReapply != null }
                // Close, then reopen from the STALE list row (still
                // showing the old date). The reload must fetch the
                // committed destination date, not the row's date.
                holder.closeEditor()
                holder.openEditor(stale)
                awaitTrue { holder.flow.value.editing?.scheduled_date == to.toString() }
                assertEquals(2L, holder.flow.value.editing?.revision)
                // The unsaved title edit is still carried.
                assertEquals("新しいタイトル", holder.flow.value.editReapply?.edit?.title)
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 18 (2): 409 current date drives recovery ----

    @Test
    fun conflictRecoveryUsesCurrentDateFrom409Response() {
        val from = today
        val to = today.plusDays(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.startsWith("/api/v1/tasks/") && request.method == "PATCH" ->
                            MockResponse().setResponseCode(409).setBody(
                                """{"error":"stale_state","current":${taskJson("task-a", "Webで変更", to.toString(), 5)}}"""
                            )
                        path == "/api/v1/tasks/dates/$from" -> json(
                            datedJson(
                                from.toString(),
                                listOf(taskJson("task-a", "元のタイトル", from.toString(), 1))
                            )
                        )
                        path == "/api/v1/tasks/dates/$to" -> json(
                            datedJson(
                                to.toString(),
                                listOf(taskJson("task-a", "Webで変更", to.toString(), 5))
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
                val holder = newHolder(server, scope, null)
                holder.openEditor(task("task-a", "元のタイトル", from, 1))
                // Title-only save against a task the Web moved to
                // tomorrow: 409 with `current` pointing at tomorrow.
                holder.saveEdit(TaskEdit("Androidで変更", "", null, from, false))
                // Recovery must fetch tomorrow's list (the current
                // date), find revision 5 there, and keep the title edit.
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                assertEquals(to.toString(), holder.flow.value.editing?.scheduled_date)
                assertEquals(
                    setOf(TaskEditField.TITLE),
                    holder.flow.value.editReapply?.dirtyFields,
                )
                assertEquals("Androidで変更", holder.flow.value.editReapply?.edit?.title)
            } finally {
                scope.cancel()
            }
        }
    }
}
