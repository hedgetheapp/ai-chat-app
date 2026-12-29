package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.model.*
import java.net.URLEncoder
import kotlinx.serialization.json.*

private fun taskEsc(s: String) = URLEncoder.encode(s, "UTF-8").replace("+", "%20")

private fun taskSegment(id: String): String {
    require(id.isNotBlank() && id != "." && id != "..") { "Expected a nonempty ID segment" }
    return taskEsc(id)
}

private inline fun <T> ApiResult<JsonElement>.taskConvert(decode: (JsonElement) -> T): ApiResult<T> =
    when (this) {
        is ApiResult.Err -> this
        is ApiResult.Ok -> try {
            ApiResult.Ok(decode(value), status)
        } catch (_: IllegalArgumentException) {
            ApiResult.Err(HttpKind.UNKNOWN, status, null)
        }
    }

internal fun createTaskBody(
    operationId: String,
    title: String,
    scheduledDate: String?,
    projectId: String? = null,
    descriptionMd: String? = null,
    estimatedSec: Long? = null
): JsonObject = buildJsonObject {
    put("operation_id", JsonPrimitive(operationId))
    put("title", JsonPrimitive(title))
    scheduledDate?.let { put("scheduled_date", JsonPrimitive(it)) }
    projectId?.let { put("project_id", JsonPrimitive(it)) }
    descriptionMd?.let { put("description_md", JsonPrimitive(it)) }
    estimatedSec?.let { put("estimated_sec", JsonPrimitive(it)) }
}

internal fun patchTaskBody(
    expectedRevision: Long,
    title: String? = null,
    descriptionMd: String? = null,
    status: String? = null,
    projectId: String? = null,
    clearProject: Boolean = false,
    estimatedSec: Long? = null,
    clearEstimated: Boolean = false
): JsonObject = buildJsonObject {
    put("expected_revision", JsonPrimitive(expectedRevision))
    title?.let { put("title", JsonPrimitive(it)) }
    descriptionMd?.let { put("description_md", JsonPrimitive(it)) }
    status?.let { put("status", JsonPrimitive(it)) }
    when {
        clearProject -> put("project_id", JsonNull)
        projectId != null -> put("project_id", JsonPrimitive(projectId))
    }
    when {
        clearEstimated -> put("estimated_sec", JsonNull)
        estimatedSec != null -> put("estimated_sec", JsonPrimitive(estimatedSec))
    }
}

internal fun moveDateBody(
    expectedRevision: Long,
    fromDate: String?,
    toDate: String?,
    fromListVersion: Long?,
    toListVersion: Long?,
    beforeTaskId: String? = null,
    afterTaskId: String? = null
): JsonObject = buildJsonObject {
    put("expected_revision", JsonPrimitive(expectedRevision))
    put("from_date", fromDate?.let { JsonPrimitive(it) } ?: JsonNull)
    put("to_date", toDate?.let { JsonPrimitive(it) } ?: JsonNull)
    fromListVersion?.let { put("from_list_version", JsonPrimitive(it)) }
    toListVersion?.let { put("to_list_version", JsonPrimitive(it)) }
    beforeTaskId?.let { put("before_task_id", JsonPrimitive(it)) }
    afterTaskId?.let { put("after_task_id", JsonPrimitive(it)) }
}

internal fun applyOrganizationBody(
    proposalId: String,
    expectedListVersion: Long,
    operationId: String,
    selection: JsonElement,
    approvalBasis: JsonElement
): JsonObject = buildJsonObject {
    put("proposal_id", JsonPrimitive(proposalId))
    put("expected_list_version", JsonPrimitive(expectedListVersion))
    put("operation_id", JsonPrimitive(operationId))
    put("selection", selection)
    put("approval_basis", approvalBasis)
}

internal fun reorderBody(
    expectedRevision: Long,
    scheduledDate: String,
    expectedListVersion: Long,
    beforeTaskId: String?,
    afterTaskId: String?
): JsonObject = buildJsonObject {
    put("expected_revision", JsonPrimitive(expectedRevision))
    put("scheduled_date", JsonPrimitive(scheduledDate))
    put("expected_list_version", JsonPrimitive(expectedListVersion))
    put("before_task_id", beforeTaskId?.let { JsonPrimitive(it) } ?: JsonNull)
    put("after_task_id", afterTaskId?.let { JsonPrimitive(it) } ?: JsonNull)
}

class TasksApi(private val client: ApiClient) {
    private val base = "/api/v1/tasks"

