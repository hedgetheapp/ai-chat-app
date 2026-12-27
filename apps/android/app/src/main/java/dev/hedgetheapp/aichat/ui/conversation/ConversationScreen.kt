package dev.hedgetheapp.aichat.ui.conversation

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.findViewTreeLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch

/** A conversation row opens its root; resolving the child and sending belong to the thread screen. */
internal class ThreadEntry(private val rootMessageId: String, replyCount: Long?) {
    val label = if (replyCount != null && replyCount > 0L) "返信 " + replyCount + "件" else "返信する"
    fun open(onOpenThread: (String) -> Unit) = onOpenThread(rootMessageId)
}

@Composable
fun ConversationScreen(
    services: AppServices, conversationId: String, onAuthExpired: () -> Unit,
    onOpenThread: (rootMessageId: String) -> Unit
) = key(services, conversationId) {
    val auth by rememberUpdatedState(onAuthExpired)
    val holder = remember { ConversationHolder(conversationId, ConversationServices(services, conversationId)) { auth() } }
    val s by holder.state.collectAsState()
    val scope = rememberCoroutineScope()
    val owner = LocalView.current.findViewTreeLifecycleOwner()
    LaunchedEffect(holder, owner) {
        if (owner != null) owner.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            launch { holder.loadMembers() }
            holder.watch()
        }
    }
    val list = rememberLazyListState()
    val ordered = remember(s.timeline.messages) { s.timeline.messages.asReversed() }
    val oldest = ordered.lastOrNull()?.id
    // Item 0 is at the bottom. Stable message keys pin the viewport as older pages arrive.
    LaunchedEffect(list, oldest, ordered.size, s.initialReady, s.timeline.canLoadOlder) {
        if (oldest != null && s.initialReady && s.timeline.canLoadOlder) {
            snapshotFlow {
                val layout = list.layoutInfo
                layout.visibleItemsInfo.any { it.index >= ordered.lastIndex - 1 } &&
                    layout.totalItemsCount == ordered.size
            }.collect { nearTop ->
                if (nearTop && Operation.PAGE !in holder.state.value.failures) holder.older()
            }
        }
    }
    var picker by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().imePadding()) {
        if (s.syncing || s.paging) LinearProgressIndicator(Modifier.fillMaxWidth())
        for ((op, error) in s.failures) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(error, modifier = Modifier.weight(1f), color = MaterialTheme.colorScheme.error)
                TextButton(onClick = { scope.launch { holder.retry(op) } }) { Text("再試行") }
            }
        }
        s.timeline.jobs.filter { it.status !in setOf("completed", "cancelled", "failed", "unresumable") }
            .forEach { Text("ジョブ：" + it.status, style = MaterialTheme.typography.labelMedium) }
        LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f), state = list, reverseLayout = true) {
            items(ordered, key = { it.id }) { message ->
                val self = message.sender_type == "user"
                Column(Modifier.fillMaxWidth(), horizontalAlignment = if (self) Alignment.End else Alignment.Start) {
                    Surface(shape = MaterialTheme.shapes.medium,
                        color = if (self) ChatColor.SelfMessageBg else MaterialTheme.colorScheme.surface,
                        contentColor = MaterialTheme.colorScheme.onSurface) {
                        Column {
                            MessageBody(message.content_md)
                            val entry = ThreadEntry(message.id, s.timeline.replies[message.id])
                            TextButton(onClick = { entry.open(onOpenThread) }) { Text(entry.label) }
                        }
                    }
                }
            }
        }
        Box {
            val name = s.recipients.firstOrNull { it.id == s.recipientId }?.name
            TextButton(onClick = { picker = true }, enabled = s.recipients.isNotEmpty() && !s.sending) {
                Text("宛先：" + (name ?: "選択できるメンバーなし"), maxLines = 1)
            }
            DropdownMenu(expanded = picker, onDismissRequest = { picker = false }) {
                s.recipients.forEach { member ->
                    DropdownMenuItem(text = { Text(member.name) },
                        onClick = { holder.select(member.id); picker = false })
                }
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(value = s.text, onValueChange = holder::edit, modifier = Modifier.weight(1f),
                enabled = !s.sending, maxLines = 5, placeholder = { Text("メッセージを入力") })
            Button(onClick = { scope.launch { holder.send() } },
                enabled = !s.sending && s.text.isNotBlank() && s.recipientId != null) { Text("送信") }
        }
    }
}
