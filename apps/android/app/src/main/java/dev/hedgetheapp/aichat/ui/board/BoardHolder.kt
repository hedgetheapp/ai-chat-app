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

/**
 * Process-wide registry of fingerprint-mismatch restrictions (mandatory 6,
 * round 7). When EVERY persistent channel for the restriction fails
 * (restricted save, marker evidence, sidecar), the restriction otherwise
 * survives only in the memory of the one holder that received the
 * mismatch — a replacement holder (e.g. the conversation recovery route)
 * would then reload the original record and resend it. The registry is
 * the in-process backstop: any holder in this process coerces a
 * registered operation back to state-check-only. Entries are removed
 * when the operation settles (endRecord / success). Durable channels
 * remain the cross-process mechanism; this only closes the
 * holder-recreation gap inside one process lifetime.
 */
internal object ApprovalRestrictionRegistry {
    // Entries are scoped by the owning store's identity: for the file
    // store, the record file's path (stable across store instances over
    // the same directory — DeviceApprovals.store() creates a fresh
    // instance per call); for any other store, the instance itself.
    // Unscoped entries would leak restrictions between unrelated stores
    // (and between independent test fixtures) that share a job_id.
    private val byKey = mutableMapOf<String, PendingApproval>()
    private fun key(scope: String, operationId: String) = "$scope\n$operationId"
    @Synchronized fun put(scope: String, record: PendingApproval) {
        byKey[key(scope, record.operationId)] = record.copy(stateCheckOnly = true)
    }
    @Synchronized fun get(scope: String, operationId: String): PendingApproval? =
        byKey[key(scope, operationId)]
    @Synchronized fun forJob(scope: String, jobId: String): PendingApproval? =
        byKey.entries.firstOrNull { (k, v) ->
            k.substringBefore('\n') == scope && v.jobId == jobId
        }?.value
    @Synchronized fun remove(scope: String, operationId: String) {
        byKey.remove(key(scope, operationId))
    }
}

/**
 * Process-wide registry of FAILED-SAVE remnants (mandatory 11-3,
 * round 24). When a holder's own save() reports failure, that
 * holder KNOWS the operation was never sent (it sends only after a
 * successful save) — but the chain's end state can be a lone
 * `.committed` beside a foreign-armed `.failedsave` ("opMismatch"),
 * which load() must keep reading Unreadable (round 17: the shape is
 * indistinguishable from a successful disarm for a reader that did
 * not witness the failure). The registry carries the witnessing
 * holder's knowledge process-wide, in the same spirit as
 * [ApprovalRestrictionRegistry]: any holder in this process that
 * meets the Unreadable remnant for a registered job may ask the
 * store to erase exactly that remnant through
 * [ApprovalPendingStore.clearFailedSaveRemnant], which re-verifies
 * the shape before touching anything. Entries are removed once the
 * remnant is cleaned or the operation settles.
 */
internal object FailedSaveRemnantRegistry {
    private val byKey = mutableMapOf<String, PendingApproval>()
    private fun key(scope: String, operationId: String) = "$scope\n$operationId"
    @Synchronized fun put(scope: String, record: PendingApproval) {
        byKey[key(scope, record.operationId)] = record
    }
    @Synchronized fun forJob(scope: String, jobId: String): PendingApproval? =
        byKey.entries.firstOrNull { (k, v) ->
            k.substringBefore('\n') == scope && v.jobId == jobId
        }?.value
    /**
     * Round 25 (mandatory 11-3): EVERY registration for the job, in
     * registration order. Round 24's job-level lookup returned only
     * the FIRST entry, so a prior failed save that left NO remnant
     * (its registration could never be cleaned — the store refuses
     * without a lone .committed — and could never be dropped)
     * permanently shadowed a later failed save whose remnant WAS
     * cleanable: every cleanup attempt asked for the first entry,
     * was refused on the operation mismatch, and never reached the
     * later one.
     */
    @Synchronized fun forJobAll(scope: String, jobId: String): List<PendingApproval> =
        byKey.entries.filter { (k, v) ->
            k.substringBefore('\n') == scope && v.jobId == jobId
        }.map { it.value }
    @Synchronized fun remove(scope: String, operationId: String) {
        byKey.remove(key(scope, operationId))
    }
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
    // Mandatory 7 (round 6/7): operation_ids for which this holder has
    // RECEIVED a §2.6 termination-class 409 (approval_target_changed /
    // invalid_state), together with the detail-fetch sequence counter AT
    // THE MOMENT OF RECEIPT. The 409 alone does not end the record — only
    // a detail GET that was STARTED after that receipt (its sequence
    // number exceeds the receipt sequence) and is then APPLIED may end it
    // when it satisfies termination condition (c)/(d). A GET started
    // before the 409 — however convincing its payload — is not
    // post-409 evidence (round 7). A GET with no preceding 409 for the
    // operation never ends anything here (mandatory 8 stays intact:
    // state-check-only records are excluded, and fingerprint_mismatch is
    // not recorded). The per-job ordering barriers are unaffected.
    private data class Termination409(val code: String, val receiptSeq: Long)
    private val termination409 = mutableMapOf<String, Termination409>()
    // The fetch sequence of the detail currently applied, per job: the
    // evidence endRecordOnCurrentDetail() is allowed to act on.
    private val appliedDetailSeqs = mutableMapOf<String, Long>()
    // Registry scope for this holder's store (mandatory 6, round 7): the
    // file store is identified by the record file path for the job (the
    // same directory yields the same scope for every holder), any other
    // store by its instance.
    private fun restrictionScope(jobId: String): String? {
        val store = pendingStore ?: return null
        return if (store is FileApprovalPendingStore) "file:" + store.fileFor(jobId).absolutePath
        else "store:" + System.identityHashCode(store)
    }

