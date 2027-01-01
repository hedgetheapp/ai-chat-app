package dev.hedgetheapp.aichat.ui.board

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

internal data class CaseView(
    val rows: List<FactoryCase> = emptyList(), val packs: Map<String, Evidence?> = emptyMap(),
    val loading: Boolean = false, val busy: Boolean = false, val stale: Boolean = true,
    val selected: String? = null, val notice: String? = null, val epoch: Long = 0,
    val held: Map<String, Long> = emptyMap(), val expired: Boolean = false,
    val failed: Set<String> = emptySet(),
) {
    fun ready(c: FactoryCase) = c in rows && c.needsDecision && packs[c.id]?.caseId == c.id &&
        held[c.id] != c.revision && !busy && !loading && !stale && !expired
}

// Main-confined, project-scoped. Reads started before a refresh or a write cannot settle it.
internal class CaseBoardHolder(private val io: CaseIo, private val project: String,
    private val scope: CoroutineScope, private val onAuth: () -> Unit) {
    private val mutable = MutableStateFlow(CaseView())
    val flow = mutable.asStateFlow()
    private var s: CaseView
        get() = mutable.value
        set(value) { mutable.value = value }
    private val pending = mutableSetOf<Pair<Long, String>>()
    private suspend fun <T> safe(f: suspend () -> ApiResult<T>): ApiResult<T> =
        try { f() } catch (e: CancellationException) { throw e }
        catch (_: Exception) { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
    private fun expired(r: ApiResult<*>): Boolean {
        if (!s.expired && disposition(r) == Disposition.Auth) {
            s = CaseView(epoch = s.epoch + 1, expired = true); onAuth()
        }
        return s.expired
    }
    fun refresh() {
        if (s.loading || s.busy || s.expired) return
        val token = s.epoch + 1
        s = s.copy(epoch = token, loading = true, stale = true, notice = null, packs = emptyMap(), failed = emptySet())
        scope.launch { readRows(token) }
    }
    private suspend fun readRows(token: Long): Boolean {
        val r = safe { io.cases(project) }
        if (expired(r) || s.epoch != token) return false
        if (r !is ApiResult.Ok) {
            s = s.copy(loading = false, stale = true, notice = "案件を取得できません")
            return false
        }
        s = s.copy(rows = r.value, selected = s.selected?.takeIf { id -> r.value.any { it.id == id } },
            held = s.held.filter { (id, rev) -> r.value.any { it.id == id && it.revision == rev } },
            stale = false, loading = false)
        return true
    }
    fun show(id: String) {
        if (s.busy || s.expired || s.rows.none { it.id == id }) return
        s = s.copy(selected = id)
        load(id)
    }
    fun close() { if (!s.busy) s = s.copy(selected = null) }
    fun load(id: String) {
        if (s.expired || s.busy || s.stale || id in s.packs || s.rows.none { it.id == id }) return
        val key = s.epoch to id
        if (!pending.add(key)) return
        scope.launch { try { readPack(key.first, id) } finally { pending.remove(key) } }
    }
    private suspend fun readPack(token: Long, id: String): Boolean {
        val r = safe { io.latest(id) }
        if (expired(r) || s.epoch != token) return false
        if (r is ApiResult.Ok && (r.value == null || r.value?.caseId == id)) {
            s = s.copy(packs = s.packs + (id to r.value), failed = s.failed - id)
            return true
        }
        s = s.copy(packs = s.packs - id, failed = s.failed + id, notice = "証拠を取得できません")
        return false
    }
    fun decide(row: FactoryCase, decision: Decision) {
        if (!s.ready(row)) return
        val token = s.epoch + 1
        s = s.copy(epoch = token, busy = true, stale = true, held = s.held + (row.id to row.revision),
            packs = emptyMap(), failed = emptySet(), notice = null)
        scope.launch {
            try {
                val reply = safe { io.decide(row, decision) }
                if (expired(reply)) return@launch
                val outcome = disposition(reply)
                if (!readRows(token)) return@launch
                if (s.rows.any { it.id == row.id } && !readPack(token, row.id)) return@launch
                s = s.copy(notice = when (outcome) {
                    Disposition.Conflict -> "最新の状態に更新しました"
                    Disposition.Reconcile -> "操作を受け付けました"
                    else -> "操作結果は未確認です"
                })
            } finally { if (s.epoch == token) s = s.copy(busy = false) }
        }
    }
}
