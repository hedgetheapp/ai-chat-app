package dev.hedgetheapp.aichat.ui.settings

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

@Composable
fun RolesSettingsScreen(services: AppServices, onAuthExpired: () -> Unit) {
    val auth by rememberUpdatedState(onAuthExpired)
    key(services) {
        val api = remember { SettingsApi(services.apiClient) }
        val scope = rememberCoroutineScope()
        val holder = remember { RolesSettingsHolder(api, scope) { auth() } }
        val state by holder.flow.collectAsState()
        LaunchedEffect(holder) { holder.refresh() }
        Column(
            Modifier.fillMaxSize().background(ChatColor.Background).imePadding().padding(12.dp),
        ) {
            if (state.expired) {
                Text(
                    "セッションの有効期限が切れました",
                    color = ChatColor.StateFailedForeground,
                    style = MaterialTheme.typography.bodyMedium,
                )
            } else {
                val editor = state.editor
                if (editor == null) {
                    RoleListView(state, holder)
                } else {
                    // U-35必須10: the frame's back arrow delegates to the
                    // editor's own close handling (busy / write-hold guards
                    // inside closeEditor included) instead of jumping
                    // straight back to the settings top.
                    RegisterFrameChild(backHandler = { holder.closeEditor(); true })
                    RoleEditorView(state, editor, holder)
                }
            }
        }
    }
}

/** null の id は新規作成。saved* はサーバーに保存済みの値（差分計算の基準）。 */
internal data class RoleEdit(
    val id: String?,
    val name: String,
    val description: String,
    val prompt: String,
    val savedName: String = name,
    val savedDescription: String = description,
    val savedPrompt: String = prompt,
) {
    val isNew: Boolean get() = id == null
}

internal data class RolesState(
    val roles: List<RoleDto> = emptyList(),
    val loading: Boolean = true,
    val loaded: Boolean = false,
    val loadError: String? = null,
    val listError: String? = null,
    val editor: RoleEdit? = null,
    val editorError: String? = null,
    val busy: Boolean = false,
    val expired: Boolean = false,
    // 成否を確認できなかった書き込みはサーバー側で確定済みの可能性がある。
    // 最新の一覧の取得が成功するまで、再送（作成・更新・削除・並び替え）を保留する。
    val writeUncertain: Boolean = false,
    // 保留が発生した時点のイベント番号。保留の発生後に開始した取得の成功でだけ
    // 「一覧を確認できた」と記録する（必須5）。
    val writeUncertainAt: Long = 0L,
    // 保留中に最新の一覧を取得・確認できたか。一覧確認と入力破棄は分離し、
    // 入力の破棄は本人が明示的に選んだ時だけ行う（必須21）。
    val holdObserved: Boolean = false,
)

/**
 * 書き込み結果を受けた状態遷移。結果不明（[isUncertainWriteError]）なら保留に入り、
 * それ以外（成功・確定した拒否）では状態を変えない。
 */
internal fun RolesState.withWriteResult(result: ApiResult<*>, occurredAt: Long = 0L): RolesState =
    if (result is ApiResult.Err && isUncertainWriteError(result)) {
        copy(writeUncertain = true, holdObserved = false, writeUncertainAt = occurredAt)
    } else {
        this
    }

/**
 * 一覧の取得成功を受けた状態遷移。保留中は「一覧を確認できた」ことだけを記録し、
 * 入力（editor）は破棄せず、保留も解除しない。保留の解除と入力の破棄は、
 * 本人が一覧と以前の入力を見比べた上で明示的に選ぶ [RolesState.releaseHold]
 * でだけ行う（Web roles-screen の分離と同じ。必須21）。
 * 直接再送の禁止は維持する：保留が解けるまで save/delete/move は従来どおり
 * writeUncertain で抑止される。
 */
