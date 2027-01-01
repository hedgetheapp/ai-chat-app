package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.AddUserTaskItem
import dev.hedgetheapp.aichat.core.model.DelegateAiTaskItem
import dev.hedgetheapp.aichat.core.model.LinkDocumentItem
import dev.hedgetheapp.aichat.core.model.ProposalTaskRef
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Round-6 regression for required 9: ADD and DELEGATE candidates mixed
 * in one proposal. Round 5 computed ADD-row titles with an EMPTY member
 * map while reference labels used the real one, so the same candidate
 * was labelled differently on its row and in a link reference.
 */
class ProposalRound6Test {

    private val mixed = TaskOrganizeProposal(
        target_date = "2026-12-30",
        base_list_version = 3,
        add_user_tasks = listOf(
            AddUserTaskItem(item_key = "add-1", title = "日報", project_id = "proj-p"),
            AddUserTaskItem(item_key = "add-2", title = "日報", project_id = null)
        ),
        delegate_ai_tasks = listOf(
            DelegateAiTaskItem(
                item_key = "del-1", title = "日報", project_id = "proj-p",
                owner_member_id = "member-aoi"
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
    private val projectNames = mapOf("proj-p" to "P")
    private val memberNames = mapOf("member-aoi" to "アオイ")

    @Test
    fun mixedAddAndDelegateCandidatesAreDistinguishedConsistently() {
        val add1 = addCandidateTitle(mixed, mixed.add_user_tasks[0], projectNames, memberNames)
        val add2 = addCandidateTitle(mixed, mixed.add_user_tasks[1], projectNames, memberNames)
        val del1 = delegateCandidateTitle(
            mixed, mixed.delegate_ai_tasks[0], projectNames, memberNames
        )
        // All three same-named candidates are told apart by names.
        assertTrue(add1.contains("プロジェクト：P"))
        assertTrue(add2.contains("プロジェクト：なし"))
        assertTrue(del1.contains("プロジェクト：P"))
        assertTrue(del1.contains("担当AI：アオイ"))
        assertFalse(add1 == add2)
        assertFalse(add1 == del1)
        assertFalse(add2 == del1)
        // The link reference to add-1 reads EXACTLY like its row.
        val linkTitle = linkItemTitle(
            mixed, mixed.link_documents.single(),
            projectNames = projectNames, memberNames = memberNames
        )
        assertTrue(linkTitle.contains(add1))
        // And the re-send target list uses the same label again.
        val resend = proposalItemDisplayTitle(
            mixed, "add-1", projectNames = projectNames, memberNames = memberNames
        )
        assertTrue(resend.contains(add1))
        val resendDel = proposalItemDisplayTitle(
            mixed, "del-1", projectNames = projectNames, memberNames = memberNames
        )
        assertTrue(resendDel.contains(del1))
    }

    @Test
    fun identicalCandidatesFallBackToItemKeyWithNamesAlongside() {
        val dup = TaskOrganizeProposal(
            target_date = "2026-12-30",
            base_list_version = 3,
            delegate_ai_tasks = listOf(
                DelegateAiTaskItem(
                    item_key = "del-1", title = "日報", project_id = "proj-p",
                    owner_member_id = "member-aoi"
                ),
                DelegateAiTaskItem(
                    item_key = "del-2", title = "日報", project_id = "proj-p",
                    owner_member_id = "member-aoi"
                )
            )
        )
        val first = delegateCandidateTitle(dup, dup.delegate_ai_tasks[0], projectNames, memberNames)
        val second = delegateCandidateTitle(dup, dup.delegate_ai_tasks[1], projectNames, memberNames)
        // item_key is needed, and the resolved names stay alongside it.
        assertTrue(first.contains("del-1"))
        assertTrue(second.contains("del-2"))
        assertTrue(first.contains("プロジェクト：P"))
        assertTrue(first.contains("担当AI：アオイ"))
        assertFalse(first == second)
    }
}
