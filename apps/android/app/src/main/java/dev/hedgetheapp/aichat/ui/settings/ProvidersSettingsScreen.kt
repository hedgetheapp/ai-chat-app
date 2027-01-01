package dev.hedgetheapp.aichat.ui.settings

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import dev.hedgetheapp.aichat.ui.components.DestructivePillButton
import dev.hedgetheapp.aichat.ui.components.PrimaryPillButton
import dev.hedgetheapp.aichat.ui.components.SecondaryPillButton
import dev.hedgetheapp.aichat.ui.components.screenHeading
import dev.hedgetheapp.aichat.ui.frame.RegisterFrameChild
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import dev.hedgetheapp.aichat.ui.theme.ChatType
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.DateTimeException
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

private const val CONFLICT_MESSAGE = "別の操作で状態が変更されました。最新の内容を確認してください"

internal sealed interface ProviderCheckOutcome {
    data class Ok(val checkedAt: String) : ProviderCheckOutcome
    data class Failed(val reason: String, val checkedAt: String) : ProviderCheckOutcome
    data object Unavailable : ProviderCheckOutcome
}

internal data class ProviderCheckUi(
    val checking: Boolean = false,
    val outcome: ProviderCheckOutcome? = null,
)

internal data class ProviderProtectionUi(
    val loading: Boolean = false,
    val data: ProtectionDto? = null,
    val error: String? = null,
)

internal data class ProvidersUiState(
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val error: String? = null,
    val providers: List<ProviderDto> = emptyList(),
    val expanded: Set<String> = emptySet(),
    val checks: Map<String, ProviderCheckUi> = emptyMap(),
    val enabling: Set<String> = emptySet(),
    val notice: String? = null,
    val noticeFailed: Boolean = false,
    val disableTarget: ProviderDto? = null,
    val protection: ProviderProtectionUi? = null,
    val disableSubmitting: Boolean = false,
    val disableError: String? = null,
    val cancellingJobs: Set<String> = emptySet(),
    val jobErrors: Map<String, String> = emptyMap(),
    // 状態変化で取消を送信しなかった案内。対象行が再取得後の一覧から消えても
    // 表示先を失わないよう、行に紐づけない形で保持する（必須19）。
    val jobNotices: List<String> = emptyList(),
    val expired: Boolean = false,
)

/** 検証済みの状態変更 POST 応答を一覧の対象行へ反映する（直後の一覧 GET が失敗しても古い表示を残さない）。 */
internal fun applyProviderEnabledResult(
    providers: List<ProviderDto>,
    updated: ProviderDto,
): List<ProviderDto> = providers.map { if (it.id == updated.id) updated else it }

/**
 * 無効化を確定できる条件。個別取消の処理中に確定すると、無効化成功で確認画面が
 * 閉じて取消の失敗が見えなくなるため、処理中は確定を抑止する。
 */
internal fun canConfirmDisable(state: ProvidersUiState): Boolean =
    state.disableTarget != null &&
        !state.disableSubmitting &&
        state.protection?.data != null &&
        state.cancellingJobs.isEmpty()

/**
 * S4 の再取得で得た最新の一覧を、表示中ターゲットへ反映する状態遷移。
 * 対象の接続が既に無効になっていたら、確定操作は終了し一覧へ戻す
 * （Web disable-api の getSnapshot → reached と同じ。ジョブ一覧だけ再取得しても
 * 接続本体の is_enabled／updated_at は古いまま残る）。
 */
internal fun ProvidersUiState.applyProviderListRefresh(fresh: List<ProviderDto>): ProvidersUiState {
    val target = disableTarget ?: return copy(providers = fresh)
    val freshTarget = fresh.firstOrNull { it.id == target.id } ?: return copy(providers = fresh)
    return if (!freshTarget.isEnabled) {
        copy(
            // 確認が自動終了する時、失効した一覧取得が設定した読み込み状態も
            // ここで終了させる。残すと一覧の再取得ボタンが無効のままになる（必須23）。
            loading = false,
            providers = fresh,
            disableTarget = null,
            protection = null,
            disableSubmitting = false,
            disableError = null,
            cancellingJobs = emptySet(),
            jobErrors = emptyMap(),
            notice = "この接続は既に無効になっています",
            noticeFailed = false,
        )
    } else {
        // この取得自体が最新の一覧なので、失効した通常取得の読み込み状態は
        // ここで終了させる（必須23）。
        copy(loading = false, providers = fresh, disableTarget = freshTarget)
    }
}

