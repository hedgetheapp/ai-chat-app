package dev.hedgetheapp.aichat.ui.settings

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 必須5（作成結果が不明な場合に重複登録できる）の Roles 側の保留状態遷移。
 * 判定そのものは SettingsApiParseTest の isUncertainWriteError テストが担保し、
 * ここでは Holder が使う純関数の遷移（保留に入る／解ける）を固定する。
 */
class RolesSettingsHolderTest {

    private fun role(id: String, sortOrder: Long) = RoleDto(
        id = id,
        name = id,
        description = "",
        prompt = "",
        sortOrder = sortOrder,
        updatedAt = "2026-12-30T00:00:00.000Z",
    )

    @Test fun uncertainWriteResultHoldsResends() {
        val base = RolesState(loaded = true, loading = false)
        for (kind in listOf(HttpKind.UNKNOWN, HttpKind.SERVER_ERROR, HttpKind.RATE_LIMITED)) {
            val held = base.withWriteResult(ApiResult.Err(kind, 0, null))
            assertTrue("kind=$kind", held.writeUncertain)
        }
    }

    @Test fun definiteRejectionAndSuccessDoNotHold() {
        val base = RolesState(loaded = true, loading = false)
        for (kind in listOf(
            HttpKind.CLIENT_ERROR, HttpKind.CONFLICT, HttpKind.NOT_FOUND,
            HttpKind.FORBIDDEN, HttpKind.AUTH_REQUIRED,
        )) {
            val next = base.withWriteResult(ApiResult.Err(kind, 0, null))
            assertFalse("kind=$kind", next.writeUncertain)
        }
        assertFalse(base.withWriteResult(ApiResult.Ok(Unit, 200)).writeUncertain)
    }

    @Test fun successfulRefreshClearsHoldAndSortsRoles() {
        val held = RolesState(loaded = true, loading = true, writeUncertain = true)
        val refreshed = held.withRefreshedRoles(listOf(role("b", 2), role("a", 1)))
        assertFalse(refreshed.writeUncertain)
        assertTrue(refreshed.loaded)
        assertFalse(refreshed.loading)
        assertEquals(listOf("a", "b"), refreshed.roles.map { it.id })
    }

    @Test fun holdSurvivesUntilRefreshSucceeds() {
        // 保留中に別の確定拒否が来ても保留は解けない（解除は一覧取得成功だけ）。
        val held = RolesState(loaded = true, loading = false, writeUncertain = true)
        val next = held.withWriteResult(ApiResult.Err(HttpKind.CLIENT_ERROR, 400, null))
        assertTrue(next.writeUncertain)
    }
}
