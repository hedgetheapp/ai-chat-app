package dev.hedgetheapp.aichat.ui.tasks

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatMotion
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.ZoneId
import kotlin.math.roundToInt

private val QuickAddBackground = Color(0xFFF1F3F6)
private val TokyoZone: ZoneId = ZoneId.of("Asia/Tokyo")

internal fun weekdayJa(day: DayOfWeek): String = when (day) {
    DayOfWeek.MONDAY -> "月"
    DayOfWeek.TUESDAY -> "火"
    DayOfWeek.WEDNESDAY -> "水"
    DayOfWeek.THURSDAY -> "木"
    DayOfWeek.FRIDAY -> "金"
    DayOfWeek.SATURDAY -> "土"
    DayOfWeek.SUNDAY -> "日"
}

internal fun formatDayJa(day: LocalDate): String =
    "${day.year}年${day.monthValue}月${day.dayOfMonth}日（${weekdayJa(day.dayOfWeek)}）"

internal fun projectColor(projectId: String?, presetId: String?): Color? {
    if (projectId == null) return null
    val candidates = listOf(
        ChatColor.MemberBlue, ChatColor.MemberGreen, ChatColor.MemberPurple,
        ChatColor.MemberAmber, ChatColor.MemberRose,
    )
    val key = presetId ?: projectId
    return candidates[(key.hashCode() and Int.MAX_VALUE) % candidates.size]
}

@Composable
fun TasksScreen(services: AppServices, onAuthExpired: () -> Unit) {
    val auth by rememberUpdatedState(onAuthExpired)
    key(services) {
        val screenScope = rememberCoroutineScope()
        val holder = remember {
            TasksHolder(TasksIo(services.tasksApi, services.projectsApi), screenScope) { auth() }
        }
        val state by holder.flow.collectAsState()
        LaunchedEffect(holder) { holder.refresh() }

        val today = remember { LocalDate.now(TokyoZone) }
        val visible = remember(state.tasks) { visibleTasks(state.tasks) }
        val active = remember(visible) { visible.filter { it.status != "done" } }
        val done = remember(visible) { visible.filter { it.status == "done" } }
        val projectsById = remember(state.projects) { state.projects.associateBy { it.id } }

        // Drag-reorder state for the active group (dated mode only).
        var draggingId by remember { mutableStateOf<String?>(null) }
        var dragOffsetPx by remember { mutableFloatStateOf(0f) }
        val rowHeights = remember { mutableMapOf<String, Int>() }

        Column(
            Modifier.fillMaxSize().background(ChatColor.Background).padding(horizontal = 12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            DateBar(
                day = state.day,
                today = today,
                onStep = { delta ->
                    state.day?.let { holder.selectDay(it.plusDays(delta.toLong())) }
                },
                onToday = { holder.selectDay(today) },
                onUndated = { holder.selectDay(null) },
            )
            QuickAddRow(enabled = !state.writing) { holder.quickAdd(it) }
            state.notice?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = ChatColor.MutedForeground)
            }
            if (state.error != null) {
                Row(verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(state.error.orEmpty(), color = ChatColor.StateFailedForeground,
                        style = MaterialTheme.typography.bodyMedium)
                    TaskPill("再試行", enabled = !state.loading && !state.writing) { holder.refresh() }
                }
            }
            if (state.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (state.loaded && !state.loading && visible.isEmpty()) {
                Text(
                    if (state.day != null) "この日のタスクはありません" else "日付未指定のタスクはありません",
                    style = MaterialTheme.typography.bodyMedium, color = ChatColor.MutedForeground,
                )
            }
            LazyColumn(Modifier.fillMaxWidth().weight(1f),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                itemsIndexed(active, key = { _, t -> t.id }) { index, task ->
                    val project = task.project_id?.let { projectsById[it] }
                    TaskRow(
                        task = task,
                        projectName = project?.name,
                        projectColor = projectColor(task.project_id, project?.icon_preset_id),
                        documents = state.links[task.id] ?: emptyList(),
                        draggable = state.day != null,
                        writing = state.writing,
                        dragOffsetPx = if (draggingId == task.id) dragOffsetPx else 0f,
                        dragging = draggingId == task.id,
                        onCycleStatus = { holder.cycleStatus(task) },
                        onOpenEditor = { holder.openEditor(task) },
                        onDragStart = {
                            draggingId = task.id
                            dragOffsetPx = 0f
                        },
                        onDrag = { delta -> dragOffsetPx += delta },
                        onDragEnd = {
                            val id = draggingId
                            val height = id?.let { rowHeights[it] }
                            if (id != null && height != null && height > 0) {
                                val from = active.indexOfFirst { it.id == id }
                                val target = (from + (dragOffsetPx / height).roundToInt())
                                    .coerceIn(0, active.lastIndex.coerceAtLeast(0))
                                val moving = active.firstOrNull { it.id == id }
                                val adjacent = moving?.let { reorderAdjacent(visible, it.id, target) }
                                if (moving != null && adjacent != null) {
                                    holder.reorder(moving, adjacent.first, adjacent.second)
                                }
                            }
                            draggingId = null
                            dragOffsetPx = 0f
                        },
                        onDragCancel = {
                            draggingId = null
                            dragOffsetPx = 0f
                        },
                        onSizeChanged = { rowHeights[task.id] = it },
                    )
                }
                if (done.isNotEmpty()) {
                    item(key = "done-heading") {
                        DoneHeading(done.size, state.doneExpanded) { holder.toggleDoneExpanded() }
                    }
                    if (state.doneExpanded) {
                        itemsIndexed(done, key = { _, t -> t.id }) { _, task ->
                            val project = task.project_id?.let { projectsById[it] }
                            TaskRow(
                                task = task,
                                projectName = project?.name,
                                projectColor = projectColor(task.project_id, project?.icon_preset_id),
                                documents = state.links[task.id] ?: emptyList(),
                                draggable = false,
                                writing = state.writing,
                                dragOffsetPx = 0f,
                                dragging = false,
                                onCycleStatus = { holder.cycleStatus(task) },
                                onOpenEditor = { holder.openEditor(task) },
                                onDragStart = {},
                                onDrag = {},
                                onDragEnd = {},
                                onDragCancel = {},
                                onSizeChanged = {},
                            )
                        }
                    }
                }
            }
        }
        state.editing?.let { editing ->
            TaskEditSheet(
                task = editing,
                projects = state.projects,
                saving = state.savingEdit,
                error = state.editError,
                onDismiss = holder::closeEditor,
                onSave = holder::saveEdit,
                onDelete = holder::deleteEditing,
            )
        }
    }
}