/**
 * S4 の再確認で接続本体の一覧取得に失敗した時の状態遷移。接続本体を取得できて
 * いない以上、確認は失敗として扱い、古い保護ジョブ確認結果では再確定できない
 * ようにする（protection.data を落とすことで canConfirmDisable も false になる。
 * 必須17）。
 */
internal fun ProvidersUiState.onProtectionProviderListFailed(message: String): ProvidersUiState =
    copy(
        protection = ProviderProtectionUi(loading = false, data = null, error = message),
    )

/**
 * 通常の一覧取得が失敗した時の状態遷移（必須23）。無効化確認の表示中に一覧取得が
 * 失効・失敗すると、後続の保護ジョブ取得が走らないまま確認画面が取得中に
 * 固まるため、確認も失敗として終了させ、再取得導線を出す。
 */
internal fun ProvidersUiState.onListLoadFailed(result: ApiResult.Err): ProvidersUiState {
    val message = if (loaded) {
        "最新の情報を取得できません。${settingsErrorMessage(result)}"
    } else {
        "接続設定を取得できませんでした"
    }
    val withError = copy(loading = false, error = message)
    return if (disableTarget != null) {
        withError.onProtectionProviderListFailed(
            "接続の最新状態を取得できなかったため、確認を続けられません。" +
                "再取得して最新の状態を確認してください。${settingsErrorMessage(result)}",
        )
    } else {
        withError
    }
}

