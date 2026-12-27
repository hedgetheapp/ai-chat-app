package dev.hedgetheapp.aichat.ui.board

import dev.hedgetheapp.aichat.core.model.*
import dev.hedgetheapp.aichat.core.network.*
import java.util.UUID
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
    // message_id points to the originating message. It is not evidence of this approval.
    return Choices(awaiting, false, awaiting, status == "running" && !stopRequested)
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
    val uncertain: Map<String, String> = emptyMap(), val writing: Boolean = false, val notice: String? = null, val expired: Boolean = false,
)
internal data class Target(val id: String, val version: String, val status: String)
internal fun Job.target() = Target(id, updated_at, status)

internal class BoardHolder(
    private val api: BoardJobsApi, private val projectId: String,
    private val scope: CoroutineScope, private val onAuthExpired: () -> Unit,
) {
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
        change { it.copy(selected = id, detail = null, detailError = null, notice = null) }
        scope.launch { readDetail(id, token) }
    }
    fun reread() {
        val id = now.selected ?: return
        if (now.expired || now.writing) return
        val token = ++detailGeneration
        change { it.copy(detail = null, detailError = null) }
        scope.launch { readDetail(id, token) }
    }
    private suspend fun readDetail(id: String, token: Long) {
        val r = call { api.detail(id) }
        if (auth(r) || token != detailGeneration || now.selected != id) return
        if (r is ApiResult.Ok && r.value.job.id == id && r.value.job.project_id == projectId) {
            change { old -> old.copy(detail = r.value, detailError = null,
                uncertain = if (old.uncertain[id] == r.value.job.status) old.uncertain else old.uncertain - id) }
        } else {
            change { it.copy(detail = null, detailError = "このプロジェクトのジョブ詳細を確認できませんでした") }
        }
    }
    fun close() {
        if (now.writing) return
        detailGeneration++
        change { it.copy(selected = null, detail = null, detailError = null, notice = null) }
    }

    /** Called only by a new explicit dialog confirmation for this exact job/version. */
    fun perform(target: Target, action: Write) {
        val j = now.detail?.job ?: return
        if (now.expired || now.writing || now.uncertain[j.id] == j.status || now.selected != target.id || target != j.target() || j.project_id != projectId) return
        val opts = choices(j.status, j.cancel_requested)
        if (!(when (action) { Write.Reject -> opts.reject; Write.Cancel -> opts.stop })) return
        val token = ++detailGeneration
        change { it.copy(writing = true, notice = null) }
        scope.launch {
            val r: ApiResult<*> = call {
                when (action) {
                    Write.Reject -> api.reject(j.id, Rejection(operation_id = UUID.randomUUID().toString()))
                    Write.Cancel -> api.cancel(j.id) // F3 defines no operation ID argument for cancellation.
                }
            }
            if (auth(r)) return@launch
            val msg = when (disposition(r)) {
                Disposition.Conflict -> "状態が変わりました"
                Disposition.Reconcile -> "操作を受け付けました"
                Disposition.Unknown -> "操作結果は未確認です。再送せず、最新の状態を表示します"
                Disposition.Auth -> return@launch
            }
            change { it.copy(detail = null, notice = msg, uncertain = if (disposition(r) == Disposition.Unknown)
                it.uncertain + (j.id to j.status) else it.uncertain) }
            readDetail(j.id, token)
            if (!now.expired) readBoard()
            if (!now.expired) change { it.copy(writing = false) }
        }
    }
}
