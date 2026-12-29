package dev.hedgetheapp.aichat.ui.frame

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.dimensionResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hedgetheapp.aichat.R
import dev.hedgetheapp.aichat.core.model.Conversation
import dev.hedgetheapp.aichat.ui.AppDestination
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.theme.ChatShape

@Composable
internal fun DrawerContent(
    state: FrameState, groups: DrawerGroups, destination: AppDestination?, appName: String,
    onSelectProject: (String) -> Unit, onSelectChat: (String) -> Unit, onSettings: () -> Unit,
    onOpenThreads: () -> Unit,
    retryProjects: () -> Unit, retryChats: () -> Unit,
) {
    val chatId = (destination as? AppDestination.Conversation)?.conversationId
    val projectId = (destination as? AppDestination.Board)?.projectId
    val inset = dimensionResource(R.dimen.sb_drawer_inset)
    val gap = dimensionResource(R.dimen.sb_row_gap)
    val rowHeight = dimensionResource(R.dimen.sb_row_min_height)
    var expanded by rememberSaveable { mutableStateOf(false) }

    Column(Modifier.fillMaxSize().padding(horizontal = inset)) {
        Box(Modifier.fillMaxWidth().height(48.dp), contentAlignment = Alignment.CenterStart) {
            Text(appName, Modifier.semantics { heading() }, maxLines = 1, overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.titleMedium)
        }
        HorizontalDivider()
        DrawerRow("全スレッド", destination is AppDestination.ThreadIndex, LucideIcons.MessagesSquare,
            onClick = onOpenThreads)
        LazyColumn(Modifier.fillMaxWidth().weight(1f), verticalArrangement = Arrangement.spacedBy(gap)) {
            if (state.projects !is Section.Ready<*>) {
                item(key = "projectState") { SectionFeedback("プロジェクト", state.projects, retryProjects) }
            }
            if (state.conversations !is Section.Ready<*>) {
                item(key = "chatState") { SectionFeedback("会話", state.conversations, retryChats) }
            }
            groups.projects.forEach { g ->
                item(key = "p:" + g.project.id) {
                    DrawerRow(g.project.name, g.project.id == projectId, LucideIcons.Folder,
                        onClick = { onSelectProject(g.project.id) })
                }
                items(g.conversations, key = { "c:" + it.id }) { chat ->
                    ChatRow(chat, chatId, false, onSelectChat)
                }
            }
            if (groups.archived.isNotEmpty()) {
                item(key = "archiveHeader") {
                    val angle by animateFloatAsState(if (expanded) 90f else 0f,
                        tween(if (expanded) 180 else 140), label = "archiveChevron")
                    Row(Modifier.fillMaxWidth().heightIn(min = rowHeight)
                        .clickable(role = Role.Button) { expanded = !expanded }
                        .semantics { stateDescription = if (expanded) "展開中" else "折りたたみ中" }
                        .padding(horizontal = inset), verticalAlignment = Alignment.CenterVertically) {
                        Icon(LucideIcons.ChevronRight, null, Modifier.size(16.dp).rotate(angle))
                        Spacer(Modifier.width(8.dp))
                        Text("アーカイブ済み (${groups.archived.size})", fontSize = 13.5.sp, maxLines = 1,
                            overflow = TextOverflow.Ellipsis)
                    }
                }
                item(key = "archiveRows") {
                    androidx.compose.animation.AnimatedVisibility(visible = expanded,
                        enter = expandVertically(animationSpec = tween(180)),
                        exit = shrinkVertically(animationSpec = tween(140))) {
                        Column(verticalArrangement = Arrangement.spacedBy(gap)) {
                            groups.archived.forEach { chat -> key(chat.id) { ChatRow(chat, chatId, true, onSelectChat) } }
                        }
                    }
                }
            }
        }
        HorizontalDivider()
        DrawerRow("設定", settingsDepth(destination) > 0, LucideIcons.Settings,
            count = state.badge, onClick = onSettings)
    }
}

@Composable
private fun SectionFeedback(label: String, section: Section<*>, retry: () -> Unit) {
    when (section) {
        Section.Loading -> Text("${label}を読み込み中…", style = MaterialTheme.typography.bodySmall)
        Section.Failed -> Row(verticalAlignment = Alignment.CenterVertically) {
            Text("${label}の読み込みに失敗しました", Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
            TextButton(onClick = retry) { Text("再試行") }
        }
        is Section.Ready -> Unit
    }
}

@Composable
private fun ChatRow(chat: Conversation, selectedId: String?, archived: Boolean, select: (String) -> Unit) {
    DrawerRow(rowTitle(chat), chat.id == selectedId, LucideIcons.MessageSquare, nested = true,
        archived = archived, onClick = { select(chat.id) })
}

@Composable
private fun DrawerRow(label: String, selected: Boolean, icon: ImageVector, nested: Boolean = false,
                      archived: Boolean = false, count: Int? = null, onClick: () -> Unit) {
    val c = MaterialTheme.colorScheme
    val inset = dimensionResource(R.dimen.sb_drawer_inset)
    Surface(
        modifier = Modifier.fillMaxWidth().then(if (nested) Modifier.padding(start = inset) else Modifier),
        shape = if (selected) ChatShape.Pill else MaterialTheme.shapes.medium,
        color = if (selected) c.secondaryContainer else c.surface,
        contentColor = when { selected -> c.onSecondaryContainer; archived -> Color(0xFF70757A); else -> c.onSurface },
    ) {
        Row(Modifier.fillMaxWidth().selectable(selected, role = Role.Button, onClick = onClick)
            .heightIn(min = dimensionResource(R.dimen.sb_row_min_height)).padding(horizontal = inset),
            verticalAlignment = Alignment.CenterVertically) {
            Icon(icon, null, Modifier.size(16.dp),
                tint = if (archived) Color(0xFF9AA0A6) else LocalContentColor.current)
            Spacer(Modifier.width(8.dp))
            Text(label, Modifier.weight(1f), fontSize = 13.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            CountBadge(count)
        }
    }
}
