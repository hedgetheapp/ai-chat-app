package dev.hedgetheapp.aichat.ui.board

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import dev.hedgetheapp.aichat.core.model.Card as BoardCard
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import java.time.Instant

@Composable
fun BoardScreen(services: AppServices, projectId: String, onAuthExpired: () -> Unit,
                onOpenJobConversation: (conversationId: String) -> Unit) {
    val auth by rememberUpdatedState(onAuthExpired)
    key(services, projectId) {
        val screenScope = rememberCoroutineScope()
        val holder = remember { BoardHolder(BoardIo(services.boardJobsApi), projectId, services.boardWriteGuard, screenScope) { auth() } }
        val state by holder.flow.collectAsState()
        val pending by services.boardWriteGuard.pending.collectAsState()
        var member by rememberSaveable { mutableStateOf<String?>(null) }
        LaunchedEffect(holder) { holder.refresh() }
        val current = state.columns.find { it.member_id == member }
        val visible = if (current == null) state.columns else listOf(current)
        val ids = visible.map { it.member_id }.toSet()
        val lanes = state.lanes.filterKeys { it.member in ids }
        val busy = lanes.any { (lane, data) -> lane.group != "completed" && (data.cards.isNotEmpty() || data.more) }
        var expanded by rememberSaveable(current?.member_id, busy) { mutableStateOf(!busy) }
        var limit by rememberSaveable(current?.member_id) { mutableIntStateOf(20) }
        val navigation: (String) -> Unit = { id ->
            if (!state.writing && usableId(id)) { holder.close(); onOpenJobConversation(id) }
        }
        Column(Modifier.fillMaxSize()) {
            Row(Modifier.horizontalScroll(rememberScrollState())) {
                FilterChip(current == null, { member = null }, label = { Text("全員") }, shape = CircleShape)
                state.columns.forEach { c ->
                    FilterChip(current?.member_id == c.member_id, { member = c.member_id },
                        label = { Text(c.name) }, shape = CircleShape)
                }
            }
            if (current != null) {
                Text(listOfNotNull(current.name, current.role_title, current.effective_settings.model,
                    current.effective_settings.effort).joinToString(" · "), style = MaterialTheme.typography.titleSmall)
                Text(when {
                    current.is_archived -> "アーカイブ"
                    current.groups.working.cards.isNotEmpty() || current.groups.working.total_count > 0 -> "実行中"
                    current.is_active_assignment -> "割り当て中"
                    else -> "稼働状態未確認"
                }, style = MaterialTheme.typography.bodySmall)
            }
            TextButtonLite("ボードを再取得", !state.boardLoading && !state.writing, holder::refresh)
            if (state.boardError != null) Text(state.boardError.orEmpty(), color = ChatColor.StateFailedForeground)
            if (state.boardLoading) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (state.loaded && !state.boardLoading && lanes.values.none { it.cards.isNotEmpty() || it.more || it.error != null })
                Text("表示するカードはありません")
            LazyColumn(Modifier.fillMaxWidth().weight(1f)) {
                sections.forEach { (section, groups) ->
                    val targets = groups.flatMap { g -> visible.map { Lane(it.member_id, g) } }
                    val data = targets.mapNotNull { k -> lanes[k]?.let { k to it } }
                    val cards = data.flatMap { it.second.cards }.distinctBy { it.card_key }
                    val completed = section == "完了"
                    if (cards.isNotEmpty() || data.any { it.second.more || it.second.error != null }) {
                        item { if (completed) TextButtonLite(if (expanded) "完了 ▾" else "完了 ›") { expanded = !expanded }
                               else Text(section, style = MaterialTheme.typography.titleMedium) }
                        if (!completed || expanded) {
                            val sorted = if (!completed) cards else cards.sortedByDescending {
                                runCatching { Instant.parse(it.ended_at ?: it.updated_at) }.getOrNull()
                            }
                            val shown = if (completed) sorted.take(limit) else sorted
                            items(shown.size) { i ->
                                val card = shown[i]
                                BoardEntry(card, visible.find { it.member_id == card.member_id }?.name,
                                    { holder.open(card.card_key) }, navigation)
                            }
                            if (completed && shown.size < sorted.size)
                                item { TextButtonLite("もっと見る") { limit += 20 } }
                            data.forEach { (k, bucket) ->
                                if (bucket.error != null) item { Text(bucket.error, color = ChatColor.StateFailedForeground) }
                                if (bucket.more && !bucket.invalid && (!completed || shown.size == sorted.size)) item {
                                    val label = visible.find { it.member_id == k.member }?.name ?: k.member
                                    val prefix = if (completed) "もっと見る" else "さらに読み込む"
                                    TextButtonLite(if (bucket.loading) "読み込み中" else "$prefix（$label · ${groupName(k.group)}）",
                                        !state.boardLoading && !state.writing && state.boardError == null && !bucket.loading) {
                                        if (completed) limit += 20
                                        holder.more(k)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if (state.selected != null) {
            JobDetailSheet(state, state.selected?.let { BoardWriteGuard.Key(projectId, it) in pending } == true,
                holder::close, holder::reread, holder::perform, navigation)
        }
    }
}

internal fun groupName(g: String): String = when (g) {
    "awaiting_action" -> "要対応"; "failed" -> "失敗"; "working" -> "実行中"
    "waiting" -> "待機中"; "completed" -> "完了"; else -> "未確認"
}

private fun tones(g: String): Pair<Color, Color> = when (g) {
    "awaiting_action" -> ChatColor.StateAwaitingForeground to ChatColor.StateAwaitingBackground
    "failed" -> ChatColor.StateFailedForeground to ChatColor.StateFailedBackground
    "working" -> ChatColor.StateWorkingForeground to ChatColor.StateWorkingBackground
    "completed" -> ChatColor.StateCompleteForeground to ChatColor.StateCompleteBackground
    else -> ChatColor.StateIdleForeground to ChatColor.StateIdleBackground
}

@Composable internal fun TextButtonLite(label: String, enabled: Boolean = true, action: () -> Unit) {
    TextButton(onClick = action, enabled = enabled) { Text(label) }
}

@Composable private fun BoardEntry(card: BoardCard, name: String?, open: () -> Unit, navigate: (String) -> Unit) {
    val isJob = card.card_type == "job" && usableId(card.card_key)
    val (fg, bg) = tones(card.group)
    val conv = card.linked_conversation_id?.takeIf(::usableId) ?: card.conversation_id?.takeIf(::usableId)
    val padding = ButtonDefaults.TextButtonContentPadding
    Card(Modifier.fillMaxWidth().then(if (isJob) Modifier.clickable(onClickLabel = "ジョブ詳細", onClick = open) else Modifier),
        colors = CardDefaults.cardColors(containerColor = if (card.group == "working") bg else ChatColor.Surface)) {
        Column(Modifier.padding(padding)) {
            Text(card.title, style = MaterialTheme.typography.titleSmall)
            if (name != null) Text(name, style = MaterialTheme.typography.bodySmall)
            Surface(color = bg, contentColor = fg, shape = CircleShape) {
                Text("${groupName(card.group)} · ${card.status_label}", style = MaterialTheme.typography.labelMedium)
            }
            card.elapsed_sec?.let { Text("経過 ${it}秒", fontFamily = FontFamily.Monospace) }
            if (isJob) TextButtonLite(if (card.status == "running") "詳細・手動停止" else "詳細", action = open)
            if (conv != null) TextButtonLite(if (card.group == "awaiting_action") "会話で確認 ›" else "会話を開く") { navigate(conv) }
        }
    }
}
