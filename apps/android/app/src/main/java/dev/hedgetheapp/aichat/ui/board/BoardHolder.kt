package dev.hedgetheapp.aichat.ui.board

import dev.hedgetheapp.aichat.core.model.*
import dev.hedgetheapp.aichat.core.network.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

internal data class Lane(val member: String, val group: String)
internal data class Slice(
    val cards: List<Card>, val next: String?, val more: Boolean,
    val loading: Boolean = false, val used: Set<String> = emptySet(),
    val error: String? = null, val invalid: Boolean = false,
)

internal fun usableId(id: String?): Boolean = !id.isNullOrBlank() && id != "." && id != ".."
internal fun mergeCards(before: List<Card>, after: List<Card>): List<Card> =
    (before + after).distinctBy { it.card_key }

internal fun slice(cards: List<Card>, more: Boolean, cursor: String?): Slice {
    val invalid = more != !cursor.isNullOrEmpty()
    return Slice(mergeCards(emptyList(), cards), cursor, more, invalid = invalid,
        error = if (invalid) "続きの位置を確認できません。ボードを再取得してください" else null)
}

internal fun extend(old: Slice, page: CardsPage, requested: String): Slice {
    val used = old.used + requested
    if (old.next != requested || !old.more || page.has_more != !page.next_cursor.isNullOrEmpty() ||
        (page.has_more && page.next_cursor in used)) {
        return old.copy(loading = false, invalid = true, error = "続きの位置が変わりました。ボードを再取得してください")
    }
    return old.copy(cards = mergeCards(old.cards, page.cards), next = page.next_cursor,
        more = page.has_more, used = used, loading = false, error = null)
}

internal val sections = linkedMapOf(
    "確認" to listOf("awaiting_action", "failed"),
    "実行中" to listOf("working", "waiting"),
    "完了" to listOf("completed"),
)

private fun Board.lanes(): Map<Lane, Slice> = buildMap {
    for (c in columns) with(c.groups) {
        for ((group, b) in listOf("awaiting_action" to awaiting_action, "failed" to failed,
                 "working" to working, "waiting" to waiting)) {
            put(Lane(c.member_id, group), slice(b.cards, b.has_more, b.next_cursor))
        }
        put(Lane(c.member_id, "completed"), slice(completed.cards, completed.has_more, completed.next_cursor))
    }
}

internal data class Choices(val approvalRow: Boolean, val approve: Boolean, val reject: Boolean, val stop: Boolean)
internal fun choices(status: String, stopRequested: Boolean): Choices {
    val awaiting = status == "waiting_approval"
    // Status alone only opens the possibility: the pill is enabled solely when a
    // verified target is displayed for this exact job (verifiedTarget below),
    // the detail identity matches, and no unconfirmed approval is outstanding.
    return Choices(awaiting, awaiting, awaiting, status == "running" && !stopRequested)
}

/**
 * The one approval-eligibility judgment shared by the summary card and the
 * pill (design §3): waiting_approval, a verified target that parses strictly,
 * and detail/conversation/project identity all matching — mirroring the Web
 * ApprovalSummary `matched` + target check.
 */
internal fun verifiedTarget(detail: JobDetail, projectId: String): VerifiedApprovalTarget? {
    val job = detail.job
    if (job.status != "waiting_approval" || job.project_id != projectId) return null
    val target = (job.verified_approval_target as? ApprovalTargetField.Present)?.target ?: return null
    val conversation = detail.conversation ?: return null
    if (conversation.id != job.conversation_id || conversation.project_id != job.project_id) return null
    val requestId = job.result_message_id
    if (requestId.isNullOrBlank() || requestId == job.message_id) return null
    return target
}
/** Terminal job statuses, mirroring the shared definition (packages/shared
 * enums: completed / cancelled / failed / unresumable are isTerminal). Only
 * these prove a job can no longer be approved; any other value — including
 * unknown strings the String-typed status field lets through — does not. */
internal val TerminalJobStatuses = setOf("completed", "cancelled", "failed", "unresumable")
internal fun isTerminalJobStatus(status: String): Boolean = status in TerminalJobStatuses