    /**
     * Attribution of one approve send: ONLY the job (optional 2: the
     * operation_id field was carried but never read, so it is gone).
     * Sheet reflection is decided by job identity alone (mandatory 1/7):
     * the send's settled state belongs to the job, not to the detail
     * generation that started it, so a reread or reopen of the SAME job
     * applies the outcome to the current sheet, while a DIFFERENT job on
     * screen is never touched. Detail-GET ordering is a separate concern,
     * handled by the per-job fetch barriers below (mandatory 7/10) — the
     * two must not be conflated.
     */
    private data class ApprovalContext(
        val jobId: String,
    )
    private fun isSelected(ctx: ApprovalContext): Boolean = now.selected == ctx.jobId
    // operation_ids restricted to state-check-only IN MEMORY (mandatory 6):
    // when persisting the restriction fails, the store may still hold the
    // original resendable record (or none). This set keeps the restriction
    // effective for this holder's lifetime — a refetch that reloads the
    // original record must not silently lift it, and the record must not
    // disappear from suppression either.
    private val restrictedOps = mutableSetOf<String>()
    // The restricted records themselves, by job (mandatory 6): open()
    // resets pendingRecord, so the None branch of syncPending needs the
    // record from somewhere that survives a reopen on this holder. When
    // the store lost the main file during a failed restriction update,
    // this map (plus the store's restriction sidecar for other holders)
    // keeps the sent record under suppression instead of vanishing.
    private val restrictedRecords = mutableMapOf<String, PendingApproval>()
    // operation_ids whose outcome is DEFINITELY settled in this holder
    // (mandatory 9): when the persistent clear could not complete (the
    // record still loads as Present), the settled operation must never be
    // treated as unconfirmed again by a later refetch on this holder.
    // The store side additionally protects other holders via tombstones.
    private val settledOps = mutableSetOf<String>()
    // The settled operation per job (mandatory 9): while the store still
    // reads Unreadable under a continuing read fault, the job's settled
    // operation is the only record this holder can have outstanding for
    // that job, so an Unreadable load must not resurrect it as
    // unconfirmed. Once reads recover, load() resolves Present/None on
    // its own merits again.
    private val settledJobOps = mutableMapOf<String, String>()
    // Detail-GET ordering (mandatory 7): every detail fetch takes the next
    // sequence number when it STARTS. Applying a settled approval outcome
    // (success, or a 409 handler's refetched detail) raises the stale
    // barrier to the sequence counter at that moment: any GET that started
    // before the settlement can no longer overwrite the detail, however
    // late it arrives. GETs started after the settlement get higher
    // sequence numbers and apply normally.
    // The barrier is PER JOB (mandatory 7/10): a single global barrier let
    // job A's late 409-refetch RETREAT the barrier below job B's settled
    // value (reviving B's stale GETs), and let job A's success raise the
    // barrier over job B's in-flight first GET (discarding a healthy
    // response). Barriers only ever move forward, per job.
    private var detailFetchSeq = 0L
    private val detailStaleBarriers = mutableMapOf<String, Long>()
    private fun barrierFor(jobId: String): Long = detailStaleBarriers[jobId] ?: 0L
    private fun raiseBarrier(jobId: String) = raiseBarrier(jobId, detailFetchSeq)
    private fun raiseBarrier(jobId: String, seq: Long) {
        if (seq > barrierFor(jobId)) detailStaleBarriers[jobId] = seq
    }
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
        val seq = ++detailFetchSeq
        val r = call { api.detail(id) }
        if (auth(r) || token != detailGeneration || now.selected != id) return
        // Mandatory 7: a GET that started before an approval outcome was
        // settled for THIS job is stale, however fresh its payload looked
        // when sent. Other jobs' settlements never affect it (mandatory 10).
        if (seq <= barrierFor(id)) return
        if (r is ApiResult.Ok && r.value.job.id == id && r.value.job.project_id == projectId) {
            guard.reconcile(observed, r.value.job.target())
            // Mandatory 7 (round 5): a successfully APPLIED fetch advances
            // this job's barrier to its own sequence number. Without this,
            // only settlements raised the barrier, so a slow post-409 GET
            // (started earlier) could still overwrite a NEWER detail that
            // a normal/manual GET had already applied for the same job.
            raiseBarrier(id, seq)
            appliedDetailSeqs[id] = seq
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
                // A present record for a DIFFERENT operation supersedes any
                // settled marker for this job (a newer attempt exists).
                if (settledJobOps[id] != null && settledJobOps[id] != loaded.record.operationId) {
                    settledJobOps.remove(id)
                }
                // Mandatory 9: this operation's outcome is already settled;
                // the record only survives because its persistent clear
                // could not complete. Never resurrect it as unconfirmed —
                // retry the clear and keep the sheet settled.
                if (loaded.record.operationId in settledOps) {
                    clearWithRetry(id, loaded.record.operationId)
                    if (pendingRecord?.operationId == loaded.record.operationId) pendingRecord = null
                    if (resumeJobId == id) resumeJobId = null
                    change { it.copy(approvalPending = false, approvalUnreadable = false) }
                    return
                }
                // Mandatory 6: a restriction whose persistence failed is
                // still in force in memory; never let a reloaded original
                // record lift it back to resendable.
                val effective = if (loaded.record.operationId in restrictedOps ||
                    restrictionScope(id)?.let { ApprovalRestrictionRegistry.get(it, loaded.record.operationId) } != null)
                    loaded.record.copy(stateCheckOnly = true) else loaded.record
                if (effective.stateCheckOnly) restrictedRecords[id] = effective
                pendingRecord = effective; pendingUnreadable = false
                change { it.copy(approvalPending = true, approvalUnreadable = false) }
                // Mandatory 7 (round 6): a 409 for this operation was
                // already received, and the detail that was just applied
                // (started after that 409) itself satisfies termination
                // (c)/(d) — end the record on that evidence instead of
                // keeping suppression until yet another send. A
                // state-check-only record is never ended by a GET
                // (mandatory 8).
                if (!effective.stateCheckOnly && endRecordOnCurrentDetail(effective)) return
                // Auto-resend fires only on a fresh open (§5). Internal refetches
                // after an error classification must not loop the same send.
                if (resume) {
                    resumeJobId = null // consumed by this first valid fetch
                    resumeApproval(effective)
                }
            }
            PendingApprovalLoad.Unreadable -> {
                // Mandatory 11-3 (round 24): a witnessed failed-save
                // remnant (this process's own save failure — the
                // operation was never sent) can present as Unreadable.
                // Erase exactly that remnant through the store's
                // shape-verifying entry point; once it is gone the
                // job is free, not suppressed.
                if (tryCleanFailedSaveRemnant(id)) {
                    pendingRecord = null; pendingUnreadable = false
                    if (resumeJobId == id) resumeJobId = null
                    change { it.copy(approvalPending = false, approvalUnreadable = false) }
                    return
                }
                // Mandatory 9: this holder already settled this job's only
                // outstanding operation and has no live pending record; the
                // unreadable file is that settled record whose clear is
                // still lagging behind the read fault. Do not resurrect it.
                if (pendingRecord == null && settledJobOps.containsKey(id)) {
                    if (resumeJobId == id) resumeJobId = null
                    // Mandatory 9-1: the internal suppression flag must
                    // agree with the settled sheet state.
                    pendingUnreadable = false
                    change { it.copy(approvalPending = false, approvalUnreadable = false) }
                    return
                }
                pendingRecord = null; pendingUnreadable = true
                if (resumeJobId == id) resumeJobId = null // nothing can be sent for it
                change { it.copy(approvalPending = true, approvalUnreadable = true,
                    approvalNotice = "前の承認の記録を確認できないため、新しい承認と差し戻しはできません。") }
            }
            is PendingApprovalLoad.FailedUnsent -> {
                // Mandatory 11: this record's save failed BEFORE any send
                // and the store proves it was never sent. Never auto-send
                // it, and never let it suppress the job forever either:
                // clean it up and leave the job free for a NEW explicit
                // user operation (approve with a fresh operation_id, or
                // rejection) once the user chooses one.
                // Mandatory 12 (round 7): unsent cleanup goes through
                // the purpose-specific entry point, which re-verifies
                // the classification before erasing anything.
                // Mandatory 12 (round 8): the cleanup RESULT governs
                // this holder too. When the store refuses (the record
                // re-classified as possibly-sent Present, or as
                // Unreadable, while the cleanup was being verified),
                // the re-classification is reflected in the sheet and
                // suppression is KEPT — the persistent record must never
                // be liftable from the UI while it still stands.
                if (!store.clearFailedUnsent(id, loaded.record.operationId)) {
                    when (val reclassified = store.load(id)) {
                        is PendingApprovalLoad.Present -> {
                            val effective =
                                if (reclassified.record.operationId in restrictedOps ||
                                    restrictionScope(id)?.let {
                                        ApprovalRestrictionRegistry.get(it, reclassified.record.operationId)
                                    } != null) {
                                    reclassified.record.copy(stateCheckOnly = true)
                                } else reclassified.record
                            if (effective.stateCheckOnly) restrictedRecords[id] = effective
                            pendingRecord = effective; pendingUnreadable = false
                            if (resumeJobId == id) resumeJobId = null
                            change { it.copy(approvalPending = true, approvalUnreadable = false) }
                            return
                        }
                        PendingApprovalLoad.Unreadable -> {
                            pendingRecord = null; pendingUnreadable = true
                            if (resumeJobId == id) resumeJobId = null
                            change { it.copy(approvalPending = true, approvalUnreadable = true,
                                approvalNotice = "前の承認の記録を確認できないため、新しい承認と差し戻しはできません。") }
                            return
                        }
                        else -> Unit // None / still FailedUnsent: fall through to the free path.
                        // Mandatory 19 (round 13): this is deliberate and is the
                        // exact scope of FailedUnsent — the store PROVES this
                        // operation was never sent, so the sheet may free for a
                        // NEW explicit operation even while the unsent record's
                        // erasure is still pending; the store's save() remains
                        // the gatekeeper (it refuses a new save unless the
                        // unsent prior can be retired). FailedUnsent never
                        // auto-sends the old operation; it does not claim to
                        // keep the sheet suppressed by itself.
                    }
                }
                if (pendingRecord?.operationId == loaded.record.operationId) pendingRecord = null
                if (settledJobOps[id] == loaded.record.operationId) settledJobOps.remove(id)
                pendingUnreadable = false
                if (resumeJobId == id) resumeJobId = null
                change { it.copy(approvalPending = false, approvalUnreadable = false) }
            }
            PendingApprovalLoad.None -> {
                // Mandatory 6: if this holder holds a restricted record for
                // this job whose restriction could not be persisted, a store
                // that now reads None must not make the sent record vanish
                // from suppression. Keep the in-memory restricted record.
                // open() resets pendingRecord, so the record is looked up in
                // restrictedRecords, which a reopen does not clear.
                val kept = restrictedRecords[id]?.takeIf { it.operationId in restrictedOps }
                    ?: restrictionScope(id)?.let { ApprovalRestrictionRegistry.forJob(it, id) }
                    ?: pendingRecord?.takeIf {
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

    /**
     * Mandatory 7 (round 6): does [detail] satisfy the §2.6 termination
     * evidence for [record], given the 409 class recorded for its
     * operation? (c) target expiry: an explicit server null, or a
     * different document/revision than the saved target. (d) the job is
     * in a terminal status. Identity must match this holder's project.
     */
    private fun detailTerminates(record: PendingApproval, detail: JobDetail): Boolean {
        if (detail.job.id != record.jobId || detail.job.project_id != projectId) return false
        return when (termination409[record.operationId]?.code) {
            "approval_target_changed" -> when (val field = detail.job.verified_approval_target) {
                ApprovalTargetField.ExplicitNull -> true
                is ApprovalTargetField.Present ->
                    record.documentId != null &&
                        (field.target.document_id != record.documentId ||
                            field.target.revision != record.revision)
                else -> false
            }
            "invalid_state" -> isTerminalJobStatus(detail.job.status)
            else -> false
        }
    }

    /**
     * Ends [record] on termination evidence carried by the CURRENTLY
     * APPLIED detail (mandatory 7, round 6). Used when a newer detail was
     * applied after the operation's 409 while the 409 handler's own
     * refetch was discarded as stale. Returns true when it ended.
     */
    private fun endRecordOnCurrentDetail(record: PendingApproval): Boolean {
        val detail = now.detail ?: return false
        // Mandatory 7 (round 7): the applied detail only counts as
        // termination evidence when its GET was STARTED after this
        // operation's 409 was received. A GET that was already in flight
        // at receipt time — even one applied afterwards — proves nothing
        // about the post-409 state.
        val term = termination409[record.operationId] ?: return false
        val appliedSeq = appliedDetailSeqs[record.jobId] ?: return false
        if (appliedSeq <= term.receiptSeq) return false
        if (!detailTerminates(record, detail)) return false
        val code = term.code
        endRecord(record)
        if (now.selected == record.jobId) {
            val notice = when {
                code == "invalid_state" ->
                    "状態が変わっていました。最新の状態を表示しています。"
                detail.job.verified_approval_target is ApprovalTargetField.Present ->
                    "承認対象が変わりました。最新の対象を確認してください。"
                else ->
                    "承認対象が変わったため承認できませんでした。却下はこの画面の「差し戻し」で行い、依頼内容の確認と再依頼は元の会話で行ってください。"
            }
            change { it.copy(approving = false, approvalPending = false,
                approvalUnreadable = false, approvalNotice = notice) }
        }
        return true
    }

    /**
     * Mandatory 9-1: a persistent clear that reports failure is retried —
     * the settled outcome must not depend on a single deletion attempt.
     * The store additionally leaves durable settled evidence (tombstone /
     * settled marker) for other holders when the deletion keeps failing.
     */
    private fun clearWithRetry(jobId: String, operationId: String) {
        val store = pendingStore ?: return
        repeat(3) { if (store.clear(jobId, operationId)) return }
    }

    /**
     * Mandatory 11-3 (round 24): if this process holds witnessed
     * failed-save knowledge for [jobId] (see
     * [FailedSaveRemnantRegistry]), ask the store to erase the
     * remnant shape. Returns true when the remnant is gone (the
     * store confirmed the job now reads None). The store
     * re-verifies the exact shape itself, so a registry entry can
     * never erase anything but the witnessed failed save's own
     * remnant.
     */
    private fun tryCleanFailedSaveRemnant(jobId: String): Boolean {
        val store = pendingStore ?: return false
        val scope = restrictionScope(jobId) ?: return false
        // Round 25 (mandatory 11-3): scan EVERY registration for
        // this job, not only the first. A registration whose failed
        // save left no remnant is dropped once the store confirms
        // the job holds nothing at all (load() == None); a
        // registration whose remnant the store refuses for now
        // (another operation's remnant still standing, channels
        // unreadable) stays registered, but it no longer blocks the
        // scan from reaching a later registration whose remnant IS
        // cleanable.
        val remnants = FailedSaveRemnantRegistry.forJobAll(scope, jobId)
        if (remnants.isEmpty()) return false
        var cleaned = false
        for (remnant in remnants) {
            if (store.clearFailedSaveRemnant(jobId, remnant.operationId)) {
                FailedSaveRemnantRegistry.remove(scope, remnant.operationId)
                cleaned = true
            }
        }
        // Once the job holds nothing at all, every remaining
        // registration for it is stale — a failed save that left no
        // remnant (or whose remnant a co-registered cleanup just
        // erased) — and is dropped, so it cannot shadow a future
        // registration either.
        if (store.load(jobId) is PendingApprovalLoad.None) {
            for (remnant in FailedSaveRemnantRegistry.forJobAll(scope, jobId)) {
                FailedSaveRemnantRegistry.remove(scope, remnant.operationId)
            }
        }
        return cleaned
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
            if (loaded is PendingApprovalLoad.Unreadable) {
                // Mandatory 11-3 (round 24): a witnessed failed-save
                // remnant on the conversation route — erase exactly
                // that remnant; never send anything for it.
                tryCleanFailedSaveRemnant(jobId)
                continue
            }
            if (loaded is PendingApprovalLoad.FailedUnsent) {
                // Mandatory 11/12: known-unsent — clean up through the
                // purpose-specific entry point, never send.
                store.clearFailedUnsent(jobId, loaded.record.operationId)
                continue
            }
            if (loaded is PendingApprovalLoad.Present) {
                // Mandatory 9: a settled operation is never resumed, even
                // if its persistent clear is still lagging behind.
                if (loaded.record.operationId in settledOps) {
                    clearWithRetry(jobId, loaded.record.operationId)
                    continue
                }
                if (!conversationResumeAttempted.add(loaded.record.operationId)) continue
                // Mandatory 6: an in-memory restriction (whose persistence
                // failed in the holder that received the mismatch) applies
                // on this route too — the record is reconciled, not resent.
                val effective = if (loaded.record.operationId in restrictedOps ||
                    restrictionScope(jobId)?.let { ApprovalRestrictionRegistry.get(it, loaded.record.operationId) } != null)
                    loaded.record.copy(stateCheckOnly = true) else loaded.record
                if (effective.stateCheckOnly) restrictedRecords[jobId] = effective
                resumeApproval(effective)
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
                val seq = ++detailFetchSeq
                val fresh = call { api.detail(record.jobId) }
                if (auth(fresh)) return@launch
                if (seq <= barrierFor(record.jobId)) return@launch
                if (fresh !is ApiResult.Ok || fresh.value.job.id != record.jobId ||
                    fresh.value.job.project_id != projectId) return@launch
                if (now.selected == record.jobId) {
                    // Mandatory 7: an applied reconciliation fetch is an
                    // applied fetch — it advances the job's barrier too.
                    raiseBarrier(record.jobId, seq)
                    appliedDetailSeqs[record.jobId] = seq
                    change { it.copy(detail = fresh.value,
                        approvalNotice = "承認の状態を照合しましたが、結果はまだ確定していません。新しい承認は送信していません。") }
                }
            } finally {
                inFlightApprovals.remove(record.operationId)
            }
        }
    }

    /**
     * §4 order is fixed: consult the store for an outstanding record,
     * generate the operation_id, persist the record, and only send after
     * the save succeeded. A failed save sends nothing.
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
        change { it.copy(approving = true, approvalNotice = null) }
        scope.launch {
            // Mandatory 5-2 (round 10): the sheet flags are not the only
            // guard — consult the store itself before minting a new
            // operation. If an unconfirmed record for this job is still
            // outstanding (e.g. this sheet was reopened and a post-409
            // refetch applied a detail without restoring the pending
            // state), sync the sheet from the store and refuse: a
            // different operation_id must never replace it. A
            // known-unsent remnant is cleaned by syncPending first and
            // the new operation proceeds only once the store is free.
            // Round 11 (mandatory 5-2): the operation_id is minted only
            // AFTER this store check — the round-10 code generated the
            // UUID first, so the claimed order "check, then mint" did
            // not match the code. Now it does: check -> mint -> save ->
            // send (§4-2).
            when (store.load(job.id)) {
                is PendingApprovalLoad.Present -> {
                    syncPending(job.id, resume = false)
                    change { it.copy(approving = false) }
                    return@launch
                }
                PendingApprovalLoad.Unreadable -> {
                    // Mandatory 11-3 (round 24): an Unreadable that is
                    // this process's witnessed failed-save remnant is
                    // cleaned first; only a remnant-free Unreadable
                    // (or one whose cleanup still fails) suppresses
                    // the new operation.
                    if (!tryCleanFailedSaveRemnant(job.id)) {
                        syncPending(job.id, resume = false)
                        change { it.copy(approving = false) }
                        return@launch
                    }
                }
                is PendingApprovalLoad.FailedUnsent -> {
                    syncPending(job.id, resume = false)
                    if (store.load(job.id) !is PendingApprovalLoad.None) {
                        change { it.copy(approving = false) }
                        return@launch
                    }
                }
                PendingApprovalLoad.None -> Unit
            }
            val record = PendingApproval(job.id, java.util.UUID.randomUUID().toString(),
                target.document_id, target.revision)
            // The record is a few hundred bytes in one small file; the save stays
            // on the holder's confined dispatcher so ordering is deterministic:
            // generate -> save -> only then send.
            val saved = store.save(record)
            if (!saved) {
                // Mandatory 11-3 (round 24): this holder KNOWS the
                // save failed, so this operation was never sent.
                // Register that witness knowledge process-wide and
                // make a first attempt at erasing the failed-save
                // remnant through the store's shape-verifying entry
                // point — if storage has already recovered, the job
                // is free for a NEW explicit operation right away;
                // otherwise the registry entry lets a later reopen
                // (this or another holder in this process) retry the
                // cleanup instead of suppressing the job forever on
                // a shape load() must keep reading Unreadable.
                restrictionScope(record.jobId)?.let {
                    FailedSaveRemnantRegistry.put(it, record)
                }
                tryCleanFailedSaveRemnant(record.jobId)
                change { it.copy(approving = false,
                    approvalNotice = "承認の記録を保存できなかったため、送信していません。") }
                return@launch
            }
            pendingRecord = record
            settledJobOps.remove(record.jobId) // a genuinely new attempt for this job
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
        val ctx = ApprovalContext(record.jobId)
        val reply = call { api.approve(record.jobId, record.operationId) }
        if (auth(reply)) return // The record stays persisted; auth loss settles nothing.
        when (reply) {
            is ApiResult.Ok -> {
                // Persistent settlement is per-record and always applies;
                // sheet reflection while the sheet shows this job — in the
                // current detail generation, not only the send's generation
                // (mandatory 7: a reread/reopen of the same job must not
                // strand approvalPending=true with pendingRecord gone).
                // Mandatory 7/10: every detail GET for THIS job started
                // before this settlement is now stale and must not
                // overwrite it. Other jobs' in-flight GETs are untouched.
                raiseBarrier(record.jobId)
                termination409.remove(record.operationId)
                // Mandatory 9: the outcome is settled even if the
                // persistent clear cannot complete right now.
                settledOps.add(record.operationId)
                settledJobOps[record.jobId] = record.operationId
                clearWithRetry(record.jobId, record.operationId)
                restrictedOps.remove(record.operationId)
                restrictedRecords.remove(record.jobId)
                restrictionScope(record.jobId)?.let { ApprovalRestrictionRegistry.remove(it, record.operationId) }
                restrictionScope(record.jobId)?.let { FailedSaveRemnantRegistry.remove(it, record.operationId) }
                if (pendingRecord?.operationId == record.operationId) pendingRecord = null
                // Mandatory 9-1: keep the internal suppression flag in
                // sync with the settled sheet state for this job.
                if (now.selected == record.jobId) pendingUnreadable = false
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
        // Mandatory 7 (round 6): remember the termination-class 409 for
        // this operation, so a detail applied later (started after this
        // 409) can end the record when it satisfies (c)/(d).
        if (code == "invalid_state" || code == "approval_target_changed") {
            // Mandatory 7 (round 7): pin the receipt to the fetch
            // sequence counter NOW — only GETs started after this moment
            // (higher sequence numbers) can serve as termination evidence.
            termination409[record.operationId] = Termination409(code, detailFetchSeq)
        }
        when {
            code == "invalid_state" -> {
                // Termination (d) additionally requires the refetched detail to
                // show one of the shared terminal statuses. Non-terminal or
                // unknown values, and fetch failures, keep the record.
                val freshSeq = ++detailFetchSeq
                val fresh = call { api.detail(record.jobId) }
                if (auth(fresh)) return
                // Mandatory 7: the post-409 refetch is itself subject to
                // ordering — if a NEWER settlement/fetch for this job has
                // already raised the barrier past this GET, its evidence is
                // stale: do not apply it and do not end the record on it.
                // The barrier never retreats (raiseBarrier takes the max).
                if (freshSeq <= barrierFor(record.jobId)) {
                    // Mandatory 7 (round 6): this refetch is stale for
                    // DISPLAY, but a newer detail applied after the 409
                    // may already satisfy termination (d) — end on that
                    // evidence instead of discarding the outcome.
                    if (!endRecordOnCurrentDetail(record) && isSelected(ctx)) {
                        change { it.copy(approving = false) }
                    }
                    return
                }
                if (fresh is ApiResult.Ok) {
                    raiseBarrier(record.jobId, freshSeq)
                    appliedDetailSeqs[record.jobId] = freshSeq
                }
                val identity = fresh is ApiResult.Ok && fresh.value.job.id == record.jobId &&
                    fresh.value.job.project_id == projectId
                if (identity && isTerminalJobStatus((fresh as ApiResult.Ok).value.job.status)) {
                    endRecord(record)
                    if (isSelected(ctx)) change { it.copy(approving = false,
                        detail = (fresh as ApiResult.Ok).value,
                        comparison = null, comparisonLoading = false, comparisonError = null,
                        approvalNotice = "状態が変わっていました。最新の状態を表示しています。") }
                } else if (identity) {
                    if (isSelected(ctx)) {
                        change { it.copy(approving = false,
                            detail = (fresh as ApiResult.Ok).value,
                            approvalNotice = "承認結果は未確認です。詳細を開き直すと自動で再確認します。") }
                        // Mandatory 5-2 (round 10): this refetch APPLIED
                        // a detail outside readDetail(), so the pending
                        // state must be re-synced from the store here —
                        // a reopen's GET that is later discarded as stale
                        // never reaches syncPending, and without this the
                        // sheet shows the job with approvalPending=false
                        // while the record is still unconfirmed, letting
                        // a different operation overwrite it.
                        syncPending(record.jobId, resume = false)
                    }
                } else {
                    if (isSelected(ctx)) change { it.copy(approving = false,
                        approvalNotice = "状態が変わっていましたが、最新の状態を取得できませんでした。承認は無効のままです。") }
                }
            }
            code == "approval_target_changed" -> {
                // Termination (c) additionally requires proof the saved target
                // expired: an explicit server null, or a different document/revision.
                // A malformed value proves nothing and keeps the record.
                val freshSeq = ++detailFetchSeq
                val fresh = call { api.detail(record.jobId) }
                if (auth(fresh)) return
                // Mandatory 7: same ordering as invalid_state — a stale
                // post-409 GET must not resurrect the expired target (or
                // re-enable approve), and the barrier never retreats.
                if (freshSeq <= barrierFor(record.jobId)) {
                    // Mandatory 7 (round 6): same as invalid_state — the
                    // stale refetch must not overwrite the display, but a
                    // newer applied detail that satisfies termination (c)
                    // still ends the record.
                    if (!endRecordOnCurrentDetail(record) && isSelected(ctx)) {
                        change { it.copy(approving = false) }
                    }
                    return
                }
                if (fresh is ApiResult.Ok) {
                    raiseBarrier(record.jobId, freshSeq)
                    appliedDetailSeqs[record.jobId] = freshSeq
                }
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
                        // Mandatory 5-2 (round 10): as in the
                        // invalid_state branch — this refetch applied a
                        // detail outside readDetail(), so re-sync the
                        // unconfirmed state from the store. The record
                        // was NOT terminated by this detail (that is why
                        // this branch runs), so syncPending restores
                        // approvalPending/pendingRecord and the sheet
                        // cannot mint a different operation over it.
                        syncPending(record.jobId, resume = false)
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
                    // Mandatory 7: GETs for this job started before this
                    // settlement are stale; the refetch below starts after
                    // the barrier.
                    raiseBarrier(record.jobId)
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
                restrictedRecords[record.jobId] = restricted
                // Mandatory 6 (round 7): also register the restriction
                // process-wide, so a replacement holder in this process
                // still honours it even if every persistent channel for
                // it failed below.
                restrictionScope(record.jobId)?.let { ApprovalRestrictionRegistry.put(it, restricted) }
                // Mandatory 6: if saving the restricted record fails, fall
                // back to the store's independent restriction channel
                // (sidecar), which survives holder recreation and process
                // restarts and revives the record as restricted even when
                // the main file was lost during the failed update.
                // Mandatory 6-2: save() may already have persisted the
                // restriction through the sidecar even when it reports
                // failure — verify with a load BEFORE calling
                // markRestricted again, so an already-durable restriction
                // is never rewritten (a rewrite during a continuing fault
                // could destroy the only durable copy).
                val store = pendingStore
                val restrictionSaved = when {
                    store == null -> false
                    store.save(restricted) -> true
                    else -> {
                        val loaded = store.load(record.jobId)
                        // Mandatory 5-1 (round 12): if this load just
                        // confirmed a DIFFERENT operation's Present, the
                        // alternative restriction save must NOT run at
                        // all — publishing this operation's sidecar
                        // could hide that operation's evidence. The
                        // store's own pre-check is fail-closed too, but
                        // the holder must not even attempt it here.
                        if (loaded is PendingApprovalLoad.Present &&
                            loaded.record.operationId != record.operationId) {
                            false
                        } else {
                            (loaded is PendingApprovalLoad.Present &&
                                loaded.record.operationId == record.operationId &&
                                loaded.record.stateCheckOnly) ||
                                store.markRestricted(restricted)
                        }
                    }
                }
                if (pendingRecord?.operationId == record.operationId) pendingRecord = restricted
                if (isSelected(ctx)) {
                    raiseBarrier(record.jobId)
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
        termination409.remove(record.operationId)
        // Mandatory 9: settled in this holder even if the persistent clear
        // lags; the store's tombstone covers other holders/processes.
        settledOps.add(record.operationId)
        settledJobOps[record.jobId] = record.operationId
        // Mandatory 9-1: if a refetch during the in-flight POST marked this
        // job's record unreadable internally, settling the record must
        // clear that internal suppression too — otherwise the sheet shows
        // rejection enabled while perform() silently refuses it.
        if (pendingUnreadable &&
            (now.selected == record.jobId || pendingRecord?.jobId == record.jobId)) {
            pendingUnreadable = false
        }
        clearWithRetry(record.jobId, record.operationId)
        restrictedOps.remove(record.operationId)
        restrictionScope(record.jobId)?.let { ApprovalRestrictionRegistry.remove(it, record.operationId) }
        restrictionScope(record.jobId)?.let { FailedSaveRemnantRegistry.remove(it, record.operationId) }
        if (restrictedRecords[record.jobId]?.operationId == record.operationId) {
            restrictedRecords.remove(record.jobId)
        }
        if (resumeJobId == record.jobId) resumeJobId = null
        if (pendingRecord?.operationId == record.operationId) pendingRecord = null
        // Mandatory 9-2: the sheet's suppression flags must be reconciled
        // whenever a termination outcome settles this job's record — even
        // when an in-flight read fault had already nulled pendingRecord
        // (the previous shape only updated the sheet inside the
        // pendingRecord-match branch, leaving approvalPending /
        // approvalUnreadable stuck on and rejection disabled forever).
        if (now.selected == record.jobId) {
            change { it.copy(approvalPending = false, approvalUnreadable = false) }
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
 * Result of a project-binding fetch for [ApprovalRecoveryDriver]. A
 * verified project-less conversation (optional 1: `project_id: null` is a
 * normal server answer for main conversations) is KNOWN and must not be
 * refetched on every sync; only a failed/unverifiable fetch is [Unknown]
 * and stays armed for a retry.
 */
internal sealed interface ProjectBinding {
    data class Known(val projectId: String?) : ProjectBinding
    data object Unknown : ProjectBinding
}

/**
 * §5 conversation-route recovery driver (mandatory 4). The recovery request
 * does NOT depend on the first conversation-detail GET succeeding: when the
 * project binding cannot be fetched yet, the request stays armed and is
 * retried on every subsequent conversation/thread sync success
 * ([onSyncSuccess]). Once the project is known, a single headless
 * [BoardHolder] is created for it and reused, so its per-holder
 * already-attempted bookkeeping keeps working across syncs.
 *
 * Two accumulation rules close the remaining races:
 * - Job IDs from EVERY sync success are unioned into [accumulatedJobIds]
 *   and never replaced, so a target that appeared only on an early sync
 *   page (or before a later non-empty snapshot) stays a recovery target
 *   for the whole project-binding wait.
 * - A sync success that arrives WHILE a binding fetch is in flight is
 *   remembered ([syncArrivedDuringFetch]); when that fetch then fails,
 *   the fetch is retried immediately instead of waiting for a future sync
 *   that may never come in a quiet conversation.
 */
internal class ApprovalRecoveryDriver(
    private val scope: CoroutineScope,
    private val fetchProjectId: suspend () -> ProjectBinding,
    private val holderFor: (String) -> BoardHolder,
) {
    private var projectId: String? = null
    private var bindingKnownProjectless = false
    private var holder: BoardHolder? = null
    private var fetching = false
    private var syncArrivedDuringFetch = false
    private val accumulatedJobIds = linkedSetOf<String>()

    fun onSyncSuccess(jobIds: Collection<String>) {
        accumulatedJobIds.addAll(jobIds)
        if (projectId != null) {
            holder?.resumePendingForJobs(accumulatedJobIds.toList())
            return
        }
        if (bindingKnownProjectless) return // verified project-less: no holder can exist
        if (fetching) {
            // Do not drop this sync: if the in-flight fetch fails, it is
            // retried right away; if it succeeds, the accumulated IDs
            // (including this sync's) are resumed.
            syncArrivedDuringFetch = true
            return
        }
        fetching = true
        scope.launch {
            try {
                while (true) {
                    syncArrivedDuringFetch = false
                    val fetched = try { fetchProjectId() }
                        catch (e: CancellationException) { throw e }
                        catch (_: Exception) { ProjectBinding.Unknown }
                    when (fetched) {
                        is ProjectBinding.Known -> {
                            val pid = fetched.projectId
                            if (pid == null) {
                                bindingKnownProjectless = true
                            } else {
                                projectId = pid
                                val created = holderFor(pid)
                                holder = created
                                created.resumePendingForJobs(accumulatedJobIds.toList())
                            }
                            break
                        }
                        ProjectBinding.Unknown -> {
                            // Nothing is consumed. Retry immediately only
                            // when a sync success arrived during THIS fetch;
                            // otherwise the next sync success retries.
                            if (!syncArrivedDuringFetch) break
                        }
                    }
                }
            } finally {
                fetching = false
            }
        }
    }
}
