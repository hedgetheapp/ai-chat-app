package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.ApplyOrganizationItemResult
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationResponse
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import dev.hedgetheapp.aichat.core.model.allItemKeys
import dev.hedgetheapp.aichat.core.model.dependentsOf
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
        failure.reason == "task_revision_mismatch" ||
        // Required 14 (round 4): a reference id SAVED in this proposal
        // that does not exist (`document_not_found` for a link's note,
        // `project_not_found` for an item's project). Re-sending the
        // same proposal re-sends the same nonexistent id, so the failure
        // repeats verbatim; only a fresh proposal can fix the reference.
        // Required 14 (round 5): `document_archived` joins this set —
        // neither the Web nor Android can un-archive the note, and the
        // saved proposal's document id never changes, so a re-send can
        // never link it either.
        (failure.status == "invalid_item" &&
            (failure.reason == "document_not_found" || failure.reason == "project_not_found" ||
                failure.reason == "document_archived"))

/**
 * Kind-aware variant (required 14): `invalid_item / project_mismatch`
 * means the item's project, as SAVED in this proposal, disagrees with the
 * project the Worker must run it under (a delegate candidate naming
 * another / no project, or a note whose project differs from its task's).
 * Re-sending the same proposal can never change that, so delegate and
 * link items with this failure are unresolvable for this proposal. The
 * same reason on any other kind keeps the kind-agnostic verdict above.
 *
 * Required 23 (round 4) narrows the link case: when a link's target task
 * is referenced by `item_key` and that add/delegate item is ALREADY
 * APPLIED ([appliedKeys]), the Worker re-reads the added task's CURRENT
 * project and revision when the link is (re-)sent. Fixing the added
 * task's project (in S15 or on the Web) therefore makes the SAME
 * proposal's link applicable, so it stays retryable. A link whose
 * target is only planned by this proposal (not yet applied) still runs
 * under the proposal's fixed project, and a delegate item's own
 * mismatch is fixed by the conversation's project: both stay
 * non-retryable.
 */
fun isNonRetryableApplyFailure(
    proposal: TaskOrganizeProposal,
    failure: ApplyOrganizationItemResult,
    appliedKeys: Set<String> = emptySet(),
    knownMemberIds: Set<String>? = null
): Boolean {
    if (isNonRetryableApplyFailure(failure)) return true
    // Required 14 (round 5): `conflict / member_not_available` on a
    // delegate item splits in two. When the saved `owner_member_id` is
    // NOT a real member at all (an invented placeholder id such as
    // `assistant-1`), no settings change can ever make it available —
    // creating a member mints a NEW id — so the delegation (and, via
    // [nonRetryableBlockedKeys], its dependents) needs a fresh proposal.
    // A member that EXISTS in the directory may only be temporarily
    // unavailable (archived, assignment inactive, provider disabled,
    // settings pending adjustment): those CAN be fixed, so the item
    // stays retryable. While the directory is unknown ([knownMemberIds]
    // is null) the failure stays retryable — never blanket-ban it.
    if (failure.status == "conflict" && failure.reason == "member_not_available" &&
        knownMemberIds != null
    ) {
        val delegate = proposal.delegate_ai_tasks.firstOrNull { it.item_key == failure.item_key }
        if (delegate != null && delegate.owner_member_id !in knownMemberIds) return true
    }
    if (failure.status != "invalid_item" || failure.reason != "project_mismatch") return false
    if (proposal.delegate_ai_tasks.any { it.item_key == failure.item_key }) return true
    val link = proposal.link_documents.firstOrNull { it.item_key == failure.item_key }
        ?: return false
    val referencedKey = link.task.item_key
    if (referencedKey != null && referencedKey in appliedKeys) {
        // Required 26 (round 5): the round-4 retryable verdict only
        // holds for a USER-owned added task, whose project the owner can
        // fix (PATCH). An AI-owned task's project CANNOT be changed —
        // the Worker refuses every edit with `ai_task_not_editable` —
        // so a link onto an already-applied DELEGATE item repeats the
        // same `project_mismatch` forever and needs a fresh proposal.
        return proposal.delegate_ai_tasks.any { it.item_key == referencedKey }
    }
    return true
}

/**
 * True only for a rejection the Worker issued BEFORE any write
 * (HTTP 400 `apply_limit_exceeded`, required 15). Every other error —
 * transport failures, 5xx, other 4xx — leaves the outcome unknown and
 * must keep the pending operation for an exact replay.
 */
fun isPreWriteApplyRejection(result: ApiResult.Err): Boolean =
    result.status == 400 && result.rawBody?.contains("apply_limit_exceeded") == true

/** Failures that a re-send of the same proposal may resolve. */
fun isRetryableApplyFailure(failure: ApplyOrganizationItemResult): Boolean =
    !isNonRetryableApplyFailure(failure)

fun isRetryableApplyFailure(
    proposal: TaskOrganizeProposal,
    failure: ApplyOrganizationItemResult,
    appliedKeys: Set<String> = emptySet(),
    knownMemberIds: Set<String>? = null
): Boolean = !isNonRetryableApplyFailure(proposal, failure, appliedKeys, knownMemberIds)

/**
 * Item keys this proposal can no longer send: items with a
 * non-retryable failure PLUS every item that (transitively) depends on
 * one of them — a dependent cannot be applied while its dependency is
 * stuck, so it needs the same fresh proposal.
 */
