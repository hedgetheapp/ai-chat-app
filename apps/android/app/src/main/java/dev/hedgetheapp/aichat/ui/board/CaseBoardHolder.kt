package dev.hedgetheapp.aichat.ui.board

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

internal const val CASE_UPDATED = "最新の状態に更新しました"
internal const val CASE_UNCONFIRMED = "最新の状態は未確認です"
internal const val CASE_SAME_VERSION = "同じ版を確認しました。操作結果は未確認です"

internal data class CaseHold(val revision: Long, val outcome: Disposition)
internal data class CaseView(
    val rows: List<FactoryCase> = emptyList(), val packs: Map<String, EvidenceSnapshot> = emptyMap(),
    val loading: Boolean = false, val busy: Boolean = false, val stale: Boolean = true,
    val selected: String? = null, val notice: String? = null, val epoch: Long = 0,
    val held: Map<String, CaseHold> = emptyMap(), val expired: Boolean = false,
    val failed: Set<String> = emptySet(), val projectFilter: String? = null, val memberFilter: String? = null,
    val rejectedThrough: Map<String, Long> = emptyMap(),
    val observedRevisions: Map<String, Long> = emptyMap(),
    val caseNotices: Map<String, String> = emptyMap(),
) {
    val visibleRows get() = rows.filter {
        (projectFilter == null || it.project == projectFilter) &&
            (memberFilter == null || it.member == memberFilter)
    }
    fun confirmed(c: FactoryCase): EvidenceSnapshot? = packs[c.id]?.takeIf {
        !stale && !expired && c in visibleRows && it.caseId == c.id && it.revision == c.revision &&
            (it.latest == null || it.latest.caseId == c.id)
    }
    fun ready(c: FactoryCase, displayed: EvidenceSnapshot? = confirmed(c)) =
        c.needsDecision && displayed != null && displayed.latest != null && displayed == confirmed(c) &&
            c.id !in held && c.revision > (rejectedThrough[c.id] ?: 0L) &&
            !busy && !loading && !stale && !expired
}