@Composable
private fun DateBar(
    day: LocalDate?,
    today: LocalDate,
    onStep: (Int) -> Unit,
    onToday: () -> Unit,
    onUndated: () -> Unit,
) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        if (day != null) {
            StepGlyph("‹", "前日") { onStep(-1) }
        }
        Text(
            if (day != null) formatDayJa(day) else "日付未指定",
            modifier = Modifier.weight(1f).semantics { heading() },
            style = MaterialTheme.typography.titleMedium,
            color = ChatColor.Foreground,
            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
        )
        if (day != null) {
            StepGlyph("›", "翌日") { onStep(1) }
        }
        if (day != today) {
            DatePill("今日", selected = false) { onToday() }
        }
        DatePill("日付未指定", selected = day == null) { onUndated() }
    }
}

@Composable
private fun StepGlyph(glyph: String, description: String, action: () -> Unit) {
    Box(
        Modifier.size(44.dp).clickable(role = Role.Button, onClickLabel = description, onClick = action),
        contentAlignment = Alignment.Center,
    ) {
        Text(glyph, style = MaterialTheme.typography.titleLarge, color = ChatColor.MutedForeground)
    }
}

@Composable
private fun DatePill(label: String, selected: Boolean, action: () -> Unit) {
    Box(
        Modifier.heightIn(min = 44.dp).clickable(role = Role.Button, onClick = action),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.height(26.dp)
                .background(if (selected) ChatColor.AccentSoft else ChatColor.Surface, CircleShape)
                .padding(horizontal = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.labelMedium,
                color = if (selected) ChatColor.AccentSoftFg else ChatColor.MutedForeground)
        }
    }
}

@Composable
private fun QuickAddRow(enabled: Boolean, submit: (String) -> Unit) {
    var text by remember { mutableStateOf("") }
    Box(
        Modifier.fillMaxWidth().heightIn(min = 44.dp)
            .background(QuickAddBackground, ChatShape.Card)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        if (text.isEmpty()) {
            Text("+ タスクを追加…", style = MaterialTheme.typography.bodyLarge,
                color = ChatColor.MutedForeground)
        }
        BasicTextField(
            value = text,
            onValueChange = { text = it },
            enabled = enabled,
            singleLine = true,
            textStyle = MaterialTheme.typography.bodyLarge.copy(color = ChatColor.Foreground),
            cursorBrush = SolidColor(ChatColor.Accent),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = {
                if (text.isNotBlank()) {
                    submit(text)
                    text = ""
                }
            }),
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun DoneHeading(count: Int, expanded: Boolean, toggle: () -> Unit) {
    val angle by animateFloatAsState(
        targetValue = if (expanded) 90f else 0f,
        animationSpec = tween(durationMillis = if (expanded) ChatMotion.OpenMillis else ChatMotion.CloseMillis),
        label = "doneHeading",
    )
    Row(
        Modifier.fillMaxWidth().heightIn(min = 44.dp)
            .clickable(role = Role.Button, onClick = toggle)
            .semantics {
                heading()
                stateDescription = if (expanded) "展開中" else "折りたたみ"
            },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("完了（${count}件）", modifier = Modifier.weight(1f),
            style = MaterialTheme.typography.titleMedium, color = ChatColor.Foreground)
        Icon(
            imageVector = LucideIcons.ChevronRight, contentDescription = null,
            modifier = Modifier.padding(horizontal = 12.dp).size(22.dp).rotate(angle),
        )
    }
}

private enum class TaskPillKind { Neutral, Primary }

@Composable
private fun TaskPill(
    label: String,
    enabled: Boolean = true,
    kind: TaskPillKind = TaskPillKind.Neutral,
    action: () -> Unit,
) {
    val primary = kind == TaskPillKind.Primary
    val fill = when {
        !enabled -> if (primary) ChatColor.Border else ChatColor.Chrome
        primary -> ChatColor.Accent
        else -> ChatColor.Surface
    }
    val ink = when {
        !enabled -> if (primary) Color(0xFF85858F) else Color(0xFF9AA0A6)
        primary -> ChatColor.AccentForeground
        else -> ChatColor.Foreground
    }
    val line = when {
        !enabled -> ChatColor.Border
        primary -> fill
        else -> ChatColor.BorderStrong
    }
    Box(
        Modifier.heightIn(min = 44.dp).clip(CircleShape)
            .clickable(enabled = enabled, role = Role.Button, onClick = action),
        contentAlignment = Alignment.Center,
    ) {
        Surface(shape = CircleShape, color = fill, contentColor = ink,
            border = BorderStroke(1.dp, line)) {
            Text(label, modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
                style = MaterialTheme.typography.labelMedium)
        }
    }
}
