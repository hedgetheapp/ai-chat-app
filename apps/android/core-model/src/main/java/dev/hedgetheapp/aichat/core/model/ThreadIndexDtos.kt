package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.Serializable

@Serializable
data class ThreadIndexItem(
    val id: String,
    val parent_id: String,
    val root_id: String,
    val title: String,
    val project_id: String?,
    val project_name: String?,
    val is_archived: Int,
    val replies: Long,
    val updated: String,
    val excerpt: String?,
    val sender_type: String?,
    val sender_member_id: String?,
    val started_at: String?,
    val state: String,
    val actors: List<String>
)

@Serializable
data class ThreadIndex(
    val version: Int,
    val as_of: String,
    val items: List<ThreadIndexItem>
)
