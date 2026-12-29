package dev.hedgetheapp.aichat.ui.settings

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * G 再レビュー第2ラウンド（必須2・12・13・14・17）の純関数・状態遷移の回帰テスト。
 */
class SettingsFixRound2Test {

    private fun json(text: String) = Json.parseToJsonElement(text)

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

    // 必須2：取得世代が進んだ古い結果は、現在の確認操作の結果として採用できない。
    @Test fun generationGateRejectsStaleTokens() {
        val gate = GenerationGate()
        val first = gate.begin()
        assertTrue(gate.isCurrent(first))
        gate.invalidate()
        assertFalse(gate.isCurrent(first))
        val second = gate.begin()
        assertTrue(gate.isCurrent(second))
        assertFalse(gate.isCurrent(first))
    }

    // 必須14：書き込み開始前の取得失敗は結果不明の保留に入らない。
    @Test fun holdAppliesOnlyAfterWriteStarted() {
        val uncertain = ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        assertFalse(writeHoldApplies(uncertain, writeStarted = false))
        assertTrue(writeHoldApplies(uncertain, writeStarted = true))
        assertTrue(
            writeHoldApplies(
                ApiResult.Err(HttpKind.SERVER_ERROR, 500, null),
                writeStarted = true,
            ),
        )
        // 確定した拒否は書き込み開始後でも保留に入らない。
        assertFalse(
            writeHoldApplies(
                ApiResult.Err(HttpKind.CLIENT_ERROR, 400, null),
                writeStarted = true,
            ),
        )
        assertFalse(writeHoldApplies(ApiResult.Ok(Unit, 200), writeStarted = true))
    }

    // 必須12：送信直前確認に使うジョブ詳細のパース。
    @Test fun parseJobStatusReadsDetailJob() {
        assertEquals(
            "waiting_approval",
            parseJobStatus(json("""{"job":{"id":"j1","status":"waiting_approval"}}"""), "j1"),
        )
        assertEquals(
            "running",
            parseJobStatus(json("""{"job":{"id":"j1","status":"running"}}"""), "j1"),
        )
        // 別ジョブの詳細や未知の状態は確認できたことにしない。
        assertNull(parseJobStatus(json("""{"job":{"id":"j2","status":"running"}}"""), "j1"))
        assertNull(parseJobStatus(json("""{"job":{"id":"j1","status":"bogus"}}"""), "j1"))
        assertNull(parseJobStatus(json("""{"job":{"id":"j1"}}"""), "j1"))
        assertNull(parseJobStatus(json("""{}"""), "j1"))
    }

    // 必須13：個別取消の処理中は無効化を確定できない。
    @Test fun confirmDisableBlockedWhileJobCancelInFlight() {
        val target = provider("p1", enabled = true)
        val ready = ProvidersUiState(
            disableTarget = target,
            protection = ProviderProtectionUi(loading = false, data = ProtectionDto(0, 0, emptyList())),
        )
        assertTrue(canConfirmDisable(ready))
        assertFalse(canConfirmDisable(ready.copy(cancellingJobs = setOf("j1"))))
        assertFalse(canConfirmDisable(ready.copy(disableSubmitting = true)))
        assertFalse(canConfirmDisable(ready.copy(protection = ProviderProtectionUi(loading = true))))
        assertFalse(canConfirmDisable(ready.copy(disableTarget = null)))
    }

    // 必須17：再取得で接続本体の状態も更新され、既に無効なら確認操作を終了する。
    @Test fun providerRefreshClosesConfirmationWhenAlreadyDisabled() {
        val target = provider("p1", enabled = true, updatedAt = "t1")
        val state = ProvidersUiState(
            providers = listOf(target),
            disableTarget = target,
            protection = ProviderProtectionUi(loading = false, data = ProtectionDto(1, 0, emptyList())),
            cancellingJobs = setOf("j1"),
            jobErrors = mapOf("j1" to "失敗"),
        )
        val next = state.applyProviderListRefresh(listOf(provider("p1", enabled = false, updatedAt = "t2")))
        assertEquals(null, next.disableTarget)
        assertEquals(null, next.protection)
        assertTrue(next.cancellingJobs.isEmpty())
        assertTrue(next.jobErrors.isEmpty())
        assertFalse(next.providers.single().isEnabled)
        assertEquals("t2", next.providers.single().updatedAt)
        assertEquals("この接続は既に無効になっています", next.notice)
        assertFalse(next.noticeFailed)
    }

    @Test fun providerRefreshUpdatesTargetWhenStillEnabled() {
        val target = provider("p1", enabled = true, updatedAt = "t1")
        val protection = ProviderProtectionUi(loading = false, data = ProtectionDto(0, 0, emptyList()))
        val state = ProvidersUiState(
            providers = listOf(target),
            disableTarget = target,
            protection = protection,
        )
        val next = state.applyProviderListRefresh(listOf(provider("p1", enabled = true, updatedAt = "t2")))
        assertEquals("t2", next.disableTarget?.updatedAt)
        assertEquals(protection, next.protection)
        assertEquals("t2", next.providers.single().updatedAt)
    }
}
