package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.parseTaskOrganizeProposal
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Round-7 regression for required 29: `project_id` OMITTED in a
 * proposal means the Worker's default project; an explicit null means
 * unassigned. The DTO must keep the two apart, and the card must show
 * the Worker's resolved affiliation — or "未確認" when it cannot be
 * resolved — never a false "プロジェクト：なし".
 */
class ProposalRound7Test {

    private val proposalJson = """
        {
          "target_date": "2026-12-30",
          "base_list_version": 3,
          "add_user_tasks": [
            {"item_key": "add-omitted", "title": "日報"},
            {"item_key": "add-null", "title": "日報", "project_id": null},
            {"item_key": "add-p", "title": "日報", "project_id": "proj-p"}
          ],
          "reorder_user_tasks": [],
          "delegate_ai_tasks": [
            {"item_key": "del-omitted", "title": "日報", "owner_member_id": "member-aoi"}
          ],
          "link_documents": []
        }
    """.trimIndent()

    private val projectNames = mapOf("proj-p" to "P")
    private val memberNames = mapOf("member-aoi" to "アオイ")

    @Test
    fun parserDistinguishesOmittedFromExplicitNull() {
        val proposal = parseTaskOrganizeProposal(proposalJson)
        assertNotNull(proposal)
        val byKey = proposal!!.add_user_tasks.associateBy { it.item_key }
        assertTrue(byKey.getValue("add-omitted").project_id_omitted)
        assertEquals(null, byKey.getValue("add-omitted").project_id)
        assertFalse(byKey.getValue("add-null").project_id_omitted)
        assertEquals(null, byKey.getValue("add-null").project_id)
        assertFalse(byKey.getValue("add-p").project_id_omitted)
        assertEquals("proj-p", byKey.getValue("add-p").project_id)
        assertTrue(proposal.delegate_ai_tasks.single().project_id_omitted)
    }

    @Test
    fun omittedProjectIsNotDisplayedAsUnassigned() {
        val proposal = parseTaskOrganizeProposal(proposalJson)!!
        val omitted = addCandidateTitle(
            proposal, proposal.add_user_tasks[0], projectNames, memberNames
        )
        val explicitNull = addCandidateTitle(
            proposal, proposal.add_user_tasks[1], projectNames, memberNames
        )
        val explicitP = addCandidateTitle(
            proposal, proposal.add_user_tasks[2], projectNames, memberNames
        )
        // The omitted candidate lands in the Worker's default project:
        // with the default unknown to the client it is "未確認", and it
        // must NOT read as unassigned.
        assertTrue(omitted.contains("プロジェクト：未確認"))
        assertFalse(omitted.contains("プロジェクト：なし"))
        assertTrue(explicitNull.contains("プロジェクト：なし"))
        assertTrue(explicitP.contains("プロジェクト：P"))
    }

    @Test
    fun omittedDelegateResolvesToConversationProjectWhenKnown() {
        val proposal = parseTaskOrganizeProposal(proposalJson)!!
        val title = delegateCandidateTitle(
            proposal, proposal.delegate_ai_tasks.single(), projectNames, memberNames,
            delegateDefaultProjectId = "proj-p",
            delegateDefaultProjectKnown = true
        )
        // Same resolved affiliation as an explicit proj-p candidate.
        assertTrue(title.contains("プロジェクト：P"))
        assertFalse(title.contains("プロジェクト：未確認"))
        assertFalse(title.contains("プロジェクト：なし"))
    }

    @Test
    fun omittedDelegateWithUnknownDefaultIsNotDisplayedAsUnassigned() {
        val proposal = parseTaskOrganizeProposal(proposalJson)!!
        val title = delegateCandidateTitle(
            proposal, proposal.delegate_ai_tasks.single(), projectNames, memberNames
        )
        assertTrue(title.contains("プロジェクト：未確認"))
        assertFalse(title.contains("プロジェクト：なし"))
    }
}