internal class ProvidersSettingsHolder(
    private val api: SettingsApi,
    private val scope: CoroutineScope,
    private val onAuthExpired: () -> Unit,
) {
    private val state = MutableStateFlow(ProvidersUiState())
    val flow = state.asStateFlow()
    private var expired = false
    // 一覧全体を更新する取得（通常の一覧取得と S4 の再確認）は世代を統一する。
    // 別々に管理すると、一方の古い応答が他方の新しい結果を巻き戻せる（必須22）。
    private var listGeneration = 0L

    private suspend fun <T> call(block: suspend () -> ApiResult<T>): ApiResult<T> =
        try {
            block()
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            ApiResult.Err(HttpKind.UNKNOWN, 0, null)
        }

    private fun handleAuth(r: ApiResult<*>): Boolean {
        // 401 のみセッション期限切れ。403 はアクセス拒否として呼び出し側のエラー表示に委ねる。
        if (isSessionExpiredError(r)) {
            if (!expired) {
                expired = true
                listGeneration++
                state.update {
                    it.copy(
                        loading = false,
                        enabling = emptySet(),
                        disableSubmitting = false,
                        expired = true,
                    )
                }
                onAuthExpired()
            }
            return true
        }
        return false
    }

    fun refresh() {
        if (expired) return
        state.update { it.copy(notice = null, noticeFailed = false) }
        load()
    }

    fun load() {
        if (expired) return
        val token = ++listGeneration
        state.update { it.copy(loading = true, error = null) }
        scope.launch {
            val r = call { api.providers() }
            if (handleAuth(r) || token != listGeneration) return@launch
            when (r) {
                is ApiResult.Ok -> {
                    val providers = r.value
                    state.update {
                        it.copy(loading = false, loaded = true, error = null, providers = providers)
                    }
                    // S4 表示中は保護ジョブ側も最新の一覧に追随させる。
                    if (state.value.disableTarget != null) reloadProtection()
                }
                is ApiResult.Err -> state.update { it.onListLoadFailed(r) }
            }
        }
    }

    fun toggleDetails(providerId: String) {
        state.update {
            val expanded = if (providerId in it.expanded) {
                it.expanded - providerId
            } else {
                it.expanded + providerId
            }
            it.copy(expanded = expanded)
        }
    }

    fun checkConnection(providerId: String) {
        if (expired) return
        val previous = state.value.checks[providerId]
        if (previous?.checking == true) return
        state.update {
            it.copy(
                notice = null,
                noticeFailed = false,
                checks = it.checks + (providerId to ProviderCheckUi(checking = true, outcome = previous?.outcome)),
            )
        }
        scope.launch {
            val r = call { api.connectionCheck(providerId) }
            if (handleAuth(r)) return@launch
            val outcome = when (r) {
                is ApiResult.Ok -> {
                    val dto = r.value
                    if (dto.outcomeOk) {
                        ProviderCheckOutcome.Ok(dto.checkedAt)
                    } else {
                        ProviderCheckOutcome.Failed(dto.reason, dto.checkedAt)
                    }
                }
                is ApiResult.Err -> ProviderCheckOutcome.Unavailable
            }
            state.update {
                it.copy(checks = it.checks + (providerId to ProviderCheckUi(checking = false, outcome = outcome)))
            }
        }
    }

    fun enable(provider: ProviderDto) {
        if (expired || provider.id in state.value.enabling) return
        state.update { it.copy(enabling = it.enabling + provider.id, notice = null, noticeFailed = false) }
        scope.launch {
            val r = call { api.setProviderEnabled(provider, true) }
            if (handleAuth(r)) return@launch
            when (r) {
                is ApiResult.Ok -> {
                    // 検証済みの POST 応答を先に対象行へ反映し、その後の一覧 GET で確認する。
                    // GET が失敗しても、反映済みの行は古い状態に戻らない。
                    state.update {
                        it.copy(
                            enabling = it.enabling - provider.id,
                            providers = applyProviderEnabledResult(it.providers, r.value),
                        )
                    }
                    load()
                }
                is ApiResult.Err -> {
                    val conflict = r.kind == HttpKind.CONFLICT
                    val message = if (conflict) CONFLICT_MESSAGE else settingsErrorMessage(r)
                    state.update {
                        it.copy(
                            enabling = it.enabling - provider.id,
                            notice = message,
                            noticeFailed = true,
                        )
                    }
                    if (conflict) load()
                }
            }
        }
    }

    fun startDisable(provider: ProviderDto) {
        if (expired) return
        listGeneration++
        state.update {
            it.copy(
                // 世代を進めたことで失効した一覧取得は loading を戻せないため、
                // ここで読み込み状態も終了させる（必須23）。
                loading = false,
                notice = null,
                noticeFailed = false,
                jobNotices = emptyList(),
                disableTarget = provider,
                protection = ProviderProtectionUi(loading = true),
                disableSubmitting = false,
                disableError = null,
            )
        }
        loadProtection(provider.id)
    }

    fun cancelDisable() {
        // 個別取消の処理中に画面を閉じると、その結果（失敗）を確認できなくなる。
        if (state.value.disableSubmitting || state.value.cancellingJobs.isNotEmpty()) return
        listGeneration++
        state.update {
            it.copy(
                // 失効した一覧取得の読み込み状態もここで終了させる（必須23）。
                loading = false,
                disableTarget = null,
                protection = null,
                disableSubmitting = false,
                disableError = null,
                cancellingJobs = emptySet(),
                jobErrors = emptyMap(),
                jobNotices = emptyList(),
            )
        }
    }

    /** S4 の個別取消導線：対象ジョブを取消・停止し、成功後は保護ジョブ一覧を再取得する。 */
    fun cancelProtectionJob(job: ProtectionJobDto) {
        val current = state.value
        val target = current.disableTarget ?: return
        if (expired || current.disableSubmitting) return
        if (job.id in current.cancellingJobs) return
        if (current.protection?.data?.jobs?.none { it.id == job.id } != false) return
        if (job.status != "queued" && job.status != "running" && job.status != "handoff") return
        state.update {
            it.copy(
                cancellingJobs = it.cancellingJobs + job.id,
                jobErrors = it.jobErrors - job.id,
            )
        }
        scope.launch {
            // 送信直前に詳細を取得し、表示時点から状態が変わっていたら送信しない
            // （承認待ちへ遷移したジョブを古い「停止」で取り消さないため）。
            val wrapped = call { ApiResult.Ok(api.cancelProtectionJob(job), 200) }
            state.update { it.copy(cancellingJobs = it.cancellingJobs - job.id) }
            val outcome = when (wrapped) {
                is ApiResult.Ok -> wrapped.value
                is ApiResult.Err -> {
                    if (handleAuth(wrapped)) return@launch
                    JobCancelOutcome.Failed(wrapped)
                }
            }
            when (outcome) {
                is JobCancelOutcome.Sent -> {
                    // 操作後の状態は一覧の再取得で確認する（Web の observeResults → refresh と同じ）。
                    if (state.value.disableTarget?.id == target.id) reloadProtection()
                }
                is JobCancelOutcome.StatusChanged -> {
                    state.update {
                        it.copy(
                            jobErrors = it.jobErrors + (job.id to
                                "ジョブの状態が変わりました。送信していません。再取得して最新の状態を確認してください"),
                            // 行が一覧から消えても消えない案内にも残す（必須19）。
                            jobNotices = it.jobNotices +
                                cancelNotSentMessage(job.title, outcome.freshStatus),
                        )
                    }
                    if (state.value.disableTarget?.id == target.id) reloadProtection()
                }
                is JobCancelOutcome.PreflightFailed -> {
                    if (handleAuth(outcome.error)) return@launch
                    state.update {
                        it.copy(
                            jobErrors = it.jobErrors + (job.id to
                                "ジョブの最新状態を確認できなかったため、送信していません。再取得して確認してください"),
                        )
                    }
                }
                is JobCancelOutcome.Failed -> {
                    if (handleAuth(outcome.error)) return@launch
                    val r = outcome.error
                    val message = if (r.kind == HttpKind.CONFLICT) {
                        "ジョブの状態が変わりました。再取得して確認してください"
                    } else {
                        "取消・停止の成否を確認できませんでした。${settingsErrorMessage(r)}"
                    }
                    state.update { it.copy(jobErrors = it.jobErrors + (job.id to message)) }
                }
            }
        }
    }

    fun reloadProtection() {
        val target = state.value.disableTarget ?: return
        if (expired || state.value.disableSubmitting) return
        // loadProtection が世代を進めるため、進行中の一覧取得は失効して
        // loading を戻せなくなる。ここで読み込み状態も終了させる（必須23）。
        state.update {
            it.copy(loading = false, protection = ProviderProtectionUi(loading = true), disableError = null)
        }
        loadProtection(target.id)
    }

    private fun loadProtection(providerId: String) {
        val token = ++listGeneration
        scope.launch {
            // ジョブ一覧だけでなく接続本体の最新状態も取得する。無効化の成否不明後に
            // ジョブだけ再取得しても、既に無効な接続が「現在：有効」のまま残る。
            val listResult = call { api.providers() }
            if (handleAuth(listResult)) return@launch
            if (token != listGeneration || state.value.disableTarget?.id != providerId) return@launch
            if (listResult is ApiResult.Err) {
                // 接続本体を取得できなかった場合は確認失敗として扱い、古い状態での
                // 再確定を抑止する。保護ジョブの取得は続けず、再取得を促す（必須17）。
                val message = "接続の最新状態を取得できなかったため、確認を続けられません。" +
                    "再取得して最新の状態を確認してください。${settingsErrorMessage(listResult)}"
                state.update {
                    if (token != listGeneration || it.disableTarget?.id != providerId) it
                    else it.onProtectionProviderListFailed(message)
                }
                return@launch
            }
            if (listResult is ApiResult.Ok) {
                state.update { it.applyProviderListRefresh(listResult.value) }
                // 既に無効だった場合は applyProviderListRefresh が確認操作を終了させる。
                if (state.value.disableTarget?.id != providerId) return@launch
            }
            val r = call { api.protectionJobs("providers", providerId) }
            if (handleAuth(r)) return@launch
            if (token != listGeneration || state.value.disableTarget?.id != providerId) return@launch
            when (r) {
                is ApiResult.Ok -> {
                    val protection = r.value
                    state.update {
                        if (token != listGeneration || it.disableTarget?.id != providerId) it
                        else it.copy(
                            protection = ProviderProtectionUi(loading = false, data = protection, error = null),
                        )
                    }
                }
                is ApiResult.Err -> {
                    val message = "受付済みのジョブを取得できませんでした。${settingsErrorMessage(r)}"
                    state.update {
                        if (token != listGeneration || it.disableTarget?.id != providerId) it
                        else it.copy(
                            protection = ProviderProtectionUi(loading = false, data = null, error = message),
                        )
                    }
                }
            }
        }
    }

    fun confirmDisable() {
        val current = state.value
        val target = current.disableTarget ?: return
        // 個別取消の処理中は確定しない（取消の失敗が無効化成功で見えなくなるため）。
        if (expired || !canConfirmDisable(current)) return
        state.update { it.copy(disableSubmitting = true, disableError = null) }
        scope.launch {
            val r = call { api.setProviderEnabled(target, false) }
            if (handleAuth(r)) return@launch
            when (r) {
                is ApiResult.Ok -> {
                    listGeneration++
                    state.update {
                        it.copy(
                            disableSubmitting = false,
                            disableTarget = null,
                            protection = null,
                            disableError = null,
                            cancellingJobs = emptySet(),
                            jobErrors = emptyMap(),
                            providers = applyProviderEnabledResult(it.providers, r.value),
                        )
                    }
                    load()
                }
                is ApiResult.Err -> {
                    if (r.kind == HttpKind.CONFLICT) {
                        listGeneration++
                        state.update {
                            it.copy(
                                disableSubmitting = false,
                                disableTarget = null,
                                protection = null,
                                disableError = null,
                                cancellingJobs = emptySet(),
                                jobErrors = emptyMap(),
                                notice = CONFLICT_MESSAGE,
                                noticeFailed = true,
                            )
                        }
                        load()
                    } else {
                        // 成否不明（競合以外の失敗）では、古いジョブ確認結果のまま再確定させない。
                        // 確認結果を無効化し、再取得（再確認）を経由させる。
                        // 世代を進めたので、失効した取得の読み込み状態も終了させる（必須23）。
                        listGeneration++
                        state.update {
                            it.copy(
                                loading = false,
                                disableSubmitting = false,
                                disableError = null,
                                protection = ProviderProtectionUi(
                                    loading = false,
                                    data = null,
                                    error = "無効化の成否を確認できませんでした。受付済みのジョブを再取得して、最新の状態を確認してください",
                                ),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun ProvidersSettingsScreen(services: AppServices, onAuthExpired: () -> Unit) {
    val auth by rememberUpdatedState(onAuthExpired)
    key(services) {
        val api = remember { SettingsApi(services.apiClient) }
        val scope = rememberCoroutineScope()
        val holder = remember { ProvidersSettingsHolder(api, scope) { auth() } }
        val state by holder.flow.collectAsState()
        LaunchedEffect(holder) { holder.load() }
        val target = state.disableTarget
        if (target == null) {
            ProvidersList(state, holder)
        } else {
            // U-35必須10: the frame's back arrow delegates to the disable
            // confirmation's own back handling (cancelDisable guards the
            // submitting / cancelling states) instead of jumping straight
            // back to the settings top.
            RegisterFrameChild(backHandler = { holder.cancelDisable(); true })
            DisableConfirmation(state, target, holder)
        }
    }
}

@Composable
private fun ProvidersList(state: ProvidersUiState, holder: ProvidersSettingsHolder) {
    Column(
        modifier = Modifier.fillMaxSize().background(ChatColor.Background).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                "AI接続",
                modifier = Modifier.weight(1f).semantics { heading() },
                style = MaterialTheme.typography.titleLarge,
                color = ChatColor.Foreground,
            )
            IconButton(onClick = holder::refresh, enabled = !state.loading && !state.expired) {
                Icon(
                    imageVector = LucideIcons.RefreshCw,
                    contentDescription = "接続設定を再取得",
                    modifier = Modifier.size(22.dp),
                )
            }
        }
        if (state.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
        state.error?.let { message ->
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = ChatShape.Card,
                color = ChatColor.Surface,
                border = BorderStroke(1.dp, ChatColor.DestructiveBorder),
            ) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(message, style = MaterialTheme.typography.bodySmall, color = ChatColor.StateFailedForeground)
                    SecondaryPillButton("再取得", onClick = holder::refresh, enabled = !state.loading && !state.expired)
                }
            }
        }
        state.notice?.let { message ->
            Text(
                message,
                style = MaterialTheme.typography.bodySmall,
                color = if (state.noticeFailed) ChatColor.StateFailedForeground else ChatColor.MutedForeground,
            )
        }
        if (state.loaded && !state.loading && state.error == null && state.providers.isEmpty()) {
            Text(
                "利用できる接続がまだ反映されていません。接続定義の追加・反映後に再読み込みしてください。",
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground,
            )
        }
        if (state.loaded && state.providers.isNotEmpty() && state.providers.none { it.isEnabled }) {
            Text(
                "有効な接続がありません。AI への新規送信を行うには、いずれかの接続を有効にしてください",
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground,
            )
        }
        LazyColumn(
            modifier = Modifier.fillMaxWidth().weight(1f),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(state.providers, key = { it.id }) { provider ->
                ProviderCard(
                    provider = provider,
                    expanded = provider.id in state.expanded,
                    check = state.checks[provider.id],
                    enabling = provider.id in state.enabling,
                    actionsEnabled = !state.expired,
                    onToggleDetails = { holder.toggleDetails(provider.id) },
                    onCheck = { holder.checkConnection(provider.id) },
                    onEnable = { holder.enable(provider) },
                    onDisable = { holder.startDisable(provider) },
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ProviderCard(
    provider: ProviderDto,
    expanded: Boolean,
    check: ProviderCheckUi?,
    enabling: Boolean,
    actionsEnabled: Boolean,
    onToggleDetails: () -> Unit,
    onCheck: () -> Unit,
    onEnable: () -> Unit,
    onDisable: () -> Unit,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = ChatShape.Card,
        color = ChatColor.Surface,
        contentColor = ChatColor.Foreground,
        border = BorderStroke(1.dp, ChatColor.Border),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    provider.displayName,
                    modifier = Modifier.weight(1f),
                    style = MaterialTheme.typography.titleMedium,
                    color = ChatColor.Foreground,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                OperationalBadge(provider.isEnabled)
            }
            Text(
                "アダプタ：${provider.adapterType}",
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground,
                fontFamily = FontFamily.Monospace,
            )
            Text(
                "この接続を使用中のメンバー：${provider.memberCount}名",
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground,
            )
            Text(
                "ジョブ実行状況（取得時点）：実行中 ${provider.jobsRunning} 件／待機中 ${provider.jobsQueued} 件",
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground,
            )
            val chips = capabilityChips(provider)
            if (chips.isNotEmpty()) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    chips.forEach { CapabilityChip(it) }
                }
            }
            TextButton(onClick = onToggleDetails) {
                Text(if (expanded) "詳細 ▴" else "詳細 ▾")
            }
            AnimatedVisibility(
                visible = expanded,
                enter = expandVertically(animationSpec = tween(180)),
                exit = shrinkVertically(animationSpec = tween(140)),
            ) {
                ProviderDetails(provider)
            }
            CheckStatusText(check)
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(
                    onClick = onCheck,
                    enabled = actionsEnabled && check?.checking != true,
                ) {
                    Text(if (check?.checking == true) "確認中…" else "接続を確認")
                }
                if (provider.isEnabled) {
                    TextButton(onClick = onDisable, enabled = actionsEnabled) { Text("無効にする") }
                } else {
                    PrimaryPillButton(
                        label = if (enabling) "更新中…" else "有効にする",
                        onClick = onEnable,
                        enabled = actionsEnabled && !enabling,
                    )
                }
            }
        }
    }
}

private fun capabilityChips(provider: ProviderDto): List<String> = buildList {
    if (provider.supportsModelSelection) add("モデル選択")
    if (provider.supportsEffortSelection) add("推論レベル")
    if (provider.supportsCustomPrompt) add("カスタムプロンプト")
    if (provider.supportsUsageReporting) add("使用量報告")
    if (provider.supportsServerSession) add("サーバーセッション")
    if (provider.supportsFileInjection) add("ファイル注入")
    if (provider.supportsStreaming) add("ストリーミング")
    if (provider.observedModelOnly) add("観測モデルのみ")
}

@Composable
private fun CapabilityChip(label: String) {
    Text(
        text = label,
        style = MaterialTheme.typography.labelSmall,
        color = ChatColor.AccentSoftFg,
        modifier = Modifier
            .background(ChatColor.AccentSoft, ChatShape.Pill)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    )
}

@Composable
private fun CheckStatusText(check: ProviderCheckUi?) {
    val outcome = check?.outcome
    val text = when {
        check == null -> "接続確認：未確認"
        check.checking -> "接続確認：確認中…"
        outcome is ProviderCheckOutcome.Ok -> "接続を確認しました（${displayTime(outcome.checkedAt)}）"
        outcome is ProviderCheckOutcome.Failed ->
            "確認失敗（${displayTime(outcome.checkedAt)}）— ${connectionFailureLabel(outcome.reason)}"
        outcome is ProviderCheckOutcome.Unavailable -> "確認結果を取得できませんでした"
        else -> "接続確認：未確認"
    }
    val color = when {
        check == null || check.checking -> ChatColor.MutedForeground
        outcome is ProviderCheckOutcome.Failed -> ChatColor.StateFailedForeground
        outcome is ProviderCheckOutcome.Ok -> ChatColor.Foreground
        else -> ChatColor.MutedForeground
    }
    Text(text, style = MaterialTheme.typography.bodySmall, color = color)
}

private fun connectionFailureLabel(reason: String): String = when (reason) {
    "runner_unreachable" -> "実行環境に接続できません"
    "cli_not_found" -> "CLI が見つかりません"
    "auth_failed" -> "認証に失敗しました"
    "timeout" -> "時間内に確認できませんでした"
    "internal_error" -> "内部エラーが発生しました"
    else -> "接続を確認できませんでした"
}

@Composable
private fun OperationalBadge(enabled: Boolean) {
    if (enabled) {
        SmallBadge("有効", ChatColor.StateCompleteForeground, ChatColor.StateCompleteBackground, Color(0xFFA8DAB5))
    } else {
        SmallBadge("無効", ChatColor.StateIdleForeground, ChatColor.StateIdleBackground, ChatColor.BorderStrong)
    }
}

@Composable
private fun SmallBadge(label: String, foreground: Color, bg: Color, border: Color) {
    Text(
        text = label,
        color = foreground,
        style = ChatType.Confirm,
        modifier = Modifier
            .background(bg, ChatShape.Pill)
            .border(1.dp, border, ChatShape.Pill)
            .padding(horizontal = 7.dp, vertical = 2.dp),
    )
}

@Composable
private fun ProviderDetails(provider: ProviderDto) {
    Column(
        modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        HorizontalDivider(color = ChatColor.Border)
        Text(
            "モデル一覧と推論レベル候補（読み取り専用）",
            style = MaterialTheme.typography.labelMedium,
            color = ChatColor.MutedForeground,
        )
        if (provider.models.isEmpty()) {
            Text(
                "モデル情報はありません",
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground,
            )
        } else {
            val models = provider.models.sortedBy { it.sortOrder }
            models.forEachIndexed { index, model ->
                if (index > 0) HorizontalDivider(color = ChatColor.Border)
                ModelRow(provider, model)
            }
        }
    }
}

@Composable
private fun ModelRow(provider: ProviderDto, model: ProviderModelDto) {
    Column(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                model.displayName,
                modifier = Modifier.weight(1f),
                style = MaterialTheme.typography.bodyMedium,
                color = if (model.isEnabled) ChatColor.Foreground else ChatColor.MutedForeground,
            )
            if (model.isDefault) {
                SmallBadge("既定", ChatColor.AccentSoftFg, ChatColor.AccentSoft, ChatColor.AccentSoft)
            }
            if (model.isEnabled) {
                SmallBadge("有効", ChatColor.StateCompleteForeground, ChatColor.StateCompleteBackground, Color(0xFFA8DAB5))
            } else {
                SmallBadge("無効", ChatColor.StateIdleForeground, ChatColor.StateIdleBackground, ChatColor.BorderStrong)
            }
        }
        Text(
            model.slug,
            style = MaterialTheme.typography.labelSmall,
            color = ChatColor.MutedForeground,
            fontFamily = FontFamily.Monospace,
        )
        Text(
            "選択可能な推論レベル：${allowedEffortsLabel(provider, model)}",
            style = MaterialTheme.typography.bodySmall,
            color = ChatColor.MutedForeground,
        )
    }
}

private fun allowedEffortsLabel(provider: ProviderDto, model: ProviderModelDto): String = when {
    !provider.supportsEffortSelection -> "非対応"
    model.allowedEfforts == null -> "候補は未定義"
    model.allowedEfforts.isEmpty() -> "候補なし"
    else -> model.allowedEfforts.joinToString(" / ")
}

@Composable
private fun DisableConfirmation(
    state: ProvidersUiState,
    target: ProviderDto,
    holder: ProvidersSettingsHolder,
) {
    val protection = state.protection
    val jobs = protection?.data
    Column(Modifier.fillMaxSize().background(ChatColor.Background)) {
        Column(
            modifier = Modifier.weight(1f).fillMaxWidth()
                .verticalScroll(rememberScrollState()).padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TextButton(
                onClick = holder::cancelDisable,
                enabled = !state.disableSubmitting && state.cancellingJobs.isEmpty(),
                contentPadding = PaddingValues(horizontal = 0.dp, vertical = 4.dp),
            ) {
                Text("← 接続一覧に戻る")
            }
            Text(
                "${target.displayName}を無効にする",
                // U-36必須11: heading + initial screen-reader focus.
                modifier = Modifier.screenHeading(target.id),
                style = MaterialTheme.typography.titleLarge,
                color = ChatColor.Foreground,
            )
            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = ChatShape.Card,
                color = ChatColor.Surface,
                border = BorderStroke(1.dp, ChatColor.Border),
            ) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        "無効化すると、この接続への新規受付を停止します。受付済みのジョブは、無効化後も起動・再試行される場合があります",
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.Foreground,
                    )
                    Text(
                        "過去の会話履歴、記憶、タスク記録、ドキュメント作成者表記、メンバー戦歴、および受付済みジョブの設定は保持されます",
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.Foreground,
                    )
                }
            }
            Text(
                "現在：${if (target.isEnabled) "有効" else "無効"}（更新 ${displayTime(target.updatedAt)}）",
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground,
            )
            state.jobNotices.forEach { notice ->
                Text(
                    notice,
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.StateAwaitingForeground,
                )
            }
            when {
                protection == null || protection.loading -> {
                    Text(
                        "受付済みのジョブを確認中…",
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.MutedForeground,
                    )
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
                protection.error != null -> {
                    Text(
                        protection.error,
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.StateFailedForeground,
                    )
                    SecondaryPillButton(
                        label = "再取得",
                        onClick = holder::reloadProtection,
                        enabled = !state.disableSubmitting && !state.expired,
                    )
                }
                jobs != null -> {
                    Text(
                        "受付済みのジョブ：待機 ${jobs.queued} 件 / 実行中 ${jobs.working} 件",
                        style = MaterialTheme.typography.titleSmall,
                        color = ChatColor.Foreground,
                    )
                    if (jobs.jobs.isEmpty()) {
                        Text(
                            "現在、受付済み（待機中）または作業中のジョブはありません。",
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.MutedForeground,
                        )
                    } else {
                        jobs.jobs.forEach { job ->
                            ProtectionJobRow(
                                job = job,
                                cancelling = job.id in state.cancellingJobs,
                                error = state.jobErrors[job.id],
                                actionsEnabled = !state.disableSubmitting && !state.expired,
                                onCancel = { holder.cancelProtectionJob(job) },
                            )
                        }
                    }
                }
            }
            state.disableError?.let { message ->
                Text(
                    message,
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.StateFailedForeground,
                )
            }
        }
        Surface(Modifier.fillMaxWidth(), color = ChatColor.Surface) {
            Column {
                HorizontalDivider(color = ChatColor.Border)
                Row(
                    modifier = Modifier.fillMaxWidth().padding(12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    SecondaryPillButton(
                        label = "キャンセル",
                        onClick = holder::cancelDisable,
                        enabled = !state.disableSubmitting && state.cancellingJobs.isEmpty(),
                        modifier = Modifier.weight(1f),
                    )
                    if (jobs != null && protection?.error == null) {
                        DestructivePillButton(
                            label = if (state.disableSubmitting) "処理中…" else "無効にする",
                            onClick = holder::confirmDisable,
                            enabled = canConfirmDisable(state) && !state.expired,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ProtectionJobRow(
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
            Text(job.title, style = MaterialTheme.typography.titleSmall, color = ChatColor.Foreground)
            Text(
                "${job.projectName ?: "メイン会話"} ・ ${job.targetMemberName}",
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                JobStatusBadge(job.status)
                Text(
                    "受付 ${displayTime(job.createdAt)}",
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.MutedForeground,
                )
            }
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
                    message,
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.StateFailedForeground,
                )
            }
        }
    }
}

@Composable
private fun JobStatusBadge(status: String) {
    when (status) {
        "queued" -> SmallBadge("待機中", ChatColor.StateIdleForeground, ChatColor.StateIdleBackground, ChatColor.BorderStrong)
        "running" -> SmallBadge("実行中", ChatColor.StateWorkingForeground, ChatColor.StateWorkingBackground, Color(0xFFA8DAB5))
        "handoff" -> SmallBadge("引き継ぎ中", ChatColor.StateAwaitingForeground, ChatColor.StateAwaitingBackground, ChatColor.StateAwaitingBorder)
        else -> SmallBadge(status, ChatColor.StateIdleForeground, ChatColor.StateIdleBackground, ChatColor.BorderStrong)
    }
}

private val DisplayTimeFormatter = DateTimeFormatter.ofPattern("uuuu/MM/dd HH:mm", Locale.ROOT)

// A local timestamp with no offset is ambiguous. Keep it verbatim rather than invent a zone.
private fun displayTime(raw: String?): String {
    if (raw.isNullOrBlank()) return "未確認"
    return try {
        val instant = ZonedDateTime.parse(raw, DateTimeFormatter.ISO_ZONED_DATE_TIME).toInstant()
        DisplayTimeFormatter.format(instant.atZone(ZoneId.systemDefault()))
    } catch (_: DateTimeException) {
        try {
            DisplayTimeFormatter.format(Instant.parse(raw).atZone(ZoneId.systemDefault()))
        } catch (_: DateTimeException) {
            raw
        }
    }
}
