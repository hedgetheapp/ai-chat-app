package dev.hedgetheapp.aichat.ui.settings

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.components.DestructivePillButton
import dev.hedgetheapp.aichat.ui.components.MemberAvatar
import dev.hedgetheapp.aichat.ui.components.PrimaryPillButton
import dev.hedgetheapp.aichat.ui.components.SecondaryPillButton
import dev.hedgetheapp.aichat.ui.components.screenHeading
import dev.hedgetheapp.aichat.ui.frame.RegisterFrameChild
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import java.io.ByteArrayOutputStream
import java.util.Locale

private const val AVATAR_MAX_LENGTH = 262_144
private val HEX_COLOR = Regex("^#[0-9a-fA-F]{6}$")

internal data class MembersSettingsState(
    val members: List<MemberDto> = emptyList(),
    val providers: List<ProviderDto> = emptyList(),
    val roles: List<RoleDto> = emptyList(),
    val loading: Boolean = true,
    val loaded: Boolean = false,
    val error: String? = null,
    val saving: Boolean = false,
    val expired: Boolean = false,
    // A write whose outcome could not be confirmed may already be committed.
    // Re-sends stay held until a full refresh verifies the latest state.
    // 保留は対象（メンバー／役割）ごとに持ち、対象外の再取得では解除しない
    // （役割ダイアログの再取得でメンバー作成の保留まで解けると、メンバー一覧を
    // 確認していないまま同じ内容を再送して重複登録できるため。必須5）。
    // 値は保留が発生した時点のイベント番号。取得は開始時点の番号を控え、
    // 保留の発生後に開始した取得の成功でだけその保留を解除する。書き込み前に
    // 開始した取得が成功しても、後から発生した保留は解除しない（必須5）。
    val writeHolds: Map<WriteHoldTarget, Long> = emptyMap(),
) {
    val writeUncertainTargets: Set<WriteHoldTarget> get() = writeHolds.keys
    val writeUncertain: Boolean get() = writeHolds.isNotEmpty()
}

/** 結果不明の書き込み保留の対象。対象ごとに確認・解除する。 */
internal enum class WriteHoldTarget { MEMBER, ROLE }

/**
 * 再取得で最新状態を確認できた対象の保留だけを解除する。
 * 確認していない対象の保留は残る。さらに、保留の発生（[Map] の値）より前に
 * 開始した取得（[fetchStartedAt]）では、その保留はまだ確認できていないため
 * 解除しない（必須5：書き込み前に開始した一覧取得の成功で新しい保留が
 * 解除されると、古い一覧を根拠に再送して重複登録できる）。
 */
internal fun clearVerifiedWriteHolds(
    current: Map<WriteHoldTarget, Long>,
    verified: Set<WriteHoldTarget>,
    fetchStartedAt: Long,
): Map<WriteHoldTarget, Long> = current.filter { (target, occurredAt) ->
    target !in verified || occurredAt >= fetchStartedAt
}

/**
 * 取得の世代管理。ダイアログを閉じても Holder 側の取得は継続するため、
 * 古い取得の成功が新しい確認操作の結果として採用されないよう、開始時点の
 * 世代が現在の世代と一致する結果だけを反映する。
 */
internal class GenerationGate {
    private var current = 0L

    fun begin(): Long = ++current

    fun invalidate() {
        current++
    }

    /** 新しい世代を始めずに現在の世代を控える（個別取得の反映順管理用）。 */
    fun snapshot(): Long = current

    fun isCurrent(token: Long): Boolean = token == current
}

/**
 * 個別取得同士の反映順管理（必須26）。同じ対象への個別取得が複数走った場合、
 * 最後に開始した取得の結果だけを採用する。開始順と到着順が逆転しても、
 * 先に開始した古い応答で新しい結果（対象行・確認対象の版）を巻き戻さない。
 */
internal class LatestFetchGate {
    private var current = 0L

    fun begin(): Long = ++current

    fun invalidate() {
        current++
    }

    fun isCurrent(token: Long): Boolean = token == current
}

/** 保護ジョブがまだ作業中（停止未完了）とみなす状態。 */
internal val ACTIVE_PROTECTION_JOB_STATUSES = setOf("queued", "running", "handoff")

/** [protection] の中で [jobId] のジョブがまだ作業中か。 */
internal fun protectionJobStillActive(protection: ProtectionDto, jobId: String): Boolean =
    protection.jobs.any { it.id == jobId && it.status in ACTIVE_PROTECTION_JOB_STATUSES }

/**
 * 停止完了の確認とメンバー本体の版確認の進行管理（必須20・27）。
 *
 * 停止要求が受理されたジョブは、保護ジョブ再取得で「もう作業中ではない」ことが
 * 確認できるまでは停止完了とみなさない。停止完了を確認した後に開始した本体取得
 * の結果だけが版照合に使える。本体取得が必要な状態（[needsMemberRefresh]）は、
 * 保護ジョブ取得の失敗や、後続の取得による世代交代で失われず、再取得の成功時に
 * 継続する（必須27）。
 */
internal class ArchiveVerificationTracker {
    // Only the currently open confirmation may start work or receive UI callbacks.
    // The cancellation itself belongs to the member, not to the editor that sent it.
    private var owner: Any? = null
    private var recheck: (() -> Unit)? = null
    private val protectionGate = LatestFetchGate()
    private var protectionChecked = false

    fun beginProtectionRead(session: Any): Long? {
        if (!owns(session)) return null
        protectionChecked = false
        invalidateMemberFetches()
        return protectionGate.begin()
    }

    fun acceptsProtection(session: Any, token: Long) = owns(session) && protectionGate.isCurrent(token)

    fun beginCheckedMemberRead(session: Any): Long? =
        if (owns(session) && protectionChecked && mayFetchMemberVersion()) beginMemberFetch() else null

    fun acceptsMember(session: Any, token: Long) =
        owns(session) && protectionChecked && mayFetchMemberVersion() && isMemberFetchCurrent(token)

    private fun invalidateReads() {
        protectionGate.invalidate()
        protectionChecked = false
        invalidateMemberFetches()
    }

    var cancellingJobIds by mutableStateOf<Set<String>>(emptySet())
        private set

    fun openConfirmation(session: Any, onRecheck: () -> Unit) {
        owner = session
        recheck = onRecheck
        invalidateReads()
        requireMemberRefresh()
    }

    fun owns(session: Any): Boolean = owner === session

    fun closeConfirmation(session: Any) {
        if (!owns(session)) return
        owner = null
        recheck = null
        invalidateReads()
    }

    fun beginCancel(session: Any, jobId: String): Boolean {
        if (!owns(session) || jobId in cancellingJobIds) return false
        cancellingJobIds = cancellingJobIds + jobId
        return true
    }

    fun finishCancel(jobId: String, outcome: JobCancelOutcome) {
        if (jobId !in cancellingJobIds) return
        when {
            outcome is JobCancelOutcome.Sent -> onStopSent(jobId)
            outcome is JobCancelOutcome.StatusChanged ||
                (outcome is JobCancelOutcome.Failed && outcome.statusChangedOnPost) ->
                onJobStatusChanged()
            outcome is JobCancelOutcome.Failed && outcome.outcomeUnknown ->
                onCancelOutcomeUnknown()
            else -> {
                cancellingJobIds = cancellingJobIds - jobId
                return
            }
        }
        cancellingJobIds = cancellingJobIds - jobId
        // A late receipt is a shared fact. Only the active confirmation gets
        // a fresh protection read; a closed sender never starts a continuation.
        recheck?.invoke()
    }

    var pendingStopJobIds: Set<String> = emptySet()
        private set
    var needsMemberRefresh: Boolean = false
        private set

    /** 確認を開いた時など、本体を取り直す必要があることを記録する。 */
    fun requireMemberRefresh() {
        needsMemberRefresh = true
    }

    /** 停止要求が受理された。本体は停止完了の確認後に取り直す。 */
    fun onStopSent(jobId: String) {
        invalidateReads()
        pendingStopJobIds = pendingStopJobIds + jobId
        needsMemberRefresh = true
    }

    /**
     * 保護ジョブ取得の成功を受けた遷移。停止完了が確認できた場合に限り保留中の
     * 停止対象を外す。本体取得を開始してよい（＝停止完了確認済みで、本体の
     * 取り直しがまだ必要）なら true を返す。
     */
    fun onProtectionLoaded(protection: ProtectionDto): Boolean {
        protectionChecked = true
        pendingStopJobIds = pendingStopJobIds.filter { jobId ->
            protectionJobStillActive(protection, jobId)
        }.toSet()
        return needsMemberRefresh && pendingStopJobIds.isEmpty()
    }

    /** 本体取得を開始する時点で、停止完了が確認済みか。 */
    fun mayFetchMemberVersion(): Boolean = pendingStopJobIds.isEmpty()

    /** 本体取得が成功し、版が確定した。 */
    fun onMemberLoaded() {
        needsMemberRefresh = false
    }

    // 本体取得の世代（必須29）。確認ダイアログを閉じても Holder 側の取得は
    // 継続するため、前回の確認操作で開始した本体取得の旧応答が、開き直した
    // 今回の確認を完了させてしまわないよう、取得ごとに世代を持たせる。
    private var memberFetchGeneration = 0L

    /** 本体取得の開始を記録し、その取得専用の世代トークンを返す。 */
    fun beginMemberFetch(): Long = ++memberFetchGeneration

    /** 進行中の本体取得をすべて失効させる（確認ダイアログを閉じた時に呼ぶ）。 */
    fun invalidateMemberFetches() {
        memberFetchGeneration++
    }

    fun isMemberFetchCurrent(token: Long): Boolean = token == memberFetchGeneration

    /**
     * 停止操作の直前にジョブが通常完了していた等、メンバー本体の版が進んだ
     * ことが判明した（必須31）。対象ジョブが保護ジョブ一覧から消えても本体は
     * 古い版のままなので、確認済み状態を解除して本体を取り直す対象にする。
     * 実際の再取得は、保護ジョブ再取得の成功時に [onProtectionLoaded] の
     * 継続として行われる。
     */
    fun onJobStatusChanged() {
        invalidateReads()
        needsMemberRefresh = true
    }

    /** 本体取得に失敗した。取り直しはまだ必要（再取得で継続できる）。 */
    fun onMemberFailed() {
        needsMemberRefresh = true
    }

    /**
     * 取消 POST の成否が不明（ラウンド3追加必須）：停止がサーバーで
     * 進んでいる可能性を排除できないため、確認済みの保護一覧・本体
     * 版は失効させ、現所有者の再確認が完了するまで確定できない状態
     * に戻す。受付済みではないので [pendingStopJobIds] へは推測で
     * 入れない。再取得は現所有者の recheck 経由でのみ始まり、旧
     * 所有者は開始しない。停止の自動再送もしない。
     */
    fun onCancelOutcomeUnknown() {
        invalidateReads()
        needsMemberRefresh = true
    }
}

/**
 * メンバーごとの [ArchiveVerificationTracker] の置き場（必須20）。
 * 編集画面（MemberEditor）の remember に置くと、一覧へ戻った時点で破棄され、
 * 停止完了前の確認状態（pendingStopJobIds）が失われる。メンバー設定画面
 * 全体を保持する Holder 側に置き、一覧・編集間の移動では失わない。
 */
internal class ArchiveVerificationStore {
    private val trackers = mutableMapOf<String, ArchiveVerificationTracker>()

    fun trackerFor(memberId: String): ArchiveVerificationTracker =
        trackers.getOrPut(memberId) { ArchiveVerificationTracker() }
}

/**
 * メンバー内の役割追加ダイアログの下書きの置き場（必須21）。
 * 編集画面の remember に置くと、結果不明の後にダイアログを閉じて一覧へ
 * 戻り再編集した時点で、役割名・説明・プロンプトが破棄される。Holder 側に
 * 保持し、本人が明示的に破棄する（または作成が成功する）まで残す。
 */
internal class RoleDialogDraftState {
    var name: String = ""
    var description: String = ""
    var prompt: String = ""

    /** 保留について最新の一覧を確認済みか。 */
    var observed: Boolean = false

    /** 本人が明示的に破棄を選んだ時（と作成成功時）だけ呼ぶ。 */
    fun clear() {
        name = ""
        description = ""
        prompt = ""
        observed = false
    }
}

/**
 * メンバーIDごとの個別取得ゲートの置き場（必須30）。
 * Holder 全体で1個だと、別メンバーの遅延した取得開始が現在の確認の
 * 本体取得を失効させてしまうため、メンバーごとに分ける。書き込み成功時
 * など全体を失効させたい場合は [invalidateAll] を使う。
 */
internal class MemberFetchGateRegistry {
    private val gates = mutableMapOf<String, LatestFetchGate>()

    fun gateFor(memberId: String): LatestFetchGate =
        gates.getOrPut(memberId) { LatestFetchGate() }

    fun invalidateAll() {
        gates.values.forEach { it.invalidate() }
    }
}

/** 非表示確認に表示する名称。確定時に使う対象（最新の版）と一致させる（必須28）。 */
internal fun archiveConfirmTargetName(archiveTarget: MemberDto?, member: MemberDto): String =
    (archiveTarget ?: member).name

/**
 * 保留中の役割の下書きと比較するための、最新役割1件の要約（必須21）。
 * 名前・説明だけでなく、保存済みプロンプト本文まで含める。プロンプトが
 * 更新されたかどうかは本文を見比べないと判断できないため。
 */
