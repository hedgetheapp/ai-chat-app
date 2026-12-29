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
    val writeUncertain: Boolean = false,
)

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

    fun isCurrent(token: Long): Boolean = token == current
}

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
    private var generation = 0L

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
                generation++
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

    private fun noteWriteResult(result: ApiResult<*>, writeStarted: Boolean = true) {
        if (writeHoldApplies(result, writeStarted)) {
            change { it.copy(writeUncertain = true) }
        }
    }

    fun refresh(onLoaded: (() -> Unit)? = null) {
        if (state.value.expired) return
        scope.launch { readAll(onLoaded) }
    }

    private suspend fun readAll(onLoaded: (() -> Unit)?) {
        val token = ++generation
        change { it.copy(loading = true, error = null) }
        val members = call { api.members() }
        if (auth(members) || token != generation) return
        val providers = call { api.providers() }
        if (auth(providers) || token != generation) return
        val roles = call { api.roles() }
        if (auth(roles) || token != generation) return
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
                    // The latest state has been verified, so held re-sends clear.
                    writeUncertain = false,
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
                noteWriteResult(result)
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
                    noteWriteResult(result, writeStarted = writeStarted)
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
            noteWriteResult(result)
            auth(result)
            onResult(result)
        }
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
            noteWriteResult(result)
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
    val archiveProtectionGate = remember { GenerationGate() }
    var archiveCancellingJobs by remember { mutableStateOf<Set<String>>(emptySet()) }
    var archiveJobErrors by remember { mutableStateOf<Map<String, String>>(emptyMap()) }

    fun loadArchiveProtection() {
        val target = member ?: return
        val token = archiveProtectionGate.begin()
        archiveProtection = null
        archiveProtectionError = null
        archiveProtectionLoading = true
        holder.loadMemberProtection(target.id) cb@{ result ->
            // 現在の確認操作に対する取得結果だけを反映する。
            if (!archiveProtectionGate.isCurrent(token)) return@cb
            archiveProtectionLoading = false
            when (result) {
                is ApiResult.Ok -> archiveProtection = result.value
                is ApiResult.Err -> {
                    // 失敗時は成功結果を持たない（確定は archiveProtection の
                    // 非 null が条件なので、古い成功が残ると確定できてしまう）。
                    archiveProtection = null
                    archiveProtectionError = settingsErrorMessage(result)
                }
            }
        }
    }

    fun cancelArchiveProtectionJob(job: ProtectionJobDto) {
        if (job.id in archiveCancellingJobs || saving) return
        archiveCancellingJobs = archiveCancellingJobs + job.id
        archiveJobErrors = archiveJobErrors - job.id
        holder.cancelProtectionJob(job) { outcome ->
            archiveCancellingJobs = archiveCancellingJobs - job.id
            when (outcome) {
                is JobCancelOutcome.Sent -> loadArchiveProtection()
                is JobCancelOutcome.StatusChanged -> {
                    archiveJobErrors = archiveJobErrors + (job.id to
                        "ジョブの状態が変わりました。送信していません")
                    loadArchiveProtection()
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
                }
            }
        }
    }

    LaunchedEffect(confirmArchive, member?.id, member?.isArchived) {
        if (!confirmArchive) {
            // 閉じた時点で進行中の取得を失効させる。
            archiveProtectionGate.invalidate()
        } else if (member != null && !member.isArchived) {
            loadArchiveProtection()
        }
    }

    var showRoleDialog by remember { mutableStateOf(false) }
    var roleDialogName by remember { mutableStateOf("") }
    var roleDialogDescription by remember { mutableStateOf("") }
    var roleDialogPrompt by remember { mutableStateOf("") }
    var roleDialogError by remember { mutableStateOf<String?>(null) }
    var roleDialogBusy by remember { mutableStateOf(false) }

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

            if (state.writeUncertain) {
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
                        SecondaryPillButton(
                            label = "最新を基準に編集を続ける（下書きは保持）",
                            onClick = {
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
                            roleDialogName = ""
                            roleDialogDescription = ""
                            roleDialogPrompt = ""
                            roleDialogError = null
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
                        text = member.providerDisplayName,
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
                Text(
                    text = "適用中: モデル ${member.effectiveModel ?: "未設定"} / 推論レベル ${member.effectiveEffort ?: "未設定"}",
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.SubtleForeground,
                )
                // Surface the Worker's effective_settings.adjustments so the
                // reason a member cannot be newly assigned (409
                // settings_require_adjustment) is visible, with Web wording.
                member.effectiveAdjustments.forEach { adjustment ->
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
                            onClick = { confirmArchive = true },
                            enabled = !saving && !state.writeUncertain,
                        )
                    } else {
                        DestructivePillButton(
                            label = "非表示にする",
                            onClick = { confirmArchive = true },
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
                        onValueChange = { roleDialogDescription = it },
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !roleDialogBusy,
                        shape = ChatShape.Input,
                        colors = chatFieldColors(),
                        textStyle = MaterialTheme.typography.bodyMedium,
                        label = { Text("説明（任意）") },
                    )
                    OutlinedTextField(
                        value = roleDialogPrompt,
                        onValueChange = { roleDialogPrompt = it },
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
                    if (state.writeUncertain) {
                        Text(
                            text = "作成結果が確認できていないため、再送は保留しています。最新の役割一覧を確認してください。",
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.StateAwaitingForeground,
                        )
                        SecondaryPillButton(
                            label = "最新の一覧を確認",
                            onClick = {
                                // 取得結果は役割の選択肢（最新の一覧）で本人が確認する。
                                // ダイアログと入力は破棄し、以前のフォームからそのまま
                                // 再送できないようにする（Web roles-screen の分離と同じ）。
                                holder.refresh {
                                    showRoleDialog = false
                                    roleDialogName = ""
                                    roleDialogDescription = ""
                                    roleDialogPrompt = ""
                                    roleDialogError = null
                                }
                            },
                            enabled = !roleDialogBusy,
                        )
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
        val targetName = member.name
        AlertDialog(
            onDismissRequest = { if (!saving) confirmArchive = false },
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
                                    onClick = { loadArchiveProtection() },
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
                                            cancelling = job.id in archiveCancellingJobs,
                                            error = archiveJobErrors[job.id],
                                            actionsEnabled = !saving,
                                            onCancel = { cancelArchiveProtectionJob(job) },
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
                    enabled = !saving && archiveCancellingJobs.isEmpty() &&
                        (restoring || archiveProtection != null),
                    onClick = {
                        confirmArchive = false
                        holder.setArchived(member, archived = !restoring) { result ->
                            when (result) {
                                is ApiResult.Ok -> {
                                    onFormError(null)
                                    holder.refresh()
                                    onClose()
                                }
                                is ApiResult.Err -> {
                                    onFormError(settingsErrorMessage(result))
                                    if (result.kind == HttpKind.CONFLICT) {
                                        holder.refresh { onReopen() }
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
                    onClick = { confirmArchive = false },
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

private fun JsonObjectBuilder.putNullable(key: String, value: String?) {
    put(key, if (value == null) JsonNull else JsonPrimitive(value))
}

private fun JsonObjectBuilder.putStr(key: String, value: String) {
    put(key, JsonPrimitive(value))
}

private fun buildMemberBody(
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
