package dev.hedgetheapp.aichat.ui.notes

import dev.hedgetheapp.aichat.core.model.*
import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.serialization.json.*

/**
 * Whether [id] can be used as a document path segment at all (required
 * 24). AI proposals can carry placeholder / malformed document ids such
 * as "." or ".."; [NotesApi.segment] rejects those with
 * [IllegalArgumentException], so callers resolving names for display
 * must validate BEFORE fetching and treat an invalid id as an
 * unresolvable reference (full-id fallback), never as a crash.
 */
internal fun isFetchableNoteId(id: String): Boolean =
    id.isNotBlank() && id != "." && id != ".."

internal class NotesApi(private val client: ApiClient) {

    private fun segment(id: String): String { require(id.isNotBlank() && id != "." && id != ".."); return java.net.URLEncoder.encode(id, "UTF-8").replace("+", "%20") }

    private inline fun <T> ApiResult<JsonElement>.read(decode: (JsonElement) -> T): ApiResult<T> = when (this) { is ApiResult.Err -> this; is ApiResult.Ok -> try { ApiResult.Ok(decode(value), status) } catch (_: IllegalArgumentException) { ApiResult.Err(HttpKind.UNKNOWN, status, null) } }

    suspend fun listProject(projectId: String): ApiResult<List<NoteDocument>> =
        client.getJson("/api/v1/projects/${segment(projectId)}/documents").read { wire ->
            val response = F3Wire.json.decodeFromJsonElement<NoteListResponse>(wire)
            response.documents.also { documents ->
                documents.forEach { require(it.id.isNotBlank()) }
            }
        }

    suspend fun listUnaffiliated(): ApiResult<List<NoteDocument>> =
        client.getJson("/api/v1/documents/unaffiliated").read { wire ->
            val response = F3Wire.json.decodeFromJsonElement<NoteListResponse>(wire)
            response.documents.also { documents ->
                documents.forEach { require(it.id.isNotBlank()) }
            }
        }

    suspend fun detail(id: String): ApiResult<NoteDocument> {
        // Required 24: an unusable id is a plain fetch failure, not an
        // exception escaping into composition / name resolution.
        if (!isFetchableNoteId(id)) return ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        return client.getJson("/api/v1/documents/${segment(id)}").read { wire ->
            val document = F3Wire.json.decodeFromJsonElement<NoteDocumentResponse>(wire).document
            require(document.id == id)
            document
        }
    }

    suspend fun create(title: String, contentMd: String, projectId: String?): ApiResult<NoteDocument> {
        val body = buildJsonObject {
            put("operation_id", java.util.UUID.randomUUID().toString())
            put("title", title)
            put("content_md", contentMd)
            if (projectId != null) put("project_id", projectId)
        }
        return client.postJson("/api/v1/documents", body).read { wire ->
            val document = F3Wire.json.decodeFromJsonElement<NoteDocumentResponse>(wire).document
            require(document.id.isNotBlank())
            document
        }
    }

    suspend fun patch(id: String, expectedRevision: Long, title: String?, contentMd: String?): ApiResult<NoteDocument> {
        require(title != null || contentMd != null)
        val body = buildJsonObject {
            put("expected_revision", expectedRevision)
            if (title != null) put("title", title)
            if (contentMd != null) put("content_md", contentMd)
        }
        return client.patchJson("/api/v1/documents/${segment(id)}", body).read { wire ->
            val document = F3Wire.json.decodeFromJsonElement<NoteDocumentResponse>(wire).document
            require(document.id == id)
            document
        }
    }

    suspend fun setPinned(id: String, expectedRevision: Long, value: Boolean): ApiResult<NoteDocument> {
        val body = buildJsonObject {
            put("expected_revision", expectedRevision)
            put("is_pinned_context", value)
        }
        return client.postJson("/api/v1/documents/${segment(id)}/pinned", body).read { wire ->
            val document = F3Wire.json.decodeFromJsonElement<NoteDocumentResponse>(wire).document
            require(document.id == id)
            document
        }
    }

    suspend fun setFavorite(id: String, expectedRevision: Long, value: Boolean): ApiResult<NoteDocument> {
        val body = buildJsonObject {
            put("expected_revision", expectedRevision)
            put("is_favorite", value)
        }
        return client.postJson("/api/v1/documents/${segment(id)}/favorite", body).read { wire ->
            val document = F3Wire.json.decodeFromJsonElement<NoteDocumentResponse>(wire).document
            require(document.id == id)
            document
        }
    }
}