internal fun roleHoldComparisonLine(role: RoleDto): String {
    // 説明部分とプロンプト部分は独立に組み立てる。文字列連結に if 式を直接
    // 混ぜると、プロンプト部分まで説明の else に含まれ、説明が空の役割では
    // プロンプトが表示されなくなる（必須21）。
    val descriptionPart =
        if (role.description.isBlank()) "" else "（説明：${role.description}）"
    val promptPart = if (role.prompt.isBlank()) "（なし）" else role.prompt
    return "・${role.name}$descriptionPart／プロンプト：$promptPart"
}

/** 役割追加ダイアログを開く時に、前回の入力を初期化してよいか（必須21）。 */
internal fun shouldResetRoleDialog(hasRoleHold: Boolean): Boolean = !hasRoleHold

/** メンバー保存の結果。書き込み開始前の取得失敗は、書き込み結果とは分けて扱う。 */
internal sealed interface MemberSaveOutcome {
    /** 書き込みを開始した（または新規作成を送信した）結果。 */
    data class Completed(val result: ApiResult<MemberDto>) : MemberSaveOutcome

    /**
     * 保存直前の詳細取得に失敗し、書き込みは開始していない。
     * 結果不明として扱わず、入力を保持したまま再試行できる。
     */
    data class PreflightFailed(val error: ApiResult.Err) : MemberSaveOutcome
}

internal class MembersSettingsHolder(
    private val api: SettingsApi,
    private val scope: CoroutineScope,
    private val onAuthExpired: () -> Unit,
) {
    private val state = MutableStateFlow(MembersSettingsState())
    val flow = state.asStateFlow()
    private val gate = GenerationGate()
    // 個別取得同士の反映順（必須26）。gate.snapshot() では個別取得①②に同じ
    // 番号が付いて応答逆転を区別できないため、開始ごとに新しい番号を振る。
    // ゲートはメンバーIDごとに分ける。全体で1個だと、別メンバーの遅延した
    // 取得開始が現在の確認の本体取得を失効させてしまう（必須30）。
    private val memberFetchGates = MemberFetchGateRegistry()
    // 非表示確認の状態（停止確認・本体の版確認）の置き場。編集画面を離れて
    // も保持し、一覧・編集間の移動で失わない（必須20）。
    private val archiveVerifications = ArchiveVerificationStore()

    fun archiveVerification(memberId: String): ArchiveVerificationTracker =
        archiveVerifications.trackerFor(memberId)

    // 役割追加ダイアログの下書きの置き場。編集画面を離れても保持し、
    // 明示的に破棄するまで残す（必須21）。
    val roleDialogDraft = RoleDialogDraftState()
    // 保留の発生と取得の開始の前後関係を区別するための単調増加カウンタ（必須5）。
    private var eventSeq = 0L

    private fun change(transform: (MembersSettingsState) -> MembersSettingsState) {
        state.value = transform(state.value)
    }

    private suspend fun <T> call(block: suspend () -> ApiResult<T>): ApiResult<T> =
        try {
            block()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        }

    private fun auth(result: ApiResult<*>): Boolean {
        // Only 401 ends the session. A 403 (e.g. Cloudflare Access denial) is a
        // plain error: the session may still be valid and re-login cannot fix it.
        if (result is ApiResult.Err && result.kind == HttpKind.AUTH_REQUIRED) {
            if (!state.value.expired) {
                gate.invalidate()
                change {
                    it.copy(
                        loading = false,
                        saving = false,
                        expired = true,
                        error = settingsErrorMessage(result),
                    )
                }
                onAuthExpired()
            }
            return true
        }
        return state.value.expired
    }

    private fun noteWriteResult(
        result: ApiResult<*>,
        target: WriteHoldTarget,
        writeStarted: Boolean = true,
    ) {
        if (writeHoldApplies(result, writeStarted)) {
            val occurredAt = ++eventSeq
            change { it.copy(writeHolds = it.writeHolds + (target to occurredAt)) }
        }
    }

    /**
     * 全件再取得。[verifiedHolds] は、この再取得で本人が最新状態を確認した
     * ことになる保留対象（既定はメンバー側の確認導線なので MEMBER のみ）。
     * 役割ダイアログの確認は ROLE を渡し、メンバー作成の保留は解除しない。
     */
    fun refresh(
        verifiedHolds: Set<WriteHoldTarget> = setOf(WriteHoldTarget.MEMBER),
        onLoaded: (() -> Unit)? = null,
    ) {
        if (state.value.expired) return
        scope.launch { readAll(verifiedHolds, onLoaded) }
    }

    private suspend fun readAll(
        verifiedHolds: Set<WriteHoldTarget>,
        onLoaded: (() -> Unit)?,
    ) {
        val token = gate.begin()
        // 取得の開始時点を控える。この取得で解除できるのは、開始より前に
        // 発生していた保留だけ（必須5）。
        val fetchStartedAt = ++eventSeq
        change { it.copy(loading = true, error = null) }
        val members = call { api.members() }
        if (auth(members) || !gate.isCurrent(token)) return
        val providers = call { api.providers() }
        if (auth(providers) || !gate.isCurrent(token)) return
        val roles = call { api.roles() }
        if (auth(roles) || !gate.isCurrent(token)) return
        val failure = (members as? ApiResult.Err)
            ?: (providers as? ApiResult.Err)
            ?: (roles as? ApiResult.Err)
        if (failure != null) {
            change { it.copy(loading = false, error = settingsErrorMessage(failure)) }
            return
        }
        if (members is ApiResult.Ok && providers is ApiResult.Ok && roles is ApiResult.Ok) {
            change {
                it.copy(
                    members = members.value,
                    providers = providers.value,
                    roles = roles.value,
                    loading = false,
                    loaded = true,
                    error = null,
                    // 確認できた対象の保留だけ解除する（対象外は残る）。
                    // 取得開始後に発生した保留は、この取得では確認できて
                    // いないため解除しない（必須5）。
                    writeHolds = clearVerifiedWriteHolds(
                        it.writeHolds,
                        verifiedHolds,
                        fetchStartedAt,
                    ),
                )
            }
            onLoaded?.invoke()
        }
    }

    fun saveMember(
        existing: MemberDto?,
        body: JsonObject,
        onResult: (MemberSaveOutcome) -> Unit,
    ) {
        if (state.value.saving || state.value.expired || state.value.writeUncertain) return
        change { it.copy(saving = true) }
        scope.launch {
            if (existing == null) {
                val result = call { api.createMember(body) }
                change { it.copy(saving = false) }
                noteWriteResult(result, WriteHoldTarget.MEMBER)
                // 成功した書き込みより前に開始した個別取得は古い状態なので、
                // その結果で一覧を巻き戻さない（必須26）。
                if (result is ApiResult.Ok) { gate.invalidate(); memberFetchGates.invalidateAll() }
                auth(result)
                onResult(MemberSaveOutcome.Completed(result))
                return@launch
            }
            // Re-read the member right before saving and refuse to write
            // from a stale form (Web members-screen.tsx does the same).
            when (val latest = call { api.member(existing.id) }) {
                is ApiResult.Err -> {
                    // 書き込み開始前の取得失敗は結果不明ではない。保留にも入れず、
                    // 入力を保持したまま再試行できる形で返す。
                    change { it.copy(saving = false) }
                    auth(latest)
                    onResult(MemberSaveOutcome.PreflightFailed(latest))
                }
                is ApiResult.Ok -> {
                    // 競合（版照合で弾いた場合）は書き込み未開始なので保留対象にしない。
                    val writeStarted = !memberSaveBaselineChanged(existing, latest.value)
                    val result = if (!writeStarted) {
                        ApiResult.Err(HttpKind.CONFLICT, 409, null)
                    } else {
                        call { api.updateMember(existing.id, body) }
                    }
                    change { it.copy(saving = false) }
                    noteWriteResult(result, WriteHoldTarget.MEMBER, writeStarted = writeStarted)
                    if (result is ApiResult.Ok) { gate.invalidate(); memberFetchGates.invalidateAll() }
                    auth(result)
                    onResult(MemberSaveOutcome.Completed(result))
                }
            }
        }
    }

    fun setArchived(
        member: MemberDto,
        archived: Boolean,
        onResult: (ApiResult<Unit>) -> Unit,
    ) {
        if (state.value.saving || state.value.expired || state.value.writeUncertain) return
        change { it.copy(saving = true) }
        scope.launch {
            val result = call { api.setMemberArchived(member, archived) }
            change { it.copy(saving = false) }
            noteWriteResult(result, WriteHoldTarget.MEMBER)
            if (result is ApiResult.Ok) { gate.invalidate(); memberFetchGates.invalidateAll() }
            auth(result)
            onResult(result)
        }
    }

    /**
     * メンバー本体だけを再取得する（個別停止の完了後に版が進むため、必須20）。
     * 全件取得と同じ世代管理に参加する：開始後に全件取得や書き込みが進んでいたら、
     * 古い個別取得の結果で一覧の対象行を巻き戻さない（必須26）。失効した取得の
     * 結果は呼び出し元へも返さない（コールバック自体を実行しない）。
     * 個別取得の失効判定はメンバーIDごとのゲートで行い、別メンバーの取得
     * 開始では失効しない（必須30）。
     */
    fun loadMember(
        memberId: String,
        stillWanted: () -> Boolean = { true },
        onResult: (ApiResult<MemberDto>) -> Unit,
    ) {
        if (state.value.expired) return
        val token = gate.snapshot()
        val fetchGate = memberFetchGates.gateFor(memberId)
        val fetchToken = fetchGate.begin()
        scope.launch {
            val result = call { api.member(memberId) }
            // 後から開始した同じメンバーの個別取得・全件取得・書き込みで失効
            // した取得の結果は、対象行にも呼び出し元（確認ダイアログの版照合）
            // にも渡さない。古い応答が後着して新しい版を巻き戻すのを防ぐ
            // （必須26）。別メンバーの取得では失効しない（必須30）。
            val superseded = !fetchGate.isCurrent(fetchToken) || !gate.isCurrent(token)
            if (superseded || !stillWanted()) return@launch
            if (!auth(result) && result is ApiResult.Ok) {
                val fresh = result.value
                change {
                    it.copy(
                        members = it.members.map { row ->
                            if (row.id == fresh.id) fresh else row
                        },
                    )
                }
            }
            onResult(result)
        }
    }

    /**
     * 本人が入力の破棄を明示的に選んだ時だけ、対象の保留を解除する。
     * 一覧の確認（refresh）とは分離する（必須21）。
     */
    fun clearWriteHold(target: WriteHoldTarget) {
        change { it.copy(writeHolds = it.writeHolds - target) }
    }

    fun loadMemberProtection(
        memberId: String,
        onResult: (ApiResult<ProtectionDto>) -> Unit,
    ) {
        if (state.value.expired) return
        scope.launch {
            val result = call { api.protectionJobs("members", memberId) }
            auth(result)
            onResult(result)
        }
    }

    /**
     * S4（メンバー非表示確認）の個別取消導線。接続側と同じく、送信直前に詳細を
     * 取得して状態が変わっていたら送信しない（[SettingsApi.cancelProtectionJob]）。
     */
    fun cancelProtectionJob(
        job: ProtectionJobDto,
        onResult: (JobCancelOutcome) -> Unit,
    ) {
        if (state.value.expired) return
        scope.launch {
            val wrapped = call { ApiResult.Ok(api.cancelProtectionJob(job), 200) }
            val outcome = when (wrapped) {
                is ApiResult.Ok -> wrapped.value
                is ApiResult.Err -> JobCancelOutcome.Failed(wrapped)
            }
            val error = when (outcome) {
                is JobCancelOutcome.PreflightFailed -> outcome.error
                is JobCancelOutcome.Failed -> outcome.error
                else -> null
            }
            if (error != null) auth(error)
            onResult(outcome)
        }
    }

    fun createRole(
        name: String,
        description: String,
        prompt: String,
        onResult: (ApiResult<RoleDto>) -> Unit,
    ) {
        if (state.value.expired) return
        if (state.value.writeUncertain) {
            // Held: a previous create may already be committed. Surface the
            // hold instead of sending a duplicate.
            onResult(ApiResult.Err(HttpKind.UNKNOWN, 0, null))
            return
        }
        scope.launch {
            val result = call { api.createRole(name, description, prompt) }
            noteWriteResult(result, WriteHoldTarget.ROLE)
            if (auth(result)) {
                onResult(result)
                return@launch
            }
            if (result is ApiResult.Ok) {
                val refreshed = call { api.roles() }
                if (!auth(refreshed)) {
                    if (refreshed is ApiResult.Ok) {
                        change { it.copy(roles = refreshed.value) }
                    } else {
                        change {
                            it.copy(
                                roles = (it.roles + result.value)
                                    .distinctBy { role -> role.id }
                                    .sortedBy { role -> role.sortOrder },
                            )
                        }
                    }
                }
            }
            onResult(result)
        }
    }
}

private sealed interface MemberMode {
    data object ListMode : MemberMode
    data object CreateMode : MemberMode
    data class EditMode(val id: String) : MemberMode
}