internal fun RolesState.withRefreshedRoles(
    fresh: List<RoleDto>,
    fetchStartedAt: Long = Long.MAX_VALUE,
): RolesState =
    copy(
        roles = fresh.sortedBy { role -> role.sortOrder },
        loading = false,
        loaded = true,
        loadError = null,
        // 「一覧を確認できた」と記録できるのは、保留の発生後に開始した取得だけ。
        // 書き込み前に開始した取得の成功では、保留の対象はまだ確認できていない
        // （必須5）。
        holdObserved = if (writeUncertain && fetchStartedAt > writeUncertainAt) {
            true
        } else {
            holdObserved
        },
    )

/**
 * 本人が「以前の入力を破棄して編集を再開」を選んだ時の状態遷移。
 * 一覧を確認済み（holdObserved）の場合だけ有効で、入力を破棄して保留を解除する。
 */
internal fun RolesState.releaseHold(): RolesState =
    if (writeUncertain && holdObserved) {
        copy(writeUncertain = false, holdObserved = false, editor = null, editorError = null)
    } else {
        this
    }

internal class RolesSettingsHolder(
    private val api: SettingsApi,
    private val scope: CoroutineScope,
    private val onAuthExpired: () -> Unit,
) {
    // All entry points and continuations are confined to the rememberCoroutineScope main dispatcher.
    private val state = MutableStateFlow(RolesState())
    val flow = state.asStateFlow()
    private val now get() = state.value
    private var generation = 0L
    // 保留の発生と取得の開始の前後関係を区別するための単調増加カウンタ（必須5）。
    private var eventSeq = 0L

    private fun change(f: (RolesState) -> RolesState) { state.value = f(now) }

    private suspend fun <T> call(f: suspend () -> ApiResult<T>): ApiResult<T> =
        try { f() } catch (e: CancellationException) { throw e }
        catch (_: Exception) { ApiResult.Err(HttpKind.UNKNOWN, 0, null) }

    private fun auth(r: ApiResult<*>): Boolean {
        // 401 のみセッション期限切れ。403 はアクセス拒否としてエラー表示に委ねる。
        if (isSessionExpiredError(r) && !now.expired) {
            generation++
            state.value = RolesState(loading = false, expired = true)
            onAuthExpired()
        }
        return now.expired
    }

    fun refresh() {
        if (now.busy || now.expired || (now.loading && now.loaded)) return
        change { it.copy(listError = null) }
        scope.launch { load() }
    }

    /** 一覧確認後に本人が選んだ場合だけ、入力を破棄して保留を解除する（必須21）。 */
    fun releaseHold() {
        if (now.busy || now.expired) return
        change { it.releaseHold() }
    }

    private suspend fun load() {
        val token = ++generation
        val fetchStartedAt = ++eventSeq
        change { it.copy(loading = true, loadError = null) }
        val r = call { api.roles() }
        if (auth(r) || token != generation) return
        when (r) {
            is ApiResult.Ok -> change { it.withRefreshedRoles(r.value, fetchStartedAt) }
            is ApiResult.Err -> change { it.copy(loading = false, loadError = settingsErrorMessage(r)) }
        }
    }

    fun openNew() {
        if (now.busy || now.expired || now.writeUncertain || !now.loaded || now.editor != null) return
        change { it.copy(editor = RoleEdit(null, "", "", ""), editorError = null, listError = null) }
    }

    fun openEdit(role: RoleDto) {
        if (now.busy || now.expired || now.writeUncertain || !now.loaded || now.editor != null) return
        change {
            it.copy(
                editor = RoleEdit(
                    role.id, role.name, role.description, role.prompt,
                    role.name, role.description, role.prompt,
                ),
                editorError = null,
                listError = null,
            )
        }
    }

    fun edit(transform: (RoleEdit) -> RoleEdit) {
        val current = now.editor ?: return
        if (now.busy) return
        change { it.copy(editor = transform(current), editorError = null) }
    }

    fun closeEditor() {
        // 保留中の通常の閉じる操作は抑止する（Web roles-screen と同じ）。
        // 入力を破棄して閉じられるのは、一覧確認後に本人が破棄を選んだ
        // releaseHold だけ（必須21）。
        if (now.busy || now.writeUncertain) return
        change { it.copy(editor = null, editorError = null) }
    }

    fun save() {
        val editor = now.editor ?: return
        if (now.busy || now.expired || now.writeUncertain) return
        val name = editor.name.trim()
        if (name.isEmpty()) {
            change { it.copy(editorError = "役割名を入力してください") }
            return
        }
        if (editor.isNew) {
            send { api.createRole(name, editor.description, editor.prompt) }
            return
        }
        val id = editor.id ?: return
        val patch = buildMap<String, JsonElement> {
            if (name != editor.savedName) put("name", JsonPrimitive(name))
            if (editor.description != editor.savedDescription)
                put("description", JsonPrimitive(editor.description))
            if (editor.prompt != editor.savedPrompt) put("prompt", JsonPrimitive(editor.prompt))
        }
        // 変更が無ければ送信せず一覧へ戻る。
        if (patch.isEmpty()) {
            change { it.copy(editor = null, editorError = null) }
            return
        }
        send { api.updateRole(id, JsonObject(patch)) }
    }

    fun delete() {
        val editor = now.editor ?: return
        val id = editor.id ?: return
        if (now.busy || now.expired || now.writeUncertain) return
        send { api.deleteRole(id) }
    }

    // 保存・削除は成功で一覧へ戻り再取得、失敗はフォーム上部に表示する。
    private fun <T> send(callApi: suspend () -> ApiResult<T>) {
        change { it.copy(busy = true, editorError = null) }
        scope.launch {
            try {
                val r = call(callApi)
                if (auth(r)) return@launch
                when (r) {
                    is ApiResult.Ok -> {
                        change { it.copy(editor = null, editorError = null) }
                        load()
                    }
                    is ApiResult.Err -> {
                        val occurredAt = ++eventSeq
                        change {
                            it.copy(editorError = settingsErrorMessage(r))
                                .withWriteResult(r, occurredAt)
                        }
                    }
                }
            } finally {
                if (!now.expired) change { it.copy(busy = false) }
            }
        }
    }

    /** delta = -1 で上へ、+1 で下へ。[roleMovePlan] の PATCH を順に送る。 */
    fun move(role: RoleDto, delta: Int) {
        if (now.busy || now.loading || now.expired || now.writeUncertain || now.editor != null || !now.loaded) return
        val list = now.roles
        val from = list.indexOfFirst { it.id == role.id }
        val plan = roleMovePlan(list, from, delta) ?: return
        if (plan.isEmpty()) return
        change { it.copy(busy = true, listError = null) }
        scope.launch {
            try {
                for ((id, sortOrder) in plan) {
                    val r = call {
                        api.updateRole(id, JsonObject(mapOf("sort_order" to JsonPrimitive(sortOrder))))
                    }
                    if (auth(r)) return@launch
                    if (r is ApiResult.Err) {
                        // 途中失敗時は再取得する。同順位が残っても次の移動で付け直し計画が
                        // 立つため、復旧不能にはならない。再取得が成功すれば保留は解け、
                        // 失敗したままなら結果不明の間は保留が残る。
                        val occurredAt = ++eventSeq
                        change {
                            it.copy(listError = settingsErrorMessage(r))
                                .withWriteResult(r, occurredAt)
                        }
                        load()
                        return@launch
                    }
                }
                load()
            } finally {
                if (!now.expired) change { it.copy(busy = false) }
            }
        }
    }
}

