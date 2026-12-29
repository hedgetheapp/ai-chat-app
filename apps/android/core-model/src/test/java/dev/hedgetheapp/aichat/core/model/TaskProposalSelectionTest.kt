package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class TaskProposalSelectionTest {
    private val proposal = TaskOrganizeProposal(
        target_date = "2026-05-11",
        base_list_version = 3,
        add_user_tasks = listOf(AddUserTaskItem(item_key = "add-1", title = "追加")),
        delegate_ai_tasks = listOf(
            DelegateAiTaskItem(item_key = "del-1", title = "委任", owner_member_id = "m-1")
        ),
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
            ),
            LinkDocumentItem(
                item_key = "link-2",
                task = ProposalTaskRef(task_id = "task-9", expected_revision = 2),
                document_id = "doc-2"
            )
        )
    )
    private val all = proposal.allItemKeys().toSet()

    @Test
    fun allFourKindsAreSelectable() {
        assertEquals(setOf("add-1", "del-1", "re-1", "link-1", "link-2"), all)
    }

    @Test
    fun reorderOnlyProposalIsSendable() {
        val reorderOnly = proposal.copy(
            add_user_tasks = emptyList(), delegate_ai_tasks = emptyList(),
            link_documents = emptyList(),
            reorder_user_tasks = listOf(
                ReorderProposalItem(
                    item_key = "re-1",
                    ordered_tasks = listOf(ProposalTaskRef(task_id = "task-9", expected_revision = 2))
                )
            )
        )
        assertEquals(
            setOf("re-1"),
            resolveSendSelection(reorderOnly, setOf("re-1"))
        )
    }

    @Test
    fun uncheckingCandidateDropsDependents() {
        val next = proposalSelectionAfterToggle(proposal, all, "add-1", checked = false)
        assertEquals(setOf("del-1", "link-2"), next)
    }

    @Test
    fun checkingDependentChecksItsCandidate() {
        val next = proposalSelectionAfterToggle(proposal, emptySet(), "link-1", checked = true)
        assertEquals(setOf("add-1", "link-1"), next)
    }

    @Test
    fun sendSelectionDropsItemsWithUnmetDependencies() {
        // Hand-built inconsistent selection: dependents without their candidate.
        val send = resolveSendSelection(proposal, setOf("re-1", "link-1", "link-2", "del-1"))
        assertEquals(setOf("link-2", "del-1"), send)
    }

    @Test
    fun sendSelectionTreatsAppliedCandidateAsDependencyMet() {
        val send = resolveSendSelection(
            proposal, setOf("re-1", "link-1"), alreadyApplied = setOf("add-1")
        )
        assertEquals(setOf("re-1", "link-1"), send)
    }

    @Test
    fun sendSelectionExcludesAlreadyApplied() {
        val send = resolveSendSelection(proposal, all, alreadyApplied = setOf("add-1", "link-2"))
        assertFalse("add-1" in send)
        assertFalse("link-2" in send)
        assertTrue("re-1" in send)
    }

    private fun responseJson(results: String): kotlinx.serialization.json.JsonElement =
        Json.parseToJsonElement(
            """{"proposal_id":"msg-1","operation_id":"op-1","target_date":"2026-05-11",
               "list_version":4,"results":[$results]}"""
        )

    @Test
    fun decodesPartialFailureResponsePerItem() {
        // Mirrors b2-organize.integration.test.ts: add applied, reorder
        // conflict, link applied in one HTTP 200 response.
        val response = decodeApplyOrganizationResponse(
            responseJson(
                """{"item_key":"add-1","status":"applied","task_id":"t-1"},
                   {"item_key":"re-1","status":"conflict","reason":"list_version_changed"},
                   {"item_key":"link-1","status":"applied","task_id":"t-1","document_id":"doc-1"}"""
            ),
            expectedProposalId = "msg-1", expectedOperationId = "op-1"
        )
        assertEquals(setOf("add-1", "link-1"), response.appliedItemKeys())
        val failed = response.failedResults()
        assertEquals(1, failed.size)
        assertEquals("re-1", failed[0].item_key)
        assertEquals("list_version_changed", failed[0].reason)
    }

    @Test
    fun alreadyAppliedCountsAsAppliedOthersDoNot() {
        val response = decodeApplyOrganizationResponse(
            responseJson(
                """{"item_key":"add-1","status":"already_applied","task_id":"t-1"},
                   {"item_key":"del-1","status":"invalid_item","reason":"project_mismatch"},
                   {"item_key":"re-1","status":"dependency_unmet","reason":"dependency_not_applied"},
                   {"item_key":"link-1","status":"requires_reconfirmation","reason":"task_revision_mismatch"}"""
            ),
            expectedProposalId = "msg-1", expectedOperationId = "op-1"
        )
        assertEquals(setOf("add-1"), response.appliedItemKeys())
        assertEquals(3, response.failedResults().size)
    }

    @Test
    fun decodeRejectsIdMismatchAndUnknownStatus() {
        assertThrows(IllegalArgumentException::class.java) {
            decodeApplyOrganizationResponse(
                responseJson("""{"item_key":"add-1","status":"applied"}"""),
                expectedProposalId = "other", expectedOperationId = "op-1"
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            decodeApplyOrganizationResponse(
                responseJson("""{"item_key":"add-1","status":"mystery"}"""),
                expectedProposalId = "msg-1", expectedOperationId = "op-1"
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            decodeApplyOrganizationResponse(
                Json.parseToJsonElement("""{"proposal_id":"msg-1"}"""),
                expectedProposalId = "msg-1", expectedOperationId = "op-1"
            )
        }
    }
}
