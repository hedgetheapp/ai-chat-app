package dev.hedgetheapp.aichat.ui.settings

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.notifications.NotificationSession
import dev.hedgetheapp.aichat.notifications.PushBinding
import dev.hedgetheapp.aichat.notifications.PushRegistrar
import dev.hedgetheapp.aichat.notifications.PushRegistration
import dev.hedgetheapp.aichat.ui.components.PrimaryPillButton
import dev.hedgetheapp.aichat.ui.components.SecondaryPillButton
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.session.SessionState
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus

internal data class NotificationSettingsState(
    val saved: NotificationPreferencesResponseDto? = null,
    val draft: NotificationPreferencesDto? = null,
    val busy: Boolean = false,
    val message: String? = null,
) {
    val canSave: Boolean get() = !busy && saved != null && draft != null &&
        draft.valid && draft != saved.preferences
}

/** Main-confined. Keep the in-flight write and its verification together across screen changes. */
internal class NotificationSettingsStore {
    private var current: NotificationSettingsHolder? = null
    // Process-local, keyed by the server's app user, independent of login/holder lifetime.
    // Keep no credentials or draft here. An inconclusive PUT has no lookup API.
    private val pendingWrites = mutableSetOf<String>()

    fun bind(session: NotificationSession, scope: CoroutineScope, api: SettingsApi): NotificationSettingsHolder? {
        if (!session.active) return null
        current?.takeIf { it.session.owner === session.owner }?.let { return it }
        val holder = NotificationSettingsHolder(api, session, scope, pendingWrites)
        current = holder
        scope.launch {
            session.awaitEnd()
            if (current === holder) current = null
        }
        return holder
    }
}

private val settingsStore = NotificationSettingsStore()

internal class NotificationSettingsHolder(
    private val api: SettingsApi,
    val session: NotificationSession,
    private val scope: CoroutineScope,
    private val pendingWrites: MutableSet<String>,
) {
    // Preferences use the app user ID, which can differ from the authentication subject.
    private var appUserId: String? = null
    private val state = MutableStateFlow(NotificationSettingsState())
    val flow = state.asStateFlow()

    fun edit(change: (NotificationPreferencesDto) -> NotificationPreferencesDto) {
        val current = state.value
        val draft = current.draft ?: return
        if (session.active && !current.busy && current.saved != null) {
            state.value = current.copy(draft = change(draft), message = null)
        }
    }

    fun load() = scope.launch(start = CoroutineStart.UNDISPATCHED) {
        if (!session.active || state.value.busy) return@launch
        fetch()
    }

    private suspend fun fetch(notice: String? = null) {
        // After an uncertain PUT neither the old receipt nor the edit is authoritative.
        state.value = NotificationSettingsState(busy = true)
        // The first GET identifies the app user. It may have read a stale row even
        // if the previous login's PUT finishes before this GET returns.
        val pendingAtStart = pendingWrites.toSet()
        val result = api.notificationPreferences()
        if (!session.active) return
        if (result is ApiResult.Ok && (appUserId == null || result.value.userId == appUserId)) {
            val userId = result.value.userId
            appUserId = userId
            state.value = if (userId in pendingAtStart || userId in pendingWrites) {
                NotificationSettingsState(
                    draft = result.value.preferences,
                    message = "前回の保存結果が未確認のため、編集できません",
                )
            } else NotificationSettingsState(
                saved = result.value, draft = result.value.preferences, message = notice,
            )
        } else {
            state.value = NotificationSettingsState(message = "設定を取得できませんでした")
            if (isSessionExpiredError(result)) session.onAuthExpired()
        }
    }

    fun save() = scope.launch(start = CoroutineStart.UNDISPATCHED) {
        val current = state.value
        val draft = current.draft ?: return@launch
        val userId = current.saved?.userId ?: return@launch
        if (!session.active || !current.canSave || !pendingWrites.add(userId)) return@launch
        state.value = current.copy(busy = true, message = null)
        val result = api.putNotificationPreferences(draft)
        // Only settle our own write across login changes. A new holder must read
        // again under its own credentials before using the row as a save base.
        val confirmed = result is ApiResult.Ok && result.status == 200 &&
            result.value.userId == userId && result.value.preferences == draft
        if (confirmed || result is ApiResult.Err && result.isNotificationRejection()) {
            pendingWrites.remove(userId)
        }
        if (!session.active) return@launch
        when {
            isSessionExpiredError(result) -> {
                state.value = NotificationSettingsState()
                session.onAuthExpired()
            }
            result is ApiResult.Ok && confirmed -> state.value = NotificationSettingsState(
                saved = result.value, draft = result.value.preferences, message = "保存しました",
            )
            else -> fetch("保存できなかったため、最新の設定を表示しています")
        }
    }

    fun test() = scope.launch(start = CoroutineStart.UNDISPATCHED) {
        val current = state.value
        if (!session.active || current.busy || current.saved == null) return@launch
        state.value = current.copy(busy = true, message = null)
        val result = api.testNotification()
        if (!session.active) return@launch
        val message = when (result) {
            is ApiResult.Err -> "結果不明"
            is ApiResult.Ok -> with(result.value) {
                val counts = "スキップ ${skipped}件・失敗 ${failed}件"
                when (status) {
                    TestPushStatus.Sent -> "配信サービスが${sent}件受理（$counts）"
                    TestPushStatus.Failed -> "送信失敗（$counts）"
                    TestPushStatus.Noop -> "送信なし（スキップ ${skipped}件）"
                }
            }
        }
        state.value = current.copy(message = message)
        if (isSessionExpiredError(result)) session.onAuthExpired()
    }
}

