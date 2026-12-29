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
        { id, op -> api.approve(id, Approval(operation_id = op, approval_source = "job_detail")) },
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
        change { it.copy(selected = id, detail = null, detailError = null, notice = null,
            approving = false, approvalPending = false, approved = false, approvalNotice = null,
            comparison = null, comparisonLoading = false, comparisonError = null) }
        scope.launch { readDetail(id, token, resume = true) }
    }
    fun reread() {
        val id = now.selected ?: return
        if (now.expired || now.writing) return
        val token = ++detailGeneration
        change { it.copy(detail = null, detailError = null) }
        scope.launch { readDetail(id, token) }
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
                pendingRecord = loaded.record; pendingUnreadable = false
                change { it.copy(approvalPending = true) }
                // Auto-resend fires only on a fresh open (§5). Internal refetches
                // after an error classification must not loop the same send.
                if (resume) resumeApproval(loaded.record)
            }
            PendingApprovalLoad.Unreadable -> {
                pendingRecord = null; pendingUnreadable = true
                change { it.copy(approvalPending = true,
                    approvalNotice = "前の承認の記録を確認できないため、新しい承認と差し戻しはできません。") }
            }
            PendingApprovalLoad.None -> {
                pendingRecord = null; pendingUnreadable = false
                change { it.copy(approvalPending = false) }
            }
        }
    }

    private fun resumeApproval(record: PendingApproval) {
        if (now.expired || now.approving || now.writing) return
        change { it.copy(approving = true, approvalNotice = null) }
        scope.launch { sendApproval(record) }
    }

    /** Manual re-check (§5): resends the outstanding operation_id, never a new one. */
    fun recheckApproval() {
        val record = pendingRecord ?: return
        if (now.selected != record.jobId) return
        resumeApproval(record)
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
            sendApproval(record)
        }
    }

    fun loadComparison() {
        val detail = now.detail ?: return
        val target = verifiedTarget(detail, projectId) ?: return
        if (now.comparisonLoading || now.comparison != null) return
        change { it.copy(comparisonLoading = true, comparisonError = null) }
        scope.launch {
            val r = call { api.comparison(target, projectId) }
            if (auth(r)) return@launch
            when (r) {
                is ApiResult.Ok -> change { it.copy(comparison = r.value, comparisonLoading = false) }
                is ApiResult.Err -> change { it.copy(comparisonLoading = false,
                    comparisonError = "指定された版の差分を確認できません。") }
            }
        }
    }

    private suspend fun sendApproval(record: PendingApproval) {
        val reply = call { api.approve(record.jobId, record.operationId) }
        if (auth(reply)) return // The record stays persisted; auth loss settles nothing.
        when (reply) {
            is ApiResult.Ok -> {
                pendingStore?.clear(record.jobId, record.operationId)
                pendingRecord = null
                change { it.copy(approving = false, approvalPending = false, approved = true,
                    approvalNotice = "承認しました") }
                val token = detailGeneration
                readDetail(record.jobId, token)
                if (!now.expired) readBoard()
            }
            is ApiResult.Err -> handleApproveError(record, reply)
        }
    }

    private suspend fun handleApproveError(record: PendingApproval, reply: ApiResult.Err) {
        val code = if (reply.status == 409) jobErrorCode(reply.rawBody) else null
        when {
            code == "invalid_state" -> {
                // Termination (d) additionally requires the refetched detail to
                // show a state that can no longer be approved.
                val fresh = call { api.detail(record.jobId) }
                if (auth(fresh)) return
                if (fresh is ApiResult.Ok && fresh.value.job.id == record.jobId &&
                    fresh.value.job.project_id == projectId && fresh.value.job.status != "waiting_approval") {
                    endRecord(record)
                    change { it.copy(approving = false, detail = fresh.value,
                        approvalNotice = "状態が変わっていました。最新の状態を表示しています。") }
                } else if (fresh is ApiResult.Ok && fresh.value.job.id == record.jobId) {
                    change { it.copy(approving = false, detail = fresh.value,
                        approvalNotice = "承認結果は未確認です。詳細を開き直すと自動で再確認します。") }
                } else {
                    change { it.copy(approving = false,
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
                if (expired && fresh is ApiResult.Ok && fresh.value.job.id == record.jobId &&
                    fresh.value.job.project_id == projectId) {
                    endRecord(record)
                    val notice = if (field is ApprovalTargetField.Present)
                        "承認対象が変わりました。最新の対象を確認してください。"
                    else "承認対象が変わったため承認できませんでした。却下・再依頼は元の会話で行ってください。"
                    change { it.copy(approving = false, detail = fresh.value, approvalNotice = notice) }
                } else {
                    if (fresh is ApiResult.Ok && fresh.value.job.id == record.jobId)
                        change { it.copy(detail = fresh.value) }
                    change { it.copy(approving = false,
                        approvalNotice = "承認結果は未確認です。詳細を開き直すと自動で再確認します。") }
                }
            }
            code in AcceptanceRejectionCodes -> {
                // §2.6 definitive rejection: the outcome is final for this
                // operation_id, including any late-arriving first attempt.
                endRecord(record)
                change { it.copy(approving = false,
                    approvalNotice = "条件が変わったため承認できませんでした。元の会話で確認してください。") }
                val token = detailGeneration
                readDetail(record.jobId, token)
            }
            code == "fingerprint_mismatch" -> {
                // Never mint a new operation_id automatically; reconcile state only.
                change { it.copy(approving = false,
                    approvalNotice = "承認の状態が一致しませんでした。新しい承認は送信していません。最新の状態を確認してください。") }
                val token = detailGeneration
                readDetail(record.jobId, token)
            }
            else -> change { it.copy(approving = false,
                approvalNotice = "承認結果は未確認です。詳細を開き直すと自動で再確認します。") }
        }
    }

    private fun endRecord(record: PendingApproval) {
        pendingStore?.clear(record.jobId, record.operationId)
        if (pendingRecord?.operationId == record.operationId) pendingRecord = null
        change { it.copy(approvalPending = false) }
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
