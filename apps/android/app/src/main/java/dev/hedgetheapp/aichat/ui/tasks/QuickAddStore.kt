package dev.hedgetheapp.aichat.ui.tasks

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Process-scoped store of quick-add requests whose outcome is unknown
 * (the request may have reached the Worker). Owned by AppServices, like
 * [ProposalApplyStore], so the requests survive tasks-screen recreation
 * (tab switches) instead of dying with the screen's holder.
 *
 * Several requests can be outstanding at once: adding a new one never
 * overwrites an older one, and each keeps its own title / target day /
 * operation_id for an exact re-send.
 */
internal class QuickAddStore {
    private val _pendings = MutableStateFlow<List<PendingQuickAdd>>(emptyList())
    val pendings: StateFlow<List<PendingQuickAdd>> = _pendings.asStateFlow()

    fun snapshot(): List<PendingQuickAdd> = _pendings.value

    /** Records [pending]; an entry with the same operation_id is replaced, never duplicated. */
    @Synchronized
    fun add(pending: PendingQuickAdd) {
        _pendings.value = _pendings.value.filterNot { it.operationId == pending.operationId } + pending
    }

    /** Removes the request with [operationId] (confirmed or conflicted); others stay. */
    @Synchronized
    fun remove(operationId: String) {
        _pendings.value = _pendings.value.filterNot { it.operationId == operationId }
    }
}
