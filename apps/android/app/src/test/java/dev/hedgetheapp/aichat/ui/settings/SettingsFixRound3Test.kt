package dev.hedgetheapp.aichat.ui.settings

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * G 再レビュー第3ラウンド（必須5・15・17・19）の純関数・状態遷移の回帰テスト。
 */
class SettingsFixRound3Test {

    private fun member(
        name: String = "old",
        prompt: String? = "A",
        updatedAt: String = "t1",
    ) = MemberDto(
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
        defaultCustomPrompt = prompt,
        isArchived = false,
        updatedAt = updatedAt,
        effectiveModel = null,
        effectiveEffort = null,
        effectiveCustomPrompt = null,
    )

    private fun draftOf(member: MemberDto, name: String = member.name, prompt: String? = member.defaultCustomPrompt) =
        MemberDraftSnapshot(
            name = name,
            roleId = member.roleId,
            roleTitle = member.roleTitle,
            avatarImageData = member.avatarImageData,
            theme = member.theme,
            providerId = member.providerId,
            model = member.defaultModel,
            effort = member.defaultEffort,
            customPrompt = prompt,
        )

    private fun bodyFor(baseline: MemberDto, draft: MemberDraftSnapshot): JsonObject =
        buildMemberBody(
            member = baseline,
            name = draft.name,
            roleId = draft.roleId,
            roleTitle = draft.roleTitle,
            avatarImageData = draft.avatarImageData,
            theme = draft.theme,
            providerId = draft.providerId,
            model = draft.model,
            effort = draft.effort,
            customPrompt = draft.customPrompt,
        )

    private fun provider(id: String, enabled: Boolean, updatedAt: String = "t1") = ProviderDto(
        id = id,
        key = "k-$id",
        displayName = id,
        adapterType = "codex",
        isEnabled = enabled,
        supportsModelSelection = false,
        supportsEffortSelection = false,
        supportsCustomPrompt = false,
        supportsUsageReporting = false,
        supportsServerSession = false,
        supportsFileInjection = false,
        supportsStreaming = false,
        observedModelOnly = false,
        updatedAt = updatedAt,
        memberCount = 0,
        models = emptyList(),
        jobsQueued = 0,
        jobsRunning = 0,
    )

    // 必須5：保留対象の取り違え。役割側の再取得成功ではメンバー作成の保留は解けない。
    // 保留はすべて取得開始（fetchStartedAt=10）より前に発生したものとして固定する。
    @Test fun roleRefreshDoesNotClearMemberHold() {
        val both = mapOf(WriteHoldTarget.MEMBER to 1L, WriteHoldTarget.ROLE to 2L)
        assertEquals(
            mapOf(WriteHoldTarget.MEMBER to 1L),
            clearVerifiedWriteHolds(both, setOf(WriteHoldTarget.ROLE), fetchStartedAt = 10L),
        )
        assertEquals(
            mapOf(WriteHoldTarget.ROLE to 2L),
            clearVerifiedWriteHolds(both, setOf(WriteHoldTarget.MEMBER), fetchStartedAt = 10L),
        )
        assertEquals(
            emptyMap<WriteHoldTarget, Long>(),
            clearVerifiedWriteHolds(both, both.keys, fetchStartedAt = 10L),
        )
        // 対象が1つだけの保留は、もう一方の確認では一切変わらない。
        assertEquals(
            mapOf(WriteHoldTarget.MEMBER to 1L),
            clearVerifiedWriteHolds(
                mapOf(WriteHoldTarget.MEMBER to 1L),
                setOf(WriteHoldTarget.ROLE),
                fetchStartedAt = 10L,
            ),
        )
    }

    // 必須15：競合後に「最新を基準に編集を続ける」と、未編集項目は最新値になり
    // PATCH に含まれない（レビュー再現表：競合前 {"name":"new"} が維持される）。
    @Test fun mergeKeepsOnlyEditedFieldsInPatch() {
        val original = member(name = "old", prompt = "A", updatedAt = "t1")
        val latest = member(name = "old", prompt = "B", updatedAt = "t2")
        val draft = draftOf(original, name = "new") // 名前だけ編集、プロンプトは未編集
        val merged = mergeMemberDraftWithLatest(original, draft, latest)
        assertEquals("new", merged.name)
        assertEquals("B", merged.customPrompt)
        val body = bodyFor(latest, merged)
        assertEquals(setOf("name"), body.keys)
        assertEquals(JsonPrimitive("new"), body["name"])
        // 双方変更でないので比較対象は空。
        assertTrue(doublyChangedMemberFields(original, draft, latest).isEmpty())
    }

    // 必須15：双方で変更した項目は下書きが残り、比較対象として挙がる。
    @Test fun mergeKeepsDraftForDoublyChangedFields() {
        val original = member(prompt = "A", updatedAt = "t1")
        val latest = member(prompt = "B", updatedAt = "t2")
        val draft = draftOf(original, prompt = "C")
        assertEquals(
            setOf(MemberDraftField.PROMPT),
            doublyChangedMemberFields(original, draft, latest),
        )
        val merged = mergeMemberDraftWithLatest(original, draft, latest)
        assertEquals("C", merged.customPrompt)
        val body = bodyFor(latest, merged)
        assertEquals(JsonPrimitive("C"), body["default_custom_prompt"])
    }

    // 必須17：接続一覧の取得失敗は確認失敗。古い保護結果では再確定できない。
    @Test fun protectionProviderListFailureBlocksConfirm() {
        val target = provider("p1", enabled = true)
        val state = ProvidersUiState(
            providers = listOf(target),
            disableTarget = target,
            protection = ProviderProtectionUi(
                loading = false,
                data = ProtectionDto(1, 0, emptyList()),
            ),
        )
        assertTrue(canConfirmDisable(state))
        val failed = state.onProtectionProviderListFailed("取得失敗")
        assertEquals(null, failed.protection?.data)
        assertEquals("取得失敗", failed.protection?.error)
        assertFalse(failed.protection?.loading ?: true)
        assertFalse(canConfirmDisable(failed))
        // 対象の接続表示は古いまま（有効）だが、確定導線だけが閉じる。
        assertEquals(target, failed.disableTarget)
    }

    // 必須19：未送信の案内は、行が消えても内容だけで結果と変化後の状態が分かる。
    @Test fun cancelNotSentMessageCarriesResultAndFreshStatus() {
        val message = cancelNotSentMessage("ジョブX", "waiting_approval")
        assertTrue(message.contains("ジョブX"))
        assertTrue(message.contains("承認待ち"))
        assertTrue(message.contains("送信していません"))
    }
}
