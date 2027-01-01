package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.Serializable

@Serializable
data class TaskDto(
    val id: String,
    val owner_type: String,
    val owner_member_id: String? = null,
    val project_id: String? = null,
    val title: String,
    val description_md: String = "",
    val scheduled_date: String? = null,
    // Worker computes fractional sort orders when inserting between two
    // tasks (e.g. 1.5), so this must stay a Double: a Long fails to decode
    // any list containing such a task.
    val sort_order: Double = 0.0,
    val status: String,
    val source_type: String,
    val estimated_sec: Long? = null,
    val started_at: String? = null,
    val ended_at: String? = null,
    val actual_sec: Long? = null,
    val linked_conversation_id: String? = null,
    val linked_job_id: String? = null,
    val revision: Long,
    val created_at: String,
    val updated_at: String
)

@Serializable
data class DatedTasks(
    val date: String,
    val list_version: Long,
    val tasks: List<TaskDto>
)

@Serializable
data class UndatedTasks(
    val tasks: List<TaskDto>,
    val has_any_tasks: Boolean
)

@Serializable
data class SavedTask(
    val task: TaskDto,
    val list_version: Long? = null
)

@Serializable
data class MovedTask(
    val task: TaskDto,
    val from_list_version: Long? = null,
    val to_list_version: Long? = null
)

@Serializable
data class LinkedDocument(
    val id: String,
    val title: String,
    val doc_status: String,
    val doc_kind: String,
    val project_id: String? = null,
    val link_type: String,
    val created_by_type: String,
    val linked_at: String
)

@Serializable
data class TaskDocumentLinks(
    val task_id: String,
    val documents: List<LinkedDocument>
)

