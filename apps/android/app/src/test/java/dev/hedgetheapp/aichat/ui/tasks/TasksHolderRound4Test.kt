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
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Round-4 holder-level regressions (required 17 / 20 / 21), exercised
 * through the real holder + HTTP stack against a local mock server —
 * in particular required 17's path where the holder's list refresh is
 * still in flight while further store removals arrive.
 */
class TasksHolderRound4Test {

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

    private fun baseDispatcher(
        dated: (String) -> MockResponse,
    ): Dispatcher = object : Dispatcher() {
        override fun dispatch(request: RecordedRequest): MockResponse {
            val path = request.path ?: ""
            return when {
                path.startsWith("/api/v1/tasks/dates/") ->
                    dated(path.removePrefix("/api/v1/tasks/dates/"))
                path == "/api/v1/projects" -> json("""{"projects":[]}""")
                path == "/api/v1/tasks" && request.method == "POST" ->
                    json("""{"task":${taskJson("task-new", "日報", today.toString(), 1)},"list_version":2}""")
                else -> MockResponse().setResponseCode(404).setBody("{}")
            }
        }
    }

    // ---- Required 17: reuse decision uses the store's latest state ----

    @Test
    fun confirmedOperationIdIsNotReusedWhileListRefreshIsBlocked() {
        val day = today
        val store = QuickAddStore()
        store.add(PendingQuickAdd("別のタスク", day, "op-a"))
        store.add(PendingQuickAdd("日報", day, "op-b"))

        val listEntered = CountDownLatch(1)
        val listRelease = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = baseDispatcher { date ->
                // The list refresh triggered by A's confirmation blocks
                // here, mid-flight, while B's confirmation arrives.
                listEntered.countDown()
                listRelease.await(15, TimeUnit.SECONDS)
                json(datedJson(date, emptyList()))
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope, store)
                assertEquals(2, holder.flow.value.pendingQuickAdds.size)

                // An older holder's in-flight send confirms A...
                store.removeConfirmed("op-a")
                assertTrue(listEntered.await(10, TimeUnit.SECONDS))
                // ...and, while this holder's list refresh is still
                // blocked, B is confirmed too.
                store.removeConfirmed("op-b")

                // The pending mirror must follow the store WITHOUT
                // waiting for the blocked list fetch (round 3 kept the
                // mirror update behind readCurrent() in one collector).
                awaitTrue { holder.flow.value.pendingQuickAdds.isEmpty() }

                // A fresh add of the same title/day is a NEW operation:
                // reusing op-b would make the Worker replay B's response
                // and the new task would never be created.
                holder.quickAdd("日報")
                val added = store.snapshot().filter { it.title == "日報" }
                assertEquals(1, added.size)
                assertNotEquals("op-b", added.single().operationId)
                assertNotEquals("op-a", added.single().operationId)
            } finally {
                listRelease.countDown()
                scope.cancel()
            }
        }
    }

    // ---- Required 20: late reload responses are discarded ----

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

    @Test
    fun lateReloadResponseDoesNotOverwriteAnotherTasksSheet() {
        val otherDay = today.plusDays(7)
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = baseDispatcher { date ->
                entered.countDown()
                release.await(15, TimeUnit.SECONDS)
                json(datedJson(date, listOf(taskJson("task-a", "A最新", otherDay.toString(), 2))))
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope, null)
                val a = task("task-a", "A", otherDay, 1)
                val b = task("task-b", "B", otherDay, 1)
                holder.openEditor(a)
                // A's reload starts and blocks on the network...
                holder.reloadEditorLatest()
                assertTrue(entered.await(10, TimeUnit.SECONDS))
                // ...the user closes A's sheet and opens B's...
                holder.closeEditor()
                holder.openEditor(b)
                // ...and only then does A's response arrive.
                release.countDown()
                Thread.sleep(1500)
                // B's sheet is untouched by A's late response.
                assertEquals("task-b", holder.flow.value.editing?.id)
                assertEquals(1L, holder.flow.value.editing?.revision)
            } finally {
                release.countDown()
                scope.cancel()
            }
        }
    }

    @Test
    fun overtakenReloadResponseIsDiscarded() {
        val otherDay = today.plusDays(7)
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val calls = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = baseDispatcher { date ->
                if (calls.incrementAndGet() == 1) {
                    entered.countDown()
                    release.await(15, TimeUnit.SECONDS)
                    json(datedJson(date, listOf(taskJson("task-a", "A古い応答", otherDay.toString(), 2))))
                } else {
                    json(datedJson(date, listOf(taskJson("task-a", "A最新", otherDay.toString(), 3))))
                }
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope, null)
                holder.openEditor(task("task-a", "A", otherDay, 1))
                holder.reloadEditorLatest() // first: blocks, will return revision 2
                assertTrue(entered.await(10, TimeUnit.SECONDS))
                holder.reloadEditorLatest() // second: returns revision 3 at once
                awaitTrue { holder.flow.value.editing?.revision == 3L }
                release.countDown() // the stale first response arrives now
                Thread.sleep(1500)
                assertEquals(3L, holder.flow.value.editing?.revision)
                assertEquals("A最新", holder.flow.value.editing?.title)
            } finally {
                release.countDown()
                scope.cancel()
            }
        }
    }

    // ---- Required 21: post-conflict edits survive the reload ----

    @Test
    fun reloadCarriesEditsMadeAfterTheConflict() {
        val otherDay = today.plusDays(7)
        MockWebServer().use { server ->
            server.dispatcher = baseDispatcher { date ->
                json(datedJson(date, listOf(taskJson("task-a", "サーバー側タイトル", otherDay.toString(), 2))))
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope, null)
                holder.openEditor(task("task-a", "元のタイトル", otherDay, 1))
                // After the (simulated) conflict the user keeps editing
                // in the sheet: the sheet reports its live draft.
                holder.updateEditDraft(
                    TaskEdit(
                        title = "競合後に直したタイトル",
                        descriptionMd = "競合後に足した説明",
                        projectId = null,
                        day = otherDay,
                        deferred = false,
                    )
                )
                holder.reloadEditorLatest()
                awaitTrue { holder.flow.value.editing?.revision == 2L }
                // The latest server values are the baseline, and BOTH
                // post-conflict edits are carried as the reapply.
                val reapply = holder.flow.value.editReapply
                assertEquals("task-a", reapply?.taskId)
                assertEquals(
                    setOf(TaskEditField.TITLE, TaskEditField.DESCRIPTION),
                    reapply?.dirtyFields,
                )
                assertEquals("競合後に直したタイトル", reapply?.edit?.title)
                assertEquals("競合後に足した説明", reapply?.edit?.descriptionMd)
            } finally {
                scope.cancel()
            }
        }
    }
}
