package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.ApplyOrganizationItemResult
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationResponse
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import dev.hedgetheapp.aichat.core.model.allItemKeys
import dev.hedgetheapp.aichat.core.model.proposalSelectionAfterToggle
import dev.hedgetheapp.aichat.core.model.resolveSendSelection
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Per-message S16 state that must survive card recreation (scroll-off,
 * tab/screen transitions). Owned by AppServices (process lifetime), not by
 * the conversation composition, and keyed by conversation + message.
 *
 * Retry semantics:
 * - transport/HTTP error (outcome unknown): the pending operation is kept, so
 *   a retry replays the same operation_id + selection (the Worker replays the
 *   saved response / reports already_applied per item);
 * - typed 200 response (outcome known, possibly partial): the pending
 *   operation is cleared, so remaining failed items are sent under a new
 *   operation_id with a selection of only the not-yet-applied items.
 */
class ProposalApplyStore {
    data class PendingOperation(val operationId: String, val selection: Set<String>)

    data class CardState(
        val selection: Set<String>? = null,
        val applying: Boolean = false,
        val appliedKeys: Set<String> = emptySet(),
        val failures: Map<String, ApplyOrganizationItemResult> = emptyMap(),
        val pending: PendingOperation? = null,
        val error: String? = null
    )

    private val _states = MutableStateFlow<Map<String, CardState>>(emptyMap())
    val states: StateFlow<Map<String, CardState>> = _states.asStateFlow()

    fun key(conversationId: String, messageId: String): String =
        conversationId + "\u0000" + messageId

    fun stateFor(key: String): CardState = _states.value[key] ?: CardState()

    /** The selection to display: the stored one, or all items before any toggle. */
    fun effectiveSelection(key: String, proposal: TaskOrganizeProposal): Set<String> =
        stateFor(key).selection ?: proposal.allItemKeys().toSet()

    @Synchronized
    fun toggle(key: String, proposal: TaskOrganizeProposal, itemKey: String, checked: Boolean) {
        val current = stateFor(key)
        if (current.applying) return
        if (itemKey in current.appliedKeys) return
        val next = proposalSelectionAfterToggle(
            proposal, effectiveSelection(key, proposal), itemKey, checked
        )
        _states.value = _states.value + (key to current.copy(selection = next))
    }

    /**
     * Starts an apply attempt. Returns the operation to send, or null when
     * already applying / nothing sendable. Reuses the pending operation when
     * the send selection is unchanged (unknown-outcome retry).
     */
    @Synchronized
    fun begin(key: String, proposal: TaskOrganizeProposal): PendingOperation? {
        val current = stateFor(key)
        if (current.applying) return null
        val send = resolveSendSelection(
            proposal, effectiveSelection(key, proposal), current.appliedKeys
        )
        if (send.isEmpty()) return null
        val pending = current.pending?.takeIf { it.selection == send }
            ?: PendingOperation(UUID.randomUUID().toString(), send)
        _states.value = _states.value + (key to current.copy(
            applying = true, pending = pending, error = null
        ))
        return pending
    }

    /** Typed 200 response: only applied / already_applied items become applied. */
    @Synchronized
    fun onResponse(key: String, response: ApplyOrganizationResponse) {
        val current = stateFor(key)
        _states.value = _states.value + (key to current.copy(
            applying = false,
            pending = null,
            appliedKeys = current.appliedKeys + response.appliedItemKeys(),
            failures = response.failedResults().associateBy { it.item_key },
            error = null
        ))
    }

    /** Unknown outcome (transport/HTTP error): keep the pending operation for replay. */
    @Synchronized
    fun onError(key: String, message: String) {
        val current = stateFor(key)
        _states.value = _states.value + (key to current.copy(
            applying = false, error = message
        ))
    }
}
