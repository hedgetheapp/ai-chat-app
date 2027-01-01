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

    // ---- Required 14 (round 3): invalid_item / project_mismatch ----

    private val delegateProposal = TaskOrganizeProposal(
        target_date = "2026-05-11",
        base_list_version = 3,
        delegate_ai_tasks = listOf(
            dev.hedgetheapp.aichat.core.model.DelegateAiTaskItem(
                item_key = "del-1", title = "委任タスク", owner_member_id = "m-1",
                project_id = "project-b"
            )
        ),
        link_documents = listOf(
            LinkDocumentItem(
                item_key = "link-1",
                task = ProposalTaskRef(item_key = "del-1"),
                document_id = "doc-1"
            )
        )
    )

    @Test
    fun delegateProjectMismatchIsNonRetryableForThisProposal() {
        val failure = ApplyOrganizationItemResult("del-1", "invalid_item", reason = "project_mismatch")
        // Kind-agnostic check alone cannot tell; with the item kind it is
        // unresolvable: the saved proposal's project never changes.
        assertTrue(isRetryableApplyFailure(failure))
        assertTrue(isNonRetryableApplyFailure(delegateProposal, failure))
        assertFalse(isRetryableApplyFailure(delegateProposal, failure))
    }

    @Test
    fun projectMismatchOnNonDelegateKindStaysRetryable() {
        // The kind matters: project_mismatch is only classified
        // non-retryable for delegate / link items.
        val addFailure = ApplyOrganizationItemResult("add-1", "invalid_item", reason = "project_mismatch")
        assertFalse(isNonRetryableApplyFailure(proposal, addFailure))
        val linkFailure = ApplyOrganizationItemResult("link-1", "invalid_item", reason = "project_mismatch")
        val linkProposal = proposal.copy(
            link_documents = listOf(
                LinkDocumentItem(
                    item_key = "link-1",
                    task = ProposalTaskRef(task_id = "task-9", expected_revision = 2),
                    document_id = "doc-1"
                )
            )
        )
        assertTrue(isNonRetryableApplyFailure(linkProposal, linkFailure))
    }

    @Test
    fun beginExcludesProjectMismatchDelegateAndItsDependents() {
        val store = ProposalApplyStore()
        val first = store.begin("conv-1\u0000msg-delegate", delegateProposal)!!
        assertEquals(setOf("del-1", "link-1"), first.selection)
        store.onResponse(
            "conv-1\u0000msg-delegate",
            ApplyOrganizationResponse(
                proposal_id = "msg-delegate", operation_id = first.operationId,
                target_date = "2026-05-11", list_version = 4,
                results = listOf(
                    ApplyOrganizationItemResult("del-1", "invalid_item", reason = "project_mismatch"),
                    ApplyOrganizationItemResult("link-1", "dependency_unmet", reason = "dependency_not_applied")
                )
            )
        )
        // The delegate is excluded AND the link that depends on it is
        // blocked too: nothing may be re-sent from this proposal.
        assertEquals(
            setOf("del-1", "link-1"),
            nonRetryableBlockedKeys(
                delegateProposal,
                mapOf(
                    "del-1" to ApplyOrganizationItemResult("del-1", "invalid_item", reason = "project_mismatch"),
                    "link-1" to ApplyOrganizationItemResult("link-1", "dependency_unmet", reason = "dependency_not_applied")
                )
            )
        )
        assertNull(store.begin("conv-1\u0000msg-delegate", delegateProposal))
    }

    // ---- Required 15: pre-write rejection releases the pending operation ----

    @Test
    fun preWriteRejectionDetectionOnlyMatchesApplyLimit400() {
        assertTrue(
            isPreWriteApplyRejection(
                dev.hedgetheapp.aichat.core.network.ApiResult.Err(
                    dev.hedgetheapp.aichat.core.network.HttpKind.CLIENT_ERROR, 400,
                    """{"error":"apply_limit_exceeded","reason":"item_count_exceeded","limit":40}"""
                )
            )
        )
        // Other errors leave the outcome unknown: NOT pre-write rejections.
        assertFalse(
            isPreWriteApplyRejection(
                dev.hedgetheapp.aichat.core.network.ApiResult.Err(
                    dev.hedgetheapp.aichat.core.network.HttpKind.CLIENT_ERROR, 400,
                    """{"error":"validation_failed"}"""
                )
            )
        )
        assertFalse(
            isPreWriteApplyRejection(
                dev.hedgetheapp.aichat.core.network.ApiResult.Err(
                    dev.hedgetheapp.aichat.core.network.HttpKind.SERVER_ERROR, 500, null
                )
            )
        )
        assertFalse(
            isPreWriteApplyRejection(
                dev.hedgetheapp.aichat.core.network.ApiResult.Err(
                    dev.hedgetheapp.aichat.core.network.HttpKind.UNKNOWN, 0, null
                )
            )
        )
    }

    @Test
    fun applyLimitRejectionLetsUserReduceSelectionAndSendNewOperation() {
        // 41 add items: one over the Worker's apply limit.
        val big = TaskOrganizeProposal(
            target_date = "2026-05-11",
            base_list_version = 3,
            add_user_tasks = (1..41).map { AddUserTaskItem(item_key = "add-$it", title = "タスク$it") }
        )
        val bigKey = "conv-1\u0000msg-big"
        val store = ProposalApplyStore()
        val first = store.begin(bigKey, big)!!
        assertEquals(41, first.selection.size)

        // The Worker rejects with HTTP 400 apply_limit_exceeded BEFORE
        // writing: the pending operation must be released.
        kotlinx.coroutines.runBlocking {
            store.runSend(bigKey, first) {
                dev.hedgetheapp.aichat.core.network.ApiResult.Err(
                    dev.hedgetheapp.aichat.core.network.HttpKind.CLIENT_ERROR, 400,
                    """{"error":"apply_limit_exceeded","reason":"item_count_exceeded","limit":40}"""
                )
            }
        }
        val afterReject = store.stateFor(bigKey)
        assertNull(afterReject.pending)
        assertFalse(afterReject.applying)
        assertNotNull(afterReject.error)

        // The user unchecks one item; the next send is a NEW operation
        // carrying the reduced 40-item selection (not the original 41).
        store.toggle(bigKey, big, "add-41", checked = false)
        val second = store.begin(bigKey, big)!!
        assertNotEquals(first.operationId, second.operationId)
        assertEquals(40, second.selection.size)
        assertFalse("add-41" in second.selection)
    }

    @Test
    fun unknownOutcomeErrorStillKeepsPendingOperation() {
        val store = ProposalApplyStore()
        val first = store.begin(key, proposal)!!
        kotlinx.coroutines.runBlocking {
            store.runSend(key, first) {
                dev.hedgetheapp.aichat.core.network.ApiResult.Err(
                    dev.hedgetheapp.aichat.core.network.HttpKind.UNKNOWN, 0, null
                )
            }
        }
        assertEquals(first, store.stateFor(key).pending)
    }

    // ---- Required 16: selection is frozen while a pending operation exists ----

    @Test
    fun toggleIsSuppressedWhilePendingOperationExists() {
        val store = ProposalApplyStore()
        val first = store.begin(key, proposal)!!
        store.onError(key, "反映に失敗しました")
        // Not applying anymore, but the pending operation is unresolved:
        // toggles must not move the displayed selection away from what a
        // re-send will actually send.
        store.toggle(key, proposal, "add-1", checked = false)
        store.toggle(key, proposal, "link-1", checked = false)
        assertEquals(first.selection, store.effectiveSelection(key, proposal))
        val retry = store.begin(key, proposal)!!
        assertEquals(first.selection, retry.selection)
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
    fun realUuidV7IdsSharingTimestampPrefixAreDistinguishable() {
        // Real UUIDv7 shape (version 7, variant 8/b): both ids were
        // minted in the same timestamp window, so their first 8 chars —
        // the old display — are identical.
        val idA = "01a2c13e-5f00-7000-8000-000000000001"
        val idB = "01a2c13e-5f00-7000-b000-000000000002"
        assertEquals(idA.take(8), idB.take(8))

        val v7Proposal = TaskOrganizeProposal(
            target_date = "2026-05-11",
            base_list_version = 3,
            reorder_user_tasks = listOf(
                ReorderProposalItem(
                    item_key = "re-1",
                    ordered_tasks = listOf(
                        ProposalTaskRef(task_id = idA, expected_revision = 1),
                        ProposalTaskRef(task_id = idB, expected_revision = 1)
                    )
                )
            ),
            link_documents = listOf(
                LinkDocumentItem(
                    item_key = "link-1",
                    task = ProposalTaskRef(task_id = idB, expected_revision = 1),
                    document_id = "01a2c13e-5f00-7000-a000-0000000000aa"
                )
            )
        )
        // Without resolved names, the FULL ids keep the two tasks (and
        // the note) distinguishable.
        val reorderTitle = reorderItemTitle(v7Proposal, v7Proposal.reorder_user_tasks.single())
        assertTrue(reorderTitle.contains(idA))
        assertTrue(reorderTitle.contains(idB))
        val linkTitle = linkItemTitle(v7Proposal, v7Proposal.link_documents.single())
        assertTrue(linkTitle.contains("01a2c13e-5f00-7000-a000-0000000000aa"))
        assertTrue(linkTitle.contains(idB))

        // With resolved names, the titles are shown instead.
        val named = reorderItemTitle(
            v7Proposal, v7Proposal.reorder_user_tasks.single(),
            taskTitles = mapOf(idA to "買い物", idB to "掃除")
        )
        assertTrue(named.contains("買い物"))
        assertTrue(named.contains("掃除"))
        val namedLink = linkItemTitle(
            v7Proposal, v7Proposal.link_documents.single(),
            taskTitles = mapOf(idB to "掃除"),
            documentTitles = mapOf("01a2c13e-5f00-7000-a000-0000000000aa" to "手順メモ")
        )
        assertTrue(namedLink.contains("手順メモ"))
        assertTrue(namedLink.contains("掃除"))
    }

    // ---- Required 14 (round 4): nonexistent reference ids ----

    @Test
    fun nonexistentReferenceFailuresAreNonRetryable() {
        // A note id saved in the proposal that does not exist: re-sending
        // the same proposal re-sends the same id and fails identically.
        val docMissing = ApplyOrganizationItemResult("link-1", "invalid_item", reason = "document_not_found")
        assertTrue(isNonRetryableApplyFailure(docMissing))
        assertTrue(isNonRetryableApplyFailure(proposal, docMissing))
        assertFalse(isRetryableApplyFailure(proposal, docMissing))
        // A project id saved in the proposal that does not exist.
        val projectMissing = ApplyOrganizationItemResult("add-1", "invalid_item", reason = "project_not_found")
        assertTrue(isNonRetryableApplyFailure(projectMissing))
        assertTrue(isNonRetryableApplyFailure(proposal, projectMissing))
        // Other invalid_item reasons are unaffected.
        assertTrue(
            isRetryableApplyFailure(
                ApplyOrganizationItemResult("add-1", "invalid_item", reason = "title_too_long")
            )
        )
    }

    @Test
    fun nonexistentReferenceBlocksDependentsAndBegin() {
        val failures = mapOf(
            "add-1" to ApplyOrganizationItemResult("add-1", "invalid_item", reason = "project_not_found")
        )
        // The reorder and the link both reference add-1 by item_key, so
        // the non-retryable verdict propagates to them.
        assertEquals(
            setOf("add-1", "re-1", "link-1"),
            nonRetryableBlockedKeys(proposal, failures)
        )
        val store = ProposalApplyStore()
        val first = store.begin(key, proposal)!!
        store.onResponse(
            key,
            ApplyOrganizationResponse(
                proposal_id = "msg-1", operation_id = first.operationId,
                target_date = "2026-05-11", list_version = 4,
                results = listOf(
                    ApplyOrganizationItemResult("add-1", "invalid_item", reason = "project_not_found"),
                    ApplyOrganizationItemResult("re-1", "dependency_unmet", reason = "dependency_not_applied"),
                    ApplyOrganizationItemResult("link-1", "dependency_unmet", reason = "dependency_not_applied")
                )
            )
        )
        assertNull(store.begin(key, proposal))
    }

    // ---- Required 23: link mismatch against an already-added task ----

    private val addThenLinkProposal = TaskOrganizeProposal(
        target_date = "2026-05-11",
        base_list_version = 3,
        add_user_tasks = listOf(AddUserTaskItem(item_key = "add-1", title = "追加タスク")),
        link_documents = listOf(
            LinkDocumentItem(
                item_key = "link-1",
                task = ProposalTaskRef(item_key = "add-1"),
                document_id = "doc-1"
            )
        )
    )

    @Test
    fun linkMismatchAgainstAlreadyAppliedAddStaysRetryable() {
        val failure = ApplyOrganizationItemResult("link-1", "invalid_item", reason = "project_mismatch")
        // The add is NOT applied yet: the link would run under the
        // proposal's planned (fixed) project, so the mismatch is
        // non-retryable for this proposal.
        assertTrue(isNonRetryableApplyFailure(addThenLinkProposal, failure))
        assertTrue(isNonRetryableApplyFailure(addThenLinkProposal, failure, emptySet()))
        // Once the add IS applied, the Worker re-reads the added task's
        // CURRENT project: fixing the task's project makes the same
        // proposal's link applicable, so it must stay retryable.
        assertFalse(isNonRetryableApplyFailure(addThenLinkProposal, failure, setOf("add-1")))
        assertTrue(isRetryableApplyFailure(addThenLinkProposal, failure, setOf("add-1")))
        assertEquals(
            emptySet<String>(),
            nonRetryableBlockedKeys(addThenLinkProposal, mapOf("link-1" to failure), setOf("add-1"))
        )
    }

    @Test
    fun beginResendsLinkAfterAddAppliedWithMismatch() {
        val store = ProposalApplyStore()
        val linkKey = "conv-1\u0000msg-add-link"
        val first = store.begin(linkKey, addThenLinkProposal)!!
        assertEquals(setOf("add-1", "link-1"), first.selection)
        store.onResponse(
            linkKey,
            ApplyOrganizationResponse(
                proposal_id = "msg-add-link", operation_id = first.operationId,
                target_date = "2026-05-11", list_version = 4,
                results = listOf(
                    ApplyOrganizationItemResult("add-1", "applied", task_id = "t-new"),
                    ApplyOrganizationItemResult("link-1", "invalid_item", reason = "project_mismatch")
                )
            )
        )
        // The user can fix the added task's project and re-send JUST the
        // link from the same proposal (previously begin() returned null).
        val retry = store.begin(linkKey, addThenLinkProposal)
        assertNotNull(retry)
        assertEquals(setOf("link-1"), retry!!.selection)
    }

    @Test
    fun delegateMismatchStaysNonRetryableEvenWhenLinkedAddApplied() {
        // The delegate item's OWN mismatch is fixed by the conversation
        // project in the saved proposal: appliedKeys must not revive it.
        val failure = ApplyOrganizationItemResult("del-1", "invalid_item", reason = "project_mismatch")
        assertTrue(isNonRetryableApplyFailure(delegateProposal, failure, setOf("del-1", "link-1")))
    }

    // ---- Required 9 (round 4): same-named targets stay distinguishable ----

    @Test
    fun sameNamedExistingTasksAreDistinguishedByProjectThenId() {
        val dupProposal = TaskOrganizeProposal(
            target_date = "2026-05-11",
            base_list_version = 3,
            reorder_user_tasks = listOf(
                ReorderProposalItem(
                    item_key = "re-1",
                    ordered_tasks = listOf(
                        ProposalTaskRef(task_id = "task-a", expected_revision = 1),
                        ProposalTaskRef(task_id = "task-b", expected_revision = 1)
                    )
                )
            )
        )
        val titles = mapOf("task-a" to "日報", "task-b" to "日報")
        // With project names that differ, each label names its project:
        // reversing the order visibly reverses the display.
        val projects = mapOf("task-a" to "プロジェクトA", "task-b" to "プロジェクトB")
        val forward = reorderItemTitle(dupProposal, dupProposal.reorder_user_tasks.single(), titles, projects)
        assertTrue(forward.contains("プロジェクトA"))
        assertTrue(forward.contains("プロジェクトB"))
        assertTrue(forward.indexOf("プロジェクトA") < forward.indexOf("プロジェクトB"))
        // Without project names, the full ids separate them instead.
        val byId = reorderItemTitle(dupProposal, dupProposal.reorder_user_tasks.single(), titles)
        assertTrue(byId.contains("task-a"))
        assertTrue(byId.contains("task-b"))
        // The re-send target list uses the same labelling.
        val resend = proposalItemDisplayTitle(dupProposal, "re-1", titles, emptyMap(), projects)
        assertEquals(forward, resend)
        assertTrue(resend.contains("プロジェクトA"))
        // A unique title needs no suffix.
        val unique = reorderItemTitle(
            dupProposal, dupProposal.reorder_user_tasks.single(),
            mapOf("task-a" to "日報", "task-b" to "掃除"), projects
        )
        assertFalse(unique.contains("プロジェクト"))
    }

    @Test
    fun sameNamedNotesAndNewTasksAreDistinguished() {
        val dupLink = TaskOrganizeProposal(
            target_date = "2026-05-11",
            base_list_version = 3,
            add_user_tasks = listOf(
                AddUserTaskItem(item_key = "add-1", title = "日報"),
                AddUserTaskItem(item_key = "add-2", title = "日報")
            ),
            link_documents = listOf(
                LinkDocumentItem(
                    item_key = "link-1",
                    task = ProposalTaskRef(item_key = "add-2"),
                    document_id = "doc-2"
                )
            )
        )
        // Two notes share the title メモ: the linked one carries its id.
        val title = linkItemTitle(
            dupLink, dupLink.link_documents.single(),
            documentTitles = mapOf("doc-1" to "メモ", "doc-2" to "メモ")
        )
        assertTrue(title.contains("doc-2"))
        // Two new tasks share the title 日報: the target carries its
        // item_key, so add-1 and add-2 do not render identically.
        assertTrue(title.contains("add-2"))
        assertFalse(title.contains("add-1"))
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