@Composable
fun MembersSettingsScreen(services: AppServices, onAuthExpired: () -> Unit) {
    val auth by rememberUpdatedState(onAuthExpired)
    key(services) {
        val api = remember { SettingsApi(services.apiClient) }
        val scope = rememberCoroutineScope()
        val holder = remember { MembersSettingsHolder(api, scope) { auth() } }
        val state by holder.flow.collectAsState()
        LaunchedEffect(holder) { holder.refresh() }

        var mode by remember { mutableStateOf<MemberMode>(MemberMode.ListMode) }
        var formEpoch by remember { mutableIntStateOf(0) }
        var formError by remember { mutableStateOf<String?>(null) }

        LaunchedEffect(state.loaded, state.members, mode) {
            val current = mode
            if (current is MemberMode.EditMode && state.loaded &&
                state.members.none { it.id == current.id }
            ) {
                mode = MemberMode.ListMode
                formError = null
            }
        }

        if (state.expired) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text(
                    text = "セッションの有効期限が切れました",
                    style = MaterialTheme.typography.bodyMedium,
                    color = ChatColor.Foreground,
                )
            }
        } else {
            when (val current = mode) {
                MemberMode.ListMode -> MembersList(
                    state = state,
                    onEdit = { member ->
                        // Opening the editor mid-refresh would seed the form
                        // from a stale row while the diff baseline moves to
                        // the refreshed row, resurrecting overwritten values.
                        if (!state.loading) {
                            formError = null
                            mode = MemberMode.EditMode(member.id)
                        }
                    },
                    onCreate = {
                        formError = null
                        mode = MemberMode.CreateMode
                    },
                    onRetry = { holder.refresh() },
                )
                MemberMode.CreateMode -> key(formEpoch) {
                    MemberEditor(
                        holder = holder,
                        state = state,
                        openedMember = null,
                        formError = formError,
                        onFormError = { formError = it },
                        onClose = {
                            mode = MemberMode.ListMode
                            formError = null
                        },
                    )
                }
                is MemberMode.EditMode -> {
                    val member = state.members.firstOrNull { it.id == current.id }
                    if (member == null) {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(24.dp),
                                strokeWidth = 2.dp,
                                color = ChatColor.Accent,
                            )
                        }
                    } else {
                        key(formEpoch) {
                            MemberEditor(
                                holder = holder,
                                state = state,
                                openedMember = member,
                                formError = formError,
                                onFormError = { formError = it },
                                onClose = {
                                    mode = MemberMode.ListMode
                                    formError = null
                                },
                                onReopen = { formEpoch++ },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun MembersList(
    state: MembersSettingsState,
    onEdit: (MemberDto) -> Unit,
    onCreate: () -> Unit,
    onRetry: () -> Unit,
) {
    when {
        state.loading && !state.loaded -> Box(
            modifier = Modifier.fillMaxSize(),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(24.dp),
                    strokeWidth = 2.dp,
                    color = ChatColor.Accent,
                )
                Text(
                    text = "メンバーを取得中",
                    style = MaterialTheme.typography.bodyMedium,
                    color = ChatColor.MutedForeground,
                )
            }
        }
        state.error != null && !state.loaded -> Column(
            modifier = Modifier.fillMaxSize().padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Text(
                text = state.error.orEmpty(),
                style = MaterialTheme.typography.bodyMedium,
                color = ChatColor.StateFailedForeground,
            )
            Spacer(Modifier.height(12.dp))
            SecondaryPillButton(label = "再取得", onClick = onRetry)
        }
        else -> {
            val active = state.members.filter { !it.isArchived }
            val archived = state.members.filter { it.isArchived }
            Column(Modifier.fillMaxSize()) {
                if (state.error != null) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = state.error.orEmpty(),
                            modifier = Modifier.weight(1f),
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.StateFailedForeground,
                        )
                        SecondaryPillButton(label = "再取得", onClick = onRetry)
                    }
                }
                if (state.loading) {
                    LinearProgressIndicator(
                        modifier = Modifier.fillMaxWidth(),
                        color = ChatColor.Accent,
                    )
                }
                LazyColumn(
                    modifier = Modifier.fillMaxWidth().weight(1f),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (active.isEmpty()) {
                        item(key = "empty") {
                            Text(
                                text = "登録されているメンバーはまだありません",
                                modifier = Modifier.padding(vertical = 8.dp),
                                style = MaterialTheme.typography.bodyMedium,
                                color = ChatColor.MutedForeground,
                            )
                        }
                    }
                    items(active.size, key = { index -> active[index].id }) { index ->
                        val member = active[index]
                        MemberRow(member = member, onClick = { onEdit(member) })
                    }
                    item(key = "new-member") {
                        NewMemberRow(onClick = onCreate)
                    }
                    if (archived.isNotEmpty()) {
                        item(key = "archived-heading") {
                            Text(
                                text = "非表示中",
                                modifier = Modifier
                                    .padding(top = 12.dp, bottom = 2.dp)
                                    .semantics { heading() },
                                style = MaterialTheme.typography.titleSmall,
                                color = ChatColor.MutedForeground,
                            )
                        }
                        items(
                            count = archived.size,
                            key = { index -> "archived:" + archived[index].id },
                        ) { index ->
                            val member = archived[index]
                            MemberRow(
                                member = member,
                                archived = true,
                                onClick = { onEdit(member) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun MemberRow(
    member: MemberDto,
    archived: Boolean = false,
    onClick: () -> Unit,
) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .clip(ChatShape.Card)
            .clickable(role = Role.Button, onClick = onClick),
        shape = ChatShape.Card,
        color = ChatColor.Surface,
        contentColor = ChatColor.Foreground,
        border = BorderStroke(1.dp, ChatColor.Border),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            MemberAvatarView(
                memberId = member.id,
                name = member.name,
                theme = member.theme,
                avatarImageData = member.avatarImageData,
                size = 36.dp,
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = member.name,
                    style = MaterialTheme.typography.titleSmall,
                    color = if (archived) ChatColor.MutedForeground else ChatColor.Foreground,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val subtitle = listOf(member.roleTitle, member.providerDisplayName)
                    .filter { it.isNotBlank() }
                    .joinToString("・")
                if (subtitle.isNotBlank()) {
                    Text(
                        text = subtitle,
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.MutedForeground,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Icon(
                imageVector = LucideIcons.ChevronRight,
                contentDescription = null,
                tint = ChatColor.SubtleForeground,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
private fun NewMemberRow(onClick: () -> Unit) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .clip(ChatShape.Card)
            .clickable(role = Role.Button, onClick = onClick),
        shape = ChatShape.Card,
        color = ChatColor.Surface,
        contentColor = ChatColor.Accent,
        border = BorderStroke(1.dp, ChatColor.Border),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "+ 新規メンバー",
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.bodyMedium,
                color = ChatColor.Accent,
            )
            Icon(
                imageVector = LucideIcons.ChevronRight,
                contentDescription = null,
                tint = ChatColor.Accent,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

private sealed interface RoleChoice {
    data object None : RoleChoice
    data class Existing(val role: RoleDto) : RoleChoice
    data object Add : RoleChoice
}

private data class DropdownOption<T>(val label: String, val value: T)

@Composable
private fun MemberEditor(
    holder: MembersSettingsHolder,
    state: MembersSettingsState,
    openedMember: MemberDto?,
    formError: String?,
    onFormError: (String?) -> Unit,
    onClose: () -> Unit,
    onReopen: () -> Unit = {},
) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val saving = state.saving

    // Snapshot the member exactly as the editor was opened. The live list row
    // can be refreshed underneath this editor; the form's initial values and
    // its diff baseline must stay on that same saved data, otherwise a later
    // refresh would silently move the baseline and resurrect stale values
    // into the next PATCH. (key(formEpoch) at the call site re-snapshots on
    // an explicit reopen.)
    val member = remember { openedMember }
    // 保存の差分・版照合の基準。保存時競合のあと、本人が最新状態を確認して
    // 「最新を基準に編集を続ける」を選んだ時だけ最新へ差し替える（入力中の
    // 下書きは差し替えない）。
    var baseline by remember { mutableStateOf(openedMember) }
    // 保存時競合で取得した最新のメンバー。下書きを保持したまま本人に確認させる。
    var conflictLatest by remember { mutableStateOf<MemberDto?>(null) }
    // Archived members are read-only, matching Web (edit after restoring).
    val readOnly = member?.isArchived == true

    val initialTheme = member?.theme ?: ThemePref.Automatic
    var name by remember { mutableStateOf(member?.name.orEmpty()) }
    var roleId by remember { mutableStateOf(member?.roleId) }
    var roleTitle by remember { mutableStateOf(member?.roleTitle.orEmpty()) }
    var avatarImageData by remember { mutableStateOf(member?.avatarImageData) }
    var theme by remember {
        mutableStateOf<ThemePref>(
            if (initialTheme is ThemePref.Hex) ThemePref.Automatic else initialTheme
        )
    }
    var hexText by remember {
        mutableStateOf((initialTheme as? ThemePref.Hex)?.value.orEmpty())
    }
    var hexActive by remember { mutableStateOf(initialTheme is ThemePref.Hex) }
    var providerId by remember { mutableStateOf(member?.providerId.orEmpty()) }
    var model by remember { mutableStateOf(member?.defaultModel) }
    var effort by remember { mutableStateOf(member?.defaultEffort) }
    var customPrompt by remember { mutableStateOf(member?.defaultCustomPrompt) }

    var avatarBusy by remember { mutableStateOf(false) }
    var avatarError by remember { mutableStateOf<String?>(null) }
    var confirmArchive by remember { mutableStateOf(false) }
    var archiveProtection by remember { mutableStateOf<ProtectionDto?>(null) }
    var archiveProtectionError by remember { mutableStateOf<String?>(null) }
    var archiveProtectionLoading by remember { mutableStateOf(false) }
    // 非表示確認の取得世代。閉じて開き直した時に、古い取得の成功が新しい確認の
    // 結果として採用されて確定できてしまわないようにする。
    var archiveSession by remember { mutableStateOf<Any?>(null) }
    var archiveJobErrors by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    // 非表示の版照合に使うメンバー本体。個別停止の完了で updated_at が進むため、
    // 停止後は本体を再取得して差し替える（編集開始時の版のままだと 409 になる。必須20）。
    var archiveTarget by remember { mutableStateOf(openedMember) }
    // archiveTarget が最新の本体確認で得た版かどうか。本体確認が未完了・失敗の
    // 間は古い版で非表示を確定させない（必須20）。
    var archiveTargetVerified by remember { mutableStateOf(false) }
    // 停止完了の確認と本体取得の継続管理（必須20・27）。停止要求を受け付けた
    // ジョブが保護ジョブ再取得で作業中でなくなったことを確認してからでないと、
    // 本体の版を確定に使わない。保持場所は Holder 側（メンバー別）で、編集
    // 画面を離れて一覧に戻り再編集しても確認状態を失わない（必須20）。
    val archiveVerification = remember {
        openedMember?.let { holder.archiveVerification(it.id) }
            ?: ArchiveVerificationTracker()
    }
    var archiveMemberError by remember { mutableStateOf<String?>(null) }
    // 状態変化で取消を送信しなかった案内。対象行が再取得後の一覧から消えても
    // 表示先を失わないよう、行に紐づけない形で保持する。複数ジョブ分を
    // ジョブごとに積み、後発の確認処理が先の案内を上書きしない（必須19）。
    var archiveNotices by remember { mutableStateOf<List<String>>(emptyList()) }

    // loadArchiveProtection と refreshArchiveTarget は互いを呼ぶ（保護確認の
    // 成功後に本体取得へ継続し、本体取得が停止未確認で止まったら保護確認を
    // 取り直す）。ローカル関数の前方参照はできないため、本体取得側は
    // この参照経由で呼ぶ。
    val refreshArchiveTargetRef = remember { arrayOfNulls<(Any) -> Unit>(1) }
    val loadArchiveProtectionRef = remember { arrayOfNulls<(Any) -> Unit>(1) }

    // メンバー本体を取り直し、版照合に使う対象を最新化する。失敗は握りつぶさず、
    // 未確認のまま確定できない状態にする（必須20）。
    fun refreshArchiveTarget(session: Any) {
        if (!archiveVerification.owns(session)) return
        val target = member ?: return
        archiveTargetVerified = false
        archiveMemberError = null
        // 停止完了が未確認の間は本体を取得しても確定に使えない（必須20）。
        val fetchToken = archiveVerification.beginCheckedMemberRead(session)
        if (fetchToken == null) {
            archiveMemberError = "停止の完了をまだ確認できていません。" +
                "対象ジョブが作業中でなくなってから、メンバー本体を再取得してください。"
            // 停止完了は保護ジョブの再取得でしか確認できないため、そちらを
            // 取り直す。成功すれば継続で本体取得まで進む（必須20・27）。
            loadArchiveProtectionRef[0]?.invoke(session)
            return
        }
        holder.loadMember(target.id, stillWanted = {
            archiveVerification.acceptsMember(session, fetchToken)
        }) { result ->
            // The Holder checked the same session and read token before updating the row.
            if (!archiveVerification.acceptsMember(session, fetchToken)) return@loadMember
            when (result) {
                is ApiResult.Ok -> {
                    archiveTarget = result.value
                    archiveTargetVerified = true
                    archiveMemberError = null
                    archiveVerification.onMemberLoaded()
                }
                is ApiResult.Err -> {
                    archiveTargetVerified = false
                    archiveVerification.onMemberFailed()
                    archiveMemberError = "メンバー本体の最新状態を確認できませんでした。" +
                        "古い版では確定できないため、再取得してください。" +
                        settingsErrorMessage(result)
                }
            }
        }
    }

    fun loadArchiveProtection(session: Any) {
        if (!archiveVerification.owns(session)) return
        val target = member ?: return
        val token = archiveVerification.beginProtectionRead(session) ?: return
        archiveProtection = null
        archiveProtectionError = null
        archiveProtectionLoading = true
        holder.loadMemberProtection(target.id) cb@{ result ->
            // 現在の確認操作に対する取得結果だけを反映する。失効した取得でも、
            // 本体取得が必要な状態（archiveVerification）は残るため、後続の
            // 取得の成功時に継続する（必須27）。
            if (!archiveVerification.acceptsProtection(session, token)) return@cb
            archiveProtectionLoading = false
            when (result) {
                is ApiResult.Ok -> {
                    archiveProtection = result.value
                    // 停止完了が確認でき、本体の取り直しがまだ必要なら続けて
                    // 本体を取得する。停止がまだ完了していない間は本体の版を
                    // 確定に使わない（必須20）。
                    if (archiveVerification.onProtectionLoaded(result.value)) {
                        refreshArchiveTargetRef[0]?.invoke(session)
                    } else if (archiveVerification.pendingStopJobIds.isNotEmpty()) {
                        archiveMemberError = "停止の完了をまだ確認できていません。" +
                            "対象ジョブが作業中でなくなってから、メンバー本体を再取得してください。"
                    }
                }
                is ApiResult.Err -> {
                    // 失敗時は成功結果を持たない（確定は archiveProtection の
                    // 非 null が条件なので、古い成功が残ると確定できてしまう）。
                    archiveProtection = null
                    archiveProtectionError = settingsErrorMessage(result)
                }
            }
        }
    }

    refreshArchiveTargetRef[0] = { refreshArchiveTarget(it) }
    loadArchiveProtectionRef[0] = { loadArchiveProtection(it) }

    fun cancelArchiveProtectionJob(session: Any, job: ProtectionJobDto) {
        if (saving || state.expired || !archiveVerification.beginCancel(session, job.id)) return
        archiveJobErrors = archiveJobErrors - job.id
        holder.cancelProtectionJob(job) { outcome ->
            archiveVerification.finishCancel(job.id, outcome)
            if (!archiveVerification.owns(session)) return@cancelProtectionJob
            when (outcome) {
                is JobCancelOutcome.Sent -> Unit // finishCancel forwards the fact to the active owner.
                is JobCancelOutcome.StatusChanged -> {
                    archiveJobErrors = archiveJobErrors + (job.id to
                        "ジョブの状態が変わりました。送信していません")
                    // 行が一覧から消えても消えない案内にも残す。ジョブごとに
                    // 積み、後発の案内で上書きしない（必須19）。
                    archiveNotices = appendArchiveNotice(
                        archiveNotices,
                        cancelNotSentMessage(job.title, outcome.freshStatus),
                    )
                }
                is JobCancelOutcome.PreflightFailed -> {
                    archiveJobErrors = archiveJobErrors + (job.id to
                        "ジョブの最新状態を確認できなかったため、送信していません")
                }
                is JobCancelOutcome.Failed -> {
                    val message = if (outcome.error.kind == HttpKind.CONFLICT) {
                        "ジョブの状態が変わりました。再取得して確認してください"
                    } else {
                        "取消・停止の成否を確認できませんでした。${settingsErrorMessage(outcome.error)}"
                    }
                    archiveJobErrors = archiveJobErrors + (job.id to message)
                    if (outcome.statusChangedOnPost) {
                        archiveNotices = appendArchiveNotice(archiveNotices, "${job.title}：$message")
                    }
                }
            }
        }
    }

    fun openArchiveConfirmation() {
        val session = Any()
        archiveSession = session
        archiveProtection = null
        archiveMemberError = null
        archiveTargetVerified = false
        archiveVerification.openConfirmation(session) {
            archiveTargetVerified = false
            archiveMemberError = null
            if (member != null && !member.isArchived) loadArchiveProtection(session)
        }
        confirmArchive = true
        if (member != null && !member.isArchived) loadArchiveProtection(session)
    }

    fun closeArchiveConfirmation() {
        archiveSession?.let { archiveVerification.closeConfirmation(it) }
        archiveSession = null
        confirmArchive = false
    }

    // Also detach the owner when navigation removes the entire editor.
    DisposableEffect(archiveVerification) {
        onDispose { archiveSession?.let { archiveVerification.closeConfirmation(it) } }
    }

    var showRoleDialog by remember { mutableStateOf(false) }
    // 下書きの正本は Holder 側（roleDialogDraft）。編集画面を離れて再編集
    // しても、明示的に破棄するまで入力を保持する（必須21）。この画面の
    // state は Holder の下書きで初期化し、入力のたびに同期する。
    var roleDialogName by remember { mutableStateOf(holder.roleDialogDraft.name) }
    var roleDialogDescription by remember {
        mutableStateOf(holder.roleDialogDraft.description)
    }
    var roleDialogPrompt by remember { mutableStateOf(holder.roleDialogDraft.prompt) }
    var roleDialogError by remember { mutableStateOf<String?>(null) }
    var roleDialogBusy by remember { mutableStateOf(false) }
    // 役割の保留について最新一覧を確認済みか。一覧確認と入力破棄を分離し、
    // 破棄は本人が明示的に選んだ時だけ行う（必須21）。
    var roleHoldObserved by remember { mutableStateOf(holder.roleDialogDraft.observed) }

    val avatarPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) {
            avatarBusy = true
            avatarError = null
            scope.launch {
                val encoded = try {
                    withContext(Dispatchers.IO) { encodeAvatar(context, uri) }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                }
                avatarBusy = false
                when {
                    encoded == null -> avatarError = "画像を開けません"
                    encoded.length > AVATAR_MAX_LENGTH ->
                        avatarError = "画像が大きすぎて保存できません。別の画像を選んでください"
                    else -> avatarImageData = encoded
                }
            }
        }
    }

    val provider = state.providers.firstOrNull { it.id == providerId }
    val modelOpts = remember(provider) { provider?.let { modelOptions(it) }.orEmpty() }
    val effortOpts = remember(provider, model) {
        if (provider == null) emptyList<String>() else effortOptions(provider, model)
    }
    val modelsSupported = provider?.supportsModelSelection == true
    val effortsSupported = provider?.supportsEffortSelection == true
    val promptSupported = provider?.supportsCustomPrompt == true

    val parsedHex = parseHexColor(hexText)
    val resolvedTheme: ThemePref = if (hexActive && parsedHex != null) {
        ThemePref.Hex(hexText.trim().lowercase(Locale.ROOT))
    } else {
        theme
    }
    val automaticSelected = !hexActive && theme is ThemePref.Automatic
    val paletteSelectedKey = if (!hexActive) (theme as? ThemePref.Palette)?.key else null
    val hexSelected = hexActive && parsedHex != null

    // 現在の入力を下書きスナップショットとして取り出す（必須15の比較・マージ用）。
    fun currentDraft(): MemberDraftSnapshot = MemberDraftSnapshot(
        name = name,
        roleId = roleId,
        roleTitle = roleTitle,
        avatarImageData = avatarImageData,
        theme = resolvedTheme,
        providerId = providerId,
        model = model,
        effort = effort,
        customPrompt = customPrompt,
    )

    fun applyDraft(draft: MemberDraftSnapshot) {
        name = draft.name
        roleId = draft.roleId
        roleTitle = draft.roleTitle
        avatarImageData = draft.avatarImageData
        when (val draftTheme = draft.theme) {
            is ThemePref.Hex -> {
                theme = ThemePref.Automatic
                hexActive = true
                hexText = draftTheme.value
            }
            is ThemePref.Palette -> {
                theme = draftTheme
                hexActive = false
                hexText = ""
            }
            ThemePref.Automatic, ThemePref.Unknown -> {
                theme = ThemePref.Automatic
                hexActive = false
                hexText = ""
            }
        }
        providerId = draft.providerId
        model = draft.model
        effort = draft.effort
        customPrompt = draft.customPrompt
    }

    val sortedRoles = remember(state.roles) { state.roles.sortedBy { it.sortOrder } }
    val sortedProviders = remember(state.providers) {
        state.providers.sortedWith(
            compareByDescending<ProviderDto> { it.isEnabled }.thenBy { it.displayName }
        )
    }

    fun chooseAutomatic() {
        theme = ThemePref.Automatic
        hexActive = false
        hexText = ""
    }

    fun choosePalette(key: String) {
        theme = ThemePref.Palette(key)
        hexActive = false
        hexText = ""
    }

    fun selectModel(next: String?) {
        model = next
        if (effort != null && provider != null && effort !in effortOptions(provider, next)) {
            effort = null
        }
    }

    fun submit() {
        if (saving || readOnly || state.writeUncertain) return
        val trimmedName = name.trim()
        if (trimmedName.isEmpty()) {
            onFormError("名前を入力してください")
            return
        }
        if (member == null && providerId.isBlank()) {
            onFormError("接続先を選択してください")
            return
        }
        val themeToSave: ThemePref
        if (hexActive) {
            val raw = hexText.trim()
            if (parseHexColor(raw) == null) {
                onFormError("有効なテーマカラーを選択してください")
                return
            }
            themeToSave = ThemePref.Hex(raw.lowercase(Locale.ROOT))
        } else {
            themeToSave = theme
        }
        val body = buildMemberBody(
            member = baseline,
            name = trimmedName,
            roleId = roleId,
            roleTitle = roleTitle,
            avatarImageData = avatarImageData,
            theme = themeToSave,
            providerId = providerId,
            model = model,
            effort = effort,
            // On create, a prompt typed for a previous provider must not be
            // submitted to a provider that does not support custom prompts.
            customPrompt = if (member == null && provider?.supportsCustomPrompt != true) {
                null
            } else {
                customPrompt
            },
        )
        if (baseline != null && body.isEmpty()) {
            onFormError(null)
            holder.refresh()
            onClose()
            return
        }
        onFormError(null)
        conflictLatest = null
        holder.saveMember(baseline, body) { outcome ->
            when (outcome) {
                is MemberSaveOutcome.PreflightFailed -> {
                    // 書き込みは開始していない。入力は保持したまま再試行できる。
                    onFormError(
                        "保存前の最新状態を確認できなかったため、送信していません。" +
                            "入力は保持されています。そのまま再度保存できます",
                    )
                }
                is MemberSaveOutcome.Completed -> when (val result = outcome.result) {
                    is ApiResult.Ok -> {
                        holder.refresh()
                        onClose()
                    }
                    is ApiResult.Err -> {
                        onFormError(settingsErrorMessage(result))
                        if (result.kind == HttpKind.CONFLICT) {
                            if (baseline != null) {
                                // 競合時はフォームを作り直さない。通常のジョブ完了
                                // （稼働秒数加算）でも updated_at は進むため、版照合は
                                // 維持しつつ、下書きを保持して最新状態を本人に
                                // 確認できるようにする。
                                val targetId = baseline!!.id
                                holder.refresh {
                                    conflictLatest =
                                        holder.flow.value.members.firstOrNull { it.id == targetId }
                                }
                            } else {
                                holder.refresh()
                            }
                        }
                    }
                }
            }
        }
    }

    BackHandler(enabled = !saving) { onClose() }
    // U-35必須10: the frame's back arrow must not bypass this form's back
    // handling — delegate to the same guard as the system Back above
    // (while saving, the press is consumed and nothing navigates).
    RegisterFrameChild(backHandler = {
        if (!saving) onClose()
        true
    })

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(ChatColor.Background)
            .imePadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(48.dp)
                .padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(
                onClick = { if (!saving) onClose() },
                enabled = !saving,
            ) {
                Icon(
                    imageVector = LucideIcons.ArrowLeft,
                    contentDescription = "一覧に戻る",
                    modifier = Modifier.size(20.dp),
                )
            }
            Text(
                text = if (member == null) "新しいメンバーを作成" else "メンバーの編集",
                // The editor has its own focusable heading; on disposal
                // the frame title requests focus again for the returned list.
                modifier = Modifier.screenHeading(focusKey = member?.id ?: "new-member"),
                style = MaterialTheme.typography.titleMedium,
                color = ChatColor.Foreground,
            )
        }
        Column(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            formError?.let { message ->
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(8.dp),
                    color = ChatColor.StateFailedBackground,
                    border = BorderStroke(1.dp, ChatColor.StateFailedForeground.copy(alpha = 0.3f)),
                ) {
                    Text(
                        text = message,
                        modifier = Modifier
                            .padding(horizontal = 12.dp, vertical = 8.dp)
                            .semantics { liveRegion = LiveRegionMode.Polite },
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.StateFailedForeground,
                    )
                }
            }

            if (readOnly) {
                Text(
                    text = "非表示中のメンバーは閲覧専用です。編集するには復帰してください",
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.MutedForeground,
                )
            }

            if (WriteHoldTarget.ROLE in state.writeUncertainTargets) {
                // 役割追加の保留でもメンバー操作は writeUncertain で抑止される。
                // ダイアログを閉じた後も、保留理由と復旧導線をメンバー画面に
                // 残す（必須25）。
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(8.dp),
                    color = ChatColor.StateAwaitingBackground,
                    border = BorderStroke(1.dp, ChatColor.StateAwaitingBorder),
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = "役割の追加結果が確認できていないため、メンバーの保存・非表示・復帰も保留しています。" +
                                "役割の追加ダイアログで最新の一覧を確認し、入力を破棄するか判断してください。",
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.StateAwaitingForeground,
                        )
                        SecondaryPillButton(
                            label = "役割の追加ダイアログを開く",
                            onClick = { showRoleDialog = true },
                            enabled = !saving,
                        )
                    }
                }
            }

            if (WriteHoldTarget.MEMBER in state.writeUncertainTargets) {
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(8.dp),
                    color = ChatColor.StateAwaitingBackground,
                    border = BorderStroke(1.dp, ChatColor.StateAwaitingBorder),
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = "送信結果が確認できませんでした。すでに登録されている可能性があるため、再送は保留しています。最新の一覧を確認してください。",
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.StateAwaitingForeground,
                        )
                        SecondaryPillButton(
                            label = "最新の一覧を確認",
                            onClick = {
                                if (member != null) {
                                    holder.refresh { onReopen() }
                                } else {
                                    holder.refresh()
                                    onClose()
                                }
                            },
                        )
                    }
                }
            }

            conflictLatest?.let { latest ->
                Surface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(8.dp),
                    color = ChatColor.StateAwaitingBackground,
                    border = BorderStroke(1.dp, ChatColor.StateAwaitingBorder),
                ) {
                    Column(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = "別の操作で状態が変更されたため、保存できませんでした。" +
                                "入力中の内容（下書き）はこの画面に保持しています。",
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.StateAwaitingForeground,
                        )
                        Text(
                            text = "最新の状態：${latest.name} ・ ${latest.providerDisplayName} ・ " +
                                "更新 ${memberJobTime(latest.updatedAt)}",
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.StateAwaitingForeground,
                        )
                        Text(
                            text = "下書きと最新の状態を見比べてから、どちらで進めるか選んでください。",
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.StateAwaitingForeground,
                        )
                        // 双方で変更した項目は、最新値と下書きを並べて比較できる
                        // ようにする。未編集の項目は最新を基準にすると最新値へ
                        // 置き換わり、巻き戻らない（必須15）。
                        val mergeBase = baseline
                        if (mergeBase != null) {
                            val draftNow = currentDraft()
                            val doublyChanged =
                                doublyChangedMemberFields(mergeBase, draftNow, latest)
                            if (doublyChanged.isEmpty()) {
                                Text(
                                    text = "あなたが変更した項目と最新の変更が重なる項目はありません。" +
                                        "「最新を基準に編集を続ける」と、未編集の項目は最新の値になります。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = ChatColor.StateAwaitingForeground,
                                )
                            } else {
                                doublyChanged.forEach { field ->
                                    Text(
                                        text = "${memberFieldLabel(field)}：" +
                                            "最新『${memberFieldValue(field, latest)}』／" +
                                            "下書き『${memberDraftFieldValue(field, draftNow)}』",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = ChatColor.StateAwaitingForeground,
                                    )
                                }
                                if (MemberDraftField.AVATAR in doublyChanged) {
                                    // 画像は有無や文字だけでは比べられないため、
                                    // 最新と下書きの実物を並べて確認できるように
                                    // する（必須15）。
                                    Row(
                                        horizontalArrangement = Arrangement.spacedBy(16.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Column(
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.spacedBy(2.dp),
                                        ) {
                                            MemberAvatarView(
                                                memberId = latest.id,
                                                name = latest.name,
                                                theme = latest.theme,
                                                avatarImageData = latest.avatarImageData,
                                                size = 48.dp,
                                            )
                                            Text(
                                                text = "最新のアバター",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = ChatColor.StateAwaitingForeground,
                                            )
                                        }
                                        Column(
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.spacedBy(2.dp),
                                        ) {
                                            MemberAvatarView(
                                                memberId = member?.id ?: "",
                                                name = name,
                                                theme = resolvedTheme,
                                                avatarImageData = avatarImageData,
                                                size = 48.dp,
                                            )
                                            Text(
                                                text = "下書きのアバター",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = ChatColor.StateAwaitingForeground,
                                            )
                                        }
                                    }
                                    SecondaryPillButton(
                                        label = "最新のアバター画像を使う（他の下書きは保持）",
                                        onClick = {
                                            // アバターだけを最新に差し替える。他の
                                            // 下書き項目はそのまま残る（必須15）。
                                            avatarImageData = latest.avatarImageData
                                            avatarError = null
                                        },
                                    )
                                }
                                Text(
                                    text = "重なる項目は下書きの値が優先されます。最新値にしたい項目は、" +
                                        "基準を切り替えた後に直してください。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = ChatColor.StateAwaitingForeground,
                                )
                            }
                        }
                        SecondaryPillButton(
                            label = "最新を基準に編集を続ける（下書きは保持）",
                            onClick = {
                                // 本人が変更した項目だけを下書きから残し、未編集の
                                // 項目は最新の値へ置き換えてから基準を最新にする。
                                // これで保存時の PATCH は本人の変更項目だけになる。
                                val base = baseline
                                if (base != null) {
                                    applyDraft(
                                        mergeMemberDraftWithLatest(base, currentDraft(), latest),
                                    )
                                }
                                baseline = latest
                                conflictLatest = null
                                onFormError(null)
                            },
                        )
                        SecondaryPillButton(
                            label = "下書きを破棄して最新で開き直す",
                            onClick = {
                                conflictLatest = null
                                holder.refresh { onReopen() }
                            },
                        )
                    }
                }
            }

            // 最新版の接続先では送信できない下書き項目（必須24）。基準を最新へ
            // 切り替えた後に残っていると、入力欄が無効で直せないまま保存が
            // 400 で拒否されるため、項目ごとに最新の値へ戻せる導線を出す。
            val unsupportedBase = baseline
            if (unsupportedBase != null && !readOnly) {
                val unsupportedProvider =
                    state.providers.firstOrNull { it.id == unsupportedBase.providerId }
                val unsupportedFields = unsupportedDraftFields(
                    unsupportedProvider,
                    currentDraft(),
                    unsupportedBase,
                )
                if (unsupportedFields.isNotEmpty()) {
                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(8.dp),
                        color = ChatColor.StateAwaitingBackground,
                        border = BorderStroke(1.dp, ChatColor.StateAwaitingBorder),
                    ) {
                        Column(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = "接続先「${unsupportedBase.providerDisplayName}」では" +
                                    "次の下書き項目が対応していないため、このままでは保存できません。" +
                                    "項目ごとに最新の値へ戻すか確認してください。",
                                style = MaterialTheme.typography.bodySmall,
                                color = ChatColor.StateAwaitingForeground,
                            )
                            unsupportedFields.forEach { field ->
                                Text(
                                    text = "${memberFieldLabel(field)}：" +
                                        "下書き『${memberDraftFieldValue(field, currentDraft())}』／" +
                                        "最新『${memberFieldValue(field, unsupportedBase)}』",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = ChatColor.StateAwaitingForeground,
                                )
                                SecondaryPillButton(
                                    label = "${memberFieldLabel(field)}を最新の値に戻す",
                                    onClick = {
                                        val draftNow = currentDraft()
                                        applyDraft(
                                            when (field) {
                                                MemberDraftField.MODEL ->
                                                    draftNow.copy(model = unsupportedBase.defaultModel)
                                                MemberDraftField.EFFORT ->
                                                    draftNow.copy(effort = unsupportedBase.defaultEffort)
                                                MemberDraftField.PROMPT ->
                                                    draftNow.copy(
                                                        customPrompt = unsupportedBase.defaultCustomPrompt,
                                                    )
                                                else -> draftNow
                                            },
                                        )
                                        onFormError(null)
                                    },
                                )
                            }
                        }
                    }
                }
            }

            Column(
                modifier = Modifier.fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(54.dp)
                        .clip(CircleShape)
                        .clickable(
                            enabled = !saving && !avatarBusy && !readOnly,
                            role = Role.Button,
                            onClickLabel = "アバター画像を選択",
                        ) { avatarPicker.launch("image/*") }
                        .semantics { contentDescription = "アバター画像を選択" },
                    contentAlignment = Alignment.Center,
                ) {
                    MemberAvatarView(
                        memberId = member?.id ?: "",
                        name = name,
                        theme = resolvedTheme,
                        avatarImageData = avatarImageData,
                        size = 54.dp,
                    )
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .size(19.dp)
                            .clip(CircleShape)
                            .background(ChatColor.Accent)
                            .border(2.dp, ChatColor.Surface, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = LucideIcons.Pencil,
                            contentDescription = null,
                            tint = ChatColor.AccentForeground,
                            modifier = Modifier.size(11.dp),
                        )
                    }
                }
                if (avatarBusy) {
                    Text(
                        text = "画像を処理中…",
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.MutedForeground,
                    )
                }
                if (avatarImageData != null) {
                    TextButton(
                        onClick = {
                            avatarImageData = null
                            avatarError = null
                        },
                        enabled = !saving && !avatarBusy && !readOnly,
                    ) {
                        Text("画像を削除")
                    }
                }
                avatarError?.let { message ->
                    Text(
                        text = message,
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.StateFailedForeground,
                    )
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "名前",
                    modifier = Modifier.padding(start = 2.dp),
                    style = MaterialTheme.typography.bodyMedium,
                    color = ChatColor.Foreground,
                )
                OutlinedTextField(
                    value = name,
                    onValueChange = {
                        name = it
                        onFormError(null)
                    },
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !saving && !readOnly,
                    singleLine = true,
                    shape = ChatShape.Input,
                    colors = chatFieldColors(),
                    textStyle = MaterialTheme.typography.bodyMedium,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                )
            }

            val roleText = when {
                roleId == null -> if (roleTitle.isBlank()) "なし" else roleTitle
                else -> sortedRoles.firstOrNull { it.id == roleId }?.name
                    ?: roleTitle.ifBlank { "現在の役割" }
            }
            val roleChoices: List<DropdownOption<RoleChoice>> = buildList {
                add(DropdownOption<RoleChoice>("なし", RoleChoice.None))
                sortedRoles.forEach { role ->
                    add(DropdownOption<RoleChoice>(role.name, RoleChoice.Existing(role)))
                }
                add(DropdownOption<RoleChoice>("+ 新しい役割を追加...", RoleChoice.Add))
            }
            DropdownField(
                label = "役割",
                valueText = roleText,
                enabled = !saving && !readOnly,
                options = roleChoices,
                onSelect = { choice ->
                    when (choice) {
                        RoleChoice.None -> {
                            roleId = null
                            roleTitle = ""
                        }
                        is RoleChoice.Existing -> {
                            roleId = choice.role.id
                            roleTitle = choice.role.name
                        }
                        RoleChoice.Add -> {
                            // 役割の保留中は、どの再表示経路でも入力を保持する。
                            // 通常の追加導線から開き直しても、明示的に破棄を
                            // 選ぶ前に入力を初期化しない（必須21）。
                            if (shouldResetRoleDialog(
                                    WriteHoldTarget.ROLE in state.writeUncertainTargets,
                                )
                            ) {
                                roleDialogName = ""
                                roleDialogDescription = ""
                                roleDialogPrompt = ""
                                roleDialogError = null
                                roleHoldObserved = false
                                holder.roleDialogDraft.clear()
                            }
                            showRoleDialog = true
                        }
                    }
                    onFormError(null)
                },
            )

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "テーマカラー",
                    modifier = Modifier.padding(start = 2.dp),
                    style = MaterialTheme.typography.bodyMedium,
                    color = ChatColor.Foreground,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .heightIn(min = 44.dp)
                            .selectable(
                                selected = automaticSelected,
                                role = Role.RadioButton,
                                enabled = !saving && !readOnly,
                                onClick = ::chooseAutomatic,
                            )
                            .semantics { contentDescription = "自動" },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        ThemeSwatch(
                            color = paletteColor(automaticThemeKey(member?.id ?: "")),
                            selected = automaticSelected,
                        )
                        Text(
                            text = "自動",
                            style = MaterialTheme.typography.bodySmall,
                            color = if (automaticSelected) ChatColor.Accent else ChatColor.Foreground,
                        )
                    }
                    THEME_PALETTE.forEach { key ->
                        val selected = paletteSelectedKey == key
                        Box(
                            modifier = Modifier
                                .size(44.dp)
                                .selectable(
                                    selected = selected,
                                    role = Role.RadioButton,
                                    enabled = !saving && !readOnly,
                                    onClick = { choosePalette(key) },
                                )
                                .semantics { contentDescription = paletteName(key) },
                            contentAlignment = Alignment.Center,
                        ) {
                            ThemeSwatch(color = paletteColor(key), selected = selected)
                        }
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedTextField(
                        value = hexText,
                        onValueChange = { input ->
                            hexText = input
                            hexActive = input.isNotBlank()
                            onFormError(null)
                        },
                        modifier = Modifier.weight(1f),
                        enabled = !saving && !readOnly,
                        singleLine = true,
                        shape = ChatShape.Input,
                        colors = chatFieldColors(),
                        textStyle = MaterialTheme.typography.bodyMedium,
                        placeholder = { Text("#RRGGBB") },
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Ascii,
                            imeAction = ImeAction.Done,
                        ),
                    )
                    val previewColor = parsedHex
                    val previewInk = if ((previewColor ?: ChatColor.SurfaceSubtle).luminance() > 0.17913f) {
                        Color.Black
                    } else {
                        Color.White
                    }
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(previewColor ?: ChatColor.SurfaceSubtle)
                            .border(
                                width = if (hexSelected) 2.dp else 1.dp,
                                color = if (hexSelected) ChatColor.Accent else ChatColor.BorderStrong,
                                shape = CircleShape,
                            ),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (hexSelected) {
                            Icon(
                                imageVector = LucideIcons.Check,
                                contentDescription = "自由色を選択中",
                                tint = previewInk,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                }
            }

            HorizontalDivider(thickness = 1.dp, color = Color(0xFFEDF0F5))

            if (member == null) {
                val providerText = sortedProviders.firstOrNull { it.id == providerId }?.displayName
                    ?: "選択してください"
                val providerChoices: List<DropdownOption<String>> = buildList {
                    add(DropdownOption("選択してください", ""))
                    sortedProviders.forEach { p ->
                        add(
                            DropdownOption(
                                label = p.displayName + if (!p.isEnabled) "（現在無効）" else "",
                                value = p.id,
                            )
                        )
                    }
                }
                DropdownField(
                    label = "接続先",
                    valueText = providerText,
                    enabled = !saving,
                    options = providerChoices,
                    onSelect = { next ->
                        if (next != providerId) {
                            providerId = next
                            model = null
                            effort = null
                            // Drop the prompt from the submission when the new
                            // provider cannot take one; leaving it in the
                            // disabled field would send it and fail with 400.
                            customPrompt = promptForProviderChange(
                                customPrompt,
                                sortedProviders.firstOrNull { it.id == next },
                            )
                        }
                        onFormError(null)
                    },
                )
                if (sortedProviders.none { it.isEnabled }) {
                    Text(
                        text = "有効な接続がありません。接続設定で有効にしてください。",
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.StateAwaitingForeground,
                    )
                }
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = "接続先",
                        modifier = Modifier.padding(start = 2.dp),
                        style = MaterialTheme.typography.bodyMedium,
                        color = ChatColor.Foreground,
                    )
                    Text(
                        // 基準（競合後は最新版）の接続先表示にそろえる。編集開始時の
                        // スナップショットのままでは内部の providerId と表示が
                        // 一致しなくなる（必須24）。
                        text = (baseline ?: member).providerDisplayName,
                        style = MaterialTheme.typography.bodyMedium,
                        color = ChatColor.Foreground,
                    )
                    Text(
                        text = "接続先の変更は差し替え導線から行います",
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.SubtleForeground,
                    )
                }
            }

            val selectedModel = model
            val modelLabel = selectedModel?.let { slug ->
                modelOpts.firstOrNull { it.slug == slug }?.displayName?.ifBlank { slug } ?: slug
            } ?: "未設定"
            val modelInvalid = selectedModel != null &&
                modelOpts.none { it.slug == selectedModel }
            val modelChoices: List<DropdownOption<String?>> = buildList {
                add(DropdownOption<String?>("未設定", null))
                if (modelInvalid) {
                    // Keep a saved value that lost its candidate visible so it
                    // can be explicitly cleared instead of silently kept.
                    add(DropdownOption<String?>("$selectedModel（現在無効・要調整）", selectedModel))
                }
                modelOpts.forEach { m ->
                    add(DropdownOption<String?>(m.displayName.ifBlank { m.slug }, m.slug))
                }
            }
            val modelHint = when {
                provider == null ->
                    if (member == null) "接続先を選択してください" else "接続情報を取得できません"
                !provider.supportsModelSelection -> "この接続は非対応"
                modelInvalid -> "要調整：このモデルは現在無効です。有効なモデルを選ぶか未指定にして保存してください"
                else -> null
            }
            DropdownField(
                label = "モデル",
                valueText = modelLabel,
                enabled = modelsSupported && !saving && !readOnly,
                options = modelChoices,
                onSelect = ::selectModel,
                hint = modelHint,
            )

            val selectedEffort = effort
            val effortInvalid = selectedEffort != null && selectedEffort !in effortOpts
            val effortChoices: List<DropdownOption<String?>> = buildList {
                add(DropdownOption<String?>("未設定", null))
                if (effortInvalid) {
                    add(DropdownOption<String?>("$selectedEffort（現在無効・要調整）", selectedEffort))
                }
                effortOpts.forEach { value -> add(DropdownOption<String?>(value, value)) }
            }
            val effortHint = when {
                provider == null ->
                    if (member == null) "接続先を選択してください" else "接続情報を取得できません"
                !provider.supportsEffortSelection -> "この接続は非対応"
                effortInvalid -> "要調整：選択中のモデルではこの推論レベルは選択できません"
                effortOpts.isEmpty() -> "推論レベルの候補がありません"
                else -> null
            }
            DropdownField(
                label = "推論レベル",
                valueText = selectedEffort ?: "未設定",
                // Even with no candidates left, the field stays usable while a
                // saved value exists so it can be explicitly cleared.
                enabled = effortsSupported &&
                    (effortOpts.isNotEmpty() || selectedEffort != null) &&
                    !saving && !readOnly,
                options = effortChoices,
                onSelect = { effort = it },
                hint = effortHint,
            )

            val promptHint = when {
                provider == null ->
                    if (member == null) "接続先を選択してください" else "接続情報を取得できません"
                !provider.supportsCustomPrompt -> "この接続は非対応"
                else -> null
            }
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "カスタムプロンプト",
                    modifier = Modifier.padding(start = 2.dp),
                    style = MaterialTheme.typography.bodyMedium,
                    color = ChatColor.Foreground,
                )
                OutlinedTextField(
                    value = customPrompt.orEmpty(),
                    onValueChange = { input ->
                        customPrompt = if (input.isEmpty()) null else input
                        onFormError(null)
                    },
                    modifier = Modifier.fillMaxWidth(),
                    enabled = promptSupported && !saving && !readOnly,
                    shape = ChatShape.Input,
                    colors = chatFieldColors(),
                    textStyle = MaterialTheme.typography.bodyMedium,
                    minLines = 4,
                )
                promptHint?.let { hint ->
                    Text(
                        text = hint,
                        modifier = Modifier.padding(start = 2.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.SubtleForeground,
                    )
                }
            }

            if (member != null) {
                val displayMember = baseline ?: member
                Text(
                    text = "適用中: モデル ${displayMember.effectiveModel ?: "未設定"} / 推論レベル ${displayMember.effectiveEffort ?: "未設定"}",
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.SubtleForeground,
                )
                // Surface the Worker's effective_settings.adjustments so the
                // reason a member cannot be newly assigned (409
                // settings_require_adjustment) is visible, with Web wording.
                displayMember.effectiveAdjustments.forEach { adjustment ->
                    Text(
                        text = "要調整：${adjustmentFieldLabel(adjustment.field)} " +
                            "${adjustment.savedValue.orEmpty()}（${settingsReasonText(adjustment.reason)}）・新規受付不可",
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.StateAwaitingForeground,
                    )
                }
            }
        }

        Column(Modifier.fillMaxWidth().background(ChatColor.Surface)) {
            HorizontalDivider(thickness = 1.dp, color = ChatColor.Border)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (member != null) {
                    if (member.isArchived) {
                        SecondaryPillButton(
                            label = "復帰する",
                            onClick = { openArchiveConfirmation() },
                            enabled = !saving && !state.writeUncertain,
                        )
                    } else {
                        DestructivePillButton(
                            label = "非表示にする",
                            onClick = { openArchiveConfirmation() },
                            enabled = !saving && !state.writeUncertain,
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                PrimaryPillButton(
                    label = "保存する",
                    onClick = { submit() },
                    enabled = !saving && !avatarBusy && !readOnly && !state.writeUncertain,
                )
            }
        }
    }

    if (showRoleDialog) {
        AlertDialog(
            onDismissRequest = { if (!roleDialogBusy) showRoleDialog = false },
            title = { Text("新しい役割を追加") },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedTextField(
                        value = roleDialogName,
                        onValueChange = {
                            roleDialogName = it
                            holder.roleDialogDraft.name = it
                            roleDialogError = null
                        },
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !roleDialogBusy,
                        singleLine = true,
                        shape = ChatShape.Input,
                        colors = chatFieldColors(),
                        textStyle = MaterialTheme.typography.bodyMedium,
                        label = { Text("役割名") },
                    )
                    OutlinedTextField(
                        value = roleDialogDescription,
                        onValueChange = {
                            roleDialogDescription = it
                            holder.roleDialogDraft.description = it
                        },
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !roleDialogBusy,
                        shape = ChatShape.Input,
                        colors = chatFieldColors(),
                        textStyle = MaterialTheme.typography.bodyMedium,
                        label = { Text("説明（任意）") },
                    )
                    OutlinedTextField(
                        value = roleDialogPrompt,
                        onValueChange = {
                            roleDialogPrompt = it
                            holder.roleDialogDraft.prompt = it
                        },
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !roleDialogBusy,
                        shape = ChatShape.Input,
                        colors = chatFieldColors(),
                        textStyle = MaterialTheme.typography.bodyMedium,
                        label = { Text("役割プロンプト") },
                        minLines = 3,
                    )
                    roleDialogError?.let { message ->
                        Text(
                            text = message,
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.StateFailedForeground,
                        )
                    }
                    if (WriteHoldTarget.ROLE in state.writeUncertainTargets) {
                        Text(
                            text = "作成結果が確認できていないため、再送は保留しています。最新の役割一覧を確認してください。",
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.StateAwaitingForeground,
                        )
                        if (!roleHoldObserved) {
                            SecondaryPillButton(
                                label = "最新の一覧を確認",
                                onClick = {
                                    // 一覧の確認だけを行い、入力も保留も変えない。
                                    // どの保留も解除しない（必須5・21）。
                                    holder.refresh(emptySet()) {
                                        roleHoldObserved = true
                                        holder.roleDialogDraft.observed = true
                                    }
                                },
                                enabled = !roleDialogBusy,
                            )
                        } else {
                            Text(
                                text = "最新の一覧を確認しました。入力はまだ保持しています。" +
                                    "以前の入力を破棄して閉じるか、このまま入力を残すか選んでください。",
                                style = MaterialTheme.typography.bodySmall,
                                color = ChatColor.StateAwaitingForeground,
                            )
                            // 入力を破棄する前に、作成が反映されたかを実際の一覧で
                            // 見比べられるようにする（必須21）。
                            Text(
                                text = if (sortedRoles.isEmpty()) {
                                    "現在の役割一覧：登録済みの役割はありません"
                                } else {
                                    "現在の役割一覧（下書きと見比べてください）：" +
                                        sortedRoles.joinToString("／") { role ->
                                            roleHoldComparisonLine(role)
                                        }
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = ChatColor.StateAwaitingForeground,
                            )
                            SecondaryPillButton(
                                label = "以前の入力を破棄して閉じる",
                                onClick = {
                                    // 破棄を選んだので役割の保留だけを解除する。
                                    // Holder 側の下書きもここで初めて破棄する（必須21）。
                                    holder.clearWriteHold(WriteHoldTarget.ROLE)
                                    holder.roleDialogDraft.clear()
                                    showRoleDialog = false
                                    roleDialogName = ""
                                    roleDialogDescription = ""
                                    roleDialogPrompt = ""
                                    roleDialogError = null
                                    roleHoldObserved = false
                                },
                                enabled = !roleDialogBusy,
                            )
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !roleDialogBusy && !state.writeUncertain,
                    onClick = {
                        val trimmed = roleDialogName.trim()
                        if (trimmed.isEmpty()) {
                            roleDialogError = "役割名を入力してください"
                        } else {
                            roleDialogBusy = true
                            roleDialogError = null
                            holder.createRole(trimmed, roleDialogDescription, roleDialogPrompt) { result ->
                                roleDialogBusy = false
                                when (result) {
                                    is ApiResult.Ok -> {
                                        // 作成できたので下書きは役目を終えた。
                                        holder.roleDialogDraft.clear()
                                        showRoleDialog = false
                                        roleId = result.value.id
                                        roleTitle = result.value.name
                                        onFormError(null)
                                    }
                                    is ApiResult.Err -> {
                                        roleDialogError = settingsErrorMessage(result)
                                    }
                                }
                            }
                        }
                    },
                ) {
                    Text(if (roleDialogBusy) "作成中…" else "作成")
                }
            },
            dismissButton = {
                TextButton(
                    enabled = !roleDialogBusy,
                    onClick = { showRoleDialog = false },
                ) {
                    Text("キャンセル")
                }
            },
        )
    }

    if (confirmArchive && member != null) {
        val restoring = member.isArchived
        // The dialog names the member actually being operated on: the saved
        // member, not whatever is currently typed into the name field.
        val targetName = archiveConfirmTargetName(archiveTarget, member)
        val session = archiveSession
        fun canSubmit(): Boolean = session != null && archiveVerification.owns(session) &&
            !saving && canConfirmMemberArchive(
                restoring = restoring,
                protectionLoaded = archiveProtection != null,
                targetVerified = archiveTargetVerified && !archiveVerification.needsMemberRefresh,
                cancelling = archiveVerification.cancellingJobIds.isNotEmpty(),
            )
        AlertDialog(
            onDismissRequest = { if (!saving) closeArchiveConfirmation() },
            title = {
                Text(if (restoring) "メンバーを復帰しますか？" else "メンバーを非表示にしますか？")
            },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (restoring) {
                        Text("『$targetName』を復帰します。")
                    } else {
                        Text("『$targetName』を非表示にします。名鑑の「非表示中」に移動します。")
                        Text(
                            "アーカイブすると、このメンバーは新規配属および新規指名（既存配属経由を含む）の候補から外れます。受付済みのジョブは、アーカイブ後も起動・再試行される場合があります",
                            style = MaterialTheme.typography.bodySmall,
                        )
                        Text(
                            "過去の記録・戦歴・既存配属の設定値は保持されます",
                            style = MaterialTheme.typography.bodySmall,
                        )
                        archiveNotices.forEach { notice ->
                            Text(
                                text = notice,
                                style = MaterialTheme.typography.bodySmall,
                                color = ChatColor.StateAwaitingForeground,
                            )
                        }
                        archiveMemberError?.let { message ->
                            Text(
                                text = message,
                                style = MaterialTheme.typography.bodySmall,
                                color = ChatColor.StateFailedForeground,
                            )
                            SecondaryPillButton(
                                label = "メンバー本体を再取得",
                                onClick = { session?.let { refreshArchiveTarget(it) } },
                                enabled = !saving,
                            )
                        }
                        if (!restoring && archiveProtection != null && !archiveTargetVerified &&
                            archiveMemberError == null
                        ) {
                            Text(
                                text = "メンバー本体の最新状態を確認中…",
                                style = MaterialTheme.typography.bodySmall,
                                color = ChatColor.MutedForeground,
                            )
                        }
                        when {
                            archiveProtectionLoading -> {
                                Text(
                                    "受付済みのジョブを確認中…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = ChatColor.MutedForeground,
                                )
                                LinearProgressIndicator(Modifier.fillMaxWidth())
                            }
                            archiveProtectionError != null -> {
                                Text(
                                    text = archiveProtectionError.orEmpty(),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = ChatColor.StateFailedForeground,
                                )
                                Text(
                                    "受付済みのジョブを確認できないため、非表示にはできません。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = ChatColor.StateFailedForeground,
                                )
                                SecondaryPillButton(
                                    label = "再取得",
                                    // 成功時は tracker の継続で本体取得まで進む（必須27）。
                                    onClick = { session?.let { loadArchiveProtection(it) } },
                                    enabled = !saving,
                                )
                            }
                            archiveProtection != null -> {
                                val protection = archiveProtection!!
                                Text(
                                    text = "受付済み（待機中）：${protection.queued}件　作業中：${protection.working}件",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = ChatColor.Foreground,
                                )
                                if (protection.jobs.isEmpty()) {
                                    Text(
                                        "現在、受付済み（待機中）または作業中のジョブはありません。",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = ChatColor.MutedForeground,
                                    )
                                } else {
                                    protection.jobs.forEach { job ->
                                        MemberProtectionJobRow(
                                            job = job,
                                            cancelling = job.id in archiveVerification.cancellingJobIds,
                                            error = archiveJobErrors[job.id],
                                            actionsEnabled = !saving,
                                            onCancel = { session?.let { cancelArchiveProtectionJob(it, job) } },
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(
                    // Archiving stays blocked until the protection jobs have
                    // actually been fetched; a failed fetch never confirms.
                    // 個別取消の処理中も確定しない（結果が見えなくなるため）。
                    // さらに、メンバー本体の版確認が済むまでは古い版で確定
                    // させない（必須20）。
                    enabled = canSubmit(),
                    onClick = submitArchive@{
                        if (!canSubmit()) return@submitArchive
                        closeArchiveConfirmation()
                        // A conflict read-back may update this editor while closed,
                        // but must not outrank a subsequently reopened confirmation.
                        val submittedVersion = archiveVerification.beginMemberFetch()
                        val target = archiveTarget ?: member
                        holder.setArchived(target, archived = !restoring) { result ->
                            when (result) {
                                is ApiResult.Ok -> {
                                    onFormError(null)
                                    holder.refresh()
                                    onClose()
                                }
                                is ApiResult.Err -> {
                                    if (result.kind == HttpKind.CONFLICT) {
                                        // 競合してもフォームは作り直さず、下書きを
                                        // 保持したまま本体の最新版を取り直す（必須20）。
                                        // 取り直しの失敗は握りつぶさず、未確認として
                                        // 次回の確定を止める。
                                        onFormError(
                                            "別の操作で状態が変更されたため、反映できませんでした。" +
                                                "入力中の内容（下書き）は保持しています。最新の状態で再度お試しください",
                                        )
                                        archiveTargetVerified = false
                                        if (!archiveVerification.isMemberFetchCurrent(submittedVersion)) return@setArchived
                                        holder.loadMember(target.id, stillWanted = {
                                            archiveVerification.isMemberFetchCurrent(submittedVersion)
                                        }) { latest ->
                                            when (latest) {
                                                is ApiResult.Ok -> {
                                                    archiveTarget = latest.value
                                                    archiveTargetVerified = true
                                                    archiveMemberError = null
                                                }
                                                is ApiResult.Err -> {
                                                    archiveMemberError =
                                                        "メンバー本体の最新状態を確認できませんでした。" +
                                                            "古い版では確定できないため、再取得してください。" +
                                                            settingsErrorMessage(latest)
                                                }
                                            }
                                        }
                                    } else {
                                        onFormError(settingsErrorMessage(result))
                                    }
                                }
                            }
                        }
                    },
                ) {
                    Text(
                        text = if (restoring) "復帰する" else "非表示にする",
                        color = if (restoring) ChatColor.Accent else ChatColor.DestructiveForeground,
                    )
                }
            },
            dismissButton = {
                TextButton(
                    enabled = !saving,
                    onClick = { closeArchiveConfirmation() },
                ) {
                    Text("キャンセル")
                }
            },
        )
    }
}

@Composable
private fun MemberProtectionJobRow(
    job: ProtectionJobDto,
    cancelling: Boolean,
    error: String?,
    actionsEnabled: Boolean,
    onCancel: () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = ChatShape.NestedCard,
        color = ChatColor.Surface,
        border = BorderStroke(1.dp, ChatColor.Border),
    ) {
        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                job.title,
                style = MaterialTheme.typography.titleSmall,
                color = ChatColor.Foreground,
            )
            Text(
                "${job.projectName ?: "メイン会話"} ・ ${job.targetMemberName}",
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground,
            )
            Text(
                text = when (job.status) {
                    "queued" -> "待機中 ・ 受付 ${memberJobTime(job.createdAt)}"
                    "running" -> "作業中 ・ 開始 ${memberJobTime(job.startedAt ?: job.createdAt)}"
                    "handoff" -> "引き継ぎ中 ・ 受付 ${memberJobTime(job.createdAt)}"
                    else -> "${job.status} ・ 受付 ${memberJobTime(job.createdAt)}"
                },
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground,
            )
            // 共通 S4 の個別取消導線（接続側の ProtectionJobRow と同じ）。
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End),
            ) {
                TextButton(onClick = onCancel, enabled = actionsEnabled && !cancelling) {
                    Text(
                        when {
                            cancelling -> "送信中…"
                            job.status == "queued" -> "取消"
                            else -> "停止"
                        },
                    )
                }
            }
            error?.let { message ->
                Text(
                    text = message,
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.StateFailedForeground,
                )
            }
        }
    }
}

private val MemberJobTimeFormatter =
    java.time.format.DateTimeFormatter.ofPattern("uuuu/MM/dd HH:mm", Locale.ROOT)

private fun memberJobTime(raw: String?): String {
    if (raw.isNullOrBlank()) return "未確認"
    return try {
        val instant = java.time.ZonedDateTime
            .parse(raw, java.time.format.DateTimeFormatter.ISO_ZONED_DATE_TIME).toInstant()
        MemberJobTimeFormatter.format(instant.atZone(java.time.ZoneId.systemDefault()))
    } catch (_: java.time.DateTimeException) {
        try {
            MemberJobTimeFormatter.format(
                java.time.Instant.parse(raw).atZone(java.time.ZoneId.systemDefault())
            )
        } catch (_: java.time.DateTimeException) {
            raw
        }
    }
}

@Composable
private fun chatFieldColors(): TextFieldColors = OutlinedTextFieldDefaults.colors(
    focusedTextColor = ChatColor.Foreground,
    unfocusedTextColor = ChatColor.Foreground,
    disabledTextColor = ChatColor.ButtonPrimaryDisabledForeground,
    focusedContainerColor = ChatColor.Surface,
    unfocusedContainerColor = ChatColor.Surface,
    disabledContainerColor = ChatColor.SurfaceSubtle,
    cursorColor = ChatColor.Accent,
    focusedBorderColor = ChatColor.Accent,
    unfocusedBorderColor = ChatColor.BorderStrong,
    disabledBorderColor = ChatColor.Border,
)

@Composable
private fun <T> DropdownField(
    label: String,
    valueText: String,
    enabled: Boolean,
    options: List<DropdownOption<T>>,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    hint: String? = null,
) {
    var expanded by remember { mutableStateOf(false) }
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = label,
            modifier = Modifier.padding(start = 2.dp),
            style = MaterialTheme.typography.bodyMedium,
            color = ChatColor.Foreground,
        )
        Box(Modifier.fillMaxWidth()) {
            OutlinedTextField(
                value = valueText,
                onValueChange = {},
                readOnly = true,
                enabled = enabled,
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
                shape = ChatShape.Input,
                colors = chatFieldColors(),
                textStyle = MaterialTheme.typography.bodyMedium,
                trailingIcon = {
                    Icon(
                        imageVector = LucideIcons.ChevronDown,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                },
            )
            Box(
                modifier = Modifier
                    .matchParentSize()
                    .clickable(
                        enabled = enabled,
                        role = Role.Button,
                        onClickLabel = "$label を選択",
                    ) { expanded = true }
                    .semantics { contentDescription = "$label: $valueText" },
            )
            DropdownMenu(
                expanded = expanded,
                onDismissRequest = { expanded = false },
            ) {
                options.forEach { option ->
                    DropdownMenuItem(
                        text = {
                            Text(
                                text = option.label,
                                style = MaterialTheme.typography.bodyMedium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        },
                        onClick = {
                            expanded = false
                            onSelect(option.value)
                        },
                    )
                }
            }
        }
        if (hint != null) {
            Text(
                text = hint,
                modifier = Modifier.padding(start = 2.dp),
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.SubtleForeground,
            )
        }
    }
}

@Composable
private fun ThemeSwatch(
    color: Color,
    selected: Boolean,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .size(32.dp)
            .then(if (selected) Modifier.border(2.dp, ChatColor.Accent, CircleShape) else Modifier)
            .padding(4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier.size(20.dp).clip(CircleShape).background(color),
            contentAlignment = Alignment.Center,
        ) {
            if (selected) {
                val ink = if (color.luminance() > 0.17913f) Color.Black else Color.White
                Icon(
                    imageVector = LucideIcons.Check,
                    contentDescription = null,
                    tint = ink,
                    modifier = Modifier.size(12.dp),
                )
            }
        }
    }
}