// A successful preferences load in the holder does not verify the registrar's owner.
internal inline fun pushRegistrationLabel(
    binding: PushBinding,
    owner: SessionState.SignedIn,
    readRegistration: (PushRegistrar) -> PushRegistration,
): String = when {
    binding == PushBinding.Unconfigured -> "未設定"
    binding == PushBinding.Checking -> "本人確認中"
    binding !is PushRegistrar || !binding.belongsTo(owner) -> "登録状態未確認"
    else -> when (val registration = readRegistration(binding)) {
        PushRegistration.Pending -> "登録中"
        is PushRegistration.Registered -> "登録済み"
        is PushRegistration.CleanupUnknown ->
            if (registration.currentAtRisk) "現行登録の解除未確認" else "旧登録の解除未確認"
        PushRegistration.Failed -> "登録失敗"
        is PushRegistration.Unknown -> when {
            registration.cleanupUnknown -> "登録・解除未確認"
            registration.currentConfirmed -> "現行登録を確認\n過去${registration.unresolvedCount}件は未確認"
            else -> "登録未確認（${registration.unresolvedCount}件）"
        }
    }
}

@Composable
internal fun NotificationsSettingsScreen(
    services: AppServices,
    binding: PushBinding = PushBinding.Unconfigured,
) {
    val sessions = services.sessionHolder
    val owner = sessions.state.collectAsState().value as? SessionState.SignedIn ?: return
    val holder = remember(services, owner) {
        settingsStore.bind(
            NotificationSession(owner, sessions.state, sessions::onAuthExpired),
            services.appScope + Dispatchers.Main.immediate,
            SettingsApi(services.apiClient),
        )
    } ?: return
    val state by holder.flow.collectAsState()
    LaunchedEffect(holder) { holder.load() }

    Column(Modifier.fillMaxSize().background(ChatColor.Chrome).imePadding()) {
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            val draft = state.draft
            if (draft != null) {
                val enabled = !state.busy && state.saved != null
                SettingsBlock {
                    BlockTitle("プッシュ通知")
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text("この端末", Modifier.weight(1f))
                        val status = pushRegistrationLabel(binding, owner) { registrar ->
                            key(registrar) { registrar.state.collectAsState().value }
                        }
                        Text(status, color = ChatColor.MutedForeground, textAlign = TextAlign.End)
                    }
                    SecondaryPillButton("テスト", { holder.test() },
                        Modifier.fillMaxWidth(), enabled = enabled, height = 40.dp)
                }
                SettingsBlock {
                    PreferenceSwitch("おやすみ時間帯", draft.quietHoursEnabled, enabled, title = true) { checked ->
                        holder.edit { it.copy(quietHoursEnabled = checked) }
                    }
                    // An unfinished time must remain correctable even after switching quiet hours off.
                    val editable = enabled && (draft.quietHoursEnabled || !draft.valid)
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        TimeField("開始", draft.quietStartHhmm, editable, Modifier.weight(1f)) { value ->
                            holder.edit { it.copy(quietStartHhmm = value) }
                        }
                        TimeField("終了", draft.quietEndHhmm, editable, Modifier.weight(1f)) { value ->
                            holder.edit { it.copy(quietEndHhmm = value) }
                        }
                    }
                    Text(draft.timezone, style = MaterialTheme.typography.bodySmall, color = ChatColor.MutedForeground)
                }
                SettingsBlock {
                    BlockTitle("通知対象")
                    PreferenceSwitch("承認待ち", draft.notifyApprovalWaiting, enabled) { checked ->
                        holder.edit { it.copy(notifyApprovalWaiting = checked) }
                    }
                    PreferenceSwitch("異常停止", draft.notifyCriticalError, enabled) { checked ->
                        holder.edit { it.copy(notifyCriticalError = checked) }
                    }
                }
            }
            if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (state.saved == null && !state.busy && state.message != null) {
                SecondaryPillButton("再取得", { holder.load() },
                    Modifier.fillMaxWidth(), height = 40.dp)
            }
        }
        Column(Modifier.fillMaxWidth().background(ChatColor.Surface).padding(horizontal = 16.dp, vertical = 8.dp)) {
            state.message?.let {
                Text(it, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    style = MaterialTheme.typography.bodySmall)
            }
            PrimaryPillButton("保存", { holder.save() }, Modifier.fillMaxWidth(),
                enabled = state.canSave, height = 40.dp)
        }
    }
}

