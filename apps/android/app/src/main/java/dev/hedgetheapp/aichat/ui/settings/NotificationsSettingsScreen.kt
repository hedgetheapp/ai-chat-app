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
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.notifications.PushRegistrar
import dev.hedgetheapp.aichat.notifications.PushRegistration
import dev.hedgetheapp.aichat.ui.components.PrimaryPillButton
import dev.hedgetheapp.aichat.ui.components.SecondaryPillButton
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

internal data class NotificationSettingsState(
    val saved: NotificationPreferencesResponseDto? = null,
    val draft: NotificationPreferencesDto? = null,
    val busy: Boolean = false,
    val message: String? = null,
) {
    val canSave: Boolean get() = !busy && saved != null && draft != null &&
        draft.valid && draft != saved.preferences
}

/** UI commands run on Main. Acquire the busy guard before the first suspension. */
internal class NotificationSettingsHolder(
    private val api: SettingsApi,
    private val onAuthExpired: () -> Unit,
) {
    private val state = MutableStateFlow(NotificationSettingsState())
    val flow = state.asStateFlow()

    fun edit(change: (NotificationPreferencesDto) -> NotificationPreferencesDto) {
        val current = state.value
        val draft = current.draft ?: return
        if (!current.busy) state.value = current.copy(draft = change(draft), message = null)
    }

    suspend fun load() {
        if (state.value.busy) return
        fetch()
    }

    private suspend fun fetch(notice: String? = null) {
        // After an uncertain PUT neither the old receipt nor the edit is authoritative.
        state.value = NotificationSettingsState(busy = true)
        when (val result = api.notificationPreferences()) {
            is ApiResult.Ok -> state.value = NotificationSettingsState(
                saved = result.value, draft = result.value.preferences, message = notice,
            )
            is ApiResult.Err -> {
                state.value = NotificationSettingsState(message = "設定を取得できませんでした")
                if (isSessionExpiredError(result)) onAuthExpired()
            }
        }
    }

    suspend fun save() {
        val current = state.value
        val draft = current.draft ?: return
        if (!current.canSave) return
        state.value = current.copy(busy = true, message = null)
        val result = api.putNotificationPreferences(draft)
        when {
            isSessionExpiredError(result) -> {
                state.value = NotificationSettingsState()
                onAuthExpired()
            }
            result is ApiResult.Ok && result.value.userId == current.saved?.userId &&
                result.value.preferences == draft -> state.value = NotificationSettingsState(
                    saved = result.value, draft = result.value.preferences, message = "保存しました",
                )
            else -> fetch("保存結果を確認できないため、最新の設定を表示しています")
        }
    }

    suspend fun test() {
        val current = state.value
        if (current.busy || current.saved == null) return
        state.value = current.copy(busy = true, message = null)
        val result = api.testNotification()
        state.value = current.copy(
            message = if (result is ApiResult.Ok) "テスト通知を受け付けました" else "テスト通知を送れませんでした",
        )
        if (isSessionExpiredError(result)) onAuthExpired()
    }
}

@Composable
internal fun NotificationsSettingsScreen(
    services: AppServices,
    onAuthExpired: () -> Unit,
    registrar: PushRegistrar? = null,
) {
    val auth by rememberUpdatedState(onAuthExpired)
    val holder = remember(services) { NotificationSettingsHolder(SettingsApi(services.apiClient)) { auth() } }
    val state by holder.flow.collectAsState()
    val scope = rememberCoroutineScope()
    LaunchedEffect(holder) { holder.load() }

    Column(Modifier.fillMaxSize().background(ChatColor.Chrome).imePadding()) {
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            val draft = state.draft
            if (draft != null) {
                val enabled = !state.busy
                SettingsBlock {
                    BlockTitle("プッシュ通知")
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text("この端末", Modifier.weight(1f))
                        val status = when (registrar?.state?.collectAsState()?.value) {
                            null -> "未設定"
                            PushRegistration.Pending -> "登録中"
                            is PushRegistration.Registered -> "登録済み"
                            PushRegistration.Failed -> "登録失敗"
                        }
                        Text(status, color = ChatColor.MutedForeground)
                    }
                    SecondaryPillButton("テスト", { scope.launch { holder.test() } },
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
            if (draft == null && !state.busy && state.message != null) {
                SecondaryPillButton("再取得", { scope.launch { holder.load() } },
                    Modifier.fillMaxWidth(), height = 40.dp)
            }
        }
        Column(Modifier.fillMaxWidth().background(ChatColor.Surface).padding(horizontal = 16.dp, vertical = 8.dp)) {
            state.message?.let {
                Text(it, Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    style = MaterialTheme.typography.bodySmall)
            }
            PrimaryPillButton("保存", { scope.launch { holder.save() } }, Modifier.fillMaxWidth(),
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
