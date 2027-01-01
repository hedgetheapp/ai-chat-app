package dev.hedgetheapp.aichat.ui.settings

import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import java.net.URLEncoder
import java.time.OffsetDateTime
import java.time.format.DateTimeParseException
import kotlin.math.floor
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal data class RoleDto(
    val id: String,
    val name: String,
    val description: String,
    val prompt: String,
    val sortOrder: Long,
    val updatedAt: String,
)

internal data class EffectiveAdjustmentDto(
    val field: String,
    val reason: String,
    val savedValue: String?,
)

internal data class ProviderModelDto(
    val slug: String,
    val displayName: String,
    val allowedEfforts: List<String>?,
    val isDefault: Boolean,
    val isEnabled: Boolean,
    val sortOrder: Int,
)

internal data class ProviderDto(
    val id: String,
    val key: String,
    val displayName: String,
    val adapterType: String,
    val isEnabled: Boolean,
    val supportsModelSelection: Boolean,
    val supportsEffortSelection: Boolean,
    val supportsCustomPrompt: Boolean,
    val supportsUsageReporting: Boolean,
    val supportsServerSession: Boolean,
    val supportsFileInjection: Boolean,
    val supportsStreaming: Boolean,
    val observedModelOnly: Boolean,
    val updatedAt: String,
    val memberCount: Int,
    val models: List<ProviderModelDto>,
    val jobsQueued: Int,
    val jobsRunning: Int,
)

internal data class MemberDto(
    val id: String,
    val name: String,
    val roleTitle: String,
    val roleId: String?,
    val avatarImageData: String?,
    val iconPresetId: String?,
    val theme: ThemePref,
    val providerId: String,
    val providerDisplayName: String,
    val defaultModel: String?,
    val defaultEffort: String?,
    val defaultCustomPrompt: String?,
    val isArchived: Boolean,
    val updatedAt: String,
    val effectiveModel: String?,
    val effectiveEffort: String?,
    val effectiveCustomPrompt: String?,
    val effectiveAdjustments: List<EffectiveAdjustmentDto> = emptyList(),
)

internal data class ConnectionCheckDto(
    val providerId: String,
    val outcomeOk: Boolean,
    val reason: String,
    val checkedAt: String,
)

internal data class ProtectionJobDto(
    val id: String,
    val title: String,
    val targetMemberName: String,
    val projectName: String?,
    val status: String,
    val createdAt: String,
    val startedAt: String?,
)

internal data class ProtectionDto(
    val queued: Int,
    val working: Int,
    val jobs: List<ProtectionJobDto>,
)

/** Worker `POST /api/v1/jobs/:id/cancel` の受付票（Web cancelJobApi と同じ契約）。 */
internal data class CancelJobReceiptDto(
    val status: String,
    val cancelRequested: Boolean,
)

private val jobStatuses = setOf(
    "queued", "running", "handoff", "waiting_approval", "manual_review",
    "unresumable", "failed", "completed", "cancelled",
)

internal fun parseCancelJobReceipt(raw: JsonElement): CancelJobReceiptDto? {
    val obj = raw as? JsonObject ?: return null
    val status = obj["status"].wireString() ?: return null
    if (status !in jobStatuses) return null
    val requested = if (obj.containsKey("cancel_requested")) {
        obj["cancel_requested"].wireBooleanLiteral() ?: return null
    } else {
        false
    }
    return CancelJobReceiptDto(status, requested)
}

/** ジョブ詳細 GET（Board の JobDetail と同じ Worker ルート）から対象ジョブの現在状態だけを取り出す。 */
internal fun parseJobStatus(raw: JsonElement, expectedJobId: String): String? {
    val job = (raw as? JsonObject)?.get("job") as? JsonObject ?: return null
    if (job["id"].wireId() != expectedJobId) return null
    val status = job["status"].wireString() ?: return null
    return status.takeIf { it in jobStatuses }
}

/**
 * S4 の個別取消の結果。表示済みの状態を根拠にそのまま取消 POST を送ると、
 * その間に承認待ち等へ遷移したジョブまで取り消してしまうため、送信直前に
 * 詳細を取得して状態が変わっていないことを確認してから送る（BoardHolder と同じ）。
 */
internal sealed interface JobCancelOutcome {
    /** 状態が変わっていないことを確認し、取消 POST が受理された。 */
    data class Sent(val receipt: CancelJobReceiptDto) : JobCancelOutcome

    /** 状態が変わっていたため送信しなかった。 */
    data class StatusChanged(val freshStatus: String) : JobCancelOutcome

    /** 送信直前の詳細取得に失敗したため送信しなかった（書き込みは開始していない）。 */
    data class PreflightFailed(val error: ApiResult.Err) : JobCancelOutcome

    /** 取消 POST 自体が失敗した（成否不明を含む）。 */
    data class Failed(val error: ApiResult.Err) : JobCancelOutcome {
        /**
         * 取消 POST の成否が不明：応答自体が届かなかった（通信失敗）
         * か、サーバーエラーのため処理されたか判断できない。サーバー
         * が不変更だったとは言えないので、「状態変化なし」には倒さ
         * ない（ラウンド3追加必須）。4xx 等の確定的な拒否は含まない。
         */
        val outcomeUnknown: Boolean
            get() = !statusChangedOnPost &&
                (error.kind == HttpKind.UNKNOWN || error.kind == HttpKind.SERVER_ERROR)

