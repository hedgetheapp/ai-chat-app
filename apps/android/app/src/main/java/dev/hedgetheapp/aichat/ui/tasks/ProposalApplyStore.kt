package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.ApplyOrganizationItemResult
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationResponse
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import dev.hedgetheapp.aichat.core.model.allItemKeys
import dev.hedgetheapp.aichat.core.model.proposalSelectionAfterToggle
import dev.hedgetheapp.aichat.core.model.resolveSendSelection
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * A failure that re-sending the SAME proposal can never resolve: the
 * Worker's apply path re-checks the saved proposal's base_list_version /
 * the referenced task revisions, so a fresh operation_id against the same
 * proposal fails the same way. These items need a NEW proposal built on
 * the latest state (and a fresh confirmation), not a retry.
 */
fun isNonRetryableApplyFailure(failure: ApplyOrganizationItemResult): Boolean =
    failure.status == "requires_reconfirmation" ||
        failure.reason == "list_version_changed" ||
        failure.reason == "task_revision_mismatch"

/** Failures that a re-send of the same proposal may resolve. */
fun isRetryableApplyFailure(failure: ApplyOrganizationItemResult): Boolean =
    !isNonRetryableApplyFailure(failure)

/**
 * The selection that may actually be sent for [proposal]: the resolved
 * selection minus items already known to be unresolvable for this
 * proposal (see [isNonRetryableApplyFailure]).
 */
fun sendableProposalSelection(
    proposal: TaskOrganizeProposal,
    selected: Set<String>,
    alreadyApplied: Set<String>,
    failures: Map<String, ApplyOrganizationItemResult>
): Set<String> {
    val blocked = failures.filterValues { isNonRetryableApplyFailure(it) }.keys
    return resolveSendSelection(proposal, selected, alreadyApplied) - blocked
}

/**
 * Per-message S16 state that must survive card recreation (scroll-off,
 * tab/screen transitions). Owned by AppServices (process lifetime), not by
 * the conversation composition, and keyed by conversation + message.
 *
 * Retry semantics:
 * - transport/HTTP error (outcome unknown): the pending operation is kept, so
 *   a retry replays the same operation_id + selection (the Worker replays the
 *   saved response / reports already_applied per item). Until that outcome is
 *   resolved, [begin] returns the SAME pending operation even if the user
 *   changed the selection meanwhile, so the original request is never
 *   silently replaced by a new one;
 * - typed 200 response (outcome known, possibly partial): the pending
 *   operation is cleared, so remaining failed items are sent under a new
 *   operation_id with a selection of only the not-yet-applied items;
 * - items whose failure this proposal can never resolve
 *   ([isNonRetryableApplyFailure]) are excluded from further sends.
 *
 * Sends run on the store's own [scope] (AppServices' process scope) via
 * [submit], so destroying the conversation screen cannot cancel a send
 * mid-flight and strand `applying = true`.
 */
class ProposalApplyStore(
    private val scope: CoroutineScope? = null
) {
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
     * already applying / nothing sendable. While a pending operation with an
     * unknown outcome exists, that operation is returned as-is (replay), so
     * the original request stays confirmable instead of being replaced.
     */
    @Synchronized
    fun begin(key: String, proposal: TaskOrganizeProposal): PendingOperation? {
        val current = stateFor(key)
        if (current.applying) return null
        current.pending?.let { pending ->
            _states.value = _states.value + (key to current.copy(
                applying = true, error = null
            ))
            return pending
        }
        val send = sendableProposalSelection(
            proposal, effectiveSelection(key, proposal), current.appliedKeys, current.failures
        )
        if (send.isEmpty()) return null
        val pending = PendingOperation(UUID.randomUUID().toString(), send)
        _states.value = _states.value + (key to current.copy(
            applying = true, pending = pending, error = null
        ))
        return pending
    }

    /**
     * Runs one apply send on the store's process scope. Returns false when
     * no send was started (already applying / nothing sendable / no scope
     * configured). The send outlives any screen: its result is recorded in
     * the store whenever it arrives.
     */
    fun submit(
        key: String,
        proposal: TaskOrganizeProposal,
        onAuthExpired: () -> Unit = {},
        send: suspend (PendingOperation) -> ApiResult<ApplyOrganizationResponse>
    ): Boolean {
        val storeScope = scope ?: return false
        val pending = begin(key, proposal) ?: return false
        storeScope.launch { runSend(key, pending, onAuthExpired, send) }
        return true
    }

    /** Executes a begun send and records its outcome. */
    suspend fun runSend(
        key: String,
        pending: PendingOperation,
        onAuthExpired: () -> Unit = {},
        send: suspend (PendingOperation) -> ApiResult<ApplyOrganizationResponse>
    ) {
        try {
            when (val result = send(pending)) {
                is ApiResult.Ok -> onResponse(key, result.value)
                is ApiResult.Err -> {
                    if (result.kind == HttpKind.AUTH_REQUIRED) onAuthExpired()
                    val detail = if (result.status > 0) " (HTTP " + result.status + ")" else ""
                    onError(key, "反映に失敗しました" + detail)
                }
            }
        } catch (e: CancellationException) {
            // Even if the sending coroutine itself is ever cancelled, the
            // card must not stay in "applying" forever: clear the flag and
            // keep the pending operation so its outcome can be confirmed
            // by replaying it.
            onSendCancelled(key)
            throw e
        }
    }

    /** Typed 200 response: only applied / already_applied items become applied. */
    @Synchronized
    fun onResponse(key: String, response: ApplyOrganizationResponse) {
        val current = stateFor(key)
        // Merge, never wholesale-replace: only the items THIS response
        // covers are updated. Failures of items that were not sent this
        // time keep their state and reason.
        val respondedKeys = response.results.map { it.item_key }.toSet()
        val mergedFailures = current.failures.filterKeys { it !in respondedKeys } +
            response.failedResults().associateBy { it.item_key }
        _states.value = _states.value + (key to current.copy(
            applying = false,
            pending = null,
            appliedKeys = current.appliedKeys + response.appliedItemKeys(),
            failures = mergedFailures,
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

    /** Send coroutine cancelled: release `applying`, keep the pending operation. */
    @Synchronized
    fun onSendCancelled(key: String) {
        val current = stateFor(key)
        _states.value = _states.value + (key to current.copy(applying = false))
    }
}