@Composable
private fun SettingsBlock(content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().background(ChatColor.Surface, ChatShape.Card).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp), content = content)
}

@Composable
private fun BlockTitle(text: String) {
    Text(text, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
}

@Composable
private fun PreferenceSwitch(
    label: String, checked: Boolean, enabled: Boolean, title: Boolean = false, change: (Boolean) -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = change),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (title) BlockTitle(label) else Text(label)
        Spacer(Modifier.weight(1f))
        Switch(checked, onCheckedChange = null, enabled = enabled)
    }
}

// Keep the numeric keyboard's caret and selection in digit offsets, including during deletion.
private object ClockText : VisualTransformation, OffsetMapping {
    override fun filter(text: AnnotatedString): TransformedText =
        if (text.length <= 2) TransformedText(text, OffsetMapping.Identity)
        else TransformedText(AnnotatedString(formatTimeDigits(text.text)), this)

    override fun originalToTransformed(offset: Int) = if (offset <= 2) offset else offset + 1
    override fun transformedToOriginal(offset: Int) = if (offset <= 2) offset else offset - 1
}

private fun formatTimeDigits(digits: String) =
    if (digits.length <= 2) digits else digits.take(2) + ":" + digits.drop(2)

@Composable
private fun TimeField(label: String, value: String, enabled: Boolean, modifier: Modifier, change: (String) -> Unit) {
    OutlinedTextField(
        value = value.replace(":", ""),
        onValueChange = { input ->
            val digits = input.replace(":", "")
            if (digits.length <= 4 && digits.all { it in '0'..'9' }) change(formatTimeDigits(digits))
        },
        label = { Text(label) },
        modifier = modifier,
        enabled = enabled,
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        visualTransformation = ClockText,
        isError = !isQuietTime(value),
    )
}