        // A POST rejection is not the preflight/no-send case.
        val statusChangedOnPost: Boolean get() {
            if (error.status != 409) return false
            val raw = error.rawBody ?: return false
            val obj = try {
                Json.parseToJsonElement(raw) as? JsonObject
            } catch (_: SerializationException) {
                null
            }
            return obj?.get("error").wireString() == "status_changed"
        }
    }
}

internal fun jobStatusLabel(status: String): String = when (status) {
    "queued" -> "待機中"
    "running" -> "作業中"
    "handoff" -> "引き継ぎ中"
    "waiting_approval" -> "承認待ち"
    "manual_review" -> "手動確認待ち"
    "unresumable" -> "再開不可"
    "failed" -> "失敗"
    "completed" -> "完了"
    "cancelled" -> "取消済み"
    else -> status
}

/**
 * 状態変化で取消を送信しなかったことの案内文。対象ジョブの行が再取得後の
 * 一覧から消えても（承認待ちは保護ジョブ一覧の対象外）、この文だけで
 * 未送信の結果と変化後の状態を確認できる（必須19）。
 */
internal fun cancelNotSentMessage(jobTitle: String, freshStatus: String): String =
    "『$jobTitle』は${jobStatusLabel(freshStatus)}に変わったため、取消・停止を送信していません"

/** セッション期限切れとして扱うのは 401 のみ。403 はアクセス拒否であり再ログインでは解決しない。 */
internal fun isSessionExpiredError(result: ApiResult<*>): Boolean =
    result is ApiResult.Err && result.kind == HttpKind.AUTH_REQUIRED

internal sealed interface ThemePref {
    object Automatic : ThemePref
    data class Palette(val key: String) : ThemePref
    data class Hex(val value: String) : ThemePref
    object Unknown : ThemePref
}

internal val THEME_PALETTE = listOf("blue", "green", "purple", "amber", "rose")

internal fun automaticThemeKey(memberId: String): String {
    var remainder = 0
    for (byte in memberId.toByteArray(Charsets.UTF_8)) {
        remainder = (remainder + (byte.toInt() and 0xFF)) % THEME_PALETTE.size
    }
    return THEME_PALETTE[remainder]
}

private val hexColor = Regex("^#[0-9a-fA-F]{6}$")
private val jsonNumber = Regex("""-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?""")
private val connectionFailureReasons = setOf(
    "runner_unreachable",
    "cli_not_found",
    "auth_failed",
    "timeout",
    "internal_error",
)

private fun JsonElement?.wireString(): String? =
    (this as? JsonPrimitive)?.takeIf { it.isString }?.content

private fun JsonElement?.wireNonEmptyString(): String? =
    wireString()?.takeIf { it.isNotBlank() }

private fun JsonElement?.wireNonEmptyLengthString(): String? =
    wireString()?.takeIf { it.isNotEmpty() }

private fun JsonElement?.wireId(): String? =
    wireString()?.takeIf { it.isNotBlank() && it != "." && it != ".." }

private fun JsonElement?.wireSafeInt(): Int? {
    val token = this as? JsonPrimitive ?: return null
    if (token.isString || !jsonNumber.matches(token.content)) return null
    val number = token.content.toDoubleOrNull() ?: return null
    if (!number.isFinite() || floor(number) != number) return null
    if (number < Int.MIN_VALUE.toDouble() || number > Int.MAX_VALUE.toDouble()) return null
    return number.toInt()
}

private fun JsonElement?.wireNonNegativeInt(): Int? =
    wireSafeInt()?.takeIf { it >= 0 }

// Worker validates sort_order with Number.isSafeInteger, so the accepted range
// is ±(2^53 - 1), far beyond Int. Keep the value as Long and reject anything
// outside the safe-integer range (or non-integral), matching the Worker.
internal const val MAX_SAFE_INTEGER: Long = 9_007_199_254_740_991L

private fun JsonElement?.wireSafeLong(): Long? {
    val token = this as? JsonPrimitive ?: return null
    if (token.isString || !jsonNumber.matches(token.content)) return null
    token.content.toLongOrNull()?.let { value ->
        return value.takeIf { it in -MAX_SAFE_INTEGER..MAX_SAFE_INTEGER }
    }
    val number = token.content.toDoubleOrNull() ?: return null
    if (!number.isFinite() || floor(number) != number) return null
    if (number < -MAX_SAFE_INTEGER.toDouble() || number > MAX_SAFE_INTEGER.toDouble()) return null
    return number.toLong()
}

private fun JsonElement?.wireBinaryFlag(): Boolean? {
    val token = this as? JsonPrimitive ?: return null
    if (token.isString || !jsonNumber.matches(token.content)) return null
    return when (token.content.toDoubleOrNull()) {
        0.0 -> false
        1.0 -> true
        else -> null
    }
}

private fun JsonElement?.wireBooleanLiteral(): Boolean? {
    val token = this as? JsonPrimitive ?: return null
    if (token.isString) return null
    return when (token.content) {
        "true" -> true
        "false" -> false
        else -> null
    }
}

private data class NullableStringField(val valid: Boolean, val value: String?)

private fun JsonObject.nullableStringField(key: String, allowMissing: Boolean): NullableStringField {
    if (!containsKey(key)) return NullableStringField(allowMissing, null)
    val element = this[key]
    if (element === JsonNull) return NullableStringField(true, null)
    val value = element.wireString() ?: return NullableStringField(false, null)
    return NullableStringField(true, value)
}

private fun listFrom(raw: JsonElement, key: String): JsonArray? =
    (raw as? JsonArray) ?: ((raw as? JsonObject)?.get(key) as? JsonArray)