/**
 * 並び替えに必要な PATCH 計画（対象 id → 新しい sort_order、送信順）。
 * 移動できない位置なら null、変更不要なら空リスト。
 *
 * 隣と sort_order が異なり、その値がどちらも一覧で一意な時だけ値の交換で足りる。
 * 同値の場合や、どちらかの値を別の役割が共有している場合は交換では意図した
 * 1行移動を保証できないため、移動後の並び全体へ連番（0 始まり）を付け直す。
 * 交換の途中失敗で同値が残った状態でも、次回の移動で付け直し計画が立つので
 * 復旧できる。Worker は sort_order 同値を許容し、一覧は sort_order, id 順。
 */
internal fun roleMovePlan(roles: List<RoleDto>, from: Int, delta: Int): List<Pair<String, Long>>? {
    val to = from + delta
    if (from < 0 || to < 0 || to > roles.lastIndex) return null
    val a = roles[from]
    val b = roles[to]
    // 単純交換で意図した1行移動になるのは、交換する2つの順位がどちらも
    // 一覧の中で一意な時だけ。どちらかを別の役割が共有していると、交換後に
    // その役割まで巻き込んで順序が変わり、対象が2行分移動してしまう。
    // その場合は移動後の並び全体へ連番を付け直して1行移動を保証する。
    val swapGuaranteed = a.sortOrder != b.sortOrder &&
        roles.count { it.sortOrder == a.sortOrder } == 1 &&
        roles.count { it.sortOrder == b.sortOrder } == 1
    if (swapGuaranteed) {
        return listOf(a.id to b.sortOrder, b.id to a.sortOrder)
    }
    val desired = roles.toMutableList()
    desired[from] = b
    desired[to] = a
    return desired.mapIndexed { index, role -> role.id to index.toLong() }
        .filter { (id, target) -> roles.first { it.id == id }.sortOrder != target }
}

