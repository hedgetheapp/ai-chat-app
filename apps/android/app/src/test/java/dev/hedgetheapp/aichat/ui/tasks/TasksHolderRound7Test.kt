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
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Round-7 regressions: required 18 (a later 409 current date outranks
 * an older committed move), 21 (a change the user reverted after a
 * conflict is not restored), 27 (stale recovery knowledge from an
 * earlier conflict does not poison a later normal cancel), 28 (moving
 * a task back to the displayed day fetches BOTH list versions fresh),
 * 30 (the sheet's SECOND draft report after a reopen — the reapply
 * being applied — is not a user edit) and 31 (date-move transport
 * failures keep the unsaved fields recoverable).
 */
class TasksHolderRound7Test {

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

    // ---- Required 18: later 409 current date beats older committed move ----

    @Test
    fun laterConflictCurrentDateSupersedesCommittedMove() {
        val from = today
        val to = today.plusDays(1)
        val later = today.plusDays(2)
        val patchCalls = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.contains("/move-date") -> json(
                            """{"task":${taskJson("task-a", "元のタイトル", to.toString(), 2)},"from_list_version":2,"to_list_version":2}"""
                        )
                        path.startsWith("/api/v1/tasks/") && request.method == "PATCH" ->
                            if (patchCalls.incrementAndGet() == 1) {
                                MockResponse().setResponseCode(500).setBody("{}")
                            } else {
                                // The Web has since moved the task to `later`.
                                MockResponse().setResponseCode(409).setBody(
                                    """{"error":"stale_state","current":${taskJson("task-a", "Webで変更", later.toString(), 5)}}"""
                                )
                            }
                        path == "/api/v1/tasks/dates/$from" -> json(
                            datedJson(from.toString(), listOf(taskJson("task-a", "元のタイトル", from.toString(), 1)))
                        )
                        path == "/api/v1/tasks/dates/$to" -> json(
                            datedJson(to.toString(), listOf(taskJson("task-a", "元のタイトル", to.toString(), 2)))
                        )
                        path == "/api/v1/tasks/dates/$later" -> json(
                            datedJson(later.toString(), listOf(taskJson("task-a", "Webで変更", later.toString(), 5)))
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
                // Re-save: this time the PATCH 409s and reports the
                // task now lives on `later` (moved again on the Web).
                holder.saveEdit(TaskEdit("新しいタイトル", "", null, to, false))
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                assertEquals(later.toString(), holder.flow.value.editing?.scheduled_date)
                // Close and reopen from the stale row: the reload must
                // use `later` (the 409), NOT the committed `to`.
                holder.closeEditor()
                holder.openEditor(stale)
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                assertEquals(later.toString(), holder.flow.value.editing?.scheduled_date)
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 21: a reverted change is not restored ----

    @Test
    fun changeRevertedToBaselineAfterConflictIsNotRestored() = withdrawConflictEdits(false)

    @Test
    fun withdrawingAllEditsAfterConflictLeavesNoDraftOnReopen() = withdrawConflictEdits(true)

    private fun withdrawConflictEdits(all: Boolean) {
        val day = today
        val writes = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.startsWith("/api/v1/tasks/") && request.method == "PATCH" -> {
                            writes.incrementAndGet()
                            MockResponse().setResponseCode(409).setBody(
                                """{"error":"stale_state","current":${taskJson("task-a", "サーバー側タイトル", day.toString(), 5)}}"""
                            )
                        }
                        path == "/api/v1/tasks/dates/$day" -> json(
                            datedJson(day.toString(), listOf(taskJson("task-a", "サーバー側タイトル", day.toString(), 5)))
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
                holder.openEditor(task("task-a", "元のタイトル", day, 1))
                holder.saveEdit(TaskEdit("日報・修正版", "", null, day, false))
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                awaitTrue { !holder.flow.value.savingEdit }
                assertEquals(
                    setOf(TaskEditField.TITLE),
                    holder.flow.value.editReapply?.dirtyFields,
                )
                // The user REVERTS the title to the latest baseline
                // value and only appends to the description.
                if (all) {
                    holder.updateEditDraft { it.copy(title = "サーバー側タイトル") }
                    holder.closeEditor()
                    assertNull(holder.flow.value.editReapply)
                    holder.openEditor(task("task-a", "サーバー側タイトル", day, 5))
                    val reopened = holder.flow.value
                    assertNull(reopened.editReapply)
                    assertEquals("サーバー側タイトル", reopened.visibleDraft(reopened.editing!!).title)
                    holder.saveCurrentEdit()
                    awaitTrue { !holder.flow.value.savingEdit }
                    assertNull(holder.flow.value.editing)
                    assertEquals(1, writes.get()) // No second PATCH after withdrawal.
                    return
                }
                holder.updateEditDraft(TaskEdit("サーバー側タイトル", "追記した説明", null, day, false))
                holder.closeEditor()
                val reapply = holder.flow.value.editReapply
                assertNotNull(reapply)
                // The withdrawn title change must NOT come back.
                assertEquals(setOf(TaskEditField.DESCRIPTION), reapply?.dirtyFields)
                assertEquals("追記した説明", reapply?.edit?.descriptionMd)
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 27: stale conflict knowledge does not poison a cancel ----

    @Test
    fun normalCancelWorksAfterEarlierConflictKnowledgeWasDropped() {
        val day = today
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.startsWith("/api/v1/tasks/") && request.method == "PATCH" ->
                            MockResponse().setResponseCode(409).setBody(
                                """{"error":"stale_state","current":${taskJson("task-a", "サーバー側タイトル", day.toString(), 5)}}"""
                            )
                        path == "/api/v1/tasks/dates/$day" -> json(
                            datedJson(
                                day.toString(),
                                listOf(
                                    taskJson("task-a", "サーバー側タイトル", day.toString(), 5),
                                    taskJson("task-b", "別のタスク", day.toString(), 1),
                                )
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
                val rowA = task("task-a", "元のタイトル", day, 1)
                // 1. Task A conflicts; recovery succeeds; sheet closes
                //    with the unsaved title kept as a reapply.
                holder.openEditor(rowA)
                holder.saveEdit(TaskEdit("Androidで変更", "", null, day, false))
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                awaitTrue { !holder.flow.value.savingEdit }
                holder.closeEditor()
                assertNotNull(holder.flow.value.editReapply)
                // 2. Opening task B drops A's reapply — and with it A's
                //    recovery knowledge.
                holder.openEditor(task("task-b", "別のタスク", day, 1))
                holder.closeEditor()
                // 3. Reopening A shows no reapply and no conflict error.
                holder.openEditor(rowA)
                Thread.sleep(300)
                assertNull(holder.flow.value.editReapply)
                assertNull(holder.flow.value.editError)
                // 4. A plain edit + CANCEL must stay cancelled.
                holder.updateEditDraft(TaskEdit("キャンセルしたタイトル", "", null, day, false))
                holder.closeEditor()
                assertNull(holder.flow.value.editReapply)
                holder.openEditor(rowA)
                Thread.sleep(300)
                assertNull(holder.flow.value.editReapply)
                assertNull(holder.flow.value.editError)
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 28: moving back to the displayed day refetches versions ----

    @Test
    fun moveBackToDisplayedDayFetchesFreshVersionsForBothSides() {
        val from = today
        val to = today.plusDays(1)
        val webMoved = AtomicBoolean(false)
        val moveBodies = mutableListOf<String>()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.contains("/move-date") -> {
                            val body = request.body.readUtf8()
                            synchronized(moveBodies) { moveBodies += body }
                            // The Worker rejects a stale destination
                            // version: after the Web move, the displayed
                            // day's version is 11, not the held 10.
                            if (body.contains("\"to_list_version\":11")) {
                                json(
                                    """{"task":${taskJson("task-a", "Webで変更", from.toString(), 6)},"from_list_version":4,"to_list_version":12}"""
                                )
                            } else {
                                MockResponse().setResponseCode(409).setBody(
                                    """{"error":"stale_state","current":{"task":${taskJson("task-a", "Webで変更", to.toString(), 5)},"from_list_version":11,"to_list_version":3}}"""
                                )
                            }
                        }
                        path.startsWith("/api/v1/tasks/") && request.method == "PATCH" -> {
                            webMoved.set(true)
                            MockResponse().setResponseCode(409).setBody(
                                """{"error":"stale_state","current":${taskJson("task-a", "Webで変更", to.toString(), 5)}}"""
                            )
                        }
                        path == "/api/v1/tasks/dates/$from" -> json(
                            if (webMoved.get()) {
                                datedJson(from.toString(), emptyList(), version = 11)
                            } else {
                                datedJson(
                                    from.toString(),
                                    listOf(taskJson("task-a", "元のタイトル", from.toString(), 1)),
                                    version = 10,
                                )
                            }
                        )
                        path == "/api/v1/tasks/dates/$to" -> json(
                            datedJson(
                                to.toString(),
                                listOf(taskJson("task-a", "Webで変更", to.toString(), 5)),
                                version = 3,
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
                // Load the displayed day at version 10.
                holder.refresh()
                awaitTrue { holder.flow.value.listVersion == 10L }
                val row = task("task-a", "元のタイトル", from, 1)
                holder.openEditor(row)
                // Title save 409s: the Web had moved the task to `to`.
                holder.saveEdit(TaskEdit("Androidで変更", "", null, from, false))
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                awaitTrue { !holder.flow.value.savingEdit }
                // The user puts the task BACK on the displayed day.
                holder.saveEdit(TaskEdit("Webで変更", "", null, from, false))
                // The move must succeed on the first attempt (fresh
                // versions on both sides), completing the save.
                awaitTrue { !holder.flow.value.savingEdit && holder.flow.value.editing == null }
                synchronized(moveBodies) {
                    assertEquals(1, moveBodies.size)
                    assertTrue(moveBodies.single().contains("\"to_list_version\":11"))
                    assertTrue(moveBodies.single().contains("\"from_list_version\":3"))
                }
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 30: the SECOND sheet report after reopen is not an edit ----

    @Test
    fun renderingReopenedSheetTwiceDoesNotInventEdits() = reopenWhileFetching(false)

    @Test
    fun titleEditedDuringStaleReopenDoesNotRestoreDescriptionOrDate() = reopenWhileFetching(true)

    private fun reopenWhileFetching(typeTitle: Boolean) {
        val d0 = today.plusDays(7)
        val d1 = d0.plusDays(1)
        val patches = java.util.concurrent.CopyOnWriteArrayList<String>()
        val moves = AtomicInteger(0)
        val datedD1Calls = AtomicInteger(0)
        val reopenFetchEntered = CountDownLatch(1)
        val reopenFetchRelease = CountDownLatch(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.contains("/move-date") -> {
                            moves.incrementAndGet()
                            MockResponse().setResponseCode(500)
                        }
                        path.startsWith("/api/v1/tasks/") && request.method == "PATCH" -> {
                            patches.add(request.body.readUtf8())
                            if (patches.size > 1) json("""{"task":${taskJson("task-a", "追加入力", d1.toString(), 7, "最新説明")}}""")
                            else MockResponse().setResponseCode(409).setBody(
                                """{"error":"stale_state","current":${taskJson("task-a", "日報", d1.toString(), 5, "新版")}}"""
                            )
                        }
                        path == "/api/v1/tasks/dates/$d1" -> {
                            if (datedD1Calls.incrementAndGet() >= 2) {
                                reopenFetchEntered.countDown()
                                reopenFetchRelease.await(15, TimeUnit.SECONDS)
                            }
                            json(
                                datedJson(
                                    d1.toString(),
                                    listOf(if (datedD1Calls.get() == 1) taskJson("task-a", "日報", d1.toString(), 5, "新版")
                                    else taskJson("task-a", "日報", d1.toString(), 6, "最新説明"))
                                )
                            )
                        }
                        path == "/api/v1/tasks/dates/$d0" -> json(
                            datedJson(
                                d0.toString(),
                                listOf(taskJson("task-a", "日報", d0.toString(), 1, "旧版"))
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
                val stale = TaskDto(
                    id = "task-a", owner_type = "user", title = "日報", description_md = "旧版",
                    status = "todo", source_type = "manual", revision = 1,
                    scheduled_date = d0.toString(),
                    created_at = "2026-01-01T00:00:00Z", updated_at = "2026-01-01T00:00:00Z",
                )
                holder.openEditor(stale)
                // Title-only change; the Web had moved the task to d1
                // and rewritten the description.
                holder.saveEdit(TaskEdit("Android案", "旧版", null, d0, false))
                awaitTrue { holder.flow.value.editing?.revision == 5L }
                awaitTrue { !holder.flow.value.savingEdit }
                assertEquals(
                    setOf(TaskEditField.TITLE),
                    holder.flow.value.editReapply?.dirtyFields,
                )
                val recovered = holder.flow.value
                assertEquals("Android案", recovered.visibleDraft(recovered.editing!!).title)
                holder.closeEditor()
                assertEquals(
                    setOf(TaskEditField.TITLE),
                    holder.flow.value.editReapply?.dirtyFields,
                )
                holder.openEditor(stale)
                assertTrue(reopenFetchEntered.await(10, TimeUnit.SECONDS))
                repeat(2) {
                    val opening = holder.flow.value
                    val rendered = opening.visibleDraft(opening.editing!!)
                    assertEquals(TaskEdit("Android案", "新版", null, d1, false), rendered)
                    assertNull(opening.editDraft)
                }
                if (typeTitle) holder.updateEditDraft { it.copy(title = "追加入力") }
                reopenFetchRelease.countDown()
                awaitTrue { holder.flow.value.editing?.revision == 6L }
                val fetched = holder.flow.value
                val title = if (typeTitle) "追加入力" else "Android案"
                assertEquals(setOf(TaskEditField.TITLE), fetched.editReapply?.dirtyFields)
                assertEquals(TaskEdit(title, "最新説明", null, d1, false), fetched.visibleDraft(fetched.editing!!))
                if (typeTitle) {
                    holder.saveCurrentEdit()
                    awaitTrue { !holder.flow.value.savingEdit }
                    assertEquals(2, patches.size)
                    assertTrue(patches.last().contains("追加入力"))
                    assertTrue(!patches.last().contains("description_md"))
                    assertEquals(0, moves.get())
                }
            } finally {
                reopenFetchRelease.countDown()
                scope.cancel()
            }
        }
    }

    @Test
    fun closedDeleteSessionCannotInstallLateConflictLocation() {
        val day = today
        val moved = day.plusDays(1)
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val hintReads = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.method == "PATCH" -> {
                        entered.countDown()
                        release.await(10, TimeUnit.SECONDS)
                        MockResponse().setResponseCode(409).setBody(
                            """{"current":${taskJson("task-a", "Web", moved.toString(), 5)}}"""
                        )
                    }
                    request.path == "/api/v1/tasks/dates/$moved" -> {
                        hintReads.incrementAndGet()
                        json(datedJson(moved.toString(), emptyList()))
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope)
                val row = task("task-a", "元", day, 1)
                holder.openEditor(row)
                holder.deleteEditing()
                assertTrue(entered.await(5, TimeUnit.SECONDS))
                holder.closeEditor()
                assertNull(holder.flow.value.editing)
                release.countDown()
                awaitTrue { !holder.flow.value.writing }
                assertEquals(0, hintReads.get())
                holder.openEditor(row)
                assertTrue(!holder.flow.value.editRecoveredDayKnown)
                holder.updateEditDraft { it.copy(title = "取り消す") }
                holder.closeEditor()
                holder.openEditor(row)
                val reopened = holder.flow.value
                assertNull(reopened.editReapply)
                assertEquals("元", reopened.visibleDraft(reopened.editing!!).title)
            } finally {
                release.countDown()
                scope.cancel()
            }
        }
    }

    @Test
    fun newerListRevisionReplacesRetainedLocationForAutoAndManualReload() {
        val old = today.plusDays(1)
        val recovered = old.plusDays(1)
        val newest = recovered.plusDays(1)
        val oldReads = AtomicInteger(0)
        val newReads = AtomicInteger(0)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.method == "PATCH" -> MockResponse().setResponseCode(409).setBody(
                        """{"current":${taskJson("task-a", "Web", recovered.toString(), 5)}}"""
                    )
                    request.path == "/api/v1/tasks/dates/$recovered" -> {
                        oldReads.incrementAndGet()
                        json(datedJson(recovered.toString(), listOf(taskJson("task-a", "Web", recovered.toString(), 5))))
                    }
                    request.path == "/api/v1/tasks/dates/$newest" -> {
                        val revision = 6L + newReads.incrementAndGet()
                        json(datedJson(newest.toString(), listOf(taskJson("task-a", "Web", newest.toString(), revision))))
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
            server.start()
            val scope = newScope()
            try {
                val holder = newHolder(server, scope)
                holder.openEditor(task("task-a", "元", old, 1))
                holder.saveEdit(TaskEdit("本人の案", "", null, old, false))
                awaitTrue { !holder.flow.value.savingEdit && holder.flow.value.editing?.revision == 5L }
                holder.closeEditor()
                holder.openEditor(task("task-a", "Web", newest, 6))
                awaitTrue { holder.flow.value.editing?.revision == 7L }
                holder.reloadEditorLatest()
                awaitTrue { holder.flow.value.editing?.revision == 8L }
                assertEquals(1, oldReads.get())
                assertEquals(2, newReads.get())
                val state = holder.flow.value
                assertEquals(TaskEdit("本人の案", "", null, newest, false), state.visibleDraft(state.editing!!))
            } finally {
                scope.cancel()
            }
        }
    }

    // ---- Required 31: date-move transport failures keep unsaved fields ----

    @Test
    fun moveVersionFetchFailureKeepsUnsavedFieldsAcrossClose() {
        val from = today
        val to = today.plusDays(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path == "/api/v1/tasks/dates/$to" ->
                            MockResponse().setResponseCode(500).setBody("{}")
                        path == "/api/v1/tasks/dates/$from" -> json(
                            datedJson(from.toString(), listOf(taskJson("task-a", "元のタイトル", from.toString(), 1)))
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
                val row = task("task-a", "元のタイトル", from, 1)
                holder.openEditor(row)
                holder.saveEdit(TaskEdit("新タイトル", "新説明", null, to, false))
                awaitTrue { !holder.flow.value.savingEdit && holder.flow.value.editError != null }
                // Every unsaved field is a recovery target…
                assertEquals(
                    setOf(TaskEditField.TITLE, TaskEditField.DESCRIPTION, TaskEditField.DAY),
                    holder.flow.value.editReapply?.dirtyFields,
                )
                // …and closing + reopening does not lose them.
                holder.closeEditor()
                assertNotNull(holder.flow.value.editReapply)
                holder.openEditor(row)
                assertEquals(
                    setOf(TaskEditField.TITLE, TaskEditField.DESCRIPTION, TaskEditField.DAY),
                    holder.flow.value.editReapply?.dirtyFields,
                )
                assertEquals("新タイトル", holder.flow.value.editReapply?.edit?.title)
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun moveRequestFailureKeepsUnsavedFieldsAcrossClose() {
        val from = today
        val to = today.plusDays(1)
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    val path = request.path ?: ""
                    return when {
                        path.contains("/move-date") ->
                            MockResponse().setResponseCode(500).setBody("{}")
                        path == "/api/v1/tasks/dates/$from" -> json(
                            datedJson(from.toString(), listOf(taskJson("task-a", "元のタイトル", from.toString(), 1)))
                        )
                        path == "/api/v1/tasks/dates/$to" -> json(
                            datedJson(to.toString(), emptyList())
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
                val row = task("task-a", "元のタイトル", from, 1)
                holder.openEditor(row)
                holder.saveEdit(TaskEdit("新タイトル", "新説明", null, to, false))
                awaitTrue { !holder.flow.value.savingEdit && holder.flow.value.editError != null }
                assertEquals(
                    setOf(TaskEditField.TITLE, TaskEditField.DESCRIPTION, TaskEditField.DAY),
                    holder.flow.value.editReapply?.dirtyFields,
                )
                holder.closeEditor()
                assertNotNull(holder.flow.value.editReapply)
                holder.openEditor(row)
                assertEquals("新説明", holder.flow.value.editReapply?.edit?.descriptionMd)
                assertEquals(to, holder.flow.value.editReapply?.edit?.day)
            } finally {
                scope.cancel()
            }
        }
    }
}
