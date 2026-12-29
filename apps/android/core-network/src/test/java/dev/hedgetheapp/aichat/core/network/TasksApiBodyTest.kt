package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.model.DatedTasks
import dev.hedgetheapp.aichat.core.model.F3Wire
import dev.hedgetheapp.aichat.core.model.SavedTask
import dev.hedgetheapp.aichat.core.model.TaskDocumentLinks
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TasksApiBodyTest {
    @Test
    fun createBodyRequiredOnly() {
        val body = createTaskBody(
            operationId = "op-1",
            title = "Task",
            scheduledDate = null
        )
        assertEquals(JsonPrimitive("op-1"), body["operation_id"])
        assertEquals(JsonPrimitive("Task"), body["title"])
        assertFalse(body.containsKey("scheduled_date"))
        assertFalse(body.containsKey("project_id"))
        assertFalse(body.containsKey("description_md"))
        assertFalse(body.containsKey("estimated_sec"))
    }

    @Test
    fun createBodyAllFields() {
        val body = createTaskBody(
            operationId = "op-1",
            title = "Task",
            scheduledDate = "2026-01-01",
            projectId = "project-1",
            descriptionMd = "desc",
            estimatedSec = 600L
        )
        assertEquals(JsonPrimitive("2026-01-01"), body["scheduled_date"])
        assertEquals(JsonPrimitive("project-1"), body["project_id"])
        assertEquals(JsonPrimitive("desc"), body["description_md"])
        assertEquals(JsonPrimitive(600L), body["estimated_sec"])
    }

    @Test
    fun patchBodyNoChanges() {
        val body = patchTaskBody(expectedRevision = 7L)
        assertEquals(JsonPrimitive(7L), body["expected_revision"])
        assertFalse(body.containsKey("title"))
        assertFalse(body.containsKey("description_md"))
        assertFalse(body.containsKey("status"))
        assertFalse(body.containsKey("project_id"))
        assertFalse(body.containsKey("estimated_sec"))
    }

    @Test
    fun patchBodyClearProject() {
        val body = patchTaskBody(expectedRevision = 7L, clearProject = true)
        assertTrue(body.containsKey("project_id"))
        assertEquals(JsonNull, body["project_id"])
        assertFalse(body.containsKey("estimated_sec"))
    }

    @Test
    fun patchBodyStatusOnly() {
        val body = patchTaskBody(expectedRevision = 7L, status = "done")
        assertEquals(JsonPrimitive("done"), body["status"])
        assertFalse(body.containsKey("title"))
        assertFalse(body.containsKey("description_md"))
        assertFalse(body.containsKey("project_id"))
        assertFalse(body.containsKey("estimated_sec"))
    }

    @Test
    fun reorderBodyKeepsNullBeforeAfterKeys() {
        val body = reorderBody(
            expectedRevision = 1L,
            scheduledDate = "2026-01-01",
            expectedListVersion = 2L,
            beforeTaskId = null,
            afterTaskId = null
        )
        assertTrue(body.containsKey("before_task_id"))
        assertTrue(body.containsKey("after_task_id"))
        assertEquals(JsonNull, body["before_task_id"])
        assertEquals(JsonNull, body["after_task_id"])
    }

    @Test
    fun moveDateBodyFromNullOmitsFromListVersion() {
        val body = moveDateBody(
            expectedRevision = 1L,
            fromDate = null,
            toDate = "2026-01-02",
            fromListVersion = null,
            toListVersion = 3L
        )
        assertTrue(body.containsKey("from_date"))
        assertEquals(JsonNull, body["from_date"])
        assertFalse(body.containsKey("from_list_version"))
        assertEquals(JsonPrimitive("2026-01-02"), body["to_date"])
        assertEquals(JsonPrimitive(3L), body["to_list_version"])
    }

    @Test
    fun applyOrganizationBodyCarriesOperationAndSelection() {
        val body = applyOrganizationBody(
            proposalId = "msg-1",
            expectedListVersion = 3L,
            operationId = "op-1",
            selection = dev.hedgetheapp.aichat.core.model.applyOrganizationSelection(
                listOf("add-1", "re-1"), setOf("re-1")
            ),
            approvalBasis = dev.hedgetheapp.aichat.core.model.cardApprovalBasis()
        )
        assertEquals(JsonPrimitive("msg-1"), body["proposal_id"])
        assertEquals(JsonPrimitive(3L), body["expected_list_version"])
        assertEquals(JsonPrimitive("op-1"), body["operation_id"])
        val selection = body["selection"] as kotlinx.serialization.json.JsonObject
        assertEquals(JsonPrimitive("selected"), selection["mode"])
    }

    @Test
    fun decodesDatedTasksMinimalJson() {
        val json = """
            {
              "date": "2026-01-01",
              "list_version": 5,
              "tasks": [
                {
                  "id": "task-1",
                  "owner_type": "user",
                  "title": "Task",
                  "status": "todo",
                  "source_type": "manual",
                  "revision": 1,
                  "created_at": "2026-01-01T00:00:00Z",
                  "updated_at": "2026-01-01T00:00:00Z"
                }
              ]
            }
        """.trimIndent()
        val decoded = F3Wire.json.decodeFromJsonElement<DatedTasks>(Json.parseToJsonElement(json))
        assertEquals("2026-01-01", decoded.date)
        assertEquals(5L, decoded.list_version)
        assertEquals(1, decoded.tasks.size)
        assertEquals("", decoded.tasks[0].description_md)
        assertEquals(0.0, decoded.tasks[0].sort_order, 0.0)
        assertNull(decoded.tasks[0].project_id)
    }

    @Test
    fun decodesDatedTasksWithFractionalSortOrder() {
        // Worker stores sort_order 1.5 when a task is inserted between two
        // others; the whole dated list must still decode.
        val json = """
            {
              "date": "2026-01-01",
              "list_version": 6,
              "tasks": [
                {
                  "id": "task-1", "owner_type": "user", "title": "A", "status": "todo",
                  "source_type": "manual", "sort_order": 1, "revision": 1,
                  "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"
                },
                {
                  "id": "task-2", "owner_type": "user", "title": "B", "status": "todo",
                  "source_type": "manual", "sort_order": 1.5, "revision": 2,
                  "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"
                },
                {
                  "id": "task-3", "owner_type": "user", "title": "C", "status": "todo",
                  "source_type": "manual", "sort_order": 2, "revision": 1,
                  "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"
                }
              ]
            }
        """.trimIndent()
        val decoded = F3Wire.json.decodeFromJsonElement<DatedTasks>(Json.parseToJsonElement(json))
        assertEquals(3, decoded.tasks.size)
        assertEquals(1.0, decoded.tasks[0].sort_order, 0.0)
        assertEquals(1.5, decoded.tasks[1].sort_order, 0.0)
        assertEquals(2.0, decoded.tasks[2].sort_order, 0.0)
    }

    @Test
    fun decodesSavedTaskWithFractionalSortOrder() {
        // The reorder / patch response carries the same fractional value.
        val json = """
            {
              "task": {
                "id": "task-2", "owner_type": "user", "title": "B", "status": "todo",
                "source_type": "manual", "sort_order": 1.5, "revision": 3,
                "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z"
              },
              "list_version": 7
            }
        """.trimIndent()
        val decoded = F3Wire.json.decodeFromJsonElement<SavedTask>(Json.parseToJsonElement(json))
        assertEquals(1.5, decoded.task.sort_order, 0.0)
        assertEquals(7L, decoded.list_version)
    }

    @Test
    fun decodesTaskDocumentLinksMinimalJson() {
        val json = """
            {
              "task_id": "task-1",
              "documents": [
                {
                  "id": "doc-1",
                  "title": "Doc",
                  "doc_status": "draft",
                  "doc_kind": "markdown",
                  "link_type": "reference",
                  "created_by_type": "user",
                  "linked_at": "2026-01-01T00:00:00Z"
                }
              ]
            }
        """.trimIndent()
        val decoded = F3Wire.json.decodeFromJsonElement<TaskDocumentLinks>(Json.parseToJsonElement(json))
        assertEquals("task-1", decoded.task_id)
        assertEquals(1, decoded.documents.size)
        assertNull(decoded.documents[0].project_id)
    }
}