/**
 * 結果不明の書き込みがある間に出す保留の案内。一覧の確認と入力の破棄を分離し、
 * 確認だけでは入力も保留も変わらない。破棄を伴う編集再開は本人が選ぶ（必須21）。
 */
@Composable
private fun WriteUncertainNotice(
    observed: Boolean,
    onConfirm: () -> Unit,
    onRelease: () -> Unit,
    enabled: Boolean,
) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = ChatShape.Card,
        color = ChatColor.StateAwaitingBackground,
        border = BorderStroke(1.dp, ChatColor.StateAwaitingBorder),
    ) {
        Column(
            Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                "送信結果が確認できませんでした。すでに登録されている可能性があるため、再送は保留しています。最新の一覧を確認してください。",
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.StateAwaitingForeground,
            )
            if (!observed) {
                SecondaryPillButton("最新の一覧を確認", onClick = onConfirm, enabled = enabled)
            } else {
                Text(
                    "最新の一覧を確認しました。以前の入力は保持しています。破棄して編集を再開する場合だけ、次のボタンを押してください。",
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.StateAwaitingForeground,
                )
                SecondaryPillButton(
                    "以前の入力を破棄して編集を再開",
                    onClick = onRelease,
                    enabled = enabled,
                )
            }
        }
    }
}

