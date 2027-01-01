package dev.hedgetheapp.aichat.ui.settings

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * G 再レビュー第4ラウンド（必須5・15・19・20・21・23・24・26）の回帰テスト。
 * 保留発生前後の取得順序、取得失効時の読み込み終了、停止要求受付から
 * 停止完了までの順序を中心に、純関数・状態遷移で固定する。
 */
class SettingsFixRound4Test {

    private fun member(
        name: String = "old",
        prompt: String? = "A",
        avatar: String? = null,
        providerId: String = "p1",
        providerDisplayName: String = "Provider 1",
        model: String? = null,
        effort: String? = null,
        updatedAt: String = "t1",
    ) = MemberDto(
        id = "m1",
        name = name,
        roleTitle = "",
        roleId = null,
        avatarImageData = avatar,
        iconPresetId = null,
        theme = ThemePref.Automatic,
        providerId = providerId,
        providerDisplayName = providerDisplayName,
        defaultModel = model,
        defaultEffort = effort,
        defaultCustomPrompt = prompt,
        isArchived = false,
        updatedAt = updatedAt,
        effectiveModel = null,
        effectiveEffort = null,
        effectiveCustomPrompt = null,
    )

    private fun draftOf(
        member: MemberDto,
        name: String = member.name,
        prompt: String? = member.defaultCustomPrompt,
        avatar: String? = member.avatarImageData,
        model: String? = member.defaultModel,
        effort: String? = member.defaultEffort,
    ) = MemberDraftSnapshot(
        name = name,
        roleId = member.roleId,
        roleTitle = member.roleTitle,
        avatarImageData = avatar,
        theme = member.theme,
        providerId = member.providerId,
        model = model,
        effort = effort,
        customPrompt = prompt,
    )

    private fun provider(
        id: String = "p2",
        supportsModel: Boolean = true,
        supportsEffort: Boolean = true,
        supportsPrompt: Boolean = true,
        models: List<ProviderModelDto> = emptyList(),
    ) = ProviderDto(
        id = id,
        key = "k-$id",
        displayName = id,
        adapterType = "claude",
        isEnabled = true,
        supportsModelSelection = supportsModel,
        supportsEffortSelection = supportsEffort,
        supportsCustomPrompt = supportsPrompt,
        supportsUsageReporting = false,
        supportsServerSession = false,
        supportsFileInjection = false,
        supportsStreaming = false,
        observedModelOnly = false,
        updatedAt = "t1",
        memberCount = 0,
        models = models,
        jobsQueued = 0,
        jobsRunning = 0,
    )

    private fun modelDto(slug: String, efforts: List<String>? = null) = ProviderModelDto(
        slug = slug,
        displayName = slug,
        allowedEfforts = efforts,
        isDefault = true,
        isEnabled = true,
        sortOrder = 0,
    )

    // ---- 必須5：保留発生前後の取得順序 ----

    @Test fun fetchStartedBeforeHoldDoesNotClearThatHold() {
        // レビュー再現：一覧取得が開始（時刻1）→ その間にメンバー作成が結果不明で
        // 保留発生（時刻2）→ 先行取得が成功しても保留は解除されない。
        val holds = mapOf(WriteHoldTarget.MEMBER to 2L)
        val after = clearVerifiedWriteHolds(
            holds,
            verified = setOf(WriteHoldTarget.MEMBER),
            fetchStartedAt = 1L,
        )
        assertEquals(holds, after)
    }

    @Test fun fetchStartedAfterHoldClearsThatHold() {
        // 保留の発生後に開始した確認取得の成功では解除できる。
        val holds = mapOf(WriteHoldTarget.MEMBER to 1L)
        val after = clearVerifiedWriteHolds(
            holds,
            verified = setOf(WriteHoldTarget.MEMBER),
            fetchStartedAt = 2L,
        )
        assertEquals(emptyMap<WriteHoldTarget, Long>(), after)
    }

    @Test fun rolesRefreshBeforeHoldDoesNotMarkObserved() {
        // Roles 側も同じ順序規則：保留発生（時刻5）前に開始した取得（時刻3）の
        // 成功では「確認できた」にならず、解除導線（releaseHold）は開かない。
        val held = RolesState(loaded = true, loading = true)
            .withWriteResult(ApiResult.Err(HttpKind.UNKNOWN, 0, null), occurredAt = 5L)
        assertTrue(held.writeUncertain)
        val staleFetch = held.withRefreshedRoles(emptyList(), fetchStartedAt = 3L)
        assertTrue(staleFetch.writeUncertain)
        assertFalse(staleFetch.holdObserved)
        assertTrue(staleFetch.releaseHold().writeUncertain)
        // 発生後に開始した取得なら確認済みになり、本人の選択で解除できる。
        val freshFetch = held.withRefreshedRoles(emptyList(), fetchStartedAt = 9L)
        assertTrue(freshFetch.holdObserved)
        assertFalse(freshFetch.releaseHold().writeUncertain)
    }