@Composable
private fun MemberAvatarView(
    memberId: String,
    name: String,
    theme: ThemePref,
    avatarImageData: String?,
    size: Dp,
    modifier: Modifier = Modifier,
) {
    val bitmap = remember(avatarImageData) { decodeAvatarBitmap(avatarImageData) }
    val color = memberThemeColor(memberId, theme)
    if (bitmap != null) {
        Box(
            modifier = modifier
                .size(size)
                .clip(ChatShape.Pill)
                .background(color),
            contentAlignment = Alignment.Center,
        ) {
            Image(
                bitmap = bitmap.asImageBitmap(),
                contentDescription = null,
                modifier = Modifier.fillMaxSize().clip(ChatShape.Pill),
                contentScale = ContentScale.Crop,
            )
        }
    } else {
        MemberAvatar(
            name = name,
            memberColor = color,
            modifier = modifier,
            size = size,
            description = null,
        )
    }
}

private fun paletteColor(key: String): Color = when (key.lowercase(Locale.ROOT)) {
    "blue" -> ChatColor.MemberBlue
    "green" -> ChatColor.MemberGreen
    "purple" -> ChatColor.MemberPurple
    "amber" -> ChatColor.MemberAmber
    "rose" -> ChatColor.MemberRose
    else -> ChatColor.MemberBlue
}

