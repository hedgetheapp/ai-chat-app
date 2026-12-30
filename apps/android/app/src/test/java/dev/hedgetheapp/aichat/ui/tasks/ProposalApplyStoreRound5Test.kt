package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.AddUserTaskItem
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationItemResult
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationResponse
import dev.hedgetheapp.aichat.core.model.DelegateAiTaskItem
import dev.hedgetheapp.aichat.core.model.LinkDocumentItem
import dev.hedgetheapp.aichat.core.model.ProposalTaskRef
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Round-5 regressions: required 9 (candidate rows identify themselves),
 * required 14 (document_archived / nonexistent member) and required 26
 * (links onto applied AI-owned tasks).
 */
class ProposalApplyStoreRound5Test {

    // ---- Required 9: same-named ADD / DELEGATE candidates ----

    private val dupAddProposal = TaskOrganizeProposal(
        target_date = "2026-05-11",
        base_list_version = 3,
        add_user_tasks = listOf(
            AddUserTaskItem(item_key = "add-A", title = "日報", project_id = "proj-a"),
            AddUserTaskItem(item_key = "add-B", title = "日報", project_id = "proj-b")
        ),
        link_documents = listOf(
            LinkDocumentItem(
                item_key = "link-1",
                task = ProposalTaskRef(item_key = "add-B"),
                document_id = "doc-B"
            )
        )
    )

    @Test
    fun sameNamedAddCandidatesAreDistinguishedByProjectName() {
        val projectNames = mapOf("proj-a" to "プロジェクトA", "proj-b" to "プロジェクトB")
        val a = addCandidateTitle(dupAddProposal, dupAddProposal.add_user_tasks[0], projectNames)
        val b = addCandidateTitle(dupAddProposal, dupAddProposal.add_user_tasks[1], projectNames)
        assertTrue(a.contains("プロジェクトA"))
        assertTrue(b.contains("プロジェクトB"))
        assertFalse(a == b)
        // The re-send list and the link's reference label use the SAME
        // labelling, so a candidate row can be matched to its target.
        val resendB = proposalItemDisplayTitle(
            dupAddProposal, "add-B", projectNames = projectNames
        )
        assertTrue(resendB.contains(b))
        val linkTitle = linkItemTitle(
            dupAddProposal, dupAddProposal.link_documents.single(),
            projectNames = projectNames
        )
        assertTrue(linkTitle.contains(b))
    }

    @Test
    fun sameNamedAddCandidatesFallBackToItemKeyWithoutProjectNames() {
        val a = addCandidateTitle(dupAddProposal, dupAddProposal.add_user_tasks[0])
        val b = addCandidateTitle(dupAddProposal, dupAddProposal.add_user_tasks[1])
        assertTrue(a.contains("add-A"))
        assertTrue(b.contains("add-B"))
        // The link reference to add-B carries the same identifier.
        val linkTitle = linkItemTitle(dupAddProposal, dupAddProposal.link_documents.single())
        assertTrue(linkTitle.contains("add-B"))
        assertFalse(linkTitle.contains("add-A"))
    }

    @Test
    fun uniqueAddCandidateNeedsNoSuffix() {
        val single = TaskOrganizeProposal(
            target_date = "2026-05-11",
            base_list_version = 3,
            add_user_tasks = listOf(
                AddUserTaskItem(item_key = "add-1", title = "日報", project_id = "proj-a")
            )
        )
        assertEquals(
            "日報",
            addCandidateTitle(single, single.add_user_tasks.single(), mapOf("proj-a" to "プロジェクトA"))
        )
    }

    private val dupDelegateProposal = TaskOrganizeProposal(
        target_date = "2026-05-11",
        base_list_version = 3,
        delegate_ai_tasks = listOf(
            DelegateAiTaskItem(item_key = "del-1", title = "校正", owner_member_id = "member-1"),
            DelegateAiTaskItem(item_key = "del-2", title = "校正", owner_member_id = "member-2")
        )
    )