    // ---- 必須15：アバター画像の比較 ----

    @Test fun doublyChangedAvatarComparesImageDataNotPresence() {
        val original = member(avatar = "data:image/jpeg;base64,AAA")
        val latest = member(avatar = "data:image/jpeg;base64,BBB", updatedAt = "t2")
        val draft = draftOf(original, avatar = "data:image/jpeg;base64,CCC")
        // 双方とも「画像あり」だが中身が違うため競合項目として挙がる。
        assertEquals(
            setOf(MemberDraftField.AVATAR),
            doublyChangedMemberFields(original, draft, latest),
        )
        // 表示文も中身で区別できる。
        assertNotEquals(
            memberFieldValue(MemberDraftField.AVATAR, latest),
            memberDraftFieldValue(MemberDraftField.AVATAR, draft),
        )
        assertTrue(
            memberFieldValue(MemberDraftField.AVATAR, latest).contains("画像あり"),
        )
    }

    @Test fun sameAvatarChangeOnBothSidesIsNotAConflict() {
        val original = member(avatar = "data:image/jpeg;base64,AAA")
        val latest = member(avatar = "data:image/jpeg;base64,BBB", updatedAt = "t2")
        val draft = draftOf(original, avatar = "data:image/jpeg;base64,BBB")
        assertTrue(doublyChangedMemberFields(original, draft, latest).isEmpty())
    }

    @Test fun adoptingLatestAvatarKeepsOtherDraftFields() {
        // 最新画像を採用（下書きのアバターを最新の値へ差し替え）しても、
        // 名前の下書きは残り、PATCH には名前だけが載る。
        val original = member(name = "old", avatar = "data:image/jpeg;base64,AAA")
        val latest = member(
            name = "old",
            avatar = "data:image/jpeg;base64,BBB",
            updatedAt = "t2",
        )
        val draft = draftOf(
            original,
            name = "new",
            avatar = latest.avatarImageData,
        )
        val merged = mergeMemberDraftWithLatest(original, draft, latest)
        assertEquals("new", merged.name)
        assertEquals(latest.avatarImageData, merged.avatarImageData)
        val body = buildMemberBody(
            member = latest,
            name = merged.name,
            roleId = merged.roleId,
            roleTitle = merged.roleTitle,
            avatarImageData = merged.avatarImageData,
            theme = merged.theme,
            providerId = merged.providerId,
            model = merged.model,
            effort = merged.effort,
            customPrompt = merged.customPrompt,
        )
        assertEquals(setOf("name"), body.keys)
        assertEquals(JsonPrimitive("new"), body["name"])
    }

    // ---- 必須19：未送信案内はジョブごとに保持 ----

    @Test fun archiveNoticesAccumulatePerJob() {
        var notices = emptyList<String>()
        notices = appendArchiveNotice(notices, cancelNotSentMessage("ジョブA", "waiting_approval"))
        notices = appendArchiveNotice(notices, cancelNotSentMessage("ジョブB", "completed"))
        assertEquals(2, notices.size)
        assertTrue(notices[0].contains("ジョブA"))
        assertTrue(notices[0].contains("承認待ち"))
        assertTrue(notices[1].contains("ジョブB"))
    }

    // ---- 必須20：停止要求受付から停止完了までの順序 ----

    @Test fun archiveConfirmRequiresVerifiedMemberVersion() {
        // 保護ジョブ確認だけでは確定できない（本体の版確認が必要）。
        assertFalse(
            canConfirmMemberArchive(
                restoring = false,
                protectionLoaded = true,
                targetVerified = false,
                cancelling = false,
            ),
        )
        // 停止完了後の保護確認＋本体確認がそろえば確定できる。
        assertTrue(
            canConfirmMemberArchive(
                restoring = false,
                protectionLoaded = true,
                targetVerified = true,
                cancelling = false,
            ),
        )
        // 個別停止の処理中は確定しない。
        assertFalse(
            canConfirmMemberArchive(
                restoring = false,
                protectionLoaded = true,
                targetVerified = true,
                cancelling = true,
            ),
        )
        // 保護ジョブ確認が未完了なら、本体が最新でも確定しない。
        assertFalse(
            canConfirmMemberArchive(
                restoring = false,
                protectionLoaded = false,
                targetVerified = true,
                cancelling = false,
            ),
        )
        // 復帰は従来どおり保護確認を要求しない。
        assertTrue(
            canConfirmMemberArchive(
                restoring = true,
                protectionLoaded = false,
                targetVerified = false,
                cancelling = false,
            ),
        )
    }

