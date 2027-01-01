package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.TaskDto
import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ProjectsApi
import dev.hedgetheapp.aichat.core.network.TasksApi
import dev.hedgetheapp.aichat.core.session.AtomicCookieStore
import dev.hedgetheapp.aichat.core.session.StoredCookie
import java.time.LocalDate
import java.time.ZoneId
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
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
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Round-8 regression for E32: a 409 reports the task's current date
 * (D2), but the complete row cannot be re-fetched, so the sheet keeps
 * the stale D1 row as its basis. If the user then sets the date back
 * to D1 and saves, the save would write NOTHING against the stale
 * basis - yet the task actually lives on D2. That save must not
 * complete (no silent success, no discarding of the draft / recovery
 * knowledge): the holder re-reads the verified row first, and only
 * once the basis IS the verified D2 row does the same D1 choice
 * become a real D2 -> D1 move.
 */
class TasksHolderRound8Test {

    private class MemoryStore : AtomicCookieStore() {
        override suspend fun readRecords(host: String): List<StoredCookie> = emptyList()
        override suspend fun writeRecords(host: String, cookies: List<StoredCookie>) = Unit
    }

    private val tokyo: ZoneId = ZoneId.of("Asia/Tokyo")
    private val today: LocalDate get() = LocalDate.now(tokyo)

    private fun taskJson(
        id: String, title: String, date: String?, revision: Long, description: String = ""
    ): String =
        """{"id":"$id","owner_type":"user","title":"$title","status":"todo",""" +
            """"description_md":"$description","source_type":"manual","revision":$revision,""" +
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

    @Test
    fun noWriteSaveAgainstStaleBasisAfterFailedRecoveryDoesNotComplete() {
        val from = today // D1: the stale list row's date
        val current = today.plusDays(1) // D2: where the task actually lives
        val wanted = today.plusDays(2) // D3: the user's first save target
        val d2FetchFails = AtomicBoolean(true)
        val moveCalls = AtomicInteger(0)
        val patchCalls = AtomicInteger(0)
        val d2GetCalls = AtomicInteger(0)
        val moveBodies = CopyOnWriteArrayList<String>()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.contains("/move-date") -> {
                            moveBodies += request.body.readUtf8()
                            if (moveCalls.incrementAndGet() == 1) {
                                // The Web already moved the task to D2:
                                // 409 carrying the current row (D2, rev 5).
                                MockResponse().setResponseCode(409).setBody(
                                    """{"error":"stale_state","current":""" +
                                        taskJson("task-a", "元のタイトル", current.toString(), 5) +
                                        "}"
                                )
                            } else {
                                json(
                                    """{"task":${taskJson("task-a", "元のタイトル", from.toString(), 6)},""" +
                                        """"from_list_version":2,"to_list_version":2}"""
                                )
                            }
                        }
                        path.startsWith("/api/v1/tasks/") && request.method == "PATCH" -> {
                            patchCalls.incrementAndGet()
                            MockResponse().setResponseCode(500).setBody("{}")
                        }
                        path == "/api/v1/tasks/dates/$current" -> {
                            d2GetCalls.incrementAndGet()
                            if (d2FetchFails.get()) {
                                MockResponse().setResponseCode(500).setBody("{}")
                            } else {
                                json(
                                    datedJson(
                                        current.toString(),
                                        listOf(taskJson("task-a", "元のタイトル", current.toString(), 5)),
                                        version = 2,
                                    )
                                )
                            }
                        }
                        path == "/api/v1/tasks/dates/$from" -> json(
                            datedJson(
                                from.toString(),
                                listOf(taskJson("task-a", "元のタイトル", from.toString(), 1)),
                            )
                        )
                        path == "/api/v1/tasks/dates/$wanted" -> json(
                            datedJson(wanted.toString(), emptyList())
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
                // First save: move D1 -> D3. The move 409s with the
                // current date D2, and fetching D2's list fails, so
                // the sheet keeps the stale D1 row as its basis with
                // the unsaved DAY change held as a reapply.
                holder.saveEdit(TaskEdit("元のタイトル", "", null, wanted, false))
                awaitTrue {
                    holder.flow.value.editRecoveredDayKnown &&
                        holder.flow.value.editReapply != null &&
                        !holder.flow.value.savingEdit
                }
                assertEquals(current.toString(), holder.flow.value.editRecoveredDay)
                assertEquals(1, moveCalls.get())
                assertEquals(1, d2GetCalls.get())

                // The user gives up on D3 and sets the date back to
                // D1 - exactly the stale basis date. Against the stale
                // basis this save writes nothing, but the task lives
                // on D2: it must NOT complete.
                holder.updateEditDraft { it.copy(day = from) }
                holder.saveCurrentEdit()
                // The guarded save re-reads the verified row instead
                // (a second D2 fetch, which still fails).
                awaitTrue { d2GetCalls.get() == 2 }
                Thread.sleep(300)
                assertEquals(1, moveCalls.get()) // no further move was sent
                assertEquals(0, patchCalls.get()) // and no PATCH either
                assertNotNull(holder.flow.value.editing) // sheet still open
                assertTrue(holder.flow.value.editRecoveredDayKnown) // recovery kept
                assertEquals(current.toString(), holder.flow.value.editRecoveredDay)

                // Closing and reopening from the same stale row must
                // not reset the problem either: the input delta is
                // empty, but the recovered-day disagreement is
                // unresolved, so the knowledge survives the close and
                // a no-change save in the new session is guarded the
                // same way.
                holder.closeEditor()
                holder.openEditor(stale)
                assertTrue(holder.flow.value.editRecoveredDayKnown)
                assertEquals(current.toString(), holder.flow.value.editRecoveredDay)
                holder.saveCurrentEdit()
                awaitTrue { d2GetCalls.get() == 3 }
                Thread.sleep(300)
                assertEquals(1, moveCalls.get())
                assertEquals(0, patchCalls.get())
                assertNotNull(holder.flow.value.editing)

                // Once D2 can be fetched, the reload makes the verified
                // D2 row the basis...
                d2FetchFails.set(false)
                holder.reloadEditorLatest()
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                assertEquals(current.toString(), holder.flow.value.editing?.scheduled_date)

                // ...and the same D1 choice is now a real D2 -> D1 move
                // that completes the save.
                holder.updateEditDraft { it.copy(day = from) }
                holder.saveCurrentEdit()
                awaitTrue {
                    holder.flow.value.editing == null && !holder.flow.value.savingEdit
                }
                assertEquals(2, moveCalls.get())
                assertEquals(0, patchCalls.get())
                val secondMove = moveBodies[1]
                assertTrue(secondMove.contains(""""from_date":"$current""""))
                assertTrue(secondMove.contains(""""to_date":"$from""""))
                assertTrue(secondMove.contains(""""expected_revision":5"""))
            } finally {
                scope.cancel()
            }
        }
    }
}
