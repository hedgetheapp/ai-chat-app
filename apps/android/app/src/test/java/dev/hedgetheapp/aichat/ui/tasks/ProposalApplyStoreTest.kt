package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.AddUserTaskItem
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationItemResult
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationResponse
import dev.hedgetheapp.aichat.core.model.LinkDocumentItem
import dev.hedgetheapp.aichat.core.model.ProposalTaskRef
import dev.hedgetheapp.aichat.core.model.ReorderProposalItem
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import dev.hedgetheapp.aichat.core.network.ApiResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProposalApplyStoreTest {
    private val proposal = TaskOrganizeProposal(
        target_date = "2026-05-11",
        base_list_version = 3,
        add_user_tasks = listOf(AddUserTaskItem(item_key = "add-1", title = "追加")),
        reorder_user_tasks = listOf(
            ReorderProposalItem(
                item_key = "re-1",
                ordered_tasks = listOf(
                    ProposalTaskRef(item_key = "add-1"),
                    ProposalTaskRef(task_id = "task-9", expected_revision = 2)
                )
            )
        ),
        link_documents = listOf(
            LinkDocumentItem(
                item_key = "link-1",
                task = ProposalTaskRef(item_key = "add-1"),
                document_id = "doc-1"
            )
        )
    )
    private val key = "conv-1\u0000msg-1"

    @Test
    fun selectionSurvivesStoreReadsAcrossRecreation() {
        val store = ProposalApplyStore()
        store.toggle(key, proposal, "add-1", checked = false)
        // A recreated card reads the same store: dependents stay off too.
        assertEquals(setOf<String>(), store.effectiveSelection(key, proposal))
        assertFalse(store.stateFor(key).applying)
    }

    @Test
    fun reorderOnlySelectionCanBegin() {
        val store = ProposalApplyStore()
        val reorderOnly = proposal.copy(
            add_user_tasks = emptyList(), link_documents = emptyList(),
            reorder_user_tasks = listOf(
                ReorderProposalItem(
                    item_key = "re-1",
                    ordered_tasks = listOf(ProposalTaskRef(task_id = "task-9", expected_revision = 2))
                )
            )
        )
        val pending = store.begin("conv-1 msg-reorder-only", reorderOnly)
        assertNotNull(pending)
        assertEquals(setOf("re-1"), pending!!.selection)
    }

    @Test
    fun unknownOutcomeRetryReusesOperationAndSelection() {
        val store = ProposalApplyStore()
        val first = store.begin(key, proposal)
        assertNotNull(first)
        store.onError(key, "反映に失敗しました")
        val retry = store.begin(key, proposal)
        assertNotNull(retry)
        assertEquals(first!!.operationId, retry!!.operationId)
        assertEquals(first.selection, retry.selection)
    }

    @Test
    fun toggleIsSuppressedWhileApplying() {
        val store = ProposalApplyStore()
        val before = store.effectiveSelection(key, proposal)
        store.begin(key, proposal)
        store.toggle(key, proposal, "add-1", checked = false)
        assertEquals(before, store.effectiveSelection(key, proposal))
        assertNull(store.begin(key, proposal))
    }

    @Test
    fun partialResponseKeepsFailedItemsAndNextBeginUsesNewOperation() {
        val store = ProposalApplyStore()
        val first = store.begin(key, proposal)!!
        store.onResponse(
            key,
            ApplyOrganizationResponse(
                proposal_id = "msg-1", operation_id = first.operationId,
                target_date = "2026-05-11", list_version = 4,
                results = listOf(
                    ApplyOrganizationItemResult("add-1", "applied", task_id = "t-1"),
                    // A retryable conflict (a list_version_changed conflict
                    // is covered separately: it is NOT retryable, req. 14).
                    ApplyOrganizationItemResult("re-1", "conflict", reason = "order_changed"),
                    ApplyOrganizationItemResult("link-1", "applied", task_id = "t-1", document_id = "doc-1")
                )
            )
        )
        val state = store.stateFor(key)
        assertEquals(setOf("add-1", "link-1"), state.appliedKeys)
        assertEquals(setOf("re-1"), state.failures.keys)
        assertNull(state.pending)

        val retry = store.begin(key, proposal)
        assertNotNull(retry)
        assertNotEquals(first.operationId, retry!!.operationId)
        assertEquals(setOf("re-1"), retry.selection)
        assertTrue(store.stateFor(key).applying)
    }

    // ---- Required 10: failures merge across split (partial) applies ----

    @Test
    fun failuresFromEarlierPartialApplySurviveLaterPartialApply() {
        val store = ProposalApplyStore()
        val first = store.begin(key, proposal)!!
        // First send: only the reorder is attempted (user selection) and it
        // conflicts; simulate by responding for just that item.
        store.onResponse(
            key,
            ApplyOrganizationResponse(
                proposal_id = "msg-1", operation_id = first.operationId,
                target_date = "2026-05-11", list_version = 4,
                results = listOf(
                    ApplyOrganizationItemResult("re-1", "conflict", reason = "order_changed")
                )
            )
        )
        assertEquals(setOf("re-1"), store.stateFor(key).failures.keys)

        // Second send covers a different item and succeeds. The earlier
        // reorder failure must NOT be wiped by the newer response.
        val second = store.begin(key, proposal)!!
        store.onResponse(
            key,
            ApplyOrganizationResponse(
                proposal_id = "msg-1", operation_id = second.operationId,
                target_date = "2026-05-11", list_version = 5,
                results = listOf(
                    ApplyOrganizationItemResult("add-1", "applied", task_id = "t-1")
                )
            )
        )
        val state = store.stateFor(key)
        assertEquals(setOf("add-1"), state.appliedKeys)
        assertEquals(setOf("re-1"), state.failures.keys)
        assertEquals("order_changed", state.failures["re-1"]!!.reason)
    }

    // ---- Required 11: cancellation / selection change keep the pending op ----

    @Test
    fun sendCancellationReleasesApplyingAndKeepsPendingOperation() {
        val store = ProposalApplyStore()
        val first = store.begin(key, proposal)!!
        assertTrue(store.stateFor(key).applying)
        // The sending coroutine is cancelled (e.g. its scope goes away):
        // the card must not stay in "applying" and the pending operation
        // must remain for an exact replay.
        store.onSendCancelled(key)
        val state = store.stateFor(key)
        assertFalse(state.applying)
        assertEquals(first, state.pending)
        val retry = store.begin(key, proposal)!!
        assertEquals(first.operationId, retry.operationId)
        assertEquals(first.selection, retry.selection)
    }

    @Test
    fun selectionChangeAfterErrorDoesNotReplacePendingOperation() {
        val store = ProposalApplyStore()
        val first = store.begin(key, proposal)!!
        store.onError(key, "反映に失敗しました")
        // The user changes the selection after a transport error...
        store.toggle(key, proposal, "link-1", checked = false)
        // ...but the next begin still replays the ORIGINAL pending
        // operation, so its outcome can be confirmed first.
        val retry = store.begin(key, proposal)!!
        assertEquals(first.operationId, retry.operationId)
        assertEquals(first.selection, retry.selection)
    }

    @Test
    fun submitRunsOnStoreScopeAndRecordsResponse() {
        val scope = kotlinx.coroutines.CoroutineScope(
            kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.Unconfined
        )
        val store = ProposalApplyStore(scope)
        val started = store.submit(key, proposal) { pending ->
            ApiResult.Ok(
                ApplyOrganizationResponse(
                    proposal_id = "msg-1", operation_id = pending.operationId,
                    target_date = "2026-05-11", list_version = 4,
                    results = listOf(
                        ApplyOrganizationItemResult("add-1", "applied", task_id = "t-1"),
                        ApplyOrganizationItemResult("re-1", "applied", task_id = "t-1"),
                        ApplyOrganizationItemResult("link-1", "applied", task_id = "t-1", document_id = "doc-1")
                    )
                ),
                200
            )
        }
        assertTrue(started)
        val state = store.stateFor(key)
        assertFalse(state.applying)
        assertEquals(setOf("add-1", "re-1", "link-1"), state.appliedKeys)
        assertNull(state.pending)
    }

    // ---- Required 14: failures this proposal can never resolve ----

    @Test
    fun nonRetryableFailureClassification() {
        assertTrue(
            isNonRetryableApplyFailure(
                ApplyOrganizationItemResult("re-1", "conflict", reason = "list_version_changed")
            )
        )
        assertTrue(
            isNonRetryableApplyFailure(
                ApplyOrganizationItemResult("link-1", "requires_reconfirmation", reason = "task_revision_mismatch")
            )
        )
        assertTrue(
            isRetryableApplyFailure(
                ApplyOrganizationItemResult("re-1", "conflict", reason = "order_changed")
            )
        )
        assertTrue(
            isRetryableApplyFailure(
                ApplyOrganizationItemResult("link-1", "dependency_unmet", reason = "dependency_not_applied")
            )
        )
    }

    @Test
    fun beginExcludesNonRetryableItemsFromNextSend() {
        val store = ProposalApplyStore()
        val first = store.begin(key, proposal)!!
        store.onResponse(
            key,
            ApplyOrganizationResponse(
                proposal_id = "msg-1", operation_id = first.operationId,
                target_date = "2026-05-11", list_version = 4,
                results = listOf(
                    ApplyOrganizationItemResult("add-1", "applied", task_id = "t-1"),
                    ApplyOrganizationItemResult("re-1", "conflict", reason = "list_version_changed"),
                    ApplyOrganizationItemResult("link-1", "applied", task_id = "t-1", document_id = "doc-1")
                )
            )
        )
        // The only unapplied item is the non-retryable reorder: there is
        // nothing this proposal may send again.
        assertNull(store.begin(key, proposal))
        assertFalse(store.stateFor(key).applying)
        // Its failure stays visible for the "make a new proposal" guidance.
        assertEquals(setOf("re-1"), store.stateFor(key).failures.keys)
    }

    // ---- Required 9: proposal rows identify their targets ----

    @Test
    fun linkAndReorderTitlesIdentifyTargets() {
        val link = proposal.link_documents.single()
        val linkTitle = linkItemTitle(proposal, link)
        // The note (document id) and the target task (the new task's title,
        // resolved through its item_key) are both identifiable.
        assertTrue(linkTitle.contains("doc-1"))
        assertTrue(linkTitle.contains("追加"))

        val reorderTitle = reorderItemTitle(proposal, proposal.reorder_user_tasks.single())
        assertTrue(reorderTitle.contains("追加"))
        assertTrue(reorderTitle.contains("task-9"))
    }

    @Test
    fun stateIsPerMessage() {
        val store = ProposalApplyStore()
        store.toggle("conv-1\u0000msg-1", proposal, "add-1", checked = false)
        assertEquals(
            proposal.add_user_tasks.size + proposal.reorder_user_tasks.size +
                proposal.link_documents.size,
            store.effectiveSelection("conv-1\u0000msg-2", proposal).size
        )
    }
}