    @Test
    fun sameNamedDelegateCandidatesAreDistinguishedByMemberName() {
        val memberNames = mapOf("member-1" to "アオイ", "member-2" to "ソラ")
        val first = delegateCandidateTitle(
            dupDelegateProposal, dupDelegateProposal.delegate_ai_tasks[0],
            memberNames = memberNames
        )
        val second = delegateCandidateTitle(
            dupDelegateProposal, dupDelegateProposal.delegate_ai_tasks[1],
            memberNames = memberNames
        )
        assertTrue(first.contains("アオイ"))
        assertTrue(second.contains("ソラ"))
        val resend = proposalItemDisplayTitle(
            dupDelegateProposal, "del-2", memberNames = memberNames
        )
        assertTrue(resend.contains(second))
    }

    @Test
    fun sameNamedDelegatesForSameMemberFallBackToItemKey() {
        val sameMember = dupDelegateProposal.copy(
            delegate_ai_tasks = listOf(
                DelegateAiTaskItem(item_key = "del-1", title = "校正", owner_member_id = "member-1"),
                DelegateAiTaskItem(item_key = "del-2", title = "校正", owner_member_id = "member-1")
            )
        )
        val memberNames = mapOf("member-1" to "アオイ")
        val first = delegateCandidateTitle(
            sameMember, sameMember.delegate_ai_tasks[0], memberNames = memberNames
        )
        val second = delegateCandidateTitle(
            sameMember, sameMember.delegate_ai_tasks[1], memberNames = memberNames
        )
        assertTrue(first.contains("del-1"))
        assertTrue(second.contains("del-2"))
    }

    // ---- Required 14 (1): archived documents ----

    @Test
    fun archivedDocumentFailureIsNonRetryable() {
        val failure = ApplyOrganizationItemResult("link-1", "invalid_item", reason = "document_archived")
        assertTrue(isNonRetryableApplyFailure(failure))
        assertTrue(isNonRetryableApplyFailure(dupAddProposal, failure))
        assertFalse(isRetryableApplyFailure(dupAddProposal, failure))
        // And it blocks a re-send entirely when nothing else is left.
        val store = ProposalApplyStore()
        val key = "conv-1\u0000msg-archived"
        val first = store.begin(key, dupAddProposal)!!
        store.onResponse(
            key,
            ApplyOrganizationResponse(
                proposal_id = "msg-archived", operation_id = first.operationId,
                target_date = "2026-05-11", list_version = 4,
                results = listOf(
                    ApplyOrganizationItemResult("add-A", "applied", task_id = "t-a"),
                    ApplyOrganizationItemResult("add-B", "applied", task_id = "t-b"),
                    ApplyOrganizationItemResult("link-1", "invalid_item", reason = "document_archived")
                )
            )
        )
        assertNull(store.begin(key, dupAddProposal))
    }

    // ---- Required 14 (2): member_not_available splits by existence ----

    private val delegateWithLink = TaskOrganizeProposal(
        target_date = "2026-05-11",
        base_list_version = 3,
        delegate_ai_tasks = listOf(
            DelegateAiTaskItem(item_key = "del-1", title = "委任タスク", owner_member_id = "assistant-1")
        ),
        link_documents = listOf(
            LinkDocumentItem(
                item_key = "link-1",
                task = ProposalTaskRef(item_key = "del-1"),
                document_id = "doc-1"
            )
        )
    )
    private val memberUnavailable =
        ApplyOrganizationItemResult("del-1", "conflict", reason = "member_not_available")

    @Test
    fun memberNotAvailableForNonexistentMemberIsNonRetryable() {
        // The directory knows member-9 only: `assistant-1` is an invented
        // placeholder id that no settings change can ever resurrect.
        val known = setOf("member-9")
        assertTrue(isNonRetryableApplyFailure(delegateWithLink, memberUnavailable, knownMemberIds = known))
        assertFalse(isRetryableApplyFailure(delegateWithLink, memberUnavailable, knownMemberIds = known))
        // Its dependent link is blocked with it.
        assertEquals(
            setOf("del-1", "link-1"),
            nonRetryableBlockedKeys(
                delegateWithLink, mapOf("del-1" to memberUnavailable), knownMemberIds = known
            )
        )
    }