internal fun parseRoleDto(raw: JsonElement): RoleDto? {
    val obj = raw as? JsonObject ?: return null
    val id = obj["id"].wireId() ?: return null
    val name = obj["name"].wireNonEmptyString() ?: return null
    val description = obj["description"].wireString() ?: return null
    val prompt = obj["prompt"].wireString() ?: return null
    val sortOrder = obj["sort_order"].wireSafeLong() ?: return null
    val updatedAt = obj["updated_at"].wireString() ?: return null
    return RoleDto(id, name, description, prompt, sortOrder, updatedAt)
}

internal fun parseProviderModelDto(raw: JsonElement): ProviderModelDto? {
    val obj = raw as? JsonObject ?: return null
    val slug = obj["model_slug"].wireString() ?: return null
    val displayName = obj["display_name"].wireString() ?: return null
    val effortsElement = obj["allowed_efforts_json"]
    val allowedEfforts: List<String>? = when {
        effortsElement == null || effortsElement === JsonNull -> null
        else -> {
            val rows = effortsElement as? JsonArray ?: return null
            rows.map { item -> item.wireString() ?: return null }
        }
    }
    val isDefault = obj["is_default"].wireBinaryFlag() ?: return null
    val isEnabled = obj["is_enabled"].wireBinaryFlag() ?: return null
    val sortOrder = obj["sort_order"].wireSafeInt() ?: return null
    return ProviderModelDto(slug, displayName, allowedEfforts, isDefault, isEnabled, sortOrder)
}

internal fun parseProviderDto(raw: JsonElement): ProviderDto? {
    val obj = raw as? JsonObject ?: return null
    val id = obj["id"].wireNonEmptyLengthString() ?: return null
    val key = obj["provider_key"].wireString() ?: return null
    val displayName = obj["display_name"].wireString() ?: return null
    val adapterType = obj["adapter_type"].wireString() ?: return null
    val isEnabled = obj["is_enabled"].wireBinaryFlag() ?: return null
    val supportsModelSelection = obj["supports_model_selection"].wireBinaryFlag() ?: return null
    val supportsEffortSelection = obj["supports_effort_selection"].wireBinaryFlag() ?: return null
    val supportsCustomPrompt = obj["supports_custom_prompt"].wireBinaryFlag() ?: return null
    val supportsUsageReporting = obj["supports_usage_reporting"].wireBinaryFlag() ?: return null
    val supportsServerSession = obj["supports_server_session"].wireBinaryFlag() ?: return null
    val supportsFileInjection = obj["supports_file_injection"].wireBinaryFlag() ?: return null
    val supportsStreaming = obj["supports_streaming"].wireBinaryFlag() ?: return null
    val observedModelOnly = obj["observed_model_only"].wireBinaryFlag() ?: return null
    val updatedAt = obj["updated_at"].wireNonEmptyLengthString() ?: return null
    val memberCount = obj["member_count"].wireNonNegativeInt() ?: return null
    val modelRows = obj["models"] as? JsonArray ?: return null
    val models = modelRows.map { item -> parseProviderModelDto(item) ?: return null }
    val jobs = obj["jobs"] as? JsonObject ?: return null
    val jobsQueued = jobs["queued"].wireNonNegativeInt() ?: return null
    val jobsRunning = jobs["running"].wireNonNegativeInt() ?: return null
    return ProviderDto(
        id = id,
        key = key,
        displayName = displayName,
        adapterType = adapterType,
        isEnabled = isEnabled,
        supportsModelSelection = supportsModelSelection,
        supportsEffortSelection = supportsEffortSelection,
        supportsCustomPrompt = supportsCustomPrompt,
        supportsUsageReporting = supportsUsageReporting,
        supportsServerSession = supportsServerSession,
        supportsFileInjection = supportsFileInjection,
        supportsStreaming = supportsStreaming,
        observedModelOnly = observedModelOnly,
        updatedAt = updatedAt,
        memberCount = memberCount,
        models = models,
        jobsQueued = jobsQueued,
        jobsRunning = jobsRunning,
    )
}