fun nonRetryableBlockedKeys(
    proposal: TaskOrganizeProposal,
    failures: Map<String, ApplyOrganizationItemResult>,
    appliedKeys: Set<String> = emptySet(),
    knownMemberIds: Set<String>? = null
): Set<String> {
    val direct = failures.values
        .filter { isNonRetryableApplyFailure(proposal, it, appliedKeys, knownMemberIds) }
        .map { it.item_key }
    val blocked = direct.toMutableSet()
    for (key in direct) blocked += proposal.dependentsOf(key)
    return blocked
}

/**
 * The selection that may actually be sent for [proposal]: the resolved
 * selection minus items already known to be unresolvable for this
 * proposal (see [isNonRetryableApplyFailure]).
 */
fun sendableProposalSelection(
    proposal: TaskOrganizeProposal,
    selected: Set<String>,
    alreadyApplied: Set<String>,
    failures: Map<String, ApplyOrganizationItemResult>,
    knownMemberIds: Set<String>? = null
): Set<String> {
    val blocked = nonRetryableBlockedKeys(proposal, failures, alreadyApplied, knownMemberIds)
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
 * - explicit pre-write rejection (HTTP 400 `apply_limit_exceeded`): the
 *   Worker wrote nothing, so the pending operation is also cleared and a
 *   corrected selection can be sent as a new operation (required 15).
 *   While a pending operation exists, the selection is frozen to it
 *   (required 16);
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
        val error: String? = null,
        // S16 「調整」: whether the approval hint is shown. Kept here,
        // keyed by message like the selection, so recreating the card
        // never drops the hint mid-adjustment (same principle as the
        // selection state, required by the E review).
        val adjusting: Boolean = false,
        // Required 14 (round 5): ids of members that actually exist in
        // the directory (null while it has not been loaded). Only used
        // to tell a nonexistent delegate target apart from a temporarily
        // unavailable real member for `member_not_available`.
        val knownMemberIds: Set<String>? = null
    )

    private val _states = MutableStateFlow<Map<String, CardState>>(emptyMap())
    val states: StateFlow<Map<String, CardState>> = _states.asStateFlow()

    fun key(conversationId: String, messageId: String): String =
        conversationId + "\u0000" + messageId

    fun stateFor(key: String): CardState = _states.value[key] ?: CardState()

    /** Records which member ids actually exist (required 14, round 5). */
    @Synchronized
    fun updateKnownMembers(key: String, memberIds: Set<String>?) {
        val current = stateFor(key)
        if (current.knownMemberIds == memberIds) return
        _states.value = _states.value + (key to current.copy(knownMemberIds = memberIds))
    }

    /** Shows / hides the S16 approval hint (「調整」). Survives card recreation. */
    @Synchronized
    fun setAdjusting(key: String, adjusting: Boolean) {
        val current = stateFor(key)
        if (current.adjusting == adjusting) return
        _states.value = _states.value + (key to current.copy(adjusting = adjusting))
    }

    /** The selection to display: the stored one, or all items before any toggle. */
    fun effectiveSelection(key: String, proposal: TaskOrganizeProposal): Set<String> =
        stateFor(key).selection ?: proposal.allItemKeys().toSet()

    @Synchronized
    fun toggle(key: String, proposal: TaskOrganizeProposal, itemKey: String, checked: Boolean) {
        val current = stateFor(key)
        if (current.applying) return
        // While an outcome-unknown operation is pending, the selection is
        // frozen to that operation's selection (required 16): the card's
        // checkboxes show exactly what a re-send will send, so a changed
        // checkbox can never diverge from the replayed request.
        if (current.pending != null) return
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
                applying = true, error = null, adjusting = false
            ))
            return pending
        }
        val send = sendableProposalSelection(
            proposal, effectiveSelection(key, proposal), current.appliedKeys, current.failures,
            current.knownMemberIds
        )
        if (send.isEmpty()) return null
        val pending = PendingOperation(UUID.randomUUID().toString(), send)
        _states.value = _states.value + (key to current.copy(
            applying = true, pending = pending, error = null, adjusting = false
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
                    if (isPreWriteApplyRejection(result)) {
                        // The Worker refused BEFORE writing anything
                        // (required 15): the outcome is known — nothing
                        // was applied — so the pending operation is
                        // released and the user may fix the selection and
                        // send a NEW operation. Keeping it pending would
                        // replay the original (over-limit) selection
                        // forever.
                        onPreWriteRejection(
                            key,
                            "件数の上限を超えたため、書き込まれずに拒否されました。項目を減らして、もう一度反映してください"
                        )
                    } else {
                        val detail = if (result.status > 0) " (HTTP " + result.status + ")" else ""
                        onError(key, "反映に失敗しました" + detail)
                    }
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

    /**
     * Known pre-write rejection (HTTP 400 `apply_limit_exceeded`): nothing
     * was written, so the pending operation is RELEASED. The next [begin]
     * builds a new operation from the current (user-corrected) selection.
     */
    @Synchronized
    fun onPreWriteRejection(key: String, message: String) {
        val current = stateFor(key)
        _states.value = _states.value + (key to current.copy(
            applying = false, pending = null, error = message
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
