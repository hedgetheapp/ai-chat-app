package dev.hedgetheapp.aichat.ui.tasks

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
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
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.findViewTreeLifecycleOwner
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.session.AppServices
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatMotion
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate

private val QuickAddBackground = Color(0xFFF1F3F6)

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
            TasksHolder(
                TasksIo(services.tasksApi, services.projectsApi),
                screenScope,
                quickAddStore = services.quickAddStore,
                processScope = services.appScope,
            ) { auth() }
        }
        val state by holder.flow.collectAsState()
        LaunchedEffect(holder) { holder.refresh() }

        // "Today" (Tokyo) is re-evaluated whenever the screen resumes, so
        // leaving the app open across midnight does not keep yesterday.
        var today by remember { mutableStateOf(todayInTokyo(Instant.now())) }
        // Required 7: `delay` does not count deep-sleep time, so a wait
        // armed before the device sleeps fires LATE after wake-up. Every
        // resume therefore re-arms the midnight wait with a freshly
        // computed delay (via resumeTick), instead of trusting the
        // pre-sleep remainder.
        var resumeTick by remember { mutableIntStateOf(0) }
        val view = LocalView.current
        DisposableEffect(view) {
            val owner = view.findViewTreeLifecycleOwner()
            val observer = LifecycleEventObserver { _, event ->
                if (event == Lifecycle.Event.ON_RESUME) {
                    today = todayInTokyo(Instant.now())
                    resumeTick++
                }
            }
            owner?.lifecycle?.addObserver(observer)
            onDispose { owner?.lifecycle?.removeObserver(observer) }
        }
        // ON_RESUME does not fire when the screen simply stays in the
        // foreground across the Tokyo date boundary, so also wake exactly
        // at the next Tokyo midnight and re-evaluate "today" then.
        LaunchedEffect(today, resumeTick) {
            kotlinx.coroutines.delay(nextTokyoMidnightDelayMillis(Instant.now()))
            today = todayInTokyo(Instant.now())
        }
        val visible = remember(state.tasks) { visibleTasks(state.tasks) }
        val active = remember(visible) { visible.filter { it.status != "done" } }
        val done = remember(visible) { visible.filter { it.status == "done" } }
        val projectsById = remember(state.projects) { state.projects.associateBy { it.id } }

        // Drag-reorder state for the active group (dated mode only).
        // Placements are read from the LazyListState's CURRENT layout info
        // at drop time, never from per-row callbacks that can go stale or
        // miss unplaced (off-screen) rows.
        var draggingId by remember { mutableStateOf<String?>(null) }
        var dragOffsetPx by remember { mutableFloatStateOf(0f) }
        val listState = rememberLazyListState()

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
                onToday = {
                    val fresh = todayInTokyo(Instant.now())
                    today = fresh
                    holder.selectDay(fresh)
                },
                onUndated = { holder.selectDay(null) },
            )
            QuickAddRow(
                text = state.quickAddText,
                onTextChange = holder::setQuickAddText,
                enabled = !state.writing,
            ) { holder.quickAdd(it) }
            state.notice?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = ChatColor.MutedForeground)
            }
            if (state.error != null) {
                Row(verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    // weight(1f) keeps a long error message from pushing the
                    // retry button off a phone-width row.
                    Text(state.error.orEmpty(), modifier = Modifier.weight(1f),
                        color = ChatColor.StateFailedForeground,
                        style = MaterialTheme.typography.bodyMedium)
                    TaskPill("再試行", enabled = !state.loading && !state.writing) {
                        // This retry belongs to the error shown here (a list
                        // load / other operation). An outcome-unknown quick
                        // add is NEVER re-sent from here; it has its own
                        // labelled row below.
                        holder.refresh()
                    }
                }
            }
            if (state.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (state.loaded && !state.loading && visible.isEmpty()) {
                Text(
                    if (state.day != null) "この日のタスクはありません" else "日付未指定のタスクはありません",
                    style = MaterialTheme.typography.bodyMedium, color = ChatColor.MutedForeground,
                )
            }
            LazyColumn(Modifier.fillMaxWidth().weight(1f), state = listState,
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                // Outcome-unknown quick adds live INSIDE the scrollable
                // list (required 19): in the fixed Column above, many
                // pending rows (each at least 44dp) could consume the
                // whole screen height and squeeze the task list — and
                // the lower re-send buttons — out of reach. Each pending
                // row is re-sent only from its own row, which names the
                // target day and title it will create.
                items(
                    state.pendingQuickAdds,
                    key = { pending -> "pending-quick-add:" + pending.operationId }
                ) { pending ->
                    Row(verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            "未確定の追加：" +
                                (pending.day?.let { formatDayJa(it) } ?: "日付未指定") +
                                "「${pending.title}」",
                            modifier = Modifier.weight(1f),
                            color = ChatColor.StateFailedForeground,
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        TaskPill("この追加を再送", enabled = !state.writing) {
                            holder.retryPendingQuickAdd(pending)
                        }
                    }
                }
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
                        onOpenDocument = { services.noteOpenRequest.value = it },
                        onDragStart = {
                            draggingId = task.id
                            dragOffsetPx = 0f
                        },
                        onDrag = { delta -> dragOffsetPx += delta },
                        onDragEnd = {
                            val id = draggingId
                            if (id != null) {
                                // Placements from the CURRENT layout info:
                                // each visible item's key is its task id and
                                // its position in the full group is looked up
                                // in `active`, so unplaced (off-screen) rows
                                // cannot shift the target index. Neighbours
                                // come from the FULL list (cancelled
                                // included), as the Worker computes them.
                                val placements = listState.layoutInfo.visibleItemsInfo.mapNotNull { item ->
                                    val itemId = item.key as? String ?: return@mapNotNull null
                                    val indexInGroup = active.indexOfFirst { it.id == itemId }
                                    if (indexInGroup < 0) null
                                    else RowPlacement(itemId, indexInGroup, item.offset, item.size)
                                }
                                val target = dragTargetIndex(placements, id, dragOffsetPx)
                                val moving = active.firstOrNull { it.id == id }
                                val adjacent = if (moving != null && target != null) {
                                    reorderAdjacent(state.tasks, moving.id, target)
                                } else {
                                    null
                                }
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
                        onPositionChanged = { _, _ -> },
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
                                onOpenDocument = { services.noteOpenRequest.value = it },
                                onDragStart = {},
                                onDrag = {},
                                onDragEnd = {},
                                onDragCancel = {},
                                onPositionChanged = { _, _ -> },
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
                reapply = state.editReapply?.takeIf { it.taskId == editing.id },
                onDismiss = holder::closeEditor,
                onSave = holder::saveEdit,
                onDelete = holder::deleteEditing,
                onReloadLatest = holder::reloadEditorLatest,
                onDraftChange = holder::updateEditDraft,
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
private fun QuickAddRow(
    text: String,
    onTextChange: (String) -> Unit,
    enabled: Boolean,
    submit: (String) -> Unit,
) {
    // The text lives in the holder: it is cleared only after the add is
    // confirmed, never at submit time, so a failed add loses nothing.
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
            onValueChange = onTextChange,
            enabled = enabled,
            singleLine = true,
            textStyle = MaterialTheme.typography.bodyLarge.copy(color = ChatColor.Foreground),
            cursorBrush = SolidColor(ChatColor.Accent),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = {
                if (text.isNotBlank()) {
                    submit(text)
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