internal fun parseSettingsMember(raw: JsonElement): MemberDto? {
    val obj = raw as? JsonObject ?: return null
    val id = obj["id"].wireId() ?: return null
    val name = obj["name"].wireNonEmptyString() ?: return null
    val roleTitle = obj["role_title"].wireString() ?: return null
    val roleId = obj["role_id"].wireString()
    val avatarImageData = obj["avatar_image_data"].wireString()
    val iconPresetField = obj.nullableStringField("icon_preset_id", allowMissing = false)
    if (!iconPresetField.valid) return null
    val theme = when (val color = obj["theme_color"]) {
        JsonNull -> ThemePref.Automatic
        is JsonPrimitive -> {
            val value = color.takeIf { it.isString }?.content
            when {
                value == null -> ThemePref.Unknown
                value in THEME_PALETTE -> ThemePref.Palette(value)
                hexColor.matches(value) -> ThemePref.Hex(value)
                else -> ThemePref.Unknown
            }
        }
        else -> ThemePref.Unknown
    }
    val providerId = obj["provider_id"].wireId() ?: return null
    val providerDisplayName = obj["provider_display_name"].wireNonEmptyString() ?: return null
    val defaultModelField = obj.nullableStringField("default_model", allowMissing = false)
    if (!defaultModelField.valid) return null
    val defaultEffortField = obj.nullableStringField("default_effort", allowMissing = false)
    if (!defaultEffortField.valid) return null
    val defaultCustomPromptField = obj.nullableStringField("default_custom_prompt", allowMissing = false)
    if (!defaultCustomPromptField.valid) return null
    val isArchived = obj["is_archived"].wireBinaryFlag() ?: return null
    val updatedAt = obj["updated_at"].wireNonEmptyLengthString() ?: return null
    val effectiveElement = obj["effective_settings"]
    var effectiveAdjustments: List<EffectiveAdjustmentDto> = emptyList()
    val effective = when {
        effectiveElement == null || effectiveElement === JsonNull ->
            Triple<String?, String?, String?>(null, null, null)
        effectiveElement is JsonObject -> {
            val modelField = effectiveElement.nullableStringField("model", allowMissing = true)
            val effortField = effectiveElement.nullableStringField("effort", allowMissing = true)
            val promptField = effectiveElement.nullableStringField("custom_prompt", allowMissing = true)
            if (!modelField.valid || !effortField.valid || !promptField.valid) return null
            val adjustmentsElement = effectiveElement["adjustments"]
            if (adjustmentsElement != null && adjustmentsElement !== JsonNull) {
                val rows = adjustmentsElement as? JsonArray ?: return null
                val parsed = mutableListOf<EffectiveAdjustmentDto>()
                for (row in rows) {
                    val item = row as? JsonObject ?: return null
                    val field = item["field"].wireNonEmptyString() ?: return null
                    val reason = item["reason"].wireNonEmptyString() ?: return null
                    val savedValueField = item.nullableStringField("savedValue", allowMissing = false)
                    if (!savedValueField.valid) return null
                    parsed.add(EffectiveAdjustmentDto(field, reason, savedValueField.value))
                }
                effectiveAdjustments = parsed
            }
            Triple(modelField.value, effortField.value, promptField.value)
        }
        else -> return null
    }
    return MemberDto(
        id = id,
        name = name,
        roleTitle = roleTitle,
        roleId = roleId,
        avatarImageData = avatarImageData,
        iconPresetId = iconPresetField.value,
        theme = theme,
        providerId = providerId,
        providerDisplayName = providerDisplayName,
        defaultModel = defaultModelField.value,
        defaultEffort = defaultEffortField.value,
        defaultCustomPrompt = defaultCustomPromptField.value,
        isArchived = isArchived,
        updatedAt = updatedAt,
        effectiveModel = effective.first,
        effectiveEffort = effective.second,
        effectiveCustomPrompt = effective.third,
        effectiveAdjustments = effectiveAdjustments,
    )
}

internal fun parseProtection(raw: JsonElement): ProtectionDto? {
    val obj = raw as? JsonObject ?: return null
    val counts = obj["counts"] as? JsonObject ?: return null
    val queued = counts["queued"].wireNonNegativeInt() ?: return null
    val working = counts["working"].wireNonNegativeInt() ?: return null
    val rows = obj["jobs"] as? JsonArray ?: return null
    val jobs = mutableListOf<ProtectionJobDto>()
    val seen = mutableSetOf<String>()
    for (item in rows) {
        val job = item as? JsonObject ?: return null
        val id = job["id"].wireId() ?: return null
        val title = job["title"].wireNonEmptyString() ?: return null
        val targetMemberName = job["target_member_name"].wireNonEmptyString() ?: return null
        val projectNameField = job.nullableStringField("project_name", allowMissing = true)
        if (!projectNameField.valid) return null
        val status = job["status"].wireString() ?: return null
        if (status != "queued" && status != "running" && status != "handoff") return null
        val createdAt = job["created_at"].wireNonEmptyLengthString() ?: return null
        val startedAtField = job.nullableStringField("started_at", allowMissing = true)
        if (!startedAtField.valid) return null
        if (!seen.add(id)) return null
        jobs.add(
            ProtectionJobDto(
                id = id,
                title = title,
                targetMemberName = targetMemberName,
                projectName = projectNameField.value,
                status = status,
                createdAt = createdAt,
                startedAt = startedAtField.value,
            ),
        )
    }
    if (jobs.size.toLong() != queued.toLong() + working.toLong()) return null
    if (jobs.count { it.status == "queued" } != queued) return null
    return ProtectionDto(queued, working, jobs)
}

internal fun parseConnectionCheck(raw: JsonElement, expectedProviderId: String): ConnectionCheckDto? {
    val obj = raw as? JsonObject ?: return null
    val providerId = obj["provider_id"].wireNonEmptyLengthString() ?: return null
    if (providerId != expectedProviderId) return null
    val outcome = obj["outcome"].wireString() ?: return null
    val reason = obj["reason"].wireString() ?: return null
    val checkedAt = obj["checked_at"].wireNonEmptyLengthString() ?: return null
    return when (outcome) {
        "ok" -> if (reason == "ok") ConnectionCheckDto(providerId, true, reason, checkedAt) else null
        "failed" -> if (reason in connectionFailureReasons) {
            ConnectionCheckDto(providerId, false, reason, checkedAt)
        } else {
            null
        }
        else -> null
    }
}

internal fun parseRoleList(raw: JsonElement): List<RoleDto>? {
    val rows = listFrom(raw, "roles") ?: return null
    val roles = rows.map { item -> parseRoleDto(item) ?: return null }
    val seen = mutableSetOf<String>()
    for (role in roles) {
        if (!seen.add(role.id)) return null
    }
    for (index in 1 until roles.size) {
        if (roles[index - 1].sortOrder > roles[index].sortOrder) return null
    }
    return roles
}