internal enum class Write { Reject, Cancel }
internal enum class Disposition { Reconcile, Conflict, Unknown, Auth }
internal fun disposition(r: ApiResult<*>): Disposition = when (r) {
    is ApiResult.Ok -> Disposition.Reconcile
    is ApiResult.Err -> when (r.kind) {
        HttpKind.AUTH_REQUIRED -> Disposition.Auth
        HttpKind.CONFLICT -> Disposition.Conflict
        else -> Disposition.Unknown // Never infer a definite rejection from a body string or transport error.
    }
}
internal data class Snapshot(
    val columns: List<BoardColumn> = emptyList(), val lanes: Map<Lane, Slice> = emptyMap(),
    val boardLoading: Boolean = true, val boardError: String? = null, val loaded: Boolean = false,
    val selected: String? = null, val detail: JobDetail? = null, val detailError: String? = null,
    val writing: Boolean = false, val notice: String? = null, val expired: Boolean = false,
    // U-28 instant approval state.
    val approving: Boolean = false, val approvalPending: Boolean = false,
    val approvalUnreadable: Boolean = false,
    val approved: Boolean = false, val approvalNotice: String? = null,
    val comparison: RevisionComparison? = null, val comparisonLoading: Boolean = false,
    val comparisonError: String? = null,
)
internal data class Target(
    val id: String, val project: String?, val version: String, val status: String,
    val cancelRequested: Boolean,
)
internal fun Job.target() = Target(id, project_id, updated_at, status, cancel_requested)

// Only the existing endpoints are adapted; the port also drives JVM holder tests without a network.
internal class BoardIo(
    val board: suspend (String) -> ApiResult<Board>,
    val cards: suspend (String, String, String, String) -> ApiResult<CardsPage>,
    val detail: suspend (String) -> ApiResult<JobDetail>,
    val reject: suspend (String, String) -> ApiResult<*>,
    val cancel: suspend (String) -> ApiResult<*>,
    val approve: suspend (String, String) -> ApiResult<ApproveReceipt> =
        { _, _ -> ApiResult.Err(HttpKind.UNKNOWN, 0, null) },
    val comparison: suspend (VerifiedApprovalTarget, String) -> ApiResult<RevisionComparison> =
        { _, _ -> ApiResult.Err(HttpKind.UNKNOWN, 0, null) },
) {
    constructor(api: BoardJobsApi) : this(
        { api.board(it) }, { p, m, g, cursor -> api.cards(p, m, g, cursor) },
        { api.detail(it) }, { id, op -> api.reject(id, Rejection(operation_id = op)) },
        { api.cancel(it) },
        { id, op -> api.approve(id, Approval.jobDetail(op)) },
        { target, project -> api.revisionComparison(target, project) },
    )
}

