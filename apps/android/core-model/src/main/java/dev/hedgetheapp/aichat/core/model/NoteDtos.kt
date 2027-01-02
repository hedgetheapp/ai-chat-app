package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.Serializable

@Serializable
data class DocumentAuthor(
    val type: String,
    val member_id: String? = null,
    val display_name: String? = null,
    val model_snapshot: String? = null,
    val effort_snapshot: String? = null
)

@Serializable
data class NoteDocument(
    val id: String,
    val project_id: String? = null,
    val doc_kind: String,
    val title: String,
    val content_md: String = "",
    val author_type: String,
    val author_member_id: String? = null,
    val author_model_snapshot: String? = null,
    val author_effort_snapshot: String? = null,
    val doc_status: String,
    val base_document_id: String? = null,
    val base_document_revision: Long? = null,
    @Serializable(with = BoardFlagSerializer::class)
    val is_pinned_context: Boolean,
    @Serializable(with = BoardFlagSerializer::class)
    val is_favorite: Boolean,
    val revision: Long,
    val created_at: String,
    val updated_at: String,
    val author: DocumentAuthor
)

@Serializable
data class NoteRevisionAuthor(val type: String, val member_id: String?, val display_name: String?)

@Serializable
data class NoteRevisionRow(
    val revision: Long, val title: String, val added_lines: Int, val removed_lines: Int,
    val author: NoteRevisionAuthor, val restored_from_revision: Long?, val created_at: String,
)

@Serializable
data class NoteRevisionText(
    val revision: Long, val title: String, val content_md: String, val author: NoteRevisionAuthor,
    val restored_from_revision: Long?, val created_at: String,
)

@Serializable
data class NoteHistoryPage(
    val document_id: String, val current_revision: Long, val revisions: List<NoteRevisionRow>,
    val next_before_revision: Long?,
)

@Serializable
data class NoteListResponse(
    val documents: List<NoteDocument>
)

@Serializable
data class NoteDocumentResponse(
    val document: NoteDocument
)