internal fun parseProviderList(raw: JsonElement): List<ProviderDto>? {
    val rows = listFrom(raw, "providers") ?: return null
    val providers = rows.map { item -> parseProviderDto(item) ?: return null }
    val seen = mutableSetOf<String>()
    for (provider in providers) {
        if (!seen.add(provider.id)) return null
    }
    return providers
}

internal fun parseMemberList(raw: JsonElement): List<MemberDto>? {
    val rows = listFrom(raw, "members") ?: return null
    val members = rows.map { item -> parseSettingsMember(item) ?: return null }
    val seen = mutableSetOf<String>()
    for (member in members) {
        if (!seen.add(member.id)) return null
    }
    return members
}

private fun encodeSegment(value: String): String? {
    if (value.isBlank() || value == "." || value == "..") return null
    return URLEncoder.encode(value, "UTF-8").replace("+", "%20")
}

private inline fun <T> ApiResult<JsonElement>.decodeBody(parse: (JsonElement) -> T?): ApiResult<T> =
    when (this) {
        is ApiResult.Err -> this
        is ApiResult.Ok -> parse(value)?.let { ApiResult.Ok(it, status) }
            ?: ApiResult.Err(HttpKind.UNKNOWN, status, null)
    }

private inline fun ApiResult<JsonElement>.decodeUnit(check: (JsonElement) -> Boolean): ApiResult<Unit> =
    when (this) {
        is ApiResult.Err -> this
        is ApiResult.Ok -> if (check(value)) ApiResult.Ok(Unit, status)
            else ApiResult.Err(HttpKind.UNKNOWN, status, null)
    }

private fun roleEchoes(role: RoleDto, body: JsonObject): Boolean {
    if (body.containsKey("name") && body["name"].wireString() != role.name) return false
    if (body.containsKey("description") && body["description"].wireString() != role.description) return false
    if (body.containsKey("prompt") && body["prompt"].wireString() != role.prompt) return false
    if (body.containsKey("sort_order") && body["sort_order"].wireSafeLong() != role.sortOrder) return false
    return true
}

private const val notificationsPath = "/api/v1/notifications"
// Only explicit rejections rule out a late write. A timeout, 5xx or malformed
// success response is inconclusive even when a subsequent GET succeeds.
internal fun ApiResult.Err.isNotificationRejection(): Boolean = when (status) {
    400, 401, 403, 404, 409, 422, 429 -> true
    else -> false
}

private val hhmm = Regex("""(?:[01][0-9]|2[0-3]):[0-5][0-9]""")

internal fun isQuietTime(value: String) = hhmm.matches(value)

internal data class NotificationPreferencesDto(
    val quietHoursEnabled: Boolean,
    val quietStartHhmm: String,
    val quietEndHhmm: String,
    val timezone: String,
    val notifyApprovalWaiting: Boolean,
    val notifyCriticalError: Boolean,
) {
    val valid: Boolean get() = isQuietTime(quietStartHhmm) && isQuietTime(quietEndHhmm) &&
        timezone.isNotBlank()
}

internal data class NotificationPreferencesResponseDto(
    val preferences: NotificationPreferencesDto,
    val userId: String,
    val updatedAt: String,
)

internal data class PushSubscriptionDto(
    val id: String,
    val channel: String,
    val deviceLabel: String?,
    val createdAt: String,
    val lastUsedAt: String?,
)

private fun String.isNotificationTimestamp(): Boolean = try {
    OffsetDateTime.parse(this)
    true
} catch (_: DateTimeParseException) {
    false
}

internal fun parseNotificationPreferences(raw: JsonElement): NotificationPreferencesResponseDto? {
    val obj = raw as? JsonObject ?: return null
    val preferences = NotificationPreferencesDto(
        quietHoursEnabled = obj["quiet_hours_enabled"].wireBooleanLiteral() ?: return null,
        quietStartHhmm = obj["quiet_start_hhmm"].wireString() ?: return null,
        quietEndHhmm = obj["quiet_end_hhmm"].wireString() ?: return null,
        timezone = obj["timezone"].wireNonEmptyString()?.trim() ?: return null,
        notifyApprovalWaiting = obj["notify_approval_waiting"].wireBooleanLiteral() ?: return null,
        notifyCriticalError = obj["notify_critical_error"].wireBooleanLiteral() ?: return null,
    )
    if (!preferences.valid) return null
    return NotificationPreferencesResponseDto(
        preferences = preferences,
        userId = obj["user_id"].wireNonEmptyString() ?: return null,
        updatedAt = obj["updated_at"].wireString()?.takeIf { it.isNotificationTimestamp() } ?: return null,
    )
}

internal fun parseFcmSubscription(raw: JsonElement): PushSubscriptionDto? {
    val obj = raw as? JsonObject ?: return null
    if ("error" in obj) return null
    val label = obj.nullableStringField("device_label", allowMissing = true)
    val lastUsed = obj.nullableStringField("last_used_at", allowMissing = false)
    if (!label.valid || label.value?.isBlank() == true ||
        !lastUsed.valid || lastUsed.value?.isNotificationTimestamp() == false) return null
    return PushSubscriptionDto(
        id = obj["id"].wireId() ?: return null,
        channel = obj["channel"].wireString()?.takeIf { it == "fcm" } ?: return null,
        deviceLabel = label.value,
        createdAt = obj["created_at"].wireString()?.takeIf { it.isNotificationTimestamp() } ?: return null,
        lastUsedAt = lastUsed.value,
    )
}