internal class BoardHolder(
    private val api: BoardIo, private val projectId: String,
    private val guard: BoardWriteGuard,
    private val scope: CoroutineScope,
    private val pendingStore: ApprovalPendingStore? = null,
    private val onAuthExpired: () -> Unit,
) {
    // The unconfirmed approve record for the selected job, mirrored from the
    // persistent store. Non-null (or unreadable) suppresses new approvals and
    // same-screen rejection until a §2.6 termination outcome is observed.
    private var pendingRecord: PendingApproval? = null
    private var pendingUnreadable = false
    // §5 recovery request (detail or conversation reopened) that has not yet
    // been consumed: it survives a failed detail GET and fires exactly once,
    // on the first subsequent fetch that succeeds. Internal refetches after
    // an error classification never carry this request.
    private var resumeJobId: String? = null
    // operation_ids with an approve send currently in flight, so a reopen
    // that races the original send cannot duplicate it (same ID, but the
    // in-flight response is the one that must settle the record).
    private val inFlightApprovals = mutableSetOf<String>()
    // operation_ids already resumed via the conversation route in this
    // holder's lifetime; a non-terminating outcome is not retried until a
    // genuinely new reopen creates a new holder or detail open.
    private val conversationResumeAttempted = mutableSetOf<String>()

    /**
     * Attribution of one approve send: the job it was sent for, its
     * operation_id, and the detail generation at send time. A late response
     * may always settle the persistent record for its own job, but it may
     * only touch the sheet UI while this context is still current.
     */
    private data class ApprovalContext(
        val jobId: String, val operationId: String, val detailGeneration: Long,
    )
    /**
     * Same job, possibly a newer detail generation (mandatory 7): a reread
     * or a reopen of the SAME job must not strand the in-flight send's
     * outcome. The send's settled state (approving / pending / approved)
     * belongs to the job, not to the generation that started it, so while
     * the sheet still shows that job the outcome is applied to the current
     * generation. A DIFFERENT job on screen is never touched (mandatory 1).
     */
    private fun isSelected(ctx: ApprovalContext): Boolean = now.selected == ctx.jobId
    // operation_ids restricted to state-check-only IN MEMORY (mandatory 6):
    // when persisting the restriction fails, the store may still hold the
    // original resendable record (or none). This set keeps the restriction
    // effective for this holder's lifetime — a refetch that reloads the
    // original record must not silently lift it, and the record must not
    // disappear from suppression either.
    private val restrictedOps = mutableSetOf<String>()
    // All entry points and continuations are confined to the rememberCoroutineScope main dispatcher.
    private val state = MutableStateFlow(Snapshot())
    val flow = state.asStateFlow()
    private val now get() = state.value
    private fun change(f: (Snapshot) -> Snapshot) { state.value = f(now) }
    private var generation = 0L
    private var detailGeneration = 0L
    private fun put(k: Lane, v: Slice) = change { it.copy(lanes = it.lanes + (k to v)) }
    private suspend fun <T> call(f: suspend () -> ApiResult<T>): ApiResult<T> =
        try { f() } catch (e: CancellationException) { throw e }
        catch (_: Exception) { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
    private fun auth(r: ApiResult<*>): Boolean {
        if (r is ApiResult.Err && r.kind == HttpKind.AUTH_REQUIRED && !now.expired) {
            generation++; detailGeneration++
            state.value = Snapshot(boardLoading = false, expired = true)
            onAuthExpired()
        }
        return now.expired
    }

    fun refresh() {
        if (now.writing || now.expired) return
        scope.launch { readBoard() }
    }
    private suspend fun readBoard() {
        val token = ++generation
        change { it.copy(boardLoading = true, boardError = null,
            lanes = it.lanes.mapValues { (_, v) -> v.copy(loading = false) }) }
        val r = call { api.board(projectId) }
        if (auth(r) || token != generation) return
        when (r) {
            is ApiResult.Ok -> change { it.copy(columns = r.value.columns, lanes = r.value.lanes(),
                boardLoading = false, loaded = true) }
            is ApiResult.Err -> change { it.copy(boardLoading = false, boardError = "ボードを取得できませんでした") }
        }
    }
    fun more(k: Lane) {
        val lane = now.lanes[k] ?: return
        val cursor = lane.next ?: return
        if (now.expired || now.boardLoading || now.boardError != null || now.writing || lane.loading ||
            lane.invalid || !lane.more || cursor.isEmpty() || cursor in lane.used) return
        val token = generation
        put(k, lane.copy(loading = true, error = null))
        scope.launch {
            val r = call { api.cards(projectId, k.member, k.group, cursor) }
            if (auth(r) || token != generation) return@launch
            when (r) {
                is ApiResult.Ok -> put(k, extend(lane, r.value, cursor))
                is ApiResult.Err -> put(k, lane.copy(loading = false, error = "追加分を取得できませんでした"))
            }
        }
    }
    fun open(id: String) {
        if (now.expired || now.writing || !usableId(id)) return
        val token = ++detailGeneration
        pendingRecord = null; pendingUnreadable = false
        resumeJobId = id
        change { it.copy(selected = id, detail = null, detailError = null, notice = null,
            approving = false, approvalPending = false, approvalUnreadable = false,
            approved = false, approvalNotice = null,
            comparison = null, comparisonLoading = false, comparisonError = null) }
        scope.launch { readDetail(id, token, resume = true) }
    }
    fun reread() {
        val id = now.selected ?: return
        if (now.expired || now.writing) return
        val token = ++detailGeneration
        change { it.copy(detail = null, detailError = null) }
        // A manual refetch after a failed open is still the recovery route:
        // it carries any unconsumed resume request for this job.
        scope.launch { readDetail(id, token, resume = resumeJobId == id) }
    }
    private suspend fun readDetail(id: String, token: Long, resume: Boolean = false) {
        // A GET that began before an unknown outcome cannot settle that outcome.
        val observed = guard.current(BoardWriteGuard.Key(projectId, id))
        val r = call { api.detail(id) }
        if (auth(r) || token != detailGeneration || now.selected != id) return
        if (r is ApiResult.Ok && r.value.job.id == id && r.value.job.project_id == projectId) {
            guard.reconcile(observed, r.value.job.target())
            change { it.copy(detail = r.value, detailError = null,
                comparison = null, comparisonLoading = false, comparisonError = null) }
            syncPending(id, resume)
        } else {
            // A failed fetch consumes nothing: a pending resume request for
            // this job stays armed for the first fetch that succeeds.
            change { it.copy(detail = null, detailError = "このプロジェクトのジョブ詳細を確認できませんでした") }
        }
    }
    fun close() {
        if (now.writing) return
        detailGeneration++
        change { it.copy(selected = null, detail = null, detailError = null, notice = null) }
    }

    // §5 recovery: opening the detail with an unconfirmed record outstanding
    // resends the SAME operation_id automatically. A detail read alone never
    // settles the record.
    private fun syncPending(id: String, resume: Boolean) {
        val store = pendingStore ?: return
        when (val loaded = store.load(id)) {
            is PendingApprovalLoad.Present -> {
                // Mandatory 6: a restriction whose persistence failed is
                // still in force in memory; never let a reloaded original
                // record lift it back to resendable.
                val effective = if (loaded.record.operationId in restrictedOps)
                    loaded.record.copy(stateCheckOnly = true) else loaded.record
                pendingRecord = effective; pendingUnreadable = false
                change { it.copy(approvalPending = true, approvalUnreadable = false) }
                // Auto-resend fires only on a fresh open (§5). Internal refetches
                // after an error classification must not loop the same send.
                if (resume) {
                    resumeJobId = null // consumed by this first valid fetch
                    resumeApproval(effective)
                }
            }
            PendingApprovalLoad.Unreadable -> {
                pendingRecord = null; pendingUnreadable = true
                if (resumeJobId == id) resumeJobId = null // nothing can be sent for it
                change { it.copy(approvalPending = true, approvalUnreadable = true,
                    approvalNotice = "前の承認の記録を確認できないため、新しい承認と差し戻しはできません。") }
            }
            PendingApprovalLoad.None -> {
                // Mandatory 6: if this holder holds a restricted record for
                // this job whose restriction could not be persisted, a store
                // that now reads None must not make the sent record vanish
                // from suppression. Keep the in-memory restricted record.
                val kept = pendingRecord?.takeIf {
                    it.jobId == id && it.operationId in restrictedOps
                }
                if (kept != null) {
                    change { it.copy(approvalPending = true, approvalUnreadable = false) }
                    if (resume) {
                        resumeJobId = null
                        resumeApproval(kept)
                    }
                } else {
                    pendingRecord = null; pendingUnreadable = false
                    if (resumeJobId == id) resumeJobId = null
                    change { it.copy(approvalPending = false, approvalUnreadable = false) }
                }
            }
        }
    }

    private fun resumeApproval(record: PendingApproval) {
        // A fingerprint-mismatch record is state-check-only (§5): reopening
        // or re-checking must never resend approve for it.
        if (record.stateCheckOnly) {
            reconcileStateOnly(record)
            return
        }
        if (now.expired || now.writing) return
        if (!inFlightApprovals.add(record.operationId)) {
            // Mandatory 7: the original send is still in flight (e.g. the
            // same job was reopened). Its outcome will settle this sheet, so
            // the sheet must show the send as in progress, not idle-pending.
            if (now.selected == record.jobId) change { it.copy(approving = true) }
            return
        }
        if (now.selected == record.jobId) change { it.copy(approving = true, approvalNotice = null) }
        scope.launch {
            try { sendApproval(record) } finally { inFlightApprovals.remove(record.operationId) }
        }
    }

    /** Manual re-check (§5): resends the outstanding operation_id, never a new one. */
    fun recheckApproval() {
        val record = pendingRecord ?: return
        if (now.selected != record.jobId) return
        resumeApproval(record)
    }

    /**
     * §5 conversation route: reopening the conversation that owns a job with
     * an unconfirmed record resumes that record with the SAME operation_id.
     * Runs on a holder whose sheet is not showing the job, so responses only
     * settle the persistent record and never touch another job's sheet.
     */
    fun resumePendingForJobs(jobIds: Collection<String>) {
        val store = pendingStore ?: return
        for (jobId in jobIds.distinct()) {
            val loaded = store.load(jobId)
            if (loaded is PendingApprovalLoad.Present) {
                if (!conversationResumeAttempted.add(loaded.record.operationId)) continue
                resumeApproval(loaded.record)
            }
        }
    }

    /**
     * State reconciliation for a state-check-only record: fetch the detail
     * for display only and NEVER send approve. Mandatory 8: a detail GET
     * alone never ends this record. Design §5 termination (c)/(d) each
     * require a corresponding 409 response for the same operation_id PLUS
     * the detail evidence; `fingerprint_mismatch` is neither of those 409s,
     * so no GET result — explicit-null target, changed revision, or even a
     * terminal job status — is termination evidence here. The record is
     * kept until a §5 outcome for its own operation_id is observed through
     * the approve response path.
     */
    private fun reconcileStateOnly(record: PendingApproval) {
        if (now.expired) return
        if (!inFlightApprovals.add(record.operationId)) return
        scope.launch {
            try {
                val fresh = call { api.detail(record.jobId) }
                if (auth(fresh)) return@launch
                if (fresh !is ApiResult.Ok || fresh.value.job.id != record.jobId ||
                    fresh.value.job.project_id != projectId) return@launch
                if (now.selected == record.jobId) {
                    change { it.copy(detail = fresh.value,
                        approvalNotice = "承認の状態を照合しましたが、結果はまだ確定していません。新しい承認は送信していません。") }
                }
            } finally {
                inFlightApprovals.remove(record.operationId)
            }
        }
    }

    /**
     * §4 order is fixed: generate the operation_id, persist the record, and
     * only send after the save succeeded. A failed save sends nothing.
     */
    fun approve() {
        val detail = now.detail ?: return
        val job = detail.job
        if (now.expired || now.writing || now.approving || now.approvalPending || now.approved) return
        if (now.selected != job.id) return
        val target = verifiedTarget(detail, projectId) ?: return
        val store = pendingStore ?: run {
            change { it.copy(approvalNotice = "承認の記録を保存できないため、送信していません。") }
            return
        }
        val record = PendingApproval(job.id, java.util.UUID.randomUUID().toString(),
            target.document_id, target.revision)
        change { it.copy(approving = true, approvalNotice = null) }
        scope.launch {
            // The record is a few hundred bytes in one small file; the save stays
            // on the holder's confined dispatcher so ordering is deterministic:
            // generate -> save -> only then send.
            val saved = store.save(record)
            if (!saved) {
                change { it.copy(approving = false,
                    approvalNotice = "承認の記録を保存できなかったため、送信していません。") }
                return@launch
            }
            pendingRecord = record
            change { it.copy(approvalPending = true) }
            if (!inFlightApprovals.add(record.operationId)) return@launch
            try { sendApproval(record) } finally { inFlightApprovals.remove(record.operationId) }
        }
    }

    fun loadComparison() {
        val detail = now.detail ?: return
        val target = verifiedTarget(detail, projectId) ?: return
        if (now.comparisonLoading || now.comparison != null) return
        // Bind the fetch to this detail generation and target identity: a
        // response that arrives after the sheet moved to another job (or the
        // target changed) is discarded, never displayed under the new job.
        val jobId = detail.job.id
        val gen = detailGeneration
        change { it.copy(comparisonLoading = true, comparisonError = null) }
        scope.launch {
            val r = call { api.comparison(target, projectId) }
            if (auth(r)) return@launch
            if (gen != detailGeneration || now.selected != jobId) return@launch
            val currentTarget = now.detail?.let { verifiedTarget(it, projectId) }
            if (currentTarget != target) {
                change { it.copy(comparisonLoading = false) }
                return@launch
            }
            when (r) {
                is ApiResult.Ok -> change { it.copy(comparison = r.value, comparisonLoading = false) }
                is ApiResult.Err -> change { it.copy(comparisonLoading = false,
                    comparisonError = "指定された版の差分を確認できません。") }
            }
        }
    }

    private suspend fun sendApproval(record: PendingApproval) {
        val ctx = ApprovalContext(record.jobId, record.operationId, detailGeneration)
        val reply = call { api.approve(record.jobId, record.operationId) }
        if (auth(reply)) return // The record stays persisted; auth loss settles nothing.
        when (reply) {
            is ApiResult.Ok -> {
                // Persistent settlement is per-record and always applies;
                // sheet reflection while the sheet shows this job — in the
                // current detail generation, not only the send's generation
                // (mandatory 7: a reread/reopen of the same job must not
                // strand approvalPending=true with pendingRecord gone).
                pendingStore?.clear(record.jobId, record.operationId)
                restrictedOps.remove(record.operationId)
                if (pendingRecord?.operationId == record.operationId) pendingRecord = null
                if (resumeJobId == record.jobId) resumeJobId = null
                if (isSelected(ctx)) {
                    // §4-3: the validated success itself moves the sheet to
                    // completed; the refetch below only refreshes the rest.
                    val settled = now.detail?.takeIf { it.job.id == record.jobId }?.let { d ->
                        d.copy(job = d.job.copy(status = "completed", status_label = "完了"))
                    }
                    change { it.copy(approving = false, approvalPending = false,
                        approvalUnreadable = false, approved = true,
                        approvalNotice = "承認しました", detail = settled ?: it.detail) }
                    val token = detailGeneration
                    readDetail(record.jobId, token)
                    if (!now.expired) readBoard()
                }
            }
            is ApiResult.Err -> handleApproveError(record, reply, ctx)
        }
    }

    private suspend fun handleApproveError(
        record: PendingApproval, reply: ApiResult.Err, ctx: ApprovalContext,
    ) {
        val code = if (reply.status == 409) jobErrorCode(reply.rawBody) else null
        when {
            code == "invalid_state" -> {
                // Termination (d) additionally requires the refetched detail to
                // show one of the shared terminal statuses. Non-terminal or
                // unknown values, and fetch failures, keep the record.
                val fresh = call { api.detail(record.jobId) }
                if (auth(fresh)) return
                val identity = fresh is ApiResult.Ok && fresh.value.job.id == record.jobId &&
                    fresh.value.job.project_id == projectId
                if (identity && isTerminalJobStatus((fresh as ApiResult.Ok).value.job.status)) {
                    endRecord(record)
                    if (isSelected(ctx)) change { it.copy(approving = false,
                        detail = (fresh as ApiResult.Ok).value,
                        comparison = null, comparisonLoading = false, comparisonError = null,
                        approvalNotice = "状態が変わっていました。最新の状態を表示しています。") }
                } else if (identity) {
                    if (isSelected(ctx)) change { it.copy(approving = false,
                        detail = (fresh as ApiResult.Ok).value,
                        approvalNotice = "承認結果は未確認です。詳細を開き直すと自動で再確認します。") }
                } else {
                    if (isSelected(ctx)) change { it.copy(approving = false,
                        approvalNotice = "状態が変わっていましたが、最新の状態を取得できませんでした。承認は無効のままです。") }
                }
            }
            code == "approval_target_changed" -> {
                // Termination (c) additionally requires proof the saved target
                // expired: an explicit server null, or a different document/revision.
                // A malformed value proves nothing and keeps the record.
                val fresh = call { api.detail(record.jobId) }
                if (auth(fresh)) return
                val field = (fresh as? ApiResult.Ok)?.value?.job?.verified_approval_target
                val expired = when (field) {
                    ApprovalTargetField.ExplicitNull -> true
                    is ApprovalTargetField.Present ->
                        record.documentId != null &&
                            (field.target.document_id != record.documentId ||
                                field.target.revision != record.revision)
                    else -> false
                }
                val identity = fresh is ApiResult.Ok && fresh.value.job.id == record.jobId &&
                    fresh.value.job.project_id == projectId
                if (expired && identity) {
                    val hadComparison = isSelected(ctx) && now.comparison != null
                    endRecord(record)
                    if (isSelected(ctx)) {
                        val notice = if (field is ApprovalTargetField.Present)
                            "承認対象が変わりました。最新の対象を確認してください。"
                        else "承認対象が変わったため承認できませんでした。却下はこの画面の「差し戻し」で行い、依頼内容の確認と再依頼は元の会話で行ってください。"
                        change { it.copy(approving = false, detail = (fresh as ApiResult.Ok).value,
                            comparison = null, comparisonLoading = false, comparisonError = null,
                            approvalNotice = notice) }
                        // The old target's diff is gone with the old target;
                        // fetch the new target's diff if one was on screen.
                        if (hadComparison) loadComparison()
                    }
                } else {
                    if (identity && isSelected(ctx)) {
                        // Even without termination, a refetched detail replaces
                        // the old one — and any diff bound to the old target.
                        val targetChanged = verifiedTarget((fresh as ApiResult.Ok).value, projectId) !=
                            now.detail?.let { verifiedTarget(it, projectId) }
                        change { it.copy(detail = (fresh as ApiResult.Ok).value,
                            comparison = if (targetChanged) null else it.comparison,
                            comparisonLoading = if (targetChanged) false else it.comparisonLoading,
                            comparisonError = if (targetChanged) null else it.comparisonError) }
                        // If the target changed, the diff button reappears for
                        // the new target (comparison is null again).
                    }
                    if (isSelected(ctx)) change { it.copy(approving = false,
                        approvalNotice = "承認結果は未確認です。詳細を開き直すと自動で再確認します。") }
                }
            }
            code in AcceptanceRejectionCodes -> {
                // §2.6 definitive rejection: the outcome is final for this
                // operation_id, including any late-arriving first attempt.
                endRecord(record)
                if (isSelected(ctx)) {
                    change { it.copy(approving = false,
                        approvalNotice = "条件が変わったため承認できませんでした。元の会話で確認してください。") }
                    val token = detailGeneration
                    readDetail(record.jobId, token)
                }
            }
            code == "fingerprint_mismatch" -> {
                // Never mint a new operation_id automatically; reconcile state
                // only. Persist that restriction on the record itself so it
                // survives reopening the detail and manual re-checks.
                // Mandatory 6: the save result must NOT be ignored. If the
                // restricted save fails, the store may still hold the original
                // resendable record (rename failure) or none at all — either
                // way the restriction stays in force in memory
                // (restrictedOps + pendingRecord), syncPending coerces any
                // reloaded original back to state-check-only, and the record
                // is not treated as vanished. The refetch below therefore
                // cannot revive a resendable state in this holder.
                val restricted = record.copy(stateCheckOnly = true)
                restrictedOps.add(record.operationId)
                val restrictionSaved = pendingStore?.save(restricted) ?: false
                if (pendingRecord?.operationId == record.operationId) pendingRecord = restricted
                if (isSelected(ctx)) {
                    change { it.copy(approving = false,
                        approvalNotice = if (restrictionSaved)
                            "承認の状態が一致しませんでした。新しい承認は送信していません。最新の状態を確認してください。"
                        else
                            "承認の状態が一致しませんでした。新しい承認は送信していません。制限の保存に失敗したため、この画面では再送しません。最新の状態を確認してください。") }
                    val token = detailGeneration
                    readDetail(record.jobId, token)
                }
            }
            else -> if (isSelected(ctx)) change { it.copy(approving = false,
                approvalNotice = "承認結果は未確認です。詳細を開き直すと自動で再確認します。") }
        }
    }

    /**
     * Ends the persistent record for [record]'s own job/operation. Sheet
     * state is touched only when the sheet still shows that job and the
     * outstanding record is this one — a late outcome for job A must never
     * release job B's suppression.
     */
    private fun endRecord(record: PendingApproval) {
        pendingStore?.clear(record.jobId, record.operationId)
        restrictedOps.remove(record.operationId)
        if (resumeJobId == record.jobId) resumeJobId = null
        if (pendingRecord?.operationId == record.operationId) {
            pendingRecord = null
            if (now.selected == record.jobId) change { it.copy(approvalPending = false) }
        }
    }

    /** Called only by a new explicit dialog confirmation for this exact job/version. */
    fun perform(target: Target, action: Write) {
        // §5 suppression: while an approve outcome is unconfirmed, the same
        // screen must not send a competing rejection for this job.
        if (action == Write.Reject && (pendingRecord != null || pendingUnreadable)) return
        val cached = now.detail?.job ?: return
        val key = BoardWriteGuard.Key(projectId, target.id)
        if (now.expired || now.writing || target.project != projectId ||
            target.version.isBlank() || target != cached.target() || now.selected != target.id) return
        val opts = choices(target.status, target.cancelRequested)
        if (!(when (action) { Write.Reject -> opts.reject; Write.Cancel -> opts.stop })) return
        // A second holder cannot send on a preflight that overlaps a prior completed write.
        val epoch = guard.ifIdle(key) ?: return
        val token = ++detailGeneration
        change { it.copy(writing = true, notice = null) }
        scope.launch {
            try {
                val fresh = call { api.detail(target.id) }
                if (auth(fresh) || token != detailGeneration || now.selected != target.id) return@launch
                if (fresh !is ApiResult.Ok || fresh.value.job.id != target.id ||
                    fresh.value.job.project_id != projectId) {
                    change { it.copy(detail = null, detailError = "送信していません。最新の詳細を再取得して確認してください") }
                    return@launch
                }
                if (fresh.value.job.target() != target) {
                    change { it.copy(detail = fresh.value, detailError = null,
                        notice = "送信していません。状態が変わりました。最新の内容を確認してください") }
                    return@launch
                }
                val entry = guard.begin(key, epoch, target, action)
                if (entry == null) {
                    change { it.copy(detail = null, detailError = "別の操作がありました。再送せず、最新の状態を再取得してください") }
                    return@launch
                }
                // Record ownership BEFORE dispatch. Cancellation before a reply is ambiguous.
                val reply = try {
                    call {
                        when (action) {
                            Write.Reject -> api.reject(target.id, entry.requestId)
                            Write.Cancel -> api.cancel(target.id) // F3 has no cancel operation_id.
                        }
                    }.also { if (it is ApiResult.Ok) guard.success(entry) }
                } finally {
                    guard.awaitEvidence(entry) // no-op after success, retained across screen loss/401
                }
                if (auth(reply)) return@launch
                val msg = when (disposition(reply)) {
                    Disposition.Conflict -> "操作が競合しました。最新の状態を確認します"
                    Disposition.Reconcile -> "操作を受け付けました"
                    Disposition.Unknown -> "操作結果は未確認です。再送せず、最新の状態を表示します"
                    Disposition.Auth -> return@launch
                }
                change { it.copy(detail = null, notice = msg) }
                readDetail(target.id, token)
                if (!now.expired) readBoard()
            } finally {
                if (!now.expired) change { it.copy(writing = false) }
            }
        }
    }
}

/**
 * §5 conversation-route recovery driver (mandatory 4). The recovery request
 * does NOT depend on the first conversation-detail GET succeeding: when the
 * project binding cannot be fetched yet, the request stays armed and is
 * retried on every subsequent conversation/thread sync success
 * ([onSyncSuccess]). Once the project is known, a single headless
 * [BoardHolder] is created for it and reused, so its per-holder
 * already-attempted bookkeeping keeps working across syncs.
 */
internal class ApprovalRecoveryDriver(
    private val scope: CoroutineScope,
    private val fetchProjectId: suspend () -> String?,
    private val holderFor: (String) -> BoardHolder,
) {
    private var projectId: String? = null
    private var holder: BoardHolder? = null
    private var fetching = false
    private var latestJobIds: List<String> = emptyList()

    fun onSyncSuccess(jobIds: Collection<String>) {
        if (jobIds.isNotEmpty()) latestJobIds = jobIds.toList()
        if (projectId != null) {
            holder?.resumePendingForJobs(latestJobIds)
            return
        }
        if (fetching) return
        fetching = true
        scope.launch {
            try {
                val fetched = try { fetchProjectId() }
                    catch (e: CancellationException) { throw e }
                    catch (_: Exception) { null }
                if (fetched != null) {
                    projectId = fetched
                    val created = holderFor(fetched)
                    holder = created
                    created.resumePendingForJobs(latestJobIds)
                }
                // fetched == null: nothing is consumed. The next sync
                // success calls onSyncSuccess again and retries the fetch.
            } finally {
                fetching = false
            }
        }
    }
}