@Composable
private fun RoleListView(state: RolesState, holder: RolesSettingsHolder) {
    val canWrite = state.loaded && state.loadError == null && !state.loading && !state.busy &&
        !state.writeUncertain
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (state.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
        val fetchError = state.loadError
        if (fetchError != null) {
            Text(
                fetchError,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                color = ChatColor.StateFailedForeground,
                style = MaterialTheme.typography.bodyMedium,
            )
            SecondaryPillButton(
                "再取得",
                onClick = holder::refresh,
                enabled = !state.loading && !state.busy,
            )
        }
        if (state.writeUncertain) {
            WriteUncertainNotice(observed = state.holdObserved, onConfirm = holder::refresh, onRelease = holder::releaseHold, enabled = !state.loading && !state.busy)
        }
        val reorderError = state.listError
        if (reorderError != null && fetchError == null) {
            Text(
                reorderError,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                color = ChatColor.StateFailedForeground,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        Box(Modifier.fillMaxWidth().weight(1f)) {
            when {
                !state.loaded && fetchError == null -> Text(
                    "役割一覧を取得中",
                    color = ChatColor.MutedForeground,
                    style = MaterialTheme.typography.bodyMedium,
                )
                state.loaded && state.roles.isEmpty() -> Text(
                    "登録済みの役割はありません",
                    color = ChatColor.MutedForeground,
                    style = MaterialTheme.typography.bodyMedium,
                )
                state.loaded -> LazyColumn(
                    Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    itemsIndexed(state.roles, key = { _, role -> role.id }) { index, role ->
                        RoleRow(role, index, state.roles.lastIndex, canWrite, holder)
                    }
                }
            }
        }
        AddRoleRow(enabled = canWrite, onClick = holder::openNew)
    }
}

@Composable
private fun AddRoleRow(enabled: Boolean, onClick: () -> Unit) {
    Surface(
        modifier = Modifier.fillMaxWidth().clip(ChatShape.Card)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        shape = ChatShape.Card,
        color = ChatColor.Surface,
        contentColor = if (enabled) ChatColor.Accent else ChatColor.ButtonDisabledForeground,
        border = BorderStroke(1.dp, ChatColor.Border),
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("+ 新しい役割を追加", style = MaterialTheme.typography.titleSmall)
        }
    }
}

@Composable
private fun RoleRow(
    role: RoleDto,
    index: Int,
    lastIndex: Int,
    enabled: Boolean,
    holder: RolesSettingsHolder,
) {
    val description = role.description.replace('\n', ' ').replace('\r', ' ')
    Surface(
        modifier = Modifier.fillMaxWidth().clip(ChatShape.Card)
            .clickable(
                enabled = enabled, role = Role.Button, onClickLabel = "編集",
                onClick = { holder.openEdit(role) },
            ),
        shape = ChatShape.Card,
        color = ChatColor.Surface,
        contentColor = ChatColor.Foreground,
        border = BorderStroke(1.dp, ChatColor.Border),
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 56.dp)
                .padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    role.name,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.titleSmall,
                    color = ChatColor.Foreground,
                )
                if (description.isNotBlank()) {
                    Text(
                        description,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.bodySmall,
                        color = ChatColor.MutedForeground,
                    )
                }
                Text(
                    if (role.prompt.isBlank()) "プロンプトなし" else "プロンプトあり",
                    maxLines = 1,
                    style = MaterialTheme.typography.labelSmall,
                    color = ChatColor.SubtleForeground,
                )
            }
            IconButton(
                onClick = { holder.move(role, -1) },
                enabled = enabled && index > 0,
            ) {
                // ChevronUp は LucideIcons に無いため ChevronDown を 180° 回転して使う。
                Icon(
                    LucideIcons.ChevronDown,
                    contentDescription = "上へ移動",
                    modifier = Modifier.size(20.dp).rotate(180f),
                )
            }
            IconButton(
                onClick = { holder.move(role, 1) },
                enabled = enabled && index < lastIndex,
            ) {
                Icon(
                    LucideIcons.ChevronDown,
                    contentDescription = "下へ移動",
                    modifier = Modifier.size(20.dp),
                )
            }
        }
    }
}

