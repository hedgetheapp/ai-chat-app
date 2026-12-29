package dev.hedgetheapp.aichat.ui.outbox

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.outbox.EntryState
import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import dev.hedgetheapp.aichat.core.outbox.recipientIds
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

private val EntryState.label: String get() = when (this) {
    EntryState.QUEUED -> "送信待ち"
    EntryState.SENDING -> "送信中"
    EntryState.PAUSED_AUTH -> "再ログイン待ち"
    EntryState.FAILED_PERMANENT -> "送信失敗"
}
private val RowAction.label: String get() = when (this) {
    RowAction.RETRY -> "再送"
    RowAction.CANCEL -> "取消"
    RowAction.DISCARD -> "破棄"
}
private data class Confirmation(val id: String, val action: RowAction)

@Composable
fun OutboxScreen(services: AppServices, onRelogin: () -> Unit) {
    key(services.outboxEngine) {
        val scope = rememberCoroutineScope()
        val state = remember { OutboxScreenState(services.outboxEngine, scope) }
        val view by state.view.collectAsState()
        val ready = view as? OutboxView.Ready
        val hasPausedRows = ready?.hasPausedRows == true

        var pending by remember { mutableStateOf<Confirmation?>(null) }
        var alert by remember { mutableStateOf<String?>(null) }
        fun apply(id: String, action: RowAction) {
            scope.launch {
                try {
                    state.apply(id, action)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    alert = "操作結果を確認できません。送信箱の現在の状態を確認してください。"
                }
            }
        }

        Column(
            modifier = Modifier.fillMaxSize().padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            alert?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            when {
                view === OutboxView.Loading -> Text("送信箱を読み込み中です。")
                ready == null -> Text("送信箱を読み取れません。開き直してください。")
                ready.groups.isEmpty() -> Box(
                    modifier = Modifier.fillMaxSize(),
                    contentAlignment = Alignment.Center
                ) {
                    Text("未達の投稿はありません。", color = ChatColor.MutedForeground)
                }
                else -> {
                    if (hasPausedRows) {
                        // Count all entries in this snapshot, not only the paused group.
                        AuthPausedBanner(ready.groups.values.sumOf { it.size }, onRelogin)
                    }
                    LazyColumn(
                        modifier = Modifier.fillMaxWidth().weight(1f),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        for (group in EntryState.values()) {
                            val rows = ready.groups[group].orEmpty()
                            if (rows.isNotEmpty()) {
                                item(key = "group:" + group.name) {
                                    Text(
                                        text = group.label + "（" + rows.size + "）",
                                        modifier = Modifier.padding(top = 4.dp),
                                        style = MaterialTheme.typography.titleSmall,
                                        color = ChatColor.MutedForeground
                                    )
                                }
                                items(rows, key = { "entry:" + it.messageId }) { row ->
                                    OutboxRow(row) { action ->
                                        alert = null
                                        if (action == RowAction.RETRY) apply(row.messageId, action)
                                        else pending = Confirmation(row.messageId, action)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        val dialog = pending
        val current = dialog?.let { ready?.find(it.id) }
        if (dialog != null) {
            if (current == null || !current.permits(dialog.action)) {
                LaunchedEffect(dialog) { pending = null }
            } else {
                AlertDialog(
                    onDismissRequest = { pending = null },
                    title = { Text("このメッセージを" + dialog.action.label + "しますか？") },
                    text = { Column {
                        Text("宛先：" + current.recipientIds().joinToString(", "))
                        Text(current.contentMd, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        Text("送信箱から削除されます。この操作は元に戻せません。")
                    } },
                    dismissButton = { TextButton(onClick = { pending = null }) { Text("戻る") } },
                    confirmButton = { TextButton(onClick = {
                        pending = null
                        apply(dialog.id, dialog.action)
                    }) { Text(dialog.action.label) } }
                )
            }
        }
    }
}

@Composable
private fun AuthPausedBanner(undeliveredCount: Int, onRelogin: () -> Unit) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(10.dp),
        color = ChatColor.StateAwaitingBackground,
        contentColor = ChatColor.StateAwaitingForeground,
        border = BorderStroke(1.dp, ChatColor.StateAwaitingBorder)
    ) {
        Column(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            Text(
                text = "認証が期限切れのため送信を停止しています（未達 ${undeliveredCount}件）",
                style = MaterialTheme.typography.bodyMedium
            )
            OutlinedButton(
                onClick = onRelogin,
                modifier = Modifier.align(Alignment.End),
                shape = CircleShape,
                border = BorderStroke(1.dp, ChatColor.BorderStrong),
                colors = ButtonDefaults.outlinedButtonColors(
                    containerColor = ChatColor.Surface,
                    contentColor = ChatColor.Foreground
                )
            ) { Text("再ログイン") }
        }
    }
}

private data class BadgeColors(val background: Color, val text: Color, val border: Color)

private val EntryState.badgeColors: BadgeColors get() = when (this) {
    EntryState.QUEUED -> BadgeColors(
        ChatColor.StateIdleBackground, ChatColor.StateIdleForeground, ChatColor.Border
    )
    EntryState.SENDING -> BadgeColors(
        ChatColor.StateWorkingBackground, ChatColor.StateWorkingForeground, ChatColor.Border
    )
    EntryState.PAUSED_AUTH -> BadgeColors(
        ChatColor.StateAwaitingBackground, ChatColor.StateAwaitingForeground, ChatColor.StateAwaitingBorder
    )
    EntryState.FAILED_PERMANENT -> BadgeColors(
        ChatColor.StateFailedBackground, ChatColor.StateFailedForeground, ChatColor.DestructiveBorder
    )
}

@Composable
private fun StateBadge(state: EntryState) {
    val colors = state.badgeColors
    Surface(
        shape = CircleShape,
        color = colors.background,
        contentColor = colors.text,
        border = BorderStroke(1.dp, colors.border)
    ) {
        Text(
            text = state.label,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
            style = MaterialTheme.typography.labelMedium
        )
    }
}

@Composable
private fun OutboxRow(row: OutboxEntry, onAction: (RowAction) -> Unit) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = ChatColor.Surface,
        contentColor = ChatColor.Foreground,
        border = BorderStroke(1.dp, ChatColor.Border)
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            StateBadge(row.state)
            Text(
                text = row.contentMd,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodyLarge
            )
            Text(
                text = "宛先：" + row.recipientIds().joinToString(", "),
                color = ChatColor.MutedForeground,
                style = MaterialTheme.typography.bodyMedium
            )
            Text(
                text = "最終エラー：" + (row.lastError ?: "なし"),
                color = ChatColor.MutedForeground,
                style = MaterialTheme.typography.bodyMedium
            )
            if (row.acceptanceUnknown) Text("送信されたか未確認",
                color = MaterialTheme.colorScheme.error)

            val actions = RowAction.values().filter { row.permits(it) }
            if (actions.isNotEmpty()) {
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    for (action in actions) {
                        val destructive = action == RowAction.CANCEL || action == RowAction.DISCARD
                        OutlinedButton(
                            onClick = { onAction(action) },
                            shape = CircleShape,
                            border = BorderStroke(
                                1.dp, if (destructive) ChatColor.DestructiveBorder else ChatColor.BorderStrong
                            ),
                            colors = ButtonDefaults.outlinedButtonColors(
                                containerColor = ChatColor.Surface,
                                contentColor = if (destructive) ChatColor.DestructiveForeground else ChatColor.Foreground
                            ),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp)
                        ) { Text(action.label) }
                    }
                }
            }
        }
    }
}