    // ---- 必須23：取得失効・失敗時の読み込み終了 ----

    @Test fun listLoadFailureDuringDisableEndsProtectionLoading() {
        // レビュー再現ケース②：無効化確認の表示中に通常の一覧GETが失敗すると、
        // 確認画面が取得中のまま固まっていた。失敗として終了し、エラーと
        // 再取得導線（protection.error）が出る状態にする。
        val target = provider(id = "p1")
        val state = ProvidersUiState(
            loading = true,
            loaded = true,
            providers = listOf(target),
            disableTarget = target,
            protection = ProviderProtectionUi(loading = true),
        )
        val failed = state.onListLoadFailed(ApiResult.Err(HttpKind.UNKNOWN, 0, null))
        assertFalse(failed.loading)
        assertEquals(false, failed.protection?.loading)
        assertEquals(null, failed.protection?.data)
        assertTrue(failed.protection?.error != null)
        assertFalse(canConfirmDisable(failed))
    }

    @Test fun listLoadFailureWithoutDisableTargetOnlyEndsListLoading() {
        val state = ProvidersUiState(loading = true, loaded = true)
        val failed = state.onListLoadFailed(ApiResult.Err(HttpKind.UNKNOWN, 0, null))
        assertFalse(failed.loading)
        assertEquals(null, failed.protection)
        assertTrue(failed.error != null)
    }

    // ---- 必須24：最新接続先で非対応の下書き項目 ----

    @Test fun unsupportedPromptDetectedWhenProviderDropsSupport() {
        // レビュー再現：Webで接続先が差し替わり、新接続先はカスタムプロンプト
        // 非対応。下書きのプロンプト変更が残っていると保存が400になる。
        val baseline = member(prompt = "A", providerId = "p2")
        val draft = draftOf(baseline, prompt = "B")
        val newProvider = provider(supportsPrompt = false)
        assertEquals(
            setOf(MemberDraftField.PROMPT),
            unsupportedDraftFields(newProvider, draft, baseline),
        )
        // 下書きを最新の値へ戻せば対象から外れる。
        val reverted = draft.copy(customPrompt = baseline.defaultCustomPrompt)
        assertTrue(unsupportedDraftFields(newProvider, reverted, baseline).isEmpty())
        // 対応している接続先では対象にならない。
        assertTrue(
            unsupportedDraftFields(provider(supportsPrompt = true), draft, baseline).isEmpty(),
        )
        // 基準から変更していない項目は PATCH に載らないため対象外。
        val untouched = draftOf(baseline)
        assertTrue(unsupportedDraftFields(newProvider, untouched, baseline).isEmpty())
    }

    @Test fun unsupportedModelAndEffortDetected() {
        val baseline = member(model = "old-model", effort = "high", providerId = "p2")
        val draft = draftOf(baseline, model = "other-model", effort = "low")
        // モデル候補に無い値は非対応。
        val withModels = provider(models = listOf(modelDto("known", listOf("high"))))
        assertTrue(
            MemberDraftField.MODEL in unsupportedDraftFields(withModels, draft, baseline),
        )
        // モデル選択自体が非対応なら、変更したモデル・推論レベルとも対象。
        val noSelection = provider(supportsModel = false, supportsEffort = false)
        assertEquals(
            setOf(MemberDraftField.MODEL, MemberDraftField.EFFORT),
            unsupportedDraftFields(noSelection, draft, baseline),
        )
        // 候補内のモデルと、そのモデルで使える推論レベルなら対象外。
        val okDraft = draftOf(baseline, model = "known", effort = "high")
        assertTrue(unsupportedDraftFields(withModels, okDraft, baseline).isEmpty())
    }

    // ---- 必須26：個別取得の反映順（GenerationGate） ----

    @Test fun memberRowSnapshotGoesStaleAfterNewerFetchOrWrite() {
        val gate = GenerationGate()
        val fetchToken = gate.snapshot()
        assertTrue(gate.isCurrent(fetchToken))
        // 全件取得が始まると、先行する個別取得の結果は一覧へ反映されない。
        gate.begin()
        assertFalse(gate.isCurrent(fetchToken))
        // 書き込み成功による失効でも同様。
        val gate2 = GenerationGate()
        val token2 = gate2.snapshot()
        gate2.invalidate()
        assertFalse(gate2.isCurrent(token2))
        // 失効後に取り直した個別取得は最新の世代で反映できる。
        val token3 = gate2.snapshot()
        assertTrue(gate2.isCurrent(token3))
    }
}