private fun paletteName(key: String): String = when (key) {
    "blue" -> "ブルー"
    "green" -> "グリーン"
    "purple" -> "パープル"
    "amber" -> "アンバー"
    "rose" -> "ローズ"
    else -> key
}

private fun parseHexColor(raw: String): Color? {
    val text = raw.trim()
    if (!HEX_COLOR.matches(text)) return null
    return Color(0xFF000000L or text.substring(1).toLong(16))
}

private fun memberThemeColor(memberId: String, theme: ThemePref): Color = when (theme) {
    is ThemePref.Palette -> paletteColor(theme.key)
    is ThemePref.Hex -> parseHexColor(theme.value) ?: paletteColor(automaticThemeKey(memberId))
    ThemePref.Automatic, ThemePref.Unknown -> paletteColor(automaticThemeKey(memberId))
}

private fun encodeAvatar(context: Context, uri: Uri): String? {
    val source = context.contentResolver.openInputStream(uri)?.use { stream ->
        BitmapFactory.decodeStream(stream)
    } ?: return null
    try {
        val width = source.width
        val height = source.height
        if (width <= 0 || height <= 0) return null
        val side = minOf(width, height)
        val square = if (width == side && height == side) {
            source
        } else {
            Bitmap.createBitmap(source, (width - side) / 2, (height - side) / 2, side, side)
        }
        try {
            val scaled = if (square.width == 128 && square.height == 128) {
                square
            } else {
                Bitmap.createScaledBitmap(square, 128, 128, true)
            }
            try {
                val output = ByteArrayOutputStream()
                if (!scaled.compress(Bitmap.CompressFormat.JPEG, 80, output)) return null
                val base64 = Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
                return "data:image/jpeg;base64,$base64"
            } finally {
                if (scaled !== square) scaled.recycle()
            }
        } finally {
            if (square !== source) square.recycle()
        }
    } finally {
        source.recycle()
    }
}