    @Test
    fun memberNotAvailableForRealMemberStaysRetryable() {
        // The member EXISTS: archived / assignment / provider / settings
        // problems can all be fixed, after which the same proposal's
        // delegation can succeed — it must NOT be blanket-banned.
        val known = setOf("assistant-1", "member-9")
        assertFalse(isNonRetryableApplyFailure(delegateWithLink, memberUnavailable, knownMemberIds = known))
        assertTrue(isRetryableApplyFailure(delegateWithLink, memberUnavailable, knownMemberIds = known))
    }

    @Test
    fun memberNotAvailableStaysRetryableWhileDirectoryUnknown() {
        assertFalse(isNonRetryableApplyFailure(delegateWithLink, memberUnavailable))
        assertFalse(
            isNonRetryableApplyFailure(delegateWithLink, memberUnavailable, knownMemberIds = null)
        )
        // A member_not_available on a non-delegate item is unaffected.
        val addFailure = ApplyOrganizationItemResult("add-A", "conflict", reason = "member_not_available")
        assertFalse(
            isNonRetryableApplyFailure(dupAddProposal, addFailure, knownMemberIds = emptySet())
        )
    }

    @Test
    fun beginExcludesNonexistentMemberDelegateOnceDirectoryKnown() {
        val store = ProposalApplyStore()
        val key = "conv-1\u0000msg-fake-member"
        store.updateKnownMembers(key, setOf("member-9"))
        val first = store.begin(key, delegateWithLink)!!
        store.onResponse(
            key,
            ApplyOrganizationResponse(
                proposal_id = "msg-fake-member", operation_id = first.operationId,
                target_date = "2026-05-11", list_version = 4,
                results = listOf(
                    ApplyOrganizationItemResult("del-1", "conflict", reason = "member_not_available"),
                    ApplyOrganizationItemResult("link-1", "dependency_unmet", reason = "dependency_not_applied")
                )
            )
        )
        assertNull(store.begin(key, delegateWithLink))
    }

    // ---- Required 26: link onto an applied AI-owned task ----

    @Test
    fun linkMismatchAgainstAppliedDelegateIsNonRetryable() {
        val failure = ApplyOrganizationItemResult("link-1", "invalid_item", reason = "project_mismatch")
        // The delegate IS applied: its task is AI-owned, and the Worker
        // refuses every project change on AI-owned tasks
        // (ai_task_not_editable), so the round-4 "fix the project and
        // re-send" recovery does not exist for it.
        assertTrue(
            isNonRetryableApplyFailure(delegateWithLink, failure, appliedKeys = setOf("del-1"))
        )
        assertFalse(
            isRetryableApplyFailure(delegateWithLink, failure, appliedKeys = setOf("del-1"))
        )
        assertEquals(
            setOf("link-1"),
            nonRetryableBlockedKeys(
                delegateWithLink, mapOf("link-1" to failure), appliedKeys = setOf("del-1")
            )
        )
    }

    @Test
    fun linkMismatchAgainstAppliedUserAddStaysRetryable() {
        // Required 23 must be preserved: a USER-owned added task's
        // project CAN be fixed, so its link stays re-sendable.
        val addWithLink = TaskOrganizeProposal(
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
        val failure = ApplyOrganizationItemResult("link-1", "invalid_item", reason = "project_mismatch")
        assertFalse(isNonRetryableApplyFailure(addWithLink, failure, appliedKeys = setOf("add-1")))
        assertTrue(isRetryableApplyFailure(addWithLink, failure, appliedKeys = setOf("add-1")))
    }

    @Test
    fun beginDoesNotResendLinkAfterDelegateAppliedWithMismatch() {
        val store = ProposalApplyStore()
        val key = "conv-1\u0000msg-ai-link"
        val first = store.begin(key, delegateWithLink)!!
        store.onResponse(
            key,
            ApplyOrganizationResponse(
                proposal_id = "msg-ai-link", operation_id = first.operationId,
                target_date = "2026-05-11", list_version = 4,
                results = listOf(
                    ApplyOrganizationItemResult("del-1", "applied", task_id = "t-ai"),
                    ApplyOrganizationItemResult("link-1", "invalid_item", reason = "project_mismatch")
                )
            )
        )
        // Previously begin() offered the link for re-send; now there is
        // nothing this proposal may send again.
        assertNull(store.begin(key, delegateWithLink))
    }
}
