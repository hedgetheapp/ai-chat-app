package dev.hedgetheapp.aichat.ui.thread

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.style.TextOverflow
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.findViewTreeLifecycleOwner
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.ui.session.AppServices

@Composable
fun ThreadScreen(
    services: AppServices,
    parentConversationId: String,
    rootMessageId: String,
    onAuthExpired: () -> Unit,
    onBack: () -> Unit,
) {
    key(services, parentConversationId, rootMessageId) {
        val scope = rememberCoroutineScope()
        val expired by rememberUpdatedState(onAuthExpired)
        val holder = remember {
            ThreadHolder(services, parentConversationId, rootMessageId, scope) { expired() }
        }
        val owner = checkNotNull(LocalView.current.findViewTreeLifecycleOwner())
        DisposableEffect(holder, owner) {
            val observer = LifecycleEventObserver { _, event ->
                when (event) {
                    Lifecycle.Event.ON_START -> holder.start()
                    Lifecycle.Event.ON_STOP, Lifecycle.Event.ON_DESTROY -> holder.stop()
                    else -> Unit
                }
            }
            owner.lifecycle.addObserver(observer)
            if (owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) holder.start()
            onDispose { owner.lifecycle.removeObserver(observer); holder.stop() }
        }
        val state by holder.state.collectAsState()
        var menu by remember { mutableStateOf(false) }
        val active = state.members.filterNot { it.archived }
        Column(Modifier.fillMaxSize().imePadding()) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = onBack) { Text("戻る") }
                Text("スレッド", style = MaterialTheme.typography.titleLarge)
            }
            state.root?.let { root ->
                // Outside the LazyColumn: the origin remains visible while replies scroll.
                var expanded by remember { mutableStateOf(false) }
                ListItem(headlineContent = { Text("起点のメッセージ", style = MaterialTheme.typography.titleSmall) },
                    supportingContent = { Text(root.content_md, maxLines = 2,
                        overflow = TextOverflow.Ellipsis) },
                    trailingContent = { TextButton(onClick = { expanded = true }) { Text("全文") } })
                if (expanded) AlertDialog(onDismissRequest = { expanded = false },
                    title = { Text("起点のメッセージ") },
                    text = { Text(root.content_md, Modifier.verticalScroll(rememberScrollState())) },
                    confirmButton = { TextButton(onClick = { expanded = false }) { Text("閉じる") } })
            }
            if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            state.failure?.let {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(it, Modifier.weight(1f), color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = holder::retry) { Text("再試行") }
                }
            }
            LazyColumn(Modifier.fillMaxWidth().weight(1f)) {
                if (state.resetFor == null && state.more) item(key = "control:older") {
                    TextButton(onClick = holder::older, enabled = state.ready && !state.paging) {
                        Text(if (state.paging) "読み込み中" else "過去の返信を読む")
                    }
                }
                if (state.ready && state.replies.isEmpty()) item { Text("まだ返信はありません") }
                if (state.resetFor == null) items(state.replies, key = { "message:" + it.id }) { message ->
                    Reply(message, state.members)
                }
            }
            state.sendNotice?.let { Text(it, style = MaterialTheme.typography.labelMedium) }
            if (state.archived) Text("アーカイブ済みのため送信できません")
            if (state.ready && active.isEmpty()) Text("送信できる宛先がありません")
            Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceVariant) {
                Column(Modifier.fillMaxWidth()) {
                    Box {
                        TextButton(onClick = { menu = true }, enabled = state.ready && !state.archived && active.isNotEmpty()) {
                            Text("宛先：" + (active.firstOrNull { it.id == state.recipient }?.name ?: "なし") + " ▾")
                        }
                        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                            active.forEach { member -> DropdownMenuItem(text = { Text(member.name.ifBlank { member.id }) },
                                onClick = { holder.choose(member.id); menu = false }) }
                        }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        TextField(value = state.draft, onValueChange = holder::edit, modifier = Modifier.weight(1f),
                            maxLines = 5, placeholder = { Text("メッセージを入力") })
                        TextButton(onClick = holder::send, enabled = state.canSend) { Text("送信") }
                    }
                }
            }
        }
    }
}

@Composable
private fun Reply(message: Message, members: List<ThreadMember>) {
    val own = message.sender_type == "user"
    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (own) Alignment.End else Alignment.Start) {
        Text(if (own) "自分" else members.firstOrNull { it.id == message.sender_member_id }?.name ?: message.sender_type,
            style = MaterialTheme.typography.labelMedium)
        Surface(shape = MaterialTheme.shapes.medium, color = if (own) MaterialTheme.colorScheme.surfaceVariant
            else MaterialTheme.colorScheme.secondaryContainer) {
            Text(message.content_md, style = MaterialTheme.typography.bodyMedium)
        }
    }
}