internal enum class TestPushStatus(val wireName: String) {
    Sent("sent"), Failed("failed"), Noop("noop"),
}

internal data class TestPushResult(
    val status: TestPushStatus,
    val sent: Int,
    val skipped: Int,
    val failed: Int,
)

private fun parseTestPush(raw: JsonElement): TestPushResult? {
    val obj = raw as? JsonObject ?: return null
    if ("error" in obj) return null
    val sent = obj["sent"].wireNonNegativeInt() ?: return null
    val skipped = obj["skipped"].wireNonNegativeInt() ?: return null
    val failed = obj["failed"].wireNonNegativeInt() ?: return null
    // W1-2 gives accepted sends precedence, including for partial failures.
    val expected = when {
        sent > 0 -> TestPushStatus.Sent
        failed > 0 -> TestPushStatus.Failed
        else -> TestPushStatus.Noop
    }
    if (obj["status"].wireString() != expected.wireName) return null
    return TestPushResult(expected, sent, skipped, failed)
}

// ApiClient classifies a bodyless DELETE 204 as a JSON error.
private fun ApiResult<JsonElement>.subscriptionDeletion(): ApiResult<Unit> = when (this) {
    is ApiResult.Err -> if (status == 204 && rawBody == "" && !cookiePersistenceFailed)
        ApiResult.Ok(Unit, status) else this
    is ApiResult.Ok -> ApiResult.Err(HttpKind.UNKNOWN, status, null)
}

// Keep the HTTP boundary injectable so JVM tests can inspect the actual JSON without sockets.
internal class SettingsJsonClient(
    val getJson: suspend (String) -> ApiResult<JsonElement>,
    val putJson: suspend (String, JsonElement?) -> ApiResult<JsonElement>,
    val postJson: suspend (String, JsonElement?) -> ApiResult<JsonElement>,
    val patchJson: suspend (String, JsonElement?) -> ApiResult<JsonElement>,
    val deleteJson: suspend (String) -> ApiResult<JsonElement>,
)

internal class SettingsApi(private val client: SettingsJsonClient) {
    constructor(client: ApiClient) : this(SettingsJsonClient(
        getJson = client::getJson,
        putJson = client::putJson,
        postJson = client::postJson,
        patchJson = client::patchJson,
        deleteJson = client::deleteJson,
    ))

    suspend fun notificationPreferences(): ApiResult<NotificationPreferencesResponseDto> =
        client.getJson("$notificationsPath/preferences").decodeBody(::parseNotificationPreferences)

    suspend fun putNotificationPreferences(
        preferences: NotificationPreferencesDto,
    ): ApiResult<NotificationPreferencesResponseDto> {
        if (!preferences.valid) return ApiResult.Err(HttpKind.CLIENT_ERROR, -1, null)
        val body = buildJsonObject {
            put("quiet_hours_enabled", preferences.quietHoursEnabled)
            put("quiet_start_hhmm", preferences.quietStartHhmm)
            put("quiet_end_hhmm", preferences.quietEndHhmm)
            put("timezone", preferences.timezone)
            put("notify_approval_waiting", preferences.notifyApprovalWaiting)
            put("notify_critical_error", preferences.notifyCriticalError)
        }
        return client.putJson("$notificationsPath/preferences", body).decodeBody(::parseNotificationPreferences)
    }

    suspend fun registerFcmSubscription(token: String, deviceLabel: String? = null): ApiResult<PushSubscriptionDto> {
        if (token.isBlank() || deviceLabel?.isBlank() == true) return ApiResult.Err(HttpKind.CLIENT_ERROR, -1, null)
        val body = buildJsonObject {
            put("channel", "fcm")
            put("endpoint", token.trim())
            deviceLabel?.let { put("device_label", it.trim()) }
        }
        val result = client.postJson("$notificationsPath/subscriptions", body)
        return result.decodeBody { raw ->
            if (result is ApiResult.Ok && result.status in 200..201) parseFcmSubscription(raw) else null
        }
    }

    suspend fun deleteSubscription(id: String): ApiResult<Unit> {
        val segment = encodeSegment(id) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        return client.deleteJson("$notificationsPath/subscriptions/$segment").subscriptionDeletion()
    }

    suspend fun testNotification(): ApiResult<TestPushResult> {
        val result = client.postJson("$notificationsPath/test", buildJsonObject { })
        return result.decodeBody { raw ->
            if (result is ApiResult.Ok && result.status == 200) parseTestPush(raw) else null
        }
    }

    suspend fun roles(): ApiResult<List<RoleDto>> =
        client.getJson("/api/v1/roles").decodeBody(::parseRoleList)

    suspend fun createRole(name: String, description: String, prompt: String): ApiResult<RoleDto> {
        val body = buildJsonObject {
            put("name", name.trim())
            put("description", description)
            put("prompt", prompt)
        }
        return client.postJson("/api/v1/roles", body).decodeBody { raw ->
            ((raw as? JsonObject)?.get("role"))?.let(::parseRoleDto)
        }
    }

    suspend fun updateRole(id: String, body: JsonObject): ApiResult<RoleDto> {
        val segment = encodeSegment(id) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        return when (val result = client.patchJson("/api/v1/roles/$segment", body)) {
            is ApiResult.Err -> result
            is ApiResult.Ok -> {
                val role = ((result.value as? JsonObject)?.get("role"))?.let(::parseRoleDto)
                if (role == null || role.id != id || !roleEchoes(role, body))
                    ApiResult.Err(HttpKind.UNKNOWN, result.status, null)
                else ApiResult.Ok(role, result.status)
            }
        }
    }

