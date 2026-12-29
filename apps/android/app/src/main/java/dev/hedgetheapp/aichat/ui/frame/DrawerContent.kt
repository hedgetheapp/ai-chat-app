package dev.hedgetheapp.aichat.ui.frame

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.dimensionResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import dev.hedgetheapp.aichat.R
import dev.hedgetheapp.aichat.core.model.Conversation
import dev.hedgetheapp.aichat.ui.AppDestination

@Composable
internal fun DrawerContent(
    state: FrameState,
    groups: DrawerGroups,
    destination: AppDestination?,
    email: String,
    onSelectProject: (String) -> Unit,
    onSelectChat: (String) -> Unit,
    onOutbox: () -> Unit,
    onLogout: () -> Unit,
    retryProjects: () -> Unit,
    retryChats: () -> Unit,
) = DrawerContent(state, groups, destination, email, onSelectProject, onSelectChat, onOutbox,
    onLogout, retryProjects, retryChats, onAccessSettings = null)

@Composable
internal fun DrawerContent(
    state: FrameState,
    groups: DrawerGroups,
    destination: AppDestination?,
    email: String,
    onSelectProject: (String) -> Unit,
    onSelectChat: (String) -> Unit,
    onOutbox: () -> Unit,
    onLogout: () -> Unit,
    retryProjects: () -> Unit,
    retryChats: () -> Unit,
    onAccessSettings: (() -> Unit)?,
) {
    val chatId = (destination as? AppDestination.Conversation)?.conversationId
    val projectId = (destination as? AppDestination.Board)?.projectId
    Column(Modifier.fillMaxSize().padding(horizontal = dimensionResource(R.dimen.sb_drawer_inset))) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(email, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodyMedium)
            TextButton(onClick = onLogout) { Text("ログアウト") }
        }
        onAccessSettings?.let { FrameRow("本番接続の設定", false, false, it) }
        HorizontalDivider()
        LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(dimensionResource(R.dimen.sb_row_gap))) {
            item { SectionTitle("プロジェクト") }
            item { SectionFeedback(state.projects, retryProjects) }
            groups.projects.forEach { group ->
                item(key = "project:" + group.project.id) {
                    FrameRow(group.project.name, group.project.id == projectId, false, { onSelectProject(group.project.id) })
                }
                items(group.conversations, key = { "conversation:" + it.id }) { chat ->
                    ChatRow(chat, chatId, true, onSelectChat)
                }
            }
            item { SectionTitle("会話") }
            item { SectionFeedback(state.conversations, retryChats) }
            items(groups.outside, key = { "conversation:" + it.id }) { chat ->
                ChatRow(chat, chatId, false, onSelectChat)
            }
        }
        HorizontalDivider()
        FrameRow("送信箱", destination == AppDestination.Outbox, false, onOutbox, state.badge)
    }
}

@Composable
private fun SectionTitle(label: String) {
    Text(label, modifier = Modifier.semantics { heading() }, style = MaterialTheme.typography.titleSmall)
}

@Composable
private fun SectionFeedback(section: Section<*>, retry: () -> Unit) {
    when (section) {
        Section.Loading -> Text("読み込み中…", style = MaterialTheme.typography.bodySmall)
        Section.Failed -> Row(verticalAlignment = Alignment.CenterVertically) {
            Text("読み込みに失敗しました", modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
            TextButton(onClick = retry) { Text("再試行") }
        }
        is Section.Ready -> Unit
    }
}

@Composable
private fun ChatRow(chat: Conversation, selectedId: String?, nested: Boolean, select: (String) -> Unit) {
    FrameRow(rowTitle(chat), chat.id == selectedId, nested, { select(chat.id) })
}

@Composable
private fun FrameRow(label: String, selected: Boolean, nested: Boolean, click: () -> Unit, count: Int? = null) {
    val colors = MaterialTheme.colorScheme
    val inset = dimensionResource(R.dimen.sb_drawer_inset)
    Surface(
        modifier = Modifier.fillMaxWidth().then(if (nested) Modifier.padding(start = inset) else Modifier),
        shape = MaterialTheme.shapes.medium,
        color = if (selected) colors.secondaryContainer else colors.surface,
        contentColor = if (selected) colors.onSecondaryContainer else colors.onSurface,
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().selectable(selected, role = Role.Button, onClick = click)
                .heightIn(min = dimensionResource(R.dimen.sb_row_min_height)).padding(horizontal = inset),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(label, modifier = Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            CountBadge(count)
        }
    }
}