private fun decodeAvatarBitmap(dataUrl: String?): Bitmap? {
    if (dataUrl.isNullOrBlank()) return null
    val comma = dataUrl.indexOf(',')
    if (comma <= 0) return null
    if (!dataUrl.substring(0, comma).startsWith("data:image/")) return null
    return try {
        val bytes = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT)
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
    } catch (_: Exception) {
        null
    }
}

/** メンバー編集の下書き（フォームの現在値）。競合時の比較・マージに使う。 */
internal data class MemberDraftSnapshot(
    val name: String,
    val roleId: String?,
    val roleTitle: String,
    val avatarImageData: String?,
    val theme: ThemePref,
    val providerId: String,
    val model: String?,
    val effort: String?,
    val customPrompt: String?,
)

internal enum class MemberDraftField {
    NAME, ROLE, AVATAR, THEME, PROVIDER, MODEL, EFFORT, PROMPT,
}

private fun normalizedTheme(theme: ThemePref): ThemePref =
    if (theme is ThemePref.Hex) ThemePref.Hex(theme.value.lowercase(Locale.ROOT)) else theme

/** 編集開始時（[original]）の値から本人が変更した項目。 */
internal fun editedMemberFields(
    original: MemberDto,
    draft: MemberDraftSnapshot,
): Set<MemberDraftField> = buildSet {
    if (draft.name.trim() != original.name) add(MemberDraftField.NAME)
    if (draft.roleId != original.roleId || draft.roleTitle != original.roleTitle) {
        add(MemberDraftField.ROLE)
    }
    if (draft.avatarImageData != original.avatarImageData) add(MemberDraftField.AVATAR)
    if (normalizedTheme(draft.theme) != normalizedTheme(original.theme)) {
        add(MemberDraftField.THEME)
    }
    if (draft.providerId != original.providerId) add(MemberDraftField.PROVIDER)
    if (draft.model != original.defaultModel) add(MemberDraftField.MODEL)
    if (draft.effort != original.defaultEffort) add(MemberDraftField.EFFORT)
    if (draft.customPrompt != original.defaultCustomPrompt) add(MemberDraftField.PROMPT)
}