// Main-confined. Global board reads are authoritative; display filters do not assign
// orphan cases to a project or member. A read started before the current epoch cannot settle a write.
internal class CaseBoardHolder(private val io: CaseIo, private val project: String,
    private val scope: CoroutineScope, private val onAuth: () -> Unit) {
    private val mutable = MutableStateFlow(CaseView())
    val flow = mutable.asStateFlow()
    private var s: CaseView
        get() = mutable.value
        set(value) { mutable.value = value }
    private val pending = mutableSetOf<Pair<Long, String>>()
    private enum class PackRead { Matched, Mismatch, Failed }

    private suspend fun <T> safe(f: suspend () -> ApiResult<T>): ApiResult<T> =
        try { f() } catch (e: CancellationException) { throw e }
        catch (_: Exception) { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }
    private fun expired(r: ApiResult<*>): Boolean {
        if (!s.expired && disposition(r) == Disposition.Auth) {
            s = CaseView(epoch = s.epoch + 1, expired = true); onAuth()
        }
        return s.expired
    }
    private fun note(id: String, message: String) {
        s = s.copy(notice = message, caseNotices = s.caseNotices + (id to message))
    }

    fun filter(thisProject: Boolean, member: String?) {
        if (s.busy || s.expired) return
        s = s.copy(projectFilter = if (thisProject) project else null, memberFilter = member)
        if (s.selected != null && s.visibleRows.none { it.id == s.selected }) s = s.copy(selected = null)
    }

    fun refresh() = refreshFor(null)

    private fun refreshFor(id: String?) {
        if (s.loading || s.busy || s.expired) return
        val targets = (s.held.keys + listOfNotNull(s.selected, id)).toList()
        val token = s.epoch + 1
        s = s.copy(epoch = token, loading = true, stale = true, notice = null, packs = emptyMap(),
            failed = emptySet(), caseNotices = s.caseNotices.filterKeys { it in s.held })
        scope.launch {
            try {
                if (readRows(token)) {
                    for (target in targets) {
                        if (s.epoch != token || s.expired) break
                        if (s.rows.any { it.id == target }) readPack(token, target)
                    }
                }
            } finally {
                if (s.epoch == token) s = s.copy(loading = false)
            }
        }
    }

    private suspend fun readRows(token: Long): Boolean {
        val r = safe { io.cases(null) }
        if (expired(r) || s.epoch != token) return false
        if (r !is ApiResult.Ok) {
            s = s.copy(stale = true, notice = "案件を取得できません")
            s.held.keys.forEach { note(it, CASE_UNCONFIRMED) }
            return false
        }
        val missing = s.held.keys.filter { id -> r.value.none { it.id == id } }
        val observed = s.observedRevisions + r.value.associate {
            it.id to maxOf(it.revision, s.observedRevisions[it.id] ?: 0L)
        }
        s = s.copy(rows = r.value, stale = false, held = s.held - missing.toSet(), observedRevisions = observed)
        if (s.selected != null && s.visibleRows.none { it.id == s.selected }) {
            if (r.value.none { it.id == s.selected }) s = s.copy(notice = "対象案件は一覧にありません")
            s = s.copy(selected = null)
        }
        missing.forEach { note(it, "対象案件は一覧にありません") }
        return true
    }

    fun show(id: String) {
        if (s.busy || s.expired || s.visibleRows.none { it.id == id }) return
        s = s.copy(selected = id)
        load(id)
    }
    fun close() { if (!s.busy) s = s.copy(selected = null) }

    fun load(id: String) {
        if (s.expired || s.busy || s.loading || s.stale || id in s.packs || id in s.failed ||
            s.visibleRows.none { it.id == id }) return
        val key = s.epoch to id
        if (!pending.add(key)) return
        scope.launch {
            val result = try { readPack(key.first, id) } finally { pending.remove(key) }
            // One bounded pair reread on initial disagreement. If it still disagrees,
            // retain disabled actions and offer explicit refresh; no retry loop.
            if (result == PackRead.Mismatch && s.epoch == key.first) refreshFor(id)
        }
    }

    private suspend fun readPack(token: Long, id: String): PackRead {
        val r = safe { io.latest(id) }
        if (expired(r) || s.epoch != token) return PackRead.Failed
        val row = s.rows.find { it.id == id }
        if (r is ApiResult.Ok && row != null) {
            val pack = r.value
            if (pack.caseId == id && (pack.latest == null || pack.latest.caseId == id)) {
                s = s.copy(observedRevisions = s.observedRevisions +
                    (id to maxOf(pack.revision, s.observedRevisions[id] ?: 0L)))
            }
            if (pack.caseId == id && pack.revision == row.revision &&
                (pack.latest == null || pack.latest.caseId == id) &&
                row.revision >= (s.observedRevisions[id] ?: 0L)) {
                s = s.copy(packs = s.packs + (id to pack), failed = s.failed - id)
                settle(row, pack)
                return PackRead.Matched
            }
        }
        s = s.copy(packs = s.packs - id, failed = s.failed + id)
        note(id, if (r is ApiResult.Ok || id in s.held) CASE_UNCONFIRMED else "証拠を取得できません")
        return if (r is ApiResult.Ok) PackRead.Mismatch else PackRead.Failed
    }

    private fun settle(row: FactoryCase, pack: EvidenceSnapshot) {
        val hold = s.held[row.id] ?: return
        // A row alone (or an empty/mismatched pack) is never a completed reconciliation.
        if (pack.latest == null || row.revision < hold.revision) {
            note(row.id, CASE_UNCONFIRMED)
            return
        }
        if (row.revision > hold.revision) {
            s = s.copy(held = s.held - row.id)
            note(row.id, when (hold.outcome) {
                Disposition.Conflict -> CASE_UPDATED
                Disposition.Reconcile -> "操作を受け付けました"
                else -> "現状態を確認しました。操作結果は未確認です"
            })
        } else if (hold.outcome == Disposition.Unknown && row.needsDecision) {
            // Same eligible CAS version, read after the failed request: the user may
            // explicitly decide again. We do not claim the previous POST was certainly absent.
            s = s.copy(held = s.held - row.id)
            note(row.id, CASE_SAME_VERSION)
        } else {
            note(row.id, CASE_UNCONFIRMED)
        }
    }

    fun decide(row: FactoryCase, displayed: EvidenceSnapshot?, decision: Decision) {
        if (!s.ready(row, displayed)) return
        val token = s.epoch + 1
        s = s.copy(epoch = token, busy = true, stale = true,
            held = s.held + (row.id to CaseHold(row.revision, Disposition.Unknown)),
            packs = emptyMap(), failed = emptySet(), notice = null, caseNotices = s.caseNotices - row.id)
        scope.launch {
            try {
                val reply = safe { io.decide(row, decision) }
                if (expired(reply)) return@launch
                val outcome = disposition(reply)
                s = s.copy(held = s.held + (row.id to CaseHold(row.revision, outcome)))
                if (outcome == Disposition.Conflict || outcome == Disposition.Reconcile) {
                    s = s.copy(rejectedThrough = s.rejectedThrough +
                        (row.id to maxOf(row.revision, s.rejectedThrough[row.id] ?: 0L)))
                }
                note(row.id, CASE_UNCONFIRMED)
                if (!readRows(token)) return@launch
                if (s.rows.any { it.id == row.id }) readPack(token, row.id)
            } finally { if (s.epoch == token) s = s.copy(busy = false) }
        }
    }
}
