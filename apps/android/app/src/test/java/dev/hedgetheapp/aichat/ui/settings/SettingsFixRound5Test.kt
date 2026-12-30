package dev.hedgetheapp.aichat.ui.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * G 再レビュー第5ラウンド（必須20・21・23・26・27・28）の回帰テスト。
 * 停止完了の確認順序、個別GET同士の応答逆転、再取得時の継続、
 * 無効化確認の自動終了時の読み込み後始末を純関数・状態遷移で固定する。
 */
class SettingsFixRound5Test {

    private fun member(name: String, updatedAt: String = "t1") = MemberDto(
        id = "m1",
        name = name,
        roleTitle = "",
        roleId = null,
        avatarImageData = null,
        iconPresetId = null,
        theme = ThemePref.Automatic,
        providerId = "p1",
        providerDisplayName = "Provider 1",
        defaultModel = null,
        defaultEffort = null,
        defaultCustomPrompt = null,
        isArchived = false,
        updatedAt = updatedAt,
        effectiveModel = null,
        effectiveEffort = null,
        effectiveCustomPrompt = null,
    )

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

    private fun provider(id: String, enabled: Boolean) = ProviderDto(
        id = id,
        key = "k-$id",
        displayName = id,
        adapterType = "claude",
        isEnabled = enabled,
        supportsModelSelection = true,
        supportsEffortSelection = true,
        supportsCustomPrompt = true,
        supportsUsageReporting = false,
        supportsServerSession = false,
        supportsFileInjection = false,
        supportsStreaming = false,
        observedModelOnly = false,
        updatedAt = "t1",
        memberCount = 0,
        models = emptyList(),
        jobsQueued = 0,
        jobsRunning = 0,
    )

    // ---- 必須20：停止完了を確認してから本体の版を使う ----

    @Test fun stopIsNotCompleteWhileJobStillRunning() {
        val tracker = ArchiveVerificationTracker()
        tracker.onStopSent("j1")
        // 保護ジョブ取得が成功しても、対象がまだ running なら停止完了ではない。
        // 本体取得は開始できず、版は確定に使えない。
        assertFalse(tracker.onProtectionLoaded(protection(job("j1", "running"))))
        assertFalse(tracker.mayFetchMemberVersion())
        assertEquals(setOf("j1"), tracker.pendingStopJobIds)
    }

    @Test fun stopCompletesWhenJobLeavesProtectionList() {
        val tracker = ArchiveVerificationTracker()
        tracker.onStopSent("j1")
        assertFalse(tracker.onProtectionLoaded(protection(job("j1", "running"))))
        // 次の再取得で対象が一覧から消えていれば停止完了。本体取得へ進める。
        assertTrue(tracker.onProtectionLoaded(protection()))
        assertTrue(tracker.mayFetchMemberVersion())
        assertTrue(tracker.pendingStopJobIds.isEmpty())
        tracker.onMemberLoaded()
        assertFalse(tracker.needsMemberRefresh)
    }

    @Test fun queuedOrHandoffJobIsStillActive() {
        assertTrue(protectionJobStillActive(protection(job("j1", "queued")), "j1"))
        assertTrue(protectionJobStillActive(protection(job("j1", "handoff")), "j1"))
        assertFalse(protectionJobStillActive(protection(job("j1", "completed")), "j1"))
        assertFalse(protectionJobStillActive(protection(job("j2", "running")), "j1"))
    }

    // ---- 必須27：再取得・世代交代後も本体確認まで継続する ----

    @Test fun memberRefreshNeedSurvivesProtectionFailureAndRetry() {
        val tracker = ArchiveVerificationTracker()
        tracker.onStopSent("j1")
        // 停止直後の保護ジョブ取得が失敗しても（＝onProtectionLoaded が呼ばれ
        // なくても）、本体取得が必要な状態は残る。
        assertTrue(tracker.needsMemberRefresh)
        // 本人が「再取得」を押して今度は成功すれば、本体取得まで継続できる。
        assertTrue(tracker.onProtectionLoaded(protection()))
        // 本体取得に失敗しても必要状態は戻り、再取得で確定まで進める。
        tracker.onMemberFailed()
        assertTrue(tracker.needsMemberRefresh)
        assertTrue(tracker.onProtectionLoaded(protection()))
        tracker.onMemberLoaded()
        assertFalse(tracker.needsMemberRefresh)
    }

