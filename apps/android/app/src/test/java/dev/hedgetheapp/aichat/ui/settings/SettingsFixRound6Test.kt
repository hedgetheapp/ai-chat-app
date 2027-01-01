package dev.hedgetheapp.aichat.ui.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * G 再レビュー第6ラウンド（必須20・21・29・30・31）の回帰テスト。
 * 確認状態と下書きの保持場所（Holder 側）、本体取得の世代判定、
 * メンバー別の取得ゲート、StatusChanged 後の本体再取得を固定する。
 */
class SettingsFixRound6Test {

    private fun job(id: String, status: String) = ProtectionJobDto(
        id = id,
        title = "job-$id",
        targetMemberName = "m",
        projectName = null,
        status = status,
        createdAt = "t0",
        startedAt = null,
    )

    private fun protection(vararg jobs: ProtectionJobDto) = ProtectionDto(
        queued = jobs.count { it.status == "queued" },
        working = jobs.count { it.status == "running" },
        jobs = jobs.toList(),
    )

    // ---- 必須21①：説明が空でもプロンプトを比較できる ----

    @Test fun roleComparisonLineShowsPromptWhenDescriptionIsBlank() {
        val before = RoleDto("r1", "役割A", "", "プロンプト旧", 0, "t1")
        val after = before.copy(prompt = "プロンプト新", updatedAt = "t2")
        // 説明が空でも、プロンプトが変われば表示が変わる。
        assertTrue(roleHoldComparisonLine(before) != roleHoldComparisonLine(after))
        assertTrue(roleHoldComparisonLine(before).contains("プロンプト：プロンプト旧"))
        assertTrue(roleHoldComparisonLine(after).contains("プロンプト：プロンプト新"))
        // プロンプトが空なら「（なし）」と表示され、説明の有無で消えない。
        val noPrompt = before.copy(prompt = "")
        assertTrue(roleHoldComparisonLine(noPrompt).contains("プロンプト：（なし）"))
        // 説明がある場合は従来どおり説明も表示される。
        val withDescription = before.copy(description = "説明文")
        assertTrue(roleHoldComparisonLine(withDescription).contains("（説明：説明文）"))
        assertTrue(roleHoldComparisonLine(withDescription).contains("プロンプト：プロンプト旧"))
    }

    // ---- 必須20：停止確認状態が一覧・編集間の移動で失われない ----

    @Test fun archiveVerificationSurvivesEditorRecreation() {
        val store = ArchiveVerificationStore()
        // 編集画面を開いて停止要求が受理される。
        val firstEditor = store.trackerFor("m1")
        firstEditor.onStopSent("j1")
        // 一覧に戻って再編集する（＝編集画面の remember は破棄され、Holder 側
        // の置き場から取り直す）。同じ実体が返り、保留中の停止対象が残る。
        val secondEditor = store.trackerFor("m1")
        assertSame(firstEditor, secondEditor)
        assertEquals(setOf("j1"), secondEditor.pendingStopJobIds)
        // 対象がまだ running の間は本体取得へ進めない（確定不可のまま）。
        assertFalse(secondEditor.onProtectionLoaded(protection(job("j1", "running"))))
        // 別メンバーは独立した確認状態を持つ。
        val other = store.trackerFor("m2")
        assertNotSame(firstEditor, other)
        assertTrue(other.pendingStopJobIds.isEmpty())
    }

    // ---- 必須21②：保留中の下書きは明示的に破棄するまで保持される ----

    @Test fun roleDraftIsKeptUntilExplicitlyCleared() {
        val draft = RoleDialogDraftState()
        draft.name = "新しい役割"
        draft.description = "説明の下書き"
        draft.prompt = "プロンプトの下書き"
        draft.observed = true
        // 編集画面を作り直しても（＝Holder 側の保持を読むだけでは）消えない。
        assertEquals("新しい役割", draft.name)
        assertEquals("説明の下書き", draft.description)
        assertEquals("プロンプトの下書き", draft.prompt)
        assertTrue(draft.observed)
        // 明示的な破棄で初めて消える。
        draft.clear()
        assertEquals("", draft.name)
        assertEquals("", draft.description)
        assertEquals("", draft.prompt)
        assertFalse(draft.observed)
    }

    // ---- 必須29：ダイアログ再表示時に前回の本体GETが今回の確認を完了させない ----

    @Test fun staleMemberFetchFromPreviousConfirmationIsIgnored() {
        val tracker = ArchiveVerificationTracker()
        // 1回目の確認で本体GET①が開始される。
        val firstFetch = tracker.beginMemberFetch()
        assertTrue(tracker.isMemberFetchCurrent(firstFetch))
        // ダイアログを閉じた時点で GET① を失効させる。
        tracker.invalidateMemberFetches()
        assertFalse(tracker.isMemberFetchCurrent(firstFetch))
        // 開き直して保護ジョブ確認後に本体GET②が開始される。GET①の旧応答が
        // 遅れて届いても現在の世代ではなく、今回の確認を完了させない。
        val secondFetch = tracker.beginMemberFetch()
        assertFalse(tracker.isMemberFetchCurrent(firstFetch))
        assertTrue(tracker.isMemberFetchCurrent(secondFetch))
    }

    // ---- 必須30：別メンバーの取得が現在の確認を失効させない ----

    @Test fun memberFetchesForDifferentMembersDoNotInvalidateEachOther() {
        val registry = MemberFetchGateRegistry()
        val gateB = registry.gateFor("member-b")
        val tokenB = gateB.begin()
        // 別メンバーAの遅延した取得が開始されても、Bの取得は失効しない。
        val gateA = registry.gateFor("member-a")
        gateA.begin()
        assertTrue(gateB.isCurrent(tokenB))
        // 同じメンバーの後発取得では従来どおり先行取得が失効する（必須26）。
        val tokenB2 = gateB.begin()
        assertFalse(gateB.isCurrent(tokenB))
        assertTrue(gateB.isCurrent(tokenB2))
        // 書き込み成功時の全体失効では全メンバーの取得が失効する。
        registry.invalidateAll()
        assertFalse(gateB.isCurrent(tokenB2))
    }

    // ---- 必須31：StatusChanged（通常完了）でも本体を取り直す ----

    @Test fun statusChangedToCompletedRequiresMemberRefetch() {
        val tracker = ArchiveVerificationTracker()
        // 初回確認：保護ジョブ取得→本体取得まで完了し、版 v1 が確定する。
        tracker.requireMemberRefresh()
        assertTrue(tracker.onProtectionLoaded(protection(job("j1", "running"))))
        tracker.onMemberLoaded()
        assertFalse(tracker.needsMemberRefresh)
        // 停止直前にジョブが通常完了していた（StatusChanged）。版が進んで
        // いるため、本体の取り直しが必要な状態に戻る。
        tracker.onJobStatusChanged()
        assertTrue(tracker.needsMemberRefresh)
        // 保護ジョブ再取得で対象が一覧から消えていれば、本体取得へ継続する。
        assertTrue(tracker.onProtectionLoaded(protection()))
        tracker.onMemberLoaded()
        assertFalse(tracker.needsMemberRefresh)
    }
}
