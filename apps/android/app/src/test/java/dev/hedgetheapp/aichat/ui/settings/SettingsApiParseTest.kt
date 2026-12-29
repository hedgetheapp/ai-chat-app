package dev.hedgetheapp.aichat.ui.settings

import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsApiParseTest {
    private fun json(text: String) = Json.parseToJsonElement(text)

    @Test fun automaticThemeKeyMatchesWebAssignment() {
        // Web member-theme-color.test: "A" -> blue (65 % 5 = 0), "B" -> green, "あ" -> green.
        assertEquals("blue", automaticThemeKey("A"))
        assertEquals("green", automaticThemeKey("B"))
        assertEquals("green", automaticThemeKey("あ"))
        assertEquals("blue", automaticThemeKey(""))
    }

    @Test fun roleParsesAndRejectsMalformedRows() {
        val role = parseRoleDto(json("""{"id":"r1","name":"設計","description":"d","prompt":"p","sort_order":3,"created_at":"2026-12-26T00:00:00.000Z","updated_at":"2026-12-26T00:01:00.000Z"}"""))
        assertEquals(RoleDto("r1", "設計", "d", "p", 3L, "2026-12-26T00:01:00.000Z"), role)
        assertNull(parseRoleDto(json("""{"id":"r1","name":" ","description":"","prompt":"","sort_order":3,"created_at":"x","updated_at":"y"}""")))
        assertNull(parseRoleDto(json("""{"id":"r1","name":"設計","description":"","prompt":"","sort_order":1.5,"created_at":"x","updated_at":"y"}""")))
        assertNull(parseRoleDto(json("""{"id":"r1","name":"設計","description":"","prompt":"","sort_order":3,"created_at":"x"}""")))
    }

    @Test fun providerParsesFlagsModelsAndJobs() {
        val provider = parseProviderDto(json("""
            {"id":"p1","provider_key":"codex","display_name":"Codex","adapter_type":"codex",
             "is_enabled":1,"supports_model_selection":1,"supports_effort_selection":0,
             "supports_custom_prompt":1,"supports_usage_reporting":0,"supports_server_session":0,
             "supports_file_injection":0,"supports_streaming":1,"observed_model_only":0,
             "capabilities_meta_json":null,"updated_at":"2026-12-26T00:00:00.000Z","member_count":2,
             "models":[{"model_slug":"m1","display_name":"M1","allowed_efforts_json":["low","high"],
               "is_default":1,"is_enabled":1,"sort_order":0}],
             "jobs":{"queued":3,"running":1}}
        """.trimIndent()))
        assertTrue(provider != null)
        assertEquals(true, provider!!.isEnabled)
        assertEquals(false, provider.supportsEffortSelection)
        assertEquals(2, provider.memberCount)
        assertEquals(listOf("low", "high"), provider.models.single().allowedEfforts)
        assertEquals(3, provider.jobsQueued)
        assertEquals(1, provider.jobsRunning)
        // A boolean flag encoded as a JSON boolean is not the wire contract (0/1 only).
        assertNull(parseProviderDto(json("""{"id":"p1","provider_key":"k","display_name":"K","adapter_type":"a","is_enabled":true,"supports_model_selection":1,"supports_effort_selection":1,"supports_custom_prompt":1,"supports_usage_reporting":1,"supports_server_session":1,"supports_file_injection":1,"supports_streaming":1,"observed_model_only":1,"capabilities_meta_json":null,"updated_at":"t","member_count":0,"models":[],"jobs":{"queued":0,"running":0}}""")))
    }

    @Test fun memberThemeVariantsFollowTheWireContract() {
        fun member(theme: String) = parseSettingsMember(json("""
            {"id":"m1","name":"たわし","role_title":"","role_id":null,"avatar_image_data":null,
             "icon_preset_id":null,"theme_color":$theme,"provider_id":"p1","provider_display_name":"Codex",
             "default_model":null,"default_effort":null,"default_custom_prompt":null,"is_archived":0,
             "updated_at":"2026-12-26T00:00:00.000Z",
             "effective_settings":{"model":"m1","effort":null,"custom_prompt":null,"adjustments":[]}}
        """.trimIndent()))
        assertEquals(ThemePref.Automatic, member("null")!!.theme)
        assertEquals(ThemePref.Palette("rose"), member("\"rose\"")!!.theme)
        assertEquals(ThemePref.Hex("#12aB34"), member("\"#12aB34\"")!!.theme)
        assertEquals(ThemePref.Unknown, member("\"chartreuse\"")!!.theme)
        assertEquals("m1", member("null")!!.effectiveModel)
        assertNull(member("null")!!.effectiveEffort)
    }

    @Test fun protectionRequiresCountConsistency() {
        val ok = parseProtection(json("""
            {"counts":{"queued":1,"working":1},"jobs":[
              {"id":"j1","title":"t1","target_member_name":"a","project_name":null,"status":"queued","created_at":"2026-12-26T00:00:00.000Z","started_at":null},
              {"id":"j2","title":"t2","target_member_name":"b","project_name":"P","status":"running","created_at":"2026-12-26T00:00:00.000Z","started_at":"2026-12-26T00:01:00.000Z"}]}
        """.trimIndent()))
        assertEquals(2, ok!!.jobs.size)
        assertEquals(1, ok.queued)
        // counts say 2 queued but only one queued row: not a trustworthy snapshot.
        assertNull(parseProtection(json("""
            {"counts":{"queued":2,"working":0},"jobs":[
              {"id":"j1","title":"t1","target_member_name":"a","project_name":null,"status":"queued","created_at":"2026-12-26T00:00:00.000Z","started_at":null}]}
        """.trimIndent())))
    }

    @Test fun roleSortOrderKeepsWorkerSafeIntegerRange() {
        fun roleWith(sortOrder: String) = parseRoleDto(json(
            """{"id":"r1","name":"設計","description":"","prompt":"","sort_order":$sortOrder,"updated_at":"t"}"""
        ))
        // Values beyond Int (e.g. 9999999999 to pin a role to the end in Web)
        // are valid for the Worker and must not reject the whole role list.
        assertEquals(9_999_999_999L, roleWith("9999999999")!!.sortOrder)
        assertEquals(MAX_SAFE_INTEGER, roleWith("9007199254740991")!!.sortOrder)
        assertEquals(-MAX_SAFE_INTEGER, roleWith("-9007199254740991")!!.sortOrder)
        // Outside Number.isSafeInteger the Worker itself rejects the value.
        assertNull(roleWith("9007199254740992"))
        assertNull(roleWith("-9007199254740992"))
        assertNull(roleWith("99999999999999999999"))
        assertNull(roleWith("1.5"))
        assertNull(roleWith("\"3\""))
    }

    @Test fun memberAdjustmentsAreParsedWithWebReasonTexts() {
        val member = parseSettingsMember(json("""
            {"id":"m1","name":"たわし","role_title":"","role_id":null,"avatar_image_data":null,
             "icon_preset_id":null,"theme_color":null,"provider_id":"p1","provider_display_name":"Codex",
             "default_model":"old","default_effort":"high","default_custom_prompt":null,"is_archived":0,
             "updated_at":"2026-12-26T00:00:00.000Z",
             "effective_settings":{"model":null,"effort":null,"custom_prompt":null,"adjustments":[
               {"field":"model","reason":"default_model_not_unique","savedValue":null},
               {"field":"effort","reason":"no_explicit_efforts","savedValue":"high"},
               {"field":"effort","reason":"invalid_allowed_efforts","savedValue":"high"}]}}
        """.trimIndent()))
        assertTrue(member != null)
        assertEquals(3, member!!.effectiveAdjustments.size)
        assertEquals(
            EffectiveAdjustmentDto("model", "default_model_not_unique", null),
            member.effectiveAdjustments[0],
        )
        assertEquals("既定モデルを特定できません", settingsReasonText("default_model_not_unique"))
        assertEquals("推論レベルの候補がありません", settingsReasonText("no_explicit_efforts"))
        assertEquals("推論レベルの候補を確認できません", settingsReasonText("invalid_allowed_efforts"))
        assertEquals("モデル", adjustmentFieldLabel("model"))
        assertEquals("推論レベル", adjustmentFieldLabel("effort"))
        // A malformed adjustment must not be silently dropped.
        assertNull(parseSettingsMember(json("""
            {"id":"m1","name":"たわし","role_title":"","role_id":null,"avatar_image_data":null,
             "icon_preset_id":null,"theme_color":null,"provider_id":"p1","provider_display_name":"Codex",
             "default_model":null,"default_effort":null,"default_custom_prompt":null,"is_archived":0,
             "updated_at":"2026-12-26T00:00:00.000Z",
             "effective_settings":{"model":null,"effort":null,"custom_prompt":null,"adjustments":[
               {"field":"effort","savedValue":"high"}]}}
        """.trimIndent())))
    }

    @Test fun uncertainWriteErrorsExcludeDefiniteRejections() {
        assertTrue(isUncertainWriteError(ApiResult.Err(HttpKind.UNKNOWN, 0, null)))
        assertTrue(isUncertainWriteError(ApiResult.Err(HttpKind.SERVER_ERROR, 500, null)))
        assertTrue(isUncertainWriteError(ApiResult.Err(HttpKind.RATE_LIMITED, 429, null)))
        assertTrue(!isUncertainWriteError(ApiResult.Err(HttpKind.CLIENT_ERROR, 400, null)))
        assertTrue(!isUncertainWriteError(ApiResult.Err(HttpKind.CONFLICT, 409, null)))
        assertTrue(!isUncertainWriteError(ApiResult.Err(HttpKind.NOT_FOUND, 404, null)))
        assertTrue(!isUncertainWriteError(ApiResult.Err(HttpKind.FORBIDDEN, 403, null)))
        assertTrue(!isUncertainWriteError(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)))
    }

    @Test fun memberSaveBaselineDetectsConcurrentChanges() {
        fun member(updatedAt: String, providerId: String, archived: Boolean) = parseSettingsMember(json("""
            {"id":"m1","name":"たわし","role_title":"","role_id":null,"avatar_image_data":null,
             "icon_preset_id":null,"theme_color":null,"provider_id":"$providerId","provider_display_name":"Codex",
             "default_model":null,"default_effort":null,"default_custom_prompt":null,
             "is_archived":${if (archived) 1 else 0},
             "updated_at":"$updatedAt",
             "effective_settings":{"model":null,"effort":null,"custom_prompt":null,"adjustments":[]}}
        """.trimIndent()))!!
        val baseline = member("2026-12-26T00:00:00.000Z", "p1", false)
        assertTrue(!memberSaveBaselineChanged(baseline, member("2026-12-26T00:00:00.000Z", "p1", false)))
        assertTrue(memberSaveBaselineChanged(baseline, member("2026-12-26T00:01:00.000Z", "p1", false)))
        assertTrue(memberSaveBaselineChanged(baseline, member("2026-12-26T00:00:00.000Z", "p2", false)))
        assertTrue(memberSaveBaselineChanged(baseline, member("2026-12-26T00:00:00.000Z", "p1", true)))
    }

    @Test fun promptIsDroppedWhenProviderLosesCustomPromptSupport() {
        fun provider(supportsCustomPrompt: Boolean) = parseProviderDto(json("""
            {"id":"p1","provider_key":"k","display_name":"K","adapter_type":"a",
             "is_enabled":1,"supports_model_selection":1,"supports_effort_selection":1,
             "supports_custom_prompt":${if (supportsCustomPrompt) 1 else 0},
             "supports_usage_reporting":0,"supports_server_session":0,"supports_file_injection":0,
             "supports_streaming":1,"observed_model_only":0,"capabilities_meta_json":null,
             "updated_at":"t","member_count":0,"models":[],"jobs":{"queued":0,"running":0}}
        """.trimIndent()))!!
        assertNull(promptForProviderChange("下書き", provider(false)))
        assertEquals("下書き", promptForProviderChange("下書き", provider(true)))
        assertEquals("下書き", promptForProviderChange("下書き", null))
        assertNull(promptForProviderChange(null, provider(false)))
    }

    @Test fun cancelJobReceiptParsesWorkerResponses() {
        // queued は即時 cancelled、lease 付き running は cancel_requested で返る（Worker cancel.ts）。
        assertEquals(
            CancelJobReceiptDto("cancelled", false),
            parseCancelJobReceipt(json("""{"status":"cancelled"}""")),
        )
        assertEquals(
            CancelJobReceiptDto("running", true),
            parseCancelJobReceipt(json("""{"status":"running","cancel_requested":true}""")),
        )
        assertNull(parseCancelJobReceipt(json("""{"status":"bogus"}""")))
        assertNull(parseCancelJobReceipt(json("""{"status":"running","cancel_requested":1}""")))
        assertNull(parseCancelJobReceipt(json("""{"cancel_requested":true}""")))
    }

    @Test fun onlyAuthRequiredCountsAsSessionExpired() {
        assertTrue(isSessionExpiredError(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)))
        // 403 (Cloudflare Access 等のアクセス拒否) を期限切れとして扱わない。
        assertFalse(isSessionExpiredError(ApiResult.Err(HttpKind.FORBIDDEN, 403, null)))
        assertFalse(isSessionExpiredError(ApiResult.Err(HttpKind.UNKNOWN, 0, null)))
    }

    @Test fun providerEnabledResultReplacesOnlyTheTargetRow() {
        fun provider(id: String, enabled: Boolean, updatedAt: String) = ProviderDto(
            id = id, key = "k$id", displayName = id, adapterType = "a",
            isEnabled = enabled,
            supportsModelSelection = false, supportsEffortSelection = false,
            supportsCustomPrompt = false, supportsUsageReporting = false,
            supportsServerSession = false, supportsFileInjection = false,
            supportsStreaming = false, observedModelOnly = false,
            updatedAt = updatedAt, memberCount = 0, models = emptyList(),
            jobsQueued = 0, jobsRunning = 0,
        )
        val before = listOf(provider("p1", true, "t1"), provider("p2", true, "t2"))
        // POST 成功直後の一覧 GET が失敗しても、対象行は検証済み応答の状態になる。
        val after = applyProviderEnabledResult(before, provider("p1", false, "t3"))
        assertEquals(false, after[0].isEnabled)
        assertEquals("t3", after[0].updatedAt)
        assertEquals(before[1], after[1])
    }

    @Test fun roleMovePlanSwapsDistinctSortOrders() {
        fun role(id: String, sortOrder: Long) =
            RoleDto(id, id, "", "", sortOrder, "2026-12-26T00:00:00.000Z")
        val roles = listOf(role("r1", 10), role("r2", 20), role("r3", 30))
        assertEquals(listOf("r1" to 20L, "r2" to 10L), roleMovePlan(roles, 0, 1))
        assertEquals(listOf("r2" to 10L, "r1" to 20L), roleMovePlan(roles, 1, -1))
        assertNull(roleMovePlan(roles, 0, -1))
        assertNull(roleMovePlan(roles, 2, 1))
    }

    @Test fun roleMovePlanRenumbersWhenSortOrdersTie() {
        fun role(id: String, sortOrder: Long) =
            RoleDto(id, id, "", "", sortOrder, "2026-12-26T00:00:00.000Z")
        // 同順位では交換が無意味なので、移動後の並び全体へ連番を付け直す。
        val tied = listOf(role("r1", 5), role("r2", 5), role("r3", 9))
        assertEquals(
            listOf("r2" to 0L, "r1" to 1L, "r3" to 2L),
            roleMovePlan(tied, 0, 1),
        )
        // 交換の1件目だけ成功して同値が残った状態からも、再度の移動で復旧計画が立つ。
        val halfSwapped = listOf(role("r1", 20), role("r2", 20), role("r3", 30))
        val plan = roleMovePlan(halfSwapped, 0, 1)
        assertEquals(listOf("r2" to 0L, "r1" to 1L, "r3" to 2L), plan)
        // 計画を全件適用した後の sort_order は全て相異なる（順序が確定する）。
        val applied = halfSwapped.map { r -> plan!!.toMap()[r.id]?.let { r.copy(sortOrder = it) } ?: r }
        assertEquals(listOf(1L, 0L, 2L), applied.map { it.sortOrder })
        assertEquals(applied.map { it.sortOrder }.distinct().size, applied.size)
    }

    @Test fun errorMessagesAreContextFreeAndSpecific() {
        assertEquals("セッションの有効期限が切れました",
            settingsErrorMessage(ApiResult.Err(HttpKind.AUTH_REQUIRED, 401, null)))
        // 403 is not a session expiry and must not be reported as one.
        assertEquals("このアカウントでは利用できません",
            settingsErrorMessage(ApiResult.Err(HttpKind.FORBIDDEN, 403, null)))
        assertEquals("別の操作で状態が変更されました。最新の内容を確認してください",
            settingsErrorMessage(ApiResult.Err(HttpKind.CONFLICT, 409, null)))
        assertEquals("保存できませんでした：このモデルは現在無効です",
            settingsErrorMessage(ApiResult.Err(HttpKind.CLIENT_ERROR, 400,
                """{"error":"validation_error","details":[{"field":"default_model","reason":"model_unavailable"}]}""")))
        assertEquals("保存できませんでした：入力内容を確認してください",
            settingsErrorMessage(ApiResult.Err(HttpKind.CLIENT_ERROR, 400, """{"error":"other"}""")))
    }
}
