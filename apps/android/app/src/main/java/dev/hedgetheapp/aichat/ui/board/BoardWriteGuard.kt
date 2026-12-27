package dev.hedgetheapp.aichat.ui.board

import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Process-local, owned by AppServices. Never retains an Activity, scope or API client. */
internal class BoardWriteGuard {
    data class Key(val project: String, val job: String)
    data class Entry(
        val key: Key, val target: Target, val action: Write,
        val requestId: String, val awaitingEvidence: Boolean = false,
    )

    private val state = MutableStateFlow<Map<Key, Entry>>(emptyMap())
    val pending = state.asStateFlow()
    // O(1) race fence even after a completed entry has been removed. Concurrent unrelated
    // writes may conservatively require one more confirmation, never an extra POST.
    private var epoch = 0L

    @Synchronized fun current(key: Key): Entry? = state.value[key]
    @Synchronized fun ifIdle(key: Key): Long? = if (key in state.value) null else epoch
    @Synchronized fun begin(key: Key, observedEpoch: Long, target: Target, action: Write): Entry? {
        if (observedEpoch != epoch || key in state.value ||
            target.project != key.project || target.id != key.job) return null
        val entry = Entry(key, target, action, UUID.randomUUID().toString())
        epoch++
        state.value = state.value + (key to entry)
        return entry
    }
    @Synchronized fun success(entry: Entry) {
        if (state.value[entry.key] === entry) state.value = state.value - entry.key
    }
    @Synchronized fun awaitEvidence(entry: Entry) {
        if (state.value[entry.key] === entry)
            state.value = state.value + (entry.key to entry.copy(awaitingEvidence = true))
    }
    @Synchronized fun reconcile(observed: Entry?, fresh: Target) {
        if (observed == null || !observed.awaitingEvidence ||
            state.value[observed.key] !== observed || fresh.id != observed.key.job ||
            fresh.project != observed.key.project || fresh.version.isBlank() || fresh.status.isBlank()) return
        // A revision bump alone says nothing about acceptance. The original operation must
        // no longer apply. This does not attribute another actor's state change to our POST.
        if (fresh.status != observed.target.status ||
            (observed.action == Write.Cancel && fresh.cancelRequested))
            state.value = state.value - observed.key
    }
}
