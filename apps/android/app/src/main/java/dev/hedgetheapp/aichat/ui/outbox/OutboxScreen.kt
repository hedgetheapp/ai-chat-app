package dev.hedgetheapp.aichat.ui.outbox

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import dev.hedgetheapp.aichat.core.outbox.EntryState
import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import dev.hedgetheapp.aichat.ui.session.AppServices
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
fun OutboxScreen(services: AppServices, onAuthExpired: () -> Unit) {
    key(services.outboxEngine) {
        val scope = rememberCoroutineScope()
        val state = remember { OutboxScreenState(services.outboxEngine, scope) }
        val view by state.view.collectAsState()
        val ready = view as? OutboxView.Ready
        val latestExpired by rememberUpdatedState(onAuthExpired)
        val authPaused = ready?.authPaused == true
        LaunchedEffect(authPaused) { if (authPaused) latestExpired() }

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

        Column(Modifier.fillMaxSize()) {
            alert?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            when {
                view === OutboxView.Loading -> Text("送信箱を読み込み中です。")
                ready == null -> Text("送信箱を読み取れません。開き直してください。")
                ready.groups.isEmpty() -> Text("未達のメッセージはありません。")
                else -> LazyColumn(Modifier.fillMaxWidth()) {
                    if (authPaused) item(key = "auth") {
                        Text("認証が切れたため、再ログインするまで送信を停止しています。",
                            color = MaterialTheme.colorScheme.error)
                    }
                    for (group in EntryState.values()) {
                        val rows = ready.groups[group].orEmpty()
                        if (rows.isNotEmpty()) {
                            item(key = "group:" + group.name) {
                                Text(group.label + "（" + rows.size + "）",
                                    style = MaterialTheme.typography.titleMedium)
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
                        Text("宛先：" + current.recipientMemberId)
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
private fun OutboxRow(row: OutboxEntry, onAction: (RowAction) -> Unit) {
    Card(Modifier.fillMaxWidth()) {
        ListItem(
            headlineContent = {
                Text(row.contentMd, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.bodyLarge)
            },
            supportingContent = {
                Column {
                    Text("宛先：" + row.recipientMemberId)
                    Text("状態：" + row.state.label)
                    Text("最終エラー：" + (row.lastError ?: "なし"))
                    if (row.acceptanceUnknown) Text("送信されたか未確認",
                        color = MaterialTheme.colorScheme.error)
                    Row {
                        for (action in RowAction.values()) {
                            if (row.permits(action)) TextButton(onClick = { onAction(action) }) {
                                Text(action.label)
                            }
                        }
                    }
                }
            }
        )
    }
}
