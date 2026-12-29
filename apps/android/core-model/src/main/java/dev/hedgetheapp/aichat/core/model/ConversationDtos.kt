package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.Serializable

@Serializable
data class Conversation(
    val id: String,
    val scope_type: String,
    val project_id: String?,
    val parent_conversation_id: String?,
    val root_message_id: String?,
    val title: String,
    val reply_count: Long,
    val last_server_seq: Long,
    val last_turn_seq: Long,
    val last_message_at: String?,
    val is_archived: Int,
    val created_at: String,
    val updated_at: String,
    val project_status: String? = null,
    val project_is_archived: Boolean? = null,
    val thread_kind: String? = null,
    val public_status: String? = null,
    val baton_limit_state: String? = null,
    val public_stages: List<Stage>? = null,
)

@Serializable
data class Stage(
    val member_id: String,
    val state: String,
    val duration_sec: Long? = null,
    val milestone_code: String? = null,
)

@Serializable
data class Conversations(
    val conversations: List<Conversation>,
)

@Serializable
data class PublicStep(
    val kind: String,
    val text: String,
)

@Serializable
data class PublicSteps(
    val v: Int,
    val items: List<PublicStep>,
    val truncated: Boolean,
)

@Serializable
data class Message(
    val id: String,
    val conversation_id: String,
    val project_id: String?,
    val server_seq: Long,
    val turn_seq: Long,
    val sender_type: String,
    val sender_member_id: String?,
    val content_md: String,
    val delivery_status: String,
    val job_id: String?,
    val structured_actions_json: String? = null,
    val public_steps: PublicSteps? = null,
    val created_at: String,
    val updated_at: String,
    val quote_message_id: String? = null,
)

@Serializable
data class JobSnapshot(
    val job_id: String,
    val message_id: String,
    val turn_seq: Long,
    val status: String,
    val cancel_requested: Boolean,
    val baton_source_type: String,
    val baton_source_member_id: String?,
    val baton_source_job_id: String?,
    val result_message_id: String?,
    val error_code: String?,
    val error_message: String?,
    val started_at: String?,
    val ended_at: String?,
    val updated_at: String,
    val live_phase: String? = null,
    val live_summary: String? = null,
    val public_milestone_codes: List<String>? = null,
    val public_step_number: Long? = null,
    val target_member_id: String? = null,
)

@Serializable
data class ThreadCount(
    val conversation_id: String,
    val root_message_id: String?,
    val reply_count: Long,
    val thread_kind: String? = null,
    val public_status: String? = null,
    val baton_limit_state: String? = null,
    val public_stages: List<Stage>? = null,
)

@Serializable
data class SyncSummary(
    val needs_attention: Boolean,
    val auto_progressing: Boolean,
)

@Serializable
data class Sync(
    val conversation_id: String,
    val boundary_seq: Long,
    val applied_last_seq: Long?,
    val has_more: Boolean,
    val reset_required: Boolean,
    val messages: List<Message>,
    val job_snapshot: List<JobSnapshot>,
    val summary: SyncSummary,
    val thread_reply_counts: List<ThreadCount>,
    val b9_revision: Long? = null,
)

@Serializable
data class Messages(
    val messages: List<Message>,
)

@Serializable
data class Threads(
    val threads: List<Conversation>,
)

@Serializable
data class Projects(
    val projects: List<ProjectSummary>,
)

@Serializable
data class ProjectSummary(
    val id: String,
    val name: String,
    val status: String? = null,
)

@Serializable
data class SessionUser(
    val id: String,
    val email: String,
)

@Serializable
data class SessionView(
    val user: SessionUser,
)

@Serializable
data class Approval(
    val operation_id: String,
    val approval_message_id: String? = null,
    // "job_detail" is the only source that may omit approval_message_id (design §2.1).
    // The two are mutually exclusive; the server rejects a request carrying both.
    val approval_source: String? = null,
) {
    init {
        // §2.1 input modes are exclusive by construction, not by convention:
        // exactly one of a message id (legacy mode) or the job_detail source.
        require(approval_source == null || approval_source == "job_detail") {
            "unknown approval_source"
        }
        require((approval_message_id == null) != (approval_source == null)) {
            "approval_message_id and approval_source are mutually exclusive"
        }
    }

    companion object {
        fun jobDetail(operationId: String): Approval =
            Approval(operation_id = operationId, approval_source = "job_detail")
    }
}

@Serializable
data class Rejection(
    val operation_id: String,
)

@Serializable
data class CancelReceipt(
    val status: String,
    val cancel_requested: Boolean? = null,
)
