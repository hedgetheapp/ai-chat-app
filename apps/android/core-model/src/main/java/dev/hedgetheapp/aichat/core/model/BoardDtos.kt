package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.Serializable

@Serializable
data class BoardProject(
    val id: String,
    val name: String,
    val status: String,
)

@Serializable
data class Commander(
    val app_user_id: String,
    val display_name: String,
    val commander_level: Long? = null,
    val commander_exp: Long? = null,
)

@Serializable
data class Board(
    val project: BoardProject,
    val generated_at: String,
    val action_required_total: Long,
    val commander: Commander? = null,
    val columns: List<BoardColumn>,
)

@Serializable
data class BoardColumn(
    val member_id: String,
    val name: String,
    val role_title: String? = null,
    @Serializable(with = BoardFlagSerializer::class) val is_history_column: Boolean,
    @Serializable(with = BoardFlagSerializer::class) val is_active_assignment: Boolean,
    @Serializable(with = BoardFlagSerializer::class) val is_archived: Boolean,
    val effective_settings: EffectiveSettings,
    val growth: Growth,
    val action_required_count: Long,
    val groups: Groups,
    val connection_label: String? = null,
)

@Serializable
data class Groups(
    val awaiting_action: Bucket,
    val failed: Bucket,
    val working: Bucket,
    val waiting: Bucket,
    val completed: CompletedBucket,
)

@Serializable
data class EffectiveSettings(
    val model: String? = null,
    val effort: String? = null,
)

@Serializable
data class Growth(
    val rpg_level: Long? = null,
    val rpg_exp: Long? = null,
    val rpg_frame_tier: String? = null,
    val total_active_sec: Long? = null,
    val completed_tasks_count: Long? = null,
    val created_docs_count: Long? = null,
)

@Serializable
data class Bucket(
    val cards: List<Card>,
    @Serializable(with = BoardFlagSerializer::class) val has_more: Boolean,
    val next_cursor: String? = null,
    val total_count: Long,
    val omitted_count: Long,
)

@Serializable
data class CompletedBucket(
    val cards: List<Card>,
    @Serializable(with = BoardFlagSerializer::class) val has_more: Boolean,
    val next_cursor: String? = null,
    val total_count: Long,
    val omitted_count: Long,
    val window_days: Long,
    val older_count: Long,
)

@Serializable
data class CardsPage(
    val member_id: String,
    val group: String,
    val cards: List<Card>,
    @Serializable(with = BoardFlagSerializer::class) val has_more: Boolean,
    val next_cursor: String? = null,
)

@Serializable
data class Baton(
    val source_type: String,
    val source_member_id: String? = null,
    val source_job_id: String? = null,
    val hop_count: Long? = null,
    val max_hops: Long? = null,
)

@Serializable
data class Issue(
    val code: String? = null,
    val message: String? = null,
)

@Serializable
data class TaskRef(
    val id: String,
    val title: String,
    val status: String,
)

@Serializable
data class NoteRef(
    val id: String,
    val title: String,
    val doc_status: String? = null,
)

@Serializable
data class CardExecution(
    val id: String? = null,
    @Serializable(with = BoardFlagSerializer::class) val has_session: Boolean,
    val provider_session_id: String? = null,
    val continuity_state: String? = null,
)

@Serializable
data class Timing(
    val estimated_sec: Long? = null,
    val started_at: String? = null,
    val ended_at: String? = null,
    val actual_sec: Long? = null,
    val elapsed_sec: Long? = null,
)

@Serializable
data class Accepted(
    val effective_model: String? = null,
    val effective_effort: String? = null,
)

@Serializable
data class Usage(
    val input_tokens: Long? = null,
    val output_tokens: Long? = null,
    val thinking_tokens: Long? = null,
    val total_tokens: Long? = null,
)

@Serializable
data class Execution(
    val id: String? = null,
    val provider_session_id: String? = null,
    val continuity_state: String? = null,
    val actual_model: String? = null,
    val actual_effort: String? = null,
    val observed_model: String? = null,
    val session_state_label: String? = null,
    val session_state_reason: String? = null,
    val session_state: String? = null,
    val committed_turn_count: Long? = null,
    val provider_reported_turns: Long? = null,
    val app_measured_total_sec: Long? = null,
    val usage: Usage? = null,
)

@Serializable
data class DetailConversation(
    val id: String,
    val scope_type: String,
    val project_id: String? = null,
    val parent_conversation_id: String? = null,
    val root_message_id: String? = null,
    val title: String,
)

@Serializable
data class Arrival(
    val id: String,
    val server_seq: Long,
    val turn_seq: Long? = null,
    val status: String? = null,
    val error_code: String? = null,
    val created_at: String,
)

@Serializable
data class Related(
    val id: String,
    val status: String,
)

@Serializable
data class JobDetail(
    val job: Job,
    val conversation: DetailConversation? = null,
    val execution_session: Execution? = null,
    val related_tasks: List<TaskRef>,
    val related_notes: List<NoteRef>,
    val arrival_history: List<Arrival>,
    val predecessor_job: Related? = null,
    val successor_jobs: List<Related>,
)

@Serializable
data class Card(
    val status: String,
    val canonical_status: String? = null,
    val status_label: String,
    val conversation_id: String? = null,
    val message_id: String? = null,
    val created_at: String,
    val updated_at: String,
    val baton: Baton? = null,
    val error: Issue? = null,
    val estimated_sec: Long? = null,
    val started_at: String? = null,
    val ended_at: String? = null,
    val actual_sec: Long? = null,
    val elapsed_sec: Long? = null,
    val card_type: String,
    val card_key: String,
    val member_id: String,
    val group: String,
    val title: String,
    val linked_tasks: List<TaskRef>,
    val linked_conversation_id: String? = null,
    val related_notes: List<NoteRef>,
    @kotlinx.serialization.SerialName("execution_session")
    private val sessionWire: CardExecution? = null,
    val current_stage: String? = null,
) {
    init {
        require(sessionWire == null || (!sessionWire.has_session && sessionWire.id == null) ||
            !sessionWire.id.isNullOrEmpty()) { "Invalid card session ID" }
    }
    val execution_session: CardExecution?
        get() = sessionWire?.takeUnless { !it.has_session && it.id == null }
}

@Serializable
data class Job(
    val status: String,
    val canonical_status: String? = null,
    val status_label: String,
    val conversation_id: String? = null,
    val message_id: String? = null,
    val created_at: String,
    val updated_at: String,
    val baton: Baton? = null,
    val error: Issue? = null,
    val id: String,
    val job_type: String,
    val accepted_settings: Accepted? = null,
    val target_member_name: String? = null,
    val target_member_id: String? = null,
    val provider_id: String? = null,
    val project_id: String? = null,
    val turn_seq: Long? = null,
    val timing: Timing,
    @Serializable(with = BoardFlagSerializer::class) val cancel_requested: Boolean,
    val usage: Usage? = null,
    val result_message_id: String? = null,
    // U-28 instant approval: the parse outcome is kept, not collapsed to null,
    // because §2.6/§5 termination depends on explicit-null vs malformed.
    @Serializable(with = ApprovalTargetFieldSerializer::class)
    val verified_approval_target: ApprovalTargetField = ApprovalTargetField.Absent,
)
