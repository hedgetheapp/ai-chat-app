package dev.hedgetheapp.aichat.ui.board

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.model.Card as BoardCard
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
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
        val cases = remember { CaseBoardHolder(CaseIo(CaseEvidenceApi(services.apiClient)), projectId, screenScope) { auth() } }
        val caseState by cases.flow.collectAsState()
        LaunchedEffect(cases) { cases.refresh() }
        val pending by services.boardWriteGuard.pending.collectAsState()
        var member by rememberSaveable { mutableStateOf<String?>(null) }
        LaunchedEffect(holder) { holder.refresh() }
        val current = state.columns.find { it.member_id == member }
        LaunchedEffect(cases, current?.member_id, caseState.busy) {
            cases.filter(caseState.projectFilter != null, current?.member_id)
        }
        val caseRows = caseState.visibleRows
        val visible = if (current == null) state.columns else listOf(current)
        val ids = visible.map { it.member_id }.toSet()
        val lanes = state.lanes.filterKeys { it.member in ids }
        val busy = caseRows.any { it.section != "completed" } ||
            lanes.any { (lane, data) -> lane.group != "completed" && (data.cards.isNotEmpty() || data.more) }
        var expanded by rememberSaveable(current?.member_id, busy) { mutableStateOf(!busy) }
        var limit by rememberSaveable(current?.member_id) { mutableIntStateOf(20) }
        val navigation: (String) -> Unit = { id ->
            if (!state.writing && usableId(id)) { holder.close(); onOpenJobConversation(id) }
        }
        val mayRefresh = !state.boardLoading && !state.writing && !caseState.busy && !caseState.loading
        Box(Modifier.fillMaxSize()) {
        Column(
            Modifier.fillMaxSize().background(ChatColor.Background).padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            val filters = rememberScrollState()
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) {
                    Row(Modifier.fillMaxWidth().horizontalScroll(filters),
                        horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        FilterPill("全員", current == null) {
                            if (!caseState.busy) { member = null; cases.filter(caseState.projectFilter != null, null) }
                        }
                        state.columns.forEach { c ->
                            FilterPill(c.name, current?.member_id == c.member_id) {
                                if (!caseState.busy) {
                                    member = c.member_id
                                    cases.filter(caseState.projectFilter != null, c.member_id)
                                }
                            }
                        }
                    }
                    if (filters.canScrollForward) {
                        Box(Modifier.align(Alignment.CenterEnd).width(12.dp).height(26.dp)
                            .background(Brush.horizontalGradient(listOf(
                                ChatColor.Background.copy(alpha = 0f), ChatColor.Background,
                            ))))
                    }
                }
                IconButton(onClick = { holder.refresh(); cases.refresh() }, enabled = mayRefresh) {
                    Icon(imageVector = LucideIcons.RefreshCw, contentDescription = "ボードを再取得",
                        modifier = Modifier.size(22.dp))
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("案件", style = MaterialTheme.typography.labelMedium)
                FilterPill("すべて", caseState.projectFilter == null) {
                    cases.filter(false, current?.member_id)
                }
                FilterPill("このPJ", caseState.projectFilter != null) {
                    cases.filter(true, current?.member_id)
                }
            }
            if (current != null) {
                val model = current.effective_settings.model ?: "未確認"
                val effort = current.effective_settings.effort?.let { " · 推論：" + it }.orEmpty()
                val activity = when {
                    current.is_archived -> "アーカイブ"
                    current.groups.working.cards.isNotEmpty() || current.groups.working.total_count > 0 -> "実行中"
                    current.is_active_assignment -> "割り当て中"
                    else -> "稼働状態未確認"
                }
                Surface(modifier = Modifier.fillMaxWidth(), shape = RoundedCornerShape(12.dp),
                    color = ChatColor.Surface, contentColor = ChatColor.Foreground,
                    border = BorderStroke(1.dp, ChatColor.Border)) {
                    Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                        Text(listOfNotNull(current.name, current.role_title).joinToString(" · "),
                            style = MaterialTheme.typography.titleSmall)
                        Text("接続先：${current.connection_label.orEmpty().ifEmpty { "未確認" }}　モデル：$model$effort", style = MaterialTheme.typography.bodySmall)
                        Text(activity, style = MaterialTheme.typography.bodySmall, color = ChatColor.MutedForeground)
                    }
                }
            }
            if (state.boardError != null) {
                Text(state.boardError.orEmpty(), color = ChatColor.StateFailedForeground)
                BoardPill("再試行", enabled = mayRefresh, action = holder::refresh)
            }
            if (state.boardLoading || caseState.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (caseState.selected == null) caseState.notice?.let { Text(it) }
            if (state.loaded && !state.boardLoading && !caseState.stale && caseRows.isEmpty() && lanes.values.none { it.cards.isNotEmpty() || it.more || it.error != null })
                Text("表示するカードはありません")
            LazyColumn(Modifier.fillMaxWidth().weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                sections.forEach { (section, groups) ->
                    val targets = groups.flatMap { g -> visible.map { Lane(it.member_id, g) } }
                    val data = targets.mapNotNull { k -> lanes[k]?.let { k to it } }
                    val cards = data.flatMap { it.second.cards }.distinctBy { it.card_key }
                    val sectionCases = caseRows.filter { row ->
                        when (row.section) {
                            "completed" -> section == "完了"
                            "working" -> section == "実行中"
                            else -> section == "確認"
                        }
                    }
                    val completed = section == "完了"
                    if (cards.isNotEmpty() || sectionCases.isNotEmpty() || data.any { it.second.more || it.second.error != null }) {
                        item(key = "heading:" + section) {
                            if (completed) CompletedHeading(expanded) { expanded = !expanded }
                            else Text(section, modifier = Modifier.semantics { heading() },
                                style = MaterialTheme.typography.titleMedium, color = ChatColor.Foreground)
                        }
                        if (!completed || expanded) {
                            sectionCases.forEach { row ->
                                item(key = "factory-case:" + row.id) {
                                    LaunchedEffect(row, caseState.epoch, caseState.stale, caseState.busy, caseState.loading) {
                                        if (row.needsDecision) cases.load(row.id)
                                    }
                                    FactoryCaseCard(row, caseState, cases)
                                }
                            }
                            val sorted = if (!completed) cards else cards.sortedByDescending {
                                runCatching { Instant.parse(it.ended_at ?: it.updated_at) }.getOrNull()
                            }
                            val shown = if (completed) sorted.take(limit) else sorted
                            items(shown.size) { i ->
                                val card = shown[i]
                                BoardEntry(card, section, visible.find { it.member_id == card.member_id }?.name,
                                    { holder.open(card.card_key) }, navigation)
                            }
                            if (completed && shown.size < sorted.size)
                                item { BoardPill("もっと見る") { limit += 20 } }
                            data.forEach { (k, bucket) ->
                                if (bucket.error != null) item { Text(bucket.error, color = ChatColor.StateFailedForeground) }
                                if (bucket.more && !bucket.invalid && (!completed || shown.size == sorted.size)) item {
                                    val label = visible.find { it.member_id == k.member }?.name ?: k.member
                                    val prefix = if (completed) "もっと見る" else "さらに読み込む"
                                    BoardPill(if (bucket.loading) "読み込み中" else "$prefix（$label · ${groupName(k.group)}）",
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
        androidx.compose.animation.AnimatedVisibility(
            visible = caseState.selected != null,
            enter = androidx.compose.animation.slideInHorizontally { it },
            exit = androidx.compose.animation.slideOutHorizontally { it },
        ) {
            caseState.visibleRows.find { it.id == caseState.selected }?.let { row ->
                FactoryEvidenceSheet(row, caseState, cases)
            }
        }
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

private val RunningSurface = Color(0xFFF7FCF8)
private val RunningBorder = Color(0xFFA8DAB5)
private enum class PillKind { Neutral, Primary, Stop }

@Composable
private fun FilterPill(label: String, selected: Boolean, choose: () -> Unit) {
    Box(Modifier.heightIn(min = 44.dp).widthIn(min = 44.dp, max = 216.dp)
        .selectable(selected = selected, role = Role.RadioButton, onClick = choose),
        contentAlignment = Alignment.Center) {
        Box(Modifier.height(26.dp).background(if (selected) ChatColor.AccentSoft else ChatColor.Surface, CircleShape)
            .padding(horizontal = 10.dp), contentAlignment = Alignment.Center) {
            Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.labelMedium,
                color = if (selected) ChatColor.AccentSoftFg else ChatColor.MutedForeground)
        }
    }
}

@Composable
private fun BoardPill(label: String, enabled: Boolean = true, kind: PillKind = PillKind.Neutral,
                      clickLabel: String? = null, action: () -> Unit) {
    val primary = kind == PillKind.Primary
    val stop = kind == PillKind.Stop
    val fill = when {
        !enabled -> if (primary) ChatColor.Border else ChatColor.Chrome
        primary -> ChatColor.Accent
        else -> ChatColor.Surface
    }
    val ink = when {
        !enabled -> if (primary) Color(0xFF85858F) else Color(0xFF9AA0A6)
        primary -> ChatColor.AccentForeground
        stop -> ChatColor.DestructiveForeground
        else -> ChatColor.Foreground
    }
    val line = when {
        !enabled -> ChatColor.Border
        stop -> ChatColor.DestructiveBorder
        primary -> fill
        else -> ChatColor.BorderStrong
    }
    Box(Modifier.heightIn(min = 44.dp).widthIn(min = 44.dp).clip(CircleShape)
        .clickable(enabled = enabled, role = Role.Button, onClickLabel = clickLabel, onClick = action),
        contentAlignment = Alignment.Center) {
        Surface(shape = CircleShape, color = fill, contentColor = ink, border = BorderStroke(1.dp, line)) {
            Text(label, modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
                style = MaterialTheme.typography.labelMedium)
        }
    }
}

@Composable
private fun CompletedHeading(expanded: Boolean, toggle: () -> Unit) {
    val angle by animateFloatAsState(targetValue = if (expanded) 90f else 0f,
        animationSpec = tween(durationMillis = if (expanded) 180 else 140))
    Row(Modifier.fillMaxWidth().heightIn(min = 44.dp)
        .clickable(role = Role.Button, onClick = toggle)
        .semantics { heading(); stateDescription = if (expanded) "展開中" else "折りたたみ" },
        verticalAlignment = Alignment.CenterVertically) {
        Text("完了", modifier = Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
        Icon(imageVector = LucideIcons.ChevronRight, contentDescription = null,
            modifier = Modifier.padding(horizontal = 12.dp).size(22.dp).rotate(angle))
    }
}

private fun elapsedLabel(seconds: Long): String = when {
    seconds < 0 -> "未確認"
    seconds < 60 -> seconds.toString() + "秒"
    seconds < 3600 -> (seconds / 60).toString() + "分" + (seconds % 60) + "秒"
    else -> (seconds / 3600).toString() + "時間" + ((seconds % 3600) / 60) + "分"
}

@Composable
private fun BoardEntry(card: BoardCard, section: String, name: String?, open: () -> Unit, navigate: (String) -> Unit) {
    val isJob = card.card_type == "job" && usableId(card.card_key)
    val conv = card.linked_conversation_id?.takeIf(::usableId) ?: card.conversation_id?.takeIf(::usableId)
    // Use the owning section, not raw job status: the waiting lane shares the running surface.
    val running = section == "実行中"
    val confirm = section == "確認"
    val (fg, bg) = tones(card.group)
    val border = if (card.group == "awaiting_action") ChatColor.StateAwaitingBorder else fg.copy(alpha = 0.32f)
    val badge = if (card.group == "awaiting_action") "確認" else groupName(card.group)
    val shape = RoundedCornerShape(12.dp)
    Surface(Modifier.fillMaxWidth().clip(shape)
        .then(if (isJob) Modifier.clickable(onClickLabel = "ジョブ詳細", onClick = open) else Modifier),
        shape = shape, color = if (running) RunningSurface else ChatColor.Surface,
        contentColor = ChatColor.Foreground, border = BorderStroke(1.dp, if (running) RunningBorder else ChatColor.Border)) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(Modifier.weight(1f)) {
                    Text(card.title, style = MaterialTheme.typography.titleSmall)
                    if (name != null) Text(name, style = MaterialTheme.typography.bodySmall, color = ChatColor.MutedForeground)
                }
                if (running) BoardPill("停止", enabled = isJob, kind = PillKind.Stop,
                    clickLabel = "ジョブ詳細で停止を確認", action = open)
            }
            Surface(shape = CircleShape, color = bg, contentColor = fg, border = BorderStroke(1.dp, border)) {
                Text(listOfNotNull(badge, card.status_label).distinct().joinToString(" · "),
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                    style = MaterialTheme.typography.labelMedium)
            }
            card.elapsed_sec?.let {
                Text("経過 " + elapsedLabel(it.toLong()), fontFamily = FontFamily.Monospace,
                    style = MaterialTheme.typography.bodySmall)
            }
            if (running) Text("現在工程：${card.current_stage ?: "工程未確認"}", maxLines = 1, style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground)
            if (confirm || (!running && isJob) || conv != null) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically) {
                    if (confirm || (!running && isJob)) BoardPill("詳細", enabled = isJob, action = open)
                    if (confirm || conv != null) {
                        BoardPill(if (confirm) "会話で確認 ›" else "会話を開く",
                            enabled = conv != null, kind = if (confirm) PillKind.Primary else PillKind.Neutral) {
                            conv?.let(navigate)
                        }
                    }
                }
            }
        }
    }
}
