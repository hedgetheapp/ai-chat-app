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
)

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
        if (result is ApiResult.Err &&
            (result.kind == HttpKind.AUTH_REQUIRED || result.kind == HttpKind.FORBIDDEN)
        ) {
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
                )
            }
            onLoaded?.invoke()
        }
    }

    fun saveMember(
        existing: MemberDto?,
        body: JsonObject,
        onResult: (ApiResult<MemberDto>) -> Unit,
    ) {
        if (state.value.saving || state.value.expired) return
        change { it.copy(saving = true) }
        scope.launch {
            val result = if (existing == null) {
                call { api.createMember(body) }
            } else {
                call { api.updateMember(existing.id, body) }
            }
            change { it.copy(saving = false) }
            auth(result)
            onResult(result)
        }
    }

    fun setArchived(
        member: MemberDto,
        archived: Boolean,
        onResult: (ApiResult<Unit>) -> Unit,
    ) {
        if (state.value.saving || state.value.expired) return
        change { it.copy(saving = true) }
        scope.launch {
            val result = call { api.setMemberArchived(member, archived) }
            change { it.copy(saving = false) }
            auth(result)
            onResult(result)
        }
    }

    fun createRole(
        name: String,
        description: String,
        prompt: String,
        onResult: (ApiResult<RoleDto>) -> Unit,
    ) {
        if (state.value.expired) return
        scope.launch {
            val result = call { api.createRole(name, description, prompt) }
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
                        formError = null
                        mode = MemberMode.EditMode(member.id)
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
                        member = null,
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
                                member = member,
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
    member: MemberDto?,
    formError: String?,
    onFormError: (String?) -> Unit,
    onClose: () -> Unit,
    onReopen: () -> Unit = {},
) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val saving = state.saving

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
        if (saving) return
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
            member = member,
            name = trimmedName,
            roleId = roleId,
            roleTitle = roleTitle,
            avatarImageData = avatarImageData,
            theme = themeToSave,
            providerId = providerId,
            model = model,
            effort = effort,
            customPrompt = customPrompt,
        )
        if (member != null && body.isEmpty()) {
            onFormError(null)
            holder.refresh()
            onClose()
            return
        }
        onFormError(null)
        holder.saveMember(member, body) { result ->
            when (result) {
                is ApiResult.Ok -> {
                    holder.refresh()
                    onClose()
                }
                is ApiResult.Err -> {
                    onFormError(settingsErrorMessage(result))
                    if (result.kind == HttpKind.CONFLICT) {
                        if (member != null) {
                            holder.refresh { onReopen() }
                        } else {
                            holder.refresh()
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
                            enabled = !saving && !avatarBusy,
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
                        enabled = !saving && !avatarBusy,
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
                    enabled = !saving,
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
                enabled = !saving,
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
                        enabled = !saving,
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
            val modelChoices: List<DropdownOption<String?>> = buildList {
                add(DropdownOption<String?>("未設定", null))
                modelOpts.forEach { m ->
                    add(DropdownOption<String?>(m.displayName.ifBlank { m.slug }, m.slug))
                }
            }
            val modelHint = when {
                provider == null ->
                    if (member == null) "接続先を選択してください" else "接続情報を取得できません"
                !provider.supportsModelSelection -> "この接続は非対応"
                else -> null
            }
            DropdownField(
                label = "モデル",
                valueText = modelLabel,
                enabled = modelsSupported && !saving,
                options = modelChoices,
                onSelect = ::selectModel,
                hint = modelHint,
            )

            val selectedEffort = effort
            val effortChoices: List<DropdownOption<String?>> = buildList {
                add(DropdownOption<String?>("未設定", null))
                effortOpts.forEach { value -> add(DropdownOption<String?>(value, value)) }
            }
            val effortHint = when {
                provider == null ->
                    if (member == null) "接続先を選択してください" else "接続情報を取得できません"
                !provider.supportsEffortSelection -> "この接続は非対応"
                effortOpts.isEmpty() -> "推論レベルの候補がありません"
                else -> null
            }
            DropdownField(
                label = "推論レベル",
                valueText = selectedEffort ?: "未設定",
                enabled = effortsSupported && effortOpts.isNotEmpty() && !saving,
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
                    enabled = promptSupported && !saving,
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
                            enabled = !saving,
                        )
                    } else {
                        DestructivePillButton(
                            label = "非表示にする",
                            onClick = { confirmArchive = true },
                            enabled = !saving,
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                PrimaryPillButton(
                    label = "保存する",
                    onClick = { submit() },
                    enabled = !saving && !avatarBusy,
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
                }
            },
            confirmButton = {
                TextButton(
                    enabled = !roleDialogBusy,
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
        val targetName = name.trim().ifBlank { member.name }
        AlertDialog(
            onDismissRequest = { if (!saving) confirmArchive = false },
            title = {
                Text(if (restoring) "メンバーを復帰しますか？" else "メンバーを非表示にしますか？")
            },
            text = {
                Text(
                    if (restoring) {
                        "『$targetName』を復帰します。"
                    } else {
                        "『$targetName』を非表示にします。名鑑の「非表示中」に移動します。"
                    }
                )
            },
            confirmButton = {
                TextButton(
                    enabled = !saving,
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
