package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.parseTaskOrganizeProposal
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Round-8 regression for E29: the conversation's project is the
 * Worker's default for ADD candidates as well as delegate candidates.
 * Round 7 wired the conversation default only into the delegate side
 * of ProposalCard, so an ADD candidate whose project_id was omitted
 * rendered as "未確認" even when the conversation's project was
 * known. ConversationScreen now passes the same conversation values
 * as the add defaults; these tests pin the card-side resolution for
 * exactly those values: a known default resolves an omitted
 * project_id, a known-unassigned conversation reads as unassigned,
 * and a candidate's own explicit value (including explicit null) is
 * never overwritten by the conversation default.
 */
class ProposalRound8Test {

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
          "delegate_ai_tasks": [],
          "link_documents": []
        }
    """.trimIndent()

    private val projectNames = mapOf("proj-p" to "P", "proj-q" to "Q")
    private val memberNames = emptyMap<String, String>()

    private fun addTitle(
        itemKey: String,
        addDefaultProjectId: String? = null,
        addDefaultProjectKnown: Boolean = false,
    ): String {
        val proposal = parseTaskOrganizeProposal(proposalJson)!!
        val item = proposal.add_user_tasks.first { it.item_key == itemKey }
        return addCandidateTitle(
            proposal, item, projectNames, memberNames,
            addDefaultProjectId = addDefaultProjectId,
            addDefaultProjectKnown = addDefaultProjectKnown,
        )
    }

    @Test
    fun omittedAddResolvesToConversationProjectWhenKnown() {
        val title = addTitle(
            "add-omitted",
            addDefaultProjectId = "proj-p",
            addDefaultProjectKnown = true,
        )
        // Same resolved affiliation as an explicit proj-p candidate.
        assertTrue(title.contains("プロジェクト：P"))
        assertFalse(title.contains("プロジェクト：未確認"))
        assertFalse(title.contains("プロジェクト：なし"))
    }

    @Test
    fun omittedAddInKnownUnassignedConversationReadsAsUnassigned() {
        val title = addTitle(
            "add-omitted",
            addDefaultProjectId = null,
            addDefaultProjectKnown = true,
        )
        // The binding was read and the conversation has NO project:
        // the omission is known to mean unassigned, not unknown.
        assertTrue(title.contains("プロジェクト：なし"))
        assertFalse(title.contains("プロジェクト：未確認"))
    }

    @Test
    fun explicitNullAddIsNotOverwrittenByConversationDefault() {
        val title = addTitle(
            "add-null",
            addDefaultProjectId = "proj-p",
            addDefaultProjectKnown = true,
        )
        // The candidate explicitly said "unassigned": the
        // conversation default must not file it under P.
        assertTrue(title.contains("プロジェクト：なし"))
        assertFalse(title.contains("プロジェクト：P"))
    }

    @Test
    fun explicitAddProjectWinsOverConversationDefault() {
        val title = addTitle(
            "add-p",
            addDefaultProjectId = "proj-q",
            addDefaultProjectKnown = true,
        )
        assertTrue(title.contains("プロジェクト：P"))
        assertFalse(title.contains("プロジェクト：Q"))
    }

    @Test
    fun omittedAddWithUnknownDefaultStaysUnconfirmed() {
        val title = addTitle("add-omitted")
        assertTrue(title.contains("プロジェクト：未確認"))
        assertFalse(title.contains("プロジェクト：なし"))
    }
}
