package dev.hedgetheapp.aichat.core.model

// Filter optional public observations before exposing them to a screen.
// Keep legacy fields (live_summary etc.) separate from permitted milestone labels.
private val milestones = setOf("received","assigned","work_started","candidate_saved",
    "checks_started","checks_finished","result_published")
private val states = setOf("running","waiting_approval","completed")
private fun stages(xs: List<Stage>?): List<Stage>? =
    xs?.takeIf { list -> list.size <= 64 && list.distinct().size == list.size &&
        list.all { it.member_id.isNotEmpty() && it.member_id.length <= 128 && it.state in states &&
            (it.duration_sec ?: 0L) >= 0L && (it.milestone_code == null || it.milestone_code in milestones) }
    }
private fun String?.kind(ok: Boolean) = this?.takeIf { ok && it in setOf("orchestration","discussion") }
private fun String?.state(ok: Boolean) = this?.takeIf { ok && it in states }
private fun String?.limit(ok: Boolean) = this?.takeIf { ok && it in setOf("near","reached") }
fun Conversation.publicView(): Conversation {
    val ok = scope_type == "thread" && !parent_conversation_id.isNullOrEmpty() &&
        !root_message_id.isNullOrEmpty() && parent_conversation_id != id
    val ps = project_status?.takeIf { it == "active" || it == "archived" }
    val archived = project_is_archived ?: when (ps) {
        "active" -> false
        "archived" -> true
        else -> null
    }
    return copy(project_status = ps, project_is_archived = archived,
        thread_kind = thread_kind.kind(ok), public_status = public_status.state(ok),
        baton_limit_state = baton_limit_state.limit(ok), public_stages = if (ok) stages(public_stages) else null)
}
fun Sync.publicView(): Sync {
    val byConversation = thread_reply_counts.groupingBy { it.conversation_id }.eachCount()
    val byRoot = thread_reply_counts.groupingBy { it.root_message_id }.eachCount()
    return copy(job_snapshot = job_snapshot.map { j ->
        val steps = j.public_milestone_codes?.takeIf { it.size in 1..64 && it.all { code -> code in milestones } }
        j.copy(public_milestone_codes = steps, public_step_number = j.public_step_number?.takeIf {
            steps != null && it >= 1 && it <= steps.size.toLong()
        })
    }, thread_reply_counts = thread_reply_counts.map { t ->
        val ok = !has_more && !reset_required && !t.root_message_id.isNullOrEmpty() &&
            t.conversation_id != conversation_id && byConversation[t.conversation_id] == 1 && byRoot[t.root_message_id] == 1
        t.copy(thread_kind = t.thread_kind.kind(ok), public_status = t.public_status.state(ok),
            baton_limit_state = t.baton_limit_state.limit(ok), public_stages = if (ok) stages(t.public_stages) else null)
    })
}
val JobSnapshot.publicPhase: String? get() = live_phase?.takeIf { it in milestones }