    suspend fun dated(date: String): ApiResult<DatedTasks> =
        client.getJson("$base/dates/" + taskSegment(date)).taskConvert { raw ->
            val data = F3Wire.json.decodeFromJsonElement<DatedTasks>(raw)
            require(data.date == date)
            data
        }

    suspend fun undated(): ApiResult<UndatedTasks> =
        client.getJson("$base/undated").taskConvert { raw ->
            F3Wire.json.decodeFromJsonElement<UndatedTasks>(raw)
        }

    suspend fun create(
        operationId: String,
        title: String,
        scheduledDate: String?,
        projectId: String? = null,
        descriptionMd: String? = null,
        estimatedSec: Long? = null
    ): ApiResult<SavedTask> {
        val body = createTaskBody(
            operationId = operationId,
            title = title,
            scheduledDate = scheduledDate,
            projectId = projectId,
            descriptionMd = descriptionMd,
            estimatedSec = estimatedSec
        )
        return client.postJson(base, body).taskConvert { raw ->
            F3Wire.json.decodeFromJsonElement<SavedTask>(raw)
        }
    }

    suspend fun patch(
        id: String,
        expectedRevision: Long,
        title: String? = null,
        descriptionMd: String? = null,
        status: String? = null,
        projectId: String? = null,
        clearProject: Boolean = false,
        estimatedSec: Long? = null,
        clearEstimated: Boolean = false
    ): ApiResult<SavedTask> {
        val body = patchTaskBody(
            expectedRevision = expectedRevision,
            title = title,
            descriptionMd = descriptionMd,
            status = status,
            projectId = projectId,
            clearProject = clearProject,
            estimatedSec = estimatedSec,
            clearEstimated = clearEstimated
        )
        return client.patchJson("$base/" + taskSegment(id), body).taskConvert { raw ->
            val saved = F3Wire.json.decodeFromJsonElement<SavedTask>(raw)
            require(saved.task.id == id)
            saved
        }
    }

    suspend fun moveDate(
        id: String,
        expectedRevision: Long,
        fromDate: String?,
        toDate: String?,
        fromListVersion: Long?,
        toListVersion: Long?,
        beforeTaskId: String? = null,
        afterTaskId: String? = null
    ): ApiResult<MovedTask> {
        val body = moveDateBody(
            expectedRevision = expectedRevision,
            fromDate = fromDate,
            toDate = toDate,
            fromListVersion = fromListVersion,
            toListVersion = toListVersion,
            beforeTaskId = beforeTaskId,
            afterTaskId = afterTaskId
        )
        return client.postJson("$base/" + taskSegment(id) + "/move-date", body).taskConvert { raw ->
            val moved = F3Wire.json.decodeFromJsonElement<MovedTask>(raw)
            require(moved.task.id == id)
            moved
        }
    }

    suspend fun reorder(
        id: String,
        expectedRevision: Long,
        scheduledDate: String,
        expectedListVersion: Long,
        beforeTaskId: String?,
        afterTaskId: String?
    ): ApiResult<SavedTask> {
        val body = reorderBody(
            expectedRevision = expectedRevision,
            scheduledDate = scheduledDate,
            expectedListVersion = expectedListVersion,
            beforeTaskId = beforeTaskId,
            afterTaskId = afterTaskId
        )
        return client.postJson("$base/" + taskSegment(id) + "/reorder", body).taskConvert { raw ->
            val saved = F3Wire.json.decodeFromJsonElement<SavedTask>(raw)
            require(saved.task.id == id)
            saved
        }
    }

    suspend fun documentLinks(taskId: String): ApiResult<TaskDocumentLinks> =
        client.getJson("$base/" + taskSegment(taskId) + "/document-links").taskConvert { raw ->
            val links = F3Wire.json.decodeFromJsonElement<TaskDocumentLinks>(raw)
            require(links.task_id == taskId)
            links
        }

    suspend fun applyOrganization(
        proposalId: String,
        expectedListVersion: Long,
        operationId: String,
        selection: JsonElement,
        approvalBasis: JsonElement
    ): ApiResult<ApplyOrganizationResponse> {
        val body = applyOrganizationBody(
            proposalId = proposalId,
            expectedListVersion = expectedListVersion,
            operationId = operationId,
            selection = selection,
            approvalBasis = approvalBasis
        )
        return client.postJson("$base/apply-organization", body).taskConvert { raw ->
            decodeApplyOrganizationResponse(raw, proposalId, operationId)
        }
    }
}