/**
 * 「最新を基準に編集を続ける」時のマージ。本人が変更した項目は下書きを保持し、
 * 未編集の項目は [latest] の値へ置き換える。マージ結果を [latest] を基準に
 * [buildMemberBody] へ渡すと、PATCH には本人の変更項目だけが含まれる（必須15）。
 */
internal fun mergeMemberDraftWithLatest(
    original: MemberDto,
    draft: MemberDraftSnapshot,
    latest: MemberDto,
): MemberDraftSnapshot {
    val edited = editedMemberFields(original, draft)
    fun <T> pick(field: MemberDraftField, draftValue: T, latestValue: T): T =
        if (field in edited) draftValue else latestValue
    return MemberDraftSnapshot(
        name = pick(MemberDraftField.NAME, draft.name, latest.name),
        roleId = pick(MemberDraftField.ROLE, draft.roleId, latest.roleId),
        roleTitle = pick(MemberDraftField.ROLE, draft.roleTitle, latest.roleTitle),
        avatarImageData = pick(
            MemberDraftField.AVATAR, draft.avatarImageData, latest.avatarImageData,
        ),
        theme = pick(MemberDraftField.THEME, draft.theme, latest.theme),
        providerId = pick(MemberDraftField.PROVIDER, draft.providerId, latest.providerId),
        model = pick(MemberDraftField.MODEL, draft.model, latest.defaultModel),
        effort = pick(MemberDraftField.EFFORT, draft.effort, latest.defaultEffort),
        customPrompt = pick(
            MemberDraftField.PROMPT, draft.customPrompt, latest.defaultCustomPrompt,
        ),
    )
}