    suspend fun deleteRole(id: String): ApiResult<Unit> {
        val segment = encodeSegment(id) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        return client.deleteJson("/api/v1/roles/$segment").decodeUnit { raw ->
            ((raw as? JsonObject)?.get("ok")).wireBooleanLiteral() == true
        }
    }

    suspend fun providers(): ApiResult<List<ProviderDto>> =
        client.getJson("/api/v1/providers").decodeBody(::parseProviderList)

    suspend fun setProviderEnabled(provider: ProviderDto, enabled: Boolean): ApiResult<ProviderDto> {
        val segment = encodeSegment(provider.id) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val body = buildJsonObject {
            put("is_enabled", if (enabled) 1 else 0)
            put("expected_is_enabled", if (provider.isEnabled) 1 else 0)
            put("expected_updated_at", provider.updatedAt)
        }
        return when (val result = client.postJson("/api/v1/providers/$segment/enabled", body)) {
            is ApiResult.Err -> result
            is ApiResult.Ok -> {
                val obj = result.value as? JsonObject
                val responseEnabled = obj?.get("is_enabled").wireBinaryFlag()
                val updatedAt = obj?.get("updated_at").wireNonEmptyLengthString()
                if (responseEnabled == null || responseEnabled != enabled || updatedAt == null)
                    ApiResult.Err(HttpKind.UNKNOWN, result.status, null)
                else ApiResult.Ok(
                    provider.copy(isEnabled = responseEnabled, updatedAt = updatedAt),
                    result.status,
                )
            }
        }
    }

    suspend fun connectionCheck(providerId: String): ApiResult<ConnectionCheckDto> {
        val segment = encodeSegment(providerId) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        return client.postJson("/api/v1/providers/$segment/connection-check", buildJsonObject { })
            .decodeBody { raw -> parseConnectionCheck(raw, providerId) }
    }

    /**
     * 取消 POST。[expectedStatus] を指定すると Worker 側でも現在状態との一致を
     * 取消の条件にする（任意パラメータで、未指定の呼び出し元の契約は従来どおり）。
     * 詳細 GET から POST 到達までの間に状態が遷移していたら Worker が 409 を返す。
     */
    suspend fun cancelJob(jobId: String, expectedStatus: String? = null): ApiResult<CancelJobReceiptDto> {
        val segment = encodeSegment(jobId) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val body = expectedStatus?.let { status ->
            buildJsonObject { put("expected_status", status) }
        }
        return client.postJson("/api/v1/jobs/$segment/cancel", body)
            .decodeBody(::parseCancelJobReceipt)
    }

    /** ジョブ詳細 GET で現在の状態を取得する（S4 の個別取消の送信直前確認用）。 */
    suspend fun jobStatus(jobId: String): ApiResult<String> {
        val segment = encodeSegment(jobId) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        return client.getJson("/api/v1/jobs/$segment")
            .decodeBody { raw -> parseJobStatus(raw, jobId) }
    }

    /**
     * S4 の個別取消：送信直前に詳細を取得し、表示時点の状態から変わっていたら
     * 送信しない。変わっていない場合だけ取消 POST を送る。
     */
    suspend fun cancelProtectionJob(job: ProtectionJobDto): JobCancelOutcome {
        return when (val fresh = jobStatus(job.id)) {
            is ApiResult.Err -> JobCancelOutcome.PreflightFailed(fresh)
            is ApiResult.Ok -> {
                if (fresh.value != job.status) {
                    JobCancelOutcome.StatusChanged(fresh.value)
                } else {
                    // 確認済み状態を Worker へも渡し、POST 到達までの遷移でも
                    // 取り消されないようにする（必須18）。
                    when (val sent = cancelJob(job.id, expectedStatus = fresh.value)) {
                        is ApiResult.Ok -> JobCancelOutcome.Sent(sent.value)
                        is ApiResult.Err -> JobCancelOutcome.Failed(sent)
                    }
                }
            }
        }
    }

    suspend fun protectionJobs(kind: String, id: String): ApiResult<ProtectionDto> {
        val kindSegment = encodeSegment(kind) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val idSegment = encodeSegment(id) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        return client.getJson("/api/v1/$kindSegment/$idSegment/protection-jobs")
            .decodeBody(::parseProtection)
    }

    suspend fun members(): ApiResult<List<MemberDto>> =
        client.getJson("/api/v1/members?include_archived=1").decodeBody(::parseMemberList)

    suspend fun member(id: String): ApiResult<MemberDto> {
        val segment = encodeSegment(id) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        return client.getJson("/api/v1/members/$segment").decodeBody { raw ->
            parseSettingsMember(raw)?.takeIf { it.id == id }
        }
    }

    suspend fun createMember(body: JsonObject): ApiResult<MemberDto> =
        client.postJson("/api/v1/members", body).decodeBody(::parseSettingsMember)

    suspend fun updateMember(id: String, body: JsonObject): ApiResult<MemberDto> {
        val segment = encodeSegment(id) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        return client.patchJson("/api/v1/members/$segment", body).decodeBody { raw ->
            parseSettingsMember(raw)?.takeIf { it.id == id }
        }
    }

