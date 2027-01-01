package dev.hedgetheapp.aichat.ui

import androidx.activity.ComponentActivity
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import dev.hedgetheapp.aichat.core.model.AddUserTaskItem
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationItemResult
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationResponse
import dev.hedgetheapp.aichat.core.model.LinkDocumentItem
import dev.hedgetheapp.aichat.core.model.ProposalTaskRef
import dev.hedgetheapp.aichat.core.model.ReorderProposalItem
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import dev.hedgetheapp.aichat.ui.tasks.ProposalApplyStore
import dev.hedgetheapp.aichat.ui.tasks.ProposalCard
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

class ProposalAdjustmentCardTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()

    private val key = "conv\u0000msg"
    private val store = ProposalApplyStore()
    private val addOnly = TaskOrganizeProposal(
        target_date = "2026-05-11",
        base_list_version = 3,
        add_user_tasks = listOf(AddUserTaskItem(item_key = "add", title = "追加"))
    )

    private fun show(proposal: TaskOrganizeProposal) {
        ui.setContent {
            val states by store.states.collectAsState()
            val state = states[key] ?: ProposalApplyStore.CardState()
            ProposalCard(
                proposal = proposal,
                selection = store.effectiveSelection(key, proposal),
                onToggle = { itemKey, checked -> store.toggle(key, proposal, itemKey, checked) },
                applying = state.applying,
                appliedKeys = state.appliedKeys,
                failures = state.failures,
                pendingSelection = state.pending?.selection,
                error = state.error,
                adjusting = state.adjusting,
                todayIso = proposal.target_date,
                onAdjust = { store.setAdjusting(key, true) },
                onApply = {}
            )
        }
    }

    @Test fun onlyUnappliedReorderIsBlocked_noAdjustOrSelectionGuidance() {
        val proposal = addOnly.copy(
            reorder_user_tasks = listOf(ReorderProposalItem(
                item_key = "reorder", ordered_tasks = listOf(ProposalTaskRef(item_key = "add"))
            )),
            link_documents = listOf(LinkDocumentItem(
                item_key = "link", task = ProposalTaskRef(item_key = "add"), document_id = "doc"
            ))
        )
        val pending = requireNotNull(store.begin(key, proposal))
        store.onResponse(key, ApplyOrganizationResponse(
            proposal_id = "msg", operation_id = pending.operationId,
            target_date = proposal.target_date, list_version = 4,
            results = listOf(
                ApplyOrganizationItemResult("add", "applied", task_id = "t1"),
                ApplyOrganizationItemResult("link", "applied", task_id = "t1", document_id = "doc"),
                ApplyOrganizationItemResult("reorder", "conflict", reason = "list_version_changed")
            )
        ))
        // Even a retained adjusting flag must not resurrect the selection hint.
        store.setAdjusting(key, true)
        show(proposal)
        ui.onNodeWithText("調整").assertIsNotEnabled()
        ui.onNodeWithText("反映する項目を選択", substring = true).assertDoesNotExist()
        ui.onNodeWithText("反映できる項目はありません").assertIsNotEnabled()
        ui.onNodeWithText("最新の状態で提案を作り直して", substring = true).assertExists()
    }

    @Test fun manualDeselectAll_keepsAdjustAndCanReselect() {
        show(addOnly)
        val box = ui.onNode(isToggleable())
        box.assertIsOn().performClick()
        box.assertIsOff()
        ui.onNodeWithText("調整").assertIsEnabled().performClick()
        ui.onNodeWithText("選択0件のままでは反映できません。", substring = true).assertExists()
        ui.onNodeWithText("反映する項目を選択").assertIsNotEnabled()
        box.assertIsEnabled().performClick()
        box.assertIsOn()
        ui.onNodeWithText("今日のタスクへ追加").assertIsEnabled()
        ui.runOnIdle { assertEquals(setOf("add"), store.effectiveSelection(key, addOnly)) }
    }
}
