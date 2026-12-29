package dev.hedgetheapp.aichat.core.network

import dev.hedgetheapp.aichat.core.model.F3Wire
import dev.hedgetheapp.aichat.core.model.ThreadIndex
import java.time.DateTimeException
import java.time.Instant
import java.time.OffsetDateTime
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement

class ThreadIndexApi(private val client: ApiClient) {
    suspend fun index(): ApiResult<ThreadIndex> =
        client.getJson("/api/v1/conversations?view=thread-index-v1").convert { element ->
            val index = F3Wire.json.decodeFromJsonElement<ThreadIndex>(element)
            validate(index)
            index
        }
}

private val ALLOWED_STATES = setOf("approval", "running", "queued", "attention", "complete", "unknown")

private fun validate(index: ThreadIndex) {
    require(index.version == 1)
    require(isIsoInstant(index.as_of))
    require(index.items.size <= 1000)
    val seenIds = HashSet<String>()
    index.items.forEach { item ->
        require(item.id.isNotBlank())
        require(seenIds.add(item.id))
        require(item.parent_id.isNotBlank())
        require(item.root_id.isNotBlank())
        val projectId = item.project_id
        val projectName = item.project_name
        require((projectId == null) == (projectName == null))
        if (projectId != null) {
            require(projectId.isNotBlank())
            require(!projectName.isNullOrBlank())
        }
        require(item.is_archived == 0 || item.is_archived == 1)
        require(item.replies >= 0)
        require(isIsoInstant(item.updated))
        val startedAt = item.started_at
        require(startedAt == null || isIsoInstant(startedAt))
        require(item.sender_type == null || item.sender_type == "user" || item.sender_type == "ai_member")
        require(item.state in ALLOWED_STATES)
        item.actors.forEach { actor ->
            require(actor == "user" || (actor.startsWith("member:") && actor.removePrefix("member:").isNotBlank()))
        }
    }
}

private fun isIsoInstant(value: String): Boolean =
    try {
        OffsetDateTime.parse(value)
        true
    } catch (_: DateTimeException) {
        try {
            Instant.parse(value)
            true
        } catch (_: DateTimeException) {
            false
        }
    }

private inline fun <T> ApiResult<JsonElement>.convert(decode: (JsonElement) -> T): ApiResult<T> =
    when (this) {
        is ApiResult.Err -> this
        is ApiResult.Ok -> try {
            ApiResult.Ok(decode(value), status)
        } catch (_: IllegalArgumentException) {
            ApiResult.Err(HttpKind.UNKNOWN, status, null)
        }
    }