@Composable
private fun RoleEditorView(state: RolesState, editor: RoleEdit, holder: RolesSettingsHolder) {
    var confirmDelete by remember(editor.id) { mutableStateOf(false) }
    val fieldColors = OutlinedTextFieldDefaults.colors(
        focusedBorderColor = ChatColor.Accent,
        unfocusedBorderColor = ChatColor.BorderStrong,
        disabledBorderColor = ChatColor.Border,
        focusedContainerColor = ChatColor.Surface,
        unfocusedContainerColor = ChatColor.Surface,
        disabledContainerColor = ChatColor.Chrome,
        focusedTextColor = ChatColor.Foreground,
        unfocusedTextColor = ChatColor.Foreground,
        disabledTextColor = ChatColor.ButtonPrimaryDisabledForeground,
        focusedLabelColor = ChatColor.Accent,
        unfocusedLabelColor = ChatColor.MutedForeground,
        disabledLabelColor = ChatColor.ButtonDisabledForeground,
        cursorColor = ChatColor.Accent,
    )
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (editor.isNew) "新しい役割を作成" else "役割を編集",
                // U-36必須11: heading + initial screen-reader focus.
                modifier = Modifier.weight(1f).screenHeading(editor.id ?: "new-role"),
                style = MaterialTheme.typography.titleMedium,
                color = ChatColor.Foreground,
            )
            TextButton(
                onClick = holder::closeEditor,
                enabled = !state.busy && !state.writeUncertain,
            ) { Text("一覧へ戻る") }
        }
        val editorError = state.editorError
        if (editorError != null) {
            Text(
                editorError,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                color = ChatColor.StateFailedForeground,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        if (state.writeUncertain) {
            WriteUncertainNotice(observed = state.holdObserved, onConfirm = holder::refresh, onRelease = holder::releaseHold, enabled = !state.busy)
        }
        Column(
            Modifier.fillMaxWidth().weight(1f).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (state.writeUncertain && state.holdObserved) {
                // 入力を保持したまま、最新の一覧と見比べられるようにする（必須21）。
                // 一覧はスクロール領域の中に置く。外に置くと、役割数や説明が
                // 多い時に一覧が画面の高さを消費し、下書き欄が見えなくなる。
                // プロンプト本文まで表示し、保存済みプロンプトと下書きを
                // 見比べられるようにする（名前・説明だけでは反映を判断できない）。
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        "最新の一覧（入力は下の欄に保持しています）",
                        style = MaterialTheme.typography.titleSmall,
                        color = ChatColor.Foreground,
                    )
                    if (state.roles.isEmpty()) {
                        Text(
                            "登録済みの役割はありません",
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.MutedForeground,
                        )
                    } else {
                        state.roles.forEach { role ->
                            Text(
                                text = roleHoldComparisonLine(role),
                                style = MaterialTheme.typography.bodySmall,
                                color = ChatColor.Foreground,
                            )
                        }
                    }
                }
            }
            OutlinedTextField(
                value = editor.name,
                onValueChange = { value -> holder.edit { it.copy(name = value) } },
                enabled = !state.busy,
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
                shape = ChatShape.Input,
                colors = fieldColors,
                label = { Text("役割名（必須）") },
            )
            OutlinedTextField(
                value = editor.description,
                onValueChange = { value -> holder.edit { it.copy(description = value) } },
                enabled = !state.busy,
                modifier = Modifier.fillMaxWidth(),
                minLines = 3,
                shape = ChatShape.Input,
                colors = fieldColors,
                label = { Text("説明（任意）") },
            )
            OutlinedTextField(
                value = editor.prompt,
                onValueChange = { value -> holder.edit { it.copy(prompt = value) } },
                enabled = !state.busy,
                modifier = Modifier.fillMaxWidth(),
                minLines = 6,
                shape = ChatShape.Input,
                colors = fieldColors,
                label = { Text("役割プロンプト") },
            )
        }
        Row(
            Modifier.fillMaxWidth().padding(top = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (!editor.isNew) {
                DestructivePillButton(
                    "削除する",
                    onClick = { confirmDelete = true },
                    enabled = !state.busy && !state.writeUncertain,
                )
            }
            Spacer(Modifier.weight(1f))
            PrimaryPillButton(
                "保存する",
                onClick = holder::save,
                enabled = !state.busy && !state.writeUncertain,
            )
        }
    }
    if (confirmDelete && !editor.isNew) {
        AlertDialog(
            onDismissRequest = { if (!state.busy) confirmDelete = false },
            title = { Text("役割を削除しますか？") },
            text = { Text(editor.savedName) },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmDelete = false
                        holder.delete()
                    },
                    enabled = !state.busy && !state.writeUncertain,
                ) { Text("削除する", color = ChatColor.DestructiveForeground) }
            },
            dismissButton = {
                TextButton(
                    onClick = { confirmDelete = false },
                    enabled = !state.busy,
                ) { Text("キャンセル") }
            },
        )
    }
}