    @Test fun memberRefreshNeedSurvivesSupersedingProtectionLoad() {
        // 後続の StatusChanged による取得が先行取得を失効させても、先行取得が
        // 持っていた継続（本体取得）は tracker 側に残り、後続の成功で実行される。
        val tracker = ArchiveVerificationTracker()
        tracker.onStopSent("j1")
        assertTrue(tracker.onProtectionLoaded(protection()))
        assertTrue(tracker.needsMemberRefresh)
    }

    // ---- 必須26：個別GET同士の応答逆転 ----

    @Test fun olderIndividualFetchCannotOverwriteNewerOne() {
        val gate = LatestFetchGate()
        val first = gate.begin()
        val second = gate.begin()
        // GET②（後発）が先に到着して採用される。
        assertTrue(gate.isCurrent(second))
        // GET①（先発）の古い応答が後着しても採用されない。
        assertFalse(gate.isCurrent(first))
    }

    @Test fun individualFetchIsInvalidatedByNewerFetchStart() {
        val gate = LatestFetchGate()
        val token = gate.begin()
        assertTrue(gate.isCurrent(token))
        gate.begin()
        assertFalse(gate.isCurrent(token))
        val latest = gate.begin()
        assertTrue(gate.isCurrent(latest))
        gate.invalidate()
        assertFalse(gate.isCurrent(latest))
    }

    // ---- 必須23：無効化確認の自動終了で読み込み状態が残らない ----

    @Test fun autoCloseOnAlreadyDisabledClearsListLoading() {
        val target = provider("p1", enabled = true)
        val state = ProvidersUiState(
            loading = true,
            loaded = true,
            providers = listOf(target),
            disableTarget = target,
            protection = ProviderProtectionUi(loading = true),
        )
        val refreshed = state.applyProviderListRefresh(listOf(provider("p1", enabled = false)))
        assertEquals(null, refreshed.disableTarget)
        assertFalse(refreshed.loading)
        assertEquals("この接続は既に無効になっています", refreshed.notice)
    }

    @Test fun listRefreshWhileStillEnabledAlsoEndsSupersededLoading() {
        val target = provider("p1", enabled = true)
        val state = ProvidersUiState(
            loading = true,
            loaded = true,
            providers = listOf(target),
            disableTarget = target,
            protection = ProviderProtectionUi(loading = true),
        )
        val refreshed = state.applyProviderListRefresh(listOf(provider("p1", enabled = true)))
        assertFalse(refreshed.loading)
        assertEquals("p1", refreshed.disableTarget?.id)
    }

    // ---- 必須28：確認表示名と確定に使う対象の一致 ----

    @Test fun confirmNameComesFromLatestVerifiedTarget() {
        val opened = member(name = "調査担当", updatedAt = "t1")
        val latest = member(name = "経理担当", updatedAt = "t2")
        // Webで改名されていた場合、表示も確定対象も最新の版にそろえる。
        assertEquals("経理担当", archiveConfirmTargetName(latest, opened))
        // 最新版が未取得なら編集開始時の対象を使う。
        assertEquals("調査担当", archiveConfirmTargetName(null, opened))
    }

    // ---- 必須21：プロンプトまで見比べられ、保留中は入力を保持する ----

    @Test fun roleComparisonLineIncludesSavedPrompt() {
        val before = RoleDto("r1", "役割A", "説明", "プロンプト旧", 0, "t1")
        val after = before.copy(prompt = "プロンプト新", updatedAt = "t2")
        // 名前・説明が同じでも、プロンプトが変われば表示が変わる。
        assertTrue(roleHoldComparisonLine(before) != roleHoldComparisonLine(after))
        assertTrue(roleHoldComparisonLine(after).contains("プロンプト新"))
        val noPrompt = before.copy(prompt = "")
        assertTrue(roleHoldComparisonLine(noPrompt).contains("プロンプト：（なし）"))
    }

    @Test fun roleDialogInputIsKeptWhileRoleHoldExists() {
        // 保留中は通常の追加導線から開き直しても初期化しない。
        assertFalse(shouldResetRoleDialog(hasRoleHold = true))
        // 保留が無ければ従来どおり初期化してよい。
        assertTrue(shouldResetRoleDialog(hasRoleHold = false))
    }
}
