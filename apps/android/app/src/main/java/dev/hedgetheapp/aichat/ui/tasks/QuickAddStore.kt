package dev.hedgetheapp.aichat.ui.tasks

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** How a pending quick-add left the store (required 22). */
internal enum class QuickAddRemovalKind {
    /** The Worker confirmed the add: the task now exists. */
    CONFIRMED,

    /**
     * The request was dropped WITHOUT a successful add (list-version
     * conflict / other known failure): no task was created for it, so a
     * draft must NOT be cleared on account of this removal.
     */
    FAILED,
}

internal data class QuickAddRemoval(
    val pending: PendingQuickAdd,
    val kind: QuickAddRemovalKind,
    val sequence: Long,
)

/**
 * Process-scoped store of quick-add requests whose outcome is unknown
 * (the request may have reached the Worker). Owned by AppServices, like
 * [ProposalApplyStore], so the requests survive tasks-screen recreation
 * (tab switches) instead of dying with the screen's holder.
 *
 * Several requests can be outstanding at once: adding a new one never
 * overwrites an older one, and each keeps its own title / target day /
 * operation_id for an exact re-send.
 *
 * Removals are published separately ([removals]) WITH their outcome
 * (required 22): a removal alone does not say whether the add succeeded,
 * and only a CONFIRMED removal may clear the draft it came from.
 */
internal class QuickAddStore {
    private val _pendings = MutableStateFlow<List<PendingQuickAdd>>(emptyList())
    val pendings: StateFlow<List<PendingQuickAdd>> = _pendings.asStateFlow()

    private val _removals = MutableStateFlow<List<QuickAddRemoval>>(emptyList())
    val removals: StateFlow<List<QuickAddRemoval>> = _removals.asStateFlow()
    private var removalSequence = 0L

    fun snapshot(): List<PendingQuickAdd> = _pendings.value

    /**
     * The sequence of the most recent removal published so far
     * (required 25). A NEW subscriber starts from here: removals at or
     * below this sequence were already processed by earlier holders and
     * must not be replayed (each replay used to trigger a list fetch).
     */
    @Synchronized
    fun currentRemovalSequence(): Long = removalSequence

    /** Records [pending]; an entry with the same operation_id is replaced, never duplicated. */
    @Synchronized
    fun add(pending: PendingQuickAdd) {
        _pendings.value = _pendings.value.filterNot { it.operationId == pending.operationId } + pending
    }

    /**
     * Removes the request with [operationId] without an outcome claim.
     * Kept for callers that only maintain the pending list itself;
     * holders that react to removals use the kind-carrying variants.
     */
    @Synchronized
    fun remove(operationId: String) {
        removeWithKind(operationId, QuickAddRemovalKind.FAILED)
    }

    /** The add was confirmed by the Worker: the task exists. */
    @Synchronized
    fun removeConfirmed(operationId: String) {
        removeWithKind(operationId, QuickAddRemovalKind.CONFIRMED)
    }

    /** The request ended without a successful add (e.g. HTTP 409). */
    @Synchronized
    fun removeFailed(operationId: String) {
        removeWithKind(operationId, QuickAddRemovalKind.FAILED)
    }

    private fun removeWithKind(operationId: String, kind: QuickAddRemovalKind) {
        val removed = _pendings.value.firstOrNull { it.operationId == operationId } ?: return
        _pendings.value = _pendings.value.filterNot { it.operationId == operationId }
        removalSequence += 1
        _removals.value = _removals.value + QuickAddRemoval(removed, kind, removalSequence)
    }
}