    suspend fun setMemberArchived(member: MemberDto, archived: Boolean): ApiResult<Unit> {
        val segment = encodeSegment(member.id) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val body = buildJsonObject {
            put("is_archived", if (archived) 1 else 0)
            put("expected_is_archived", if (member.isArchived) 1 else 0)
            put("expected_updated_at", member.updatedAt)
        }
        return client.postJson("/api/v1/members/$segment/archive", body).decodeUnit { raw ->
            val obj = raw as? JsonObject ?: return@decodeUnit false
            val responseArchived = obj["is_archived"].wireBinaryFlag() ?: return@decodeUnit false
            obj["updated_at"].wireNonEmptyLengthString() ?: return@decodeUnit false
            responseArchived == archived
        }
    }
}

internal fun modelOptions(p: ProviderDto): List<ProviderModelDto> =
    if (p.supportsModelSelection) p.models.filter { it.isEnabled } else emptyList()

internal fun effortOptions(p: ProviderDto, model: String?): List<String> {
    val candidates = modelOptions(p).filter { option ->
        if (model == null) option.isDefault else option.slug == model
    }
    val values = if (p.supportsEffortSelection && candidates.size == 1) {
        candidates[0].allowedEfforts ?: emptyList()
    } else {
        emptyList()
    }
    return if (values.all { it.isNotBlank() } && values.distinct().size == values.size) values
    else emptyList()
}

private fun validationReason(rawBody: String?): String? {
    val raw = rawBody ?: return null
    val root = try {
        Json.parseToJsonElement(raw) as? JsonObject
    } catch (_: SerializationException) {
        null
    } ?: return null
    if (root["error"].wireString() != "validation_error") return null
    val details = root["details"] as? JsonArray ?: return null
    val first = details.firstOrNull() as? JsonObject ?: return null
    return first["reason"].wireString()?.takeIf { it.isNotEmpty() }
}

// Reason texts are the Web explanations map (members-api.ts), which is the
// contract source for validation errors and effective_settings adjustments.
internal fun settingsReasonText(reason: String): String = when (reason) {
    "model_unavailable" -> "このモデルは現在無効です"
    "default_model_not_unique" -> "既定モデルを特定できません"
    "no_explicit_efforts" -> "推論レベルの候補がありません"
    "effort_unavailable" -> "選択中のモデルではこの推論レベルは選択できません"
    "invalid_allowed_efforts" -> "推論レベルの候補を確認できません"
    "unsupported" -> "この接続は非対応"
    "not_set" -> "未設定"
    "model_unresolved" -> "モデル未解決"
    "expected_nonempty_string" -> "空欄にできない項目があります"
    "member_archived" -> "名鑑で復帰後に再配属できます"
    "project_archived" -> "アーカイブ済みプロジェクトのためメンバー編成は変更できません"
    "not_assigned_to_member" -> "配属先が変更されました"
    "not_found" -> "対象が見つかりません"
    "duplicate" -> "同じ配属が重複しています"
    "expected_string" -> "文字列を指定してください"
    "use_switch_provider" -> "接続先の差し替えから変更してください"
    else -> "入力内容と最新の設定を確認してください"
}

internal fun adjustmentFieldLabel(field: String): String = when (field) {
    "model" -> "モデル"
    "effort" -> "推論レベル"
    else -> field
}

// A write whose outcome is not a definite rejection (network loss, 5xx, an
// unparseable success body) may already be committed on the Worker. Web treats
// these as "unknown"/"creation" and holds re-sends until the latest state is
// checked; definite rejections (400/404/409) never hold.
internal fun isUncertainWriteError(err: ApiResult.Err): Boolean =
    err.kind == HttpKind.UNKNOWN ||
        err.kind == HttpKind.SERVER_ERROR ||
        err.kind == HttpKind.RATE_LIMITED

/**
 * 保留（再送禁止）に入るのは、書き込みを開始した後の結果不明だけ。
 * 書き込み開始前の取得失敗は未送信なので保留に入れず、入力を保持したまま
 * 再試行できる（そうしないと未送信の下書きまで失われる）。
 */
internal fun writeHoldApplies(result: ApiResult<*>, writeStarted: Boolean): Boolean =
    writeStarted && result is ApiResult.Err && isUncertainWriteError(result)

// Pre-save freshness check equivalent to Web members-screen.tsx: the member
// must not have been touched (updated_at), re-pointed (provider_id), or
// archived since the editor was opened.
internal fun memberSaveBaselineChanged(baseline: MemberDto, latest: MemberDto): Boolean =
    latest.updatedAt != baseline.updatedAt ||
        latest.providerId != baseline.providerId ||
        latest.isArchived

// Switching to a provider without custom-prompt support must drop the prompt
// from what would be submitted; the disabled field alone keeps the stale value.
internal fun promptForProviderChange(current: String?, next: ProviderDto?): String? =
    if (next != null && !next.supportsCustomPrompt) null else current

internal fun settingsErrorMessage(err: ApiResult.Err): String = when (err.kind) {
    HttpKind.AUTH_REQUIRED -> "セッションの有効期限が切れました"
    HttpKind.FORBIDDEN -> "このアカウントでは利用できません"
    HttpKind.CONFLICT -> "別の操作で状態が変更されました。最新の内容を確認してください"
    HttpKind.NOT_FOUND -> "対象が見つかりません"
    HttpKind.CLIENT_ERROR -> {
        val reason = validationReason(err.rawBody)
        val detail = if (reason == null) {
            "入力内容を確認してください"
        } else {
            settingsReasonText(reason)
        }
        "保存できませんでした：$detail"
    }
    else -> "通信の成否を確認できません。最新の状態を確認してください"
}