internal fun memberDraftFrom(member: MemberDto): MemberDraftSnapshot = MemberDraftSnapshot(
    name = member.name,
    roleId = member.roleId,
    roleTitle = member.roleTitle,
    avatarImageData = member.avatarImageData,
    theme = member.theme,
    providerId = member.providerId,
    model = member.defaultModel,
    effort = member.defaultEffort,
    customPrompt = member.defaultCustomPrompt,
)

private fun memberDraftFieldRaw(field: MemberDraftField, draft: MemberDraftSnapshot): Any? =
    when (field) {
        MemberDraftField.NAME -> draft.name.trim()
        MemberDraftField.ROLE -> draft.roleId to draft.roleTitle
        MemberDraftField.AVATAR -> draft.avatarImageData
        MemberDraftField.THEME -> normalizedTheme(draft.theme)
        MemberDraftField.PROVIDER -> draft.providerId
        MemberDraftField.MODEL -> draft.model
        MemberDraftField.EFFORT -> draft.effort
        MemberDraftField.PROMPT -> draft.customPrompt
    }

/**
 * 本人も最新側も変更した項目（競合画面で最新値と下書きを比較する対象）。
 * 双方が同じ値へ変更した項目は実質競合していないため除く（アバター画像も
 * データそのもので比較する。有無だけでは異なる画像を同じとみなしてしまう。
 * 必須15）。
 */
internal fun doublyChangedMemberFields(
    original: MemberDto,
    draft: MemberDraftSnapshot,
    latest: MemberDto,
): Set<MemberDraftField> {
    val latestAsDraft = memberDraftFrom(latest)
    val both = editedMemberFields(original, draft) intersect
        editedMemberFields(original, latestAsDraft)
    return both.filter { field ->
        memberDraftFieldRaw(field, draft) != memberDraftFieldRaw(field, latestAsDraft)
    }.toSet()
}

/**
 * アバター画像データの識別表示。画像の有無だけでは異なる画像を区別できない
 * ため、データ長とハッシュで別画像かどうかを文字でも判別できるようにする
 * （必須15）。実際の画像そのものは競合画面で並べて表示する。
 */
internal fun avatarImageFingerprint(data: String?): String =
    if (data == null) {
        "画像なし"
    } else {
        "画像あり（${data.length}文字・識別子 ${Integer.toHexString(data.hashCode())}）"
    }

/**
 * 最新版の接続先では送信できない下書き項目（必須24）。基準（最新版）から
 * 変更されている項目だけが PATCH に載るため、基準と同じ値の項目は対象外。
 * モデル・推論レベルは候補に無い値も非対応として扱う。
 */
internal fun unsupportedDraftFields(
    provider: ProviderDto?,
    draft: MemberDraftSnapshot,
    baseline: MemberDto,
): Set<MemberDraftField> {
    if (provider == null) return emptySet()
    return buildSet {
        if (draft.customPrompt != baseline.defaultCustomPrompt &&
            !provider.supportsCustomPrompt
        ) {
            add(MemberDraftField.PROMPT)
        }
        if (draft.model != baseline.defaultModel) {
            val modelUnsupported = !provider.supportsModelSelection ||
                (draft.model != null &&
                    modelOptions(provider).none { it.slug == draft.model })
            if (modelUnsupported) add(MemberDraftField.MODEL)
        }
        if (draft.effort != baseline.defaultEffort) {
            val effortUnsupported = !provider.supportsEffortSelection ||
                (draft.effort != null &&
                    draft.effort !in effortOptions(provider, draft.model))
            if (effortUnsupported) add(MemberDraftField.EFFORT)
        }
    }
}

/** 未送信の案内はジョブごとに積む。後発の案内が先の案内を消さない（必須19）。 */
internal fun appendArchiveNotice(current: List<String>, message: String): List<String> =
    current + message

/**
 * 非表示・復帰を確定できる条件（必須20）。個別停止の送信後は、停止完了後の
 * 保護ジョブ確認とメンバー本体の版確認がそろうまで確定しない。本体確認が
 * 未完了・失敗の間は古い版で確定させない。
 */
internal fun canConfirmMemberArchive(
    restoring: Boolean,
    protectionLoaded: Boolean,
    targetVerified: Boolean,
    cancelling: Boolean,
): Boolean = !cancelling && (restoring || (protectionLoaded && targetVerified))

internal fun memberFieldLabel(field: MemberDraftField): String = when (field) {
    MemberDraftField.NAME -> "名前"
    MemberDraftField.ROLE -> "役割"
    MemberDraftField.AVATAR -> "アバター画像"
    MemberDraftField.THEME -> "テーマカラー"
    MemberDraftField.PROVIDER -> "接続先"
    MemberDraftField.MODEL -> "モデル"
    MemberDraftField.EFFORT -> "推論レベル"
    MemberDraftField.PROMPT -> "カスタムプロンプト"
}

private fun themeDisplay(theme: ThemePref): String = when (theme) {
    is ThemePref.Palette -> paletteName(theme.key)
    is ThemePref.Hex -> theme.value
    ThemePref.Automatic -> "自動"
    ThemePref.Unknown -> "未確認"
}

internal fun memberFieldValue(field: MemberDraftField, member: MemberDto): String = when (field) {
    MemberDraftField.NAME -> member.name
    MemberDraftField.ROLE -> member.roleTitle.ifBlank { "なし" }
    MemberDraftField.AVATAR -> avatarImageFingerprint(member.avatarImageData)
    MemberDraftField.THEME -> themeDisplay(member.theme)
    MemberDraftField.PROVIDER -> member.providerDisplayName
    MemberDraftField.MODEL -> member.defaultModel ?: "未設定"
    MemberDraftField.EFFORT -> member.defaultEffort ?: "未設定"
    MemberDraftField.PROMPT -> member.defaultCustomPrompt ?: "未設定"
}

internal fun memberDraftFieldValue(field: MemberDraftField, draft: MemberDraftSnapshot): String =
    when (field) {
        MemberDraftField.NAME -> draft.name
        MemberDraftField.ROLE -> draft.roleTitle.ifBlank { "なし" }
        MemberDraftField.AVATAR -> avatarImageFingerprint(draft.avatarImageData)
        MemberDraftField.THEME -> themeDisplay(draft.theme)
        MemberDraftField.PROVIDER -> draft.providerId
        MemberDraftField.MODEL -> draft.model ?: "未設定"
        MemberDraftField.EFFORT -> draft.effort ?: "未設定"
        MemberDraftField.PROMPT -> draft.customPrompt ?: "未設定"
    }

private fun JsonObjectBuilder.putNullable(key: String, value: String?) {
    put(key, if (value == null) JsonNull else JsonPrimitive(value))
}

private fun JsonObjectBuilder.putStr(key: String, value: String) {
    put(key, JsonPrimitive(value))
}

internal fun buildMemberBody(
    member: MemberDto?,
    name: String,
    roleId: String?,
    roleTitle: String,
    avatarImageData: String?,
    theme: ThemePref,
    providerId: String,
    model: String?,
    effort: String?,
    customPrompt: String?,
): JsonObject = buildJsonObject {
    val trimmedName = name.trim()
    if (member == null) {
        putStr("provider_id", providerId)
        putStr("name", trimmedName)
        putNullable("role_id", roleId)
        putStr("role_title", roleTitle)
        putNullable("avatar_image_data", avatarImageData)
        put("icon_preset_id", JsonNull)
        putNullable("default_model", model)
        putNullable("default_effort", effort)
        putNullable("default_custom_prompt", customPrompt)
        when (theme) {
            is ThemePref.Palette -> putStr("theme_color", theme.key)
            is ThemePref.Hex -> putStr("theme_color", theme.value)
            ThemePref.Automatic, ThemePref.Unknown -> Unit
        }
    } else {
        if (trimmedName != member.name) putStr("name", trimmedName)
        if (roleId != member.roleId || roleTitle != member.roleTitle) {
            putNullable("role_id", roleId)
            putStr("role_title", roleTitle)
        }
        if (avatarImageData != member.avatarImageData) {
            putNullable("avatar_image_data", avatarImageData)
        }
        when (val saved = member.theme) {
            is ThemePref.Palette, is ThemePref.Hex -> {
                when (theme) {
                    is ThemePref.Palette -> if (saved != theme) putStr("theme_color", theme.key)
                    is ThemePref.Hex -> if (saved != theme) putStr("theme_color", theme.value)
                    ThemePref.Automatic -> put("theme_color", JsonNull)
                    ThemePref.Unknown -> Unit
                }
            }
            ThemePref.Automatic, ThemePref.Unknown -> {
                when (theme) {
                    is ThemePref.Palette -> putStr("theme_color", theme.key)
                    is ThemePref.Hex -> putStr("theme_color", theme.value)
                    ThemePref.Automatic, ThemePref.Unknown -> Unit
                }
            }
        }
        if (model != member.defaultModel) putNullable("default_model", model)
        if (effort != member.defaultEffort) putNullable("default_effort", effort)
        if (customPrompt != member.defaultCustomPrompt) {
            putNullable("default_custom_prompt", customPrompt)
        }
    }
}
