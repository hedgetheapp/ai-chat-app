package dev.hedgetheapp.aichat.ui.tasks

import dev.hedgetheapp.aichat.core.model.AddUserTaskItem
import dev.hedgetheapp.aichat.core.model.DelegateAiTaskItem
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * S16 「調整」 wiring: pressing 調整 shows the Web proposal card's
 * approval hint (proposal-card.tsx `approvalCopy().hint`), and the
 * adjusting flag lives in [ProposalApplyStore] keyed by message, so
 * recreating the card never drops the hint.
 */
class ProposalAdjustTest {
    private val proposal = TaskOrganizeProposal(
        target_date = "2026-05-11",
        base_list_version = 3,
        add_user_tasks = listOf(
            AddUserTaskItem(item_key = "add-1", title = "追加1"),
            AddUserTaskItem(item_key = "add-2", title = "追加2")
        ),
        delegate_ai_tasks = listOf(
            DelegateAiTaskItem(item_key = "del-1", title = "委任1", owner_member_id = "m-1")
        )
    )
    private val key = "conv-1\u0000msg-1"

    @Test
    fun adjustingSurvivesStoreReadsAcrossRecreation() {
        val store = ProposalApplyStore()
        assertFalse(store.stateFor(key).adjusting)
        store.setAdjusting(key, true)
        // A recreated card reads the same store state: still adjusting.
        assertTrue(store.stateFor(key).adjusting)
        // Another message's card is unaffected.
        assertFalse(store.stateFor("conv-1\u0000msg-2").adjusting)
    }

    @Test
    fun beginApplyClearsAdjusting() {
        val store = ProposalApplyStore()
        store.setAdjusting(key, true)
        store.begin(key, proposal)
        assertFalse(store.stateFor(key).adjusting)
    }

    @Test
    fun hintForTodayAddsOnly() {
        // target_date == today and every selected item is an add:
        // the Web's todayAdd copy.
        val hint = proposalAdjustHint(proposal, setOf("add-1", "add-2"), todayIso = "2026-05-11")
        assertEquals(
            "追加する項目を選び、最後に「今日のタスクへ追加」を押してください（選択2件）。",
            hint
        )
    }

    @Test
    fun hintReflectsSelectionCountAndEffects() {
        // Not today (or mixed kinds): the general copy names the date,
        // the selected count and the per-kind effects.
        val hint = proposalAdjustHint(proposal, setOf("add-1", "del-1"), todayIso = "2026-05-12")
        assertEquals(
            "反映する項目を選び、対象日と効果を確認して" +
                "「2026年5月11日（月）の選択2件を反映（本人タスクを追加 1件・実行依頼を作成 1件）」を押してください。",
            hint
        )
    }

    @Test
    fun hintForEmptySelection() {
        val hint = proposalAdjustHint(proposal, emptySet(), todayIso = "2026-05-11")
        assertEquals("反映する項目を選択してください。選択0件のままでは反映できません。", hint)
    }

    @Test
    fun hintCountFollowsSelectionChanges() {
        val one = proposalAdjustHint(proposal, setOf("add-1"), todayIso = "2026-05-11")
        assertTrue(one.contains("選択1件"))
        val two = proposalAdjustHint(proposal, setOf("add-1", "add-2"), todayIso = "2026-05-11")
        assertTrue(two.contains("選択2件"))
    }
}
