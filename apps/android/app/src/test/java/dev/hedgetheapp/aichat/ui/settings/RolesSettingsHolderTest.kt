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

    @Test fun successfulRefreshMarksHoldObservedAndSortsRoles() {
        // 必須21：一覧取得の成功は「確認できた」記録まで。保留は解除されない。
        val held = RolesState(loaded = true, loading = true, writeUncertain = true)
        val refreshed = held.withRefreshedRoles(listOf(role("b", 2), role("a", 1)))
        assertTrue(refreshed.writeUncertain)
        assertTrue(refreshed.holdObserved)
        assertTrue(refreshed.loaded)
        assertFalse(refreshed.loading)
        assertEquals(listOf("a", "b"), refreshed.roles.map { it.id })
        // 本人が破棄を選んで初めて保留が解ける。
        val released = refreshed.releaseHold()
        assertFalse(released.writeUncertain)
        assertFalse(released.holdObserved)
    }

    @Test fun holdSurvivesUntilRefreshSucceeds() {
        // 保留中に別の確定拒否が来ても保留は解けない（解除は一覧取得成功だけ）。
        val held = RolesState(loaded = true, loading = false, writeUncertain = true)
        val next = held.withWriteResult(ApiResult.Err(HttpKind.CLIENT_ERROR, 400, null))
        assertTrue(next.writeUncertain)
    }

    @Test fun refreshAfterHoldKeepsInputUntilUserChoosesDiscard() {
        // 必須21（第3ラウンドで必須5の扱いを更新）：一覧確認と入力破棄を分離する。
        // 取得成功だけでは入力を破棄せず保留も解けない（直接再送は引き続き禁止）。
        // 本人が「破棄して編集を再開」を選んだ時だけ入力が破棄され保留が解ける。
        val held = RolesState(
            loaded = true,
            loading = true,
            writeUncertain = true,
            editor = RoleEdit(null, "新しい役割", "説明", "プロンプト"),
            editorError = "通信の成否を確認できません",
        )
        val refreshed = held.withRefreshedRoles(listOf(role("created", 0)))
        assertTrue(refreshed.writeUncertain)
        assertTrue(refreshed.holdObserved)
        assertEquals("新しい役割", refreshed.editor?.name)
        assertEquals("プロンプト", refreshed.editor?.prompt)
        assertEquals(listOf("created"), refreshed.roles.map { it.id })
        // 確認前の releaseHold は無効。
        assertTrue(held.releaseHold().writeUncertain)
        assertEquals("新しい役割", held.releaseHold().editor?.name)
        val released = refreshed.releaseHold()
        assertFalse(released.writeUncertain)
        assertEquals(null, released.editor)
        assertEquals(null, released.editorError)
    }

    @Test fun refreshWithoutHoldKeepsEditor() {
        val editing = RolesState(
            loaded = true,
            loading = true,
            editor = RoleEdit("a", "A", "", ""),
        )
        val refreshed = editing.withRefreshedRoles(listOf(role("a", 0)))
        assertEquals("a", refreshed.editor?.id)
    }

    // 必須16：同順位を含む一覧での移動計画。
    @Test fun movePlanSwapsWhenBothSortOrdersAreUnique() {
        val roles = listOf(role("a", 0), role("b", 1), role("c", 2))
        assertEquals(
            listOf("a" to 1L, "b" to 0L),
            roleMovePlan(roles, from = 0, delta = 1),
        )
    }

    @Test fun movePlanRenumbersWhenNeighborSortOrderIsShared() {
        // レビュー再現例：C(0) A(1) B(1) で C を1回下げると A C B になる。
        // 単純交換では B まで巻き込んで A B C になってしまう。
        val roles = listOf(role("c", 0), role("a", 1), role("b", 1))
        val plan = roleMovePlan(roles, from = 0, delta = 1)!!
        val after = roles.map { r -> r.copy(sortOrder = plan.toMap()[r.id] ?: r.sortOrder) }
            .sortedWith(compareBy({ it.sortOrder }, { it.id }))
        assertEquals(listOf("a", "c", "b"), after.map { it.id })
    }

    @Test fun movePlanRenumbersWhenOwnSortOrderIsShared() {
        // 自分の順位を別の役割が共有している場合も交換では保証できない。
        val roles = listOf(role("a", 1), role("b", 1), role("c", 2))
        val plan = roleMovePlan(roles, from = 1, delta = 1)!!
        val after = roles.map { r -> r.copy(sortOrder = plan.toMap()[r.id] ?: r.sortOrder) }
            .sortedWith(compareBy({ it.sortOrder }, { it.id }))
        assertEquals(listOf("a", "c", "b"), after.map { it.id })
    }

    @Test fun movePlanRenumbersForEqualSortOrders() {
        val roles = listOf(role("a", 1), role("b", 1))
        val plan = roleMovePlan(roles, from = 0, delta = 1)!!
        val after = roles.map { r -> r.copy(sortOrder = plan.toMap()[r.id] ?: r.sortOrder) }
            .sortedWith(compareBy({ it.sortOrder }, { it.id }))
        assertEquals(listOf("b", "a"), after.map { it.id })
    }
}
