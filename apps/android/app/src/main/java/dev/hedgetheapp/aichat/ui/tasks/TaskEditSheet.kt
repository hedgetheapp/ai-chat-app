package dev.hedgetheapp.aichat.ui.tasks

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.model.ProjectSummary
import dev.hedgetheapp.aichat.core.model.TaskDto
import dev.hedgetheapp.aichat.ui.components.DestructivePillButton
import dev.hedgetheapp.aichat.ui.components.PrimaryPillButton
import dev.hedgetheapp.aichat.ui.components.SecondaryPillButton
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import java.time.LocalDate
import java.time.YearMonth
import java.time.ZoneId

private val SheetHandleColor = androidx.compose.ui.graphics.Color(0xFFCFD7E3)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun TaskEditSheet(
    task: TaskDto,
    projects: List<ProjectSummary>,
    saving: Boolean,
    error: String?,
    reapply: PendingEditReapply? = null,
    onDismiss: () -> Unit,
    onSave: (TaskEdit) -> Unit,
    onDelete: () -> Unit,
    // Required 18: reload the latest values from inside the sheet after
    // a conflict, without closing it (closing used to lose the edits).
    onReloadLatest: (() -> Unit)? = null,
    // Required 21: report the current input on every change, so a reload
    // started after a conflict carries the edits made SINCE the failed
    // save (and any made while the reload is in flight), not only the
    // snapshot taken when save was pressed.
    onDraftChange: ((TaskEdit) -> Unit)? = null,
) {
    // Fields are keyed by revision as well as id: when the baseline task is
    // replaced (409 reread, or a committed date move), the inputs restart
    // from the LATEST values instead of keeping stale ones that a re-save
    // would send back over newer server data.
    var title by remember(task.id, task.revision) { mutableStateOf(task.title) }
    var description by remember(task.id, task.revision) { mutableStateOf(task.description_md) }
    var projectId by remember(task.id, task.revision) { mutableStateOf(task.project_id) }
    var day by remember(task.id, task.revision) {
        mutableStateOf(task.scheduled_date?.let { runCatching { LocalDate.parse(it) }.getOrNull() })
    }
    var deferred by remember(task.id, task.revision) { mutableStateOf(task.status == "deferred") }
    var calendarOpen by remember(task.id) { mutableStateOf(false) }
    var projectMenuOpen by remember(task.id) { mutableStateOf(false) }
    var confirmDelete by remember(task.id) { mutableStateOf(false) }

    // Required 21: keep the holder's live draft in sync with the inputs.
    LaunchedEffect(title, description, projectId, day, deferred) {
        onDraftChange?.invoke(TaskEdit(title, description, projectId, day, deferred))
    }

    // After a conflict, re-apply ONLY the fields the user actually edited
    // on top of the latest values shown above.
    LaunchedEffect(task.id, task.revision, reapply) {
        val pending = reapply ?: return@LaunchedEffect
        if (pending.taskId != task.id) return@LaunchedEffect
        if (TaskEditField.TITLE in pending.dirtyFields) title = pending.edit.title
        if (TaskEditField.DESCRIPTION in pending.dirtyFields) description = pending.edit.descriptionMd
        if (TaskEditField.PROJECT in pending.dirtyFields) projectId = pending.edit.projectId
        if (TaskEditField.DAY in pending.dirtyFields) day = pending.edit.day
        if (TaskEditField.DEFERRED in pending.dirtyFields) deferred = pending.edit.deferred
    }

    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = { if (!saving) onDismiss() },
        sheetState = sheet,
        modifier = Modifier.fillMaxHeight(0.82f),
        shape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp),
        containerColor = ChatColor.Surface,
        scrimColor = ChatColor.ScrimModal,
        dragHandle = {
            Box(Modifier.fillMaxWidth().padding(vertical = 10.dp), contentAlignment = Alignment.Center) {
                Box(Modifier.size(width = 36.dp, height = 4.dp).background(SheetHandleColor, CircleShape))
            }
        },
    ) {
        Column(Modifier.fillMaxSize().navigationBarsPadding()) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text("タスクを編集", style = MaterialTheme.typography.titleMedium,
                    color = ChatColor.Foreground)
                IconButton(onClick = onDismiss, enabled = !saving,
                    modifier = Modifier.size(48.dp).semantics { contentDescription = "閉じる" }) {
                    Icon(imageVector = LucideIcons.X, contentDescription = null, modifier = Modifier.size(24.dp))
                }
            }
            Column(
                Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it },
                    label = { Text("タイトル") },
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = description,
                    onValueChange = { description = it },
                    label = { Text("説明") },
                    minLines = 3,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text("保留", modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.bodyLarge, color = ChatColor.Foreground)
                    Switch(
                        checked = deferred,
                        onCheckedChange = { deferred = it },
                        enabled = !saving && task.status != "done",
                    )
                }
                Row(
                    Modifier.fillMaxWidth().clickable(enabled = !saving) { calendarOpen = !calendarOpen }
                        .heightIn(min = 44.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("日付", modifier = Modifier.weight(1f),
                        style = MaterialTheme.typography.bodyLarge, color = ChatColor.Foreground)
                    Text(day?.let { formatDayJa(it) } ?: "日付未指定",
                        style = MaterialTheme.typography.bodyMedium, color = ChatColor.MutedForeground)
                }
                if (calendarOpen) {
                    MonthCalendar(
                        initial = day,
                        onSelect = {
                            day = it
                            calendarOpen = false
                        },
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        SecondaryPillButton("日付を外す", enabled = !saving, onClick = {
                            day = null
                            calendarOpen = false
                        })
                        SecondaryPillButton("閉じる", enabled = !saving, onClick = { calendarOpen = false })
                    }
                }
                Box {
                    Row(
                        Modifier.fillMaxWidth().clickable(enabled = !saving) { projectMenuOpen = true }
                            .heightIn(min = 44.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("プロジェクト", modifier = Modifier.weight(1f),
                            style = MaterialTheme.typography.bodyLarge, color = ChatColor.Foreground)
                        Text(
                            projectId?.let { id -> projects.firstOrNull { it.id == id }?.name } ?: "未所属",
                            style = MaterialTheme.typography.bodyMedium, color = ChatColor.MutedForeground,
                        )
                    }
                    DropdownMenu(expanded = projectMenuOpen, onDismissRequest = { projectMenuOpen = false }) {
                        DropdownMenuItem(
                            text = { Text("未所属") },
                            onClick = {
                                projectId = null
                                projectMenuOpen = false
                            },
                        )
                        projects.forEach { project ->
                            DropdownMenuItem(
                                text = { Text(project.name) },
                                onClick = {
                                    projectId = project.id
                                    projectMenuOpen = false
                                },
                            )
                        }
                    }
                }
                if (error != null) {
                    Text(error, color = ChatColor.StateFailedForeground,
                        style = MaterialTheme.typography.bodyMedium)
                    if (onReloadLatest != null) {
                        SecondaryPillButton(
                            "最新の内容を再取得",
                            enabled = !saving,
                            onClick = onReloadLatest,
                        )
                    }
                }
            }
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                DestructivePillButton("削除", enabled = !saving, onClick = { confirmDelete = true })
                Spacer(Modifier.weight(1f))
                SecondaryPillButton("キャンセル", enabled = !saving, onClick = { onDismiss() })
                Spacer(Modifier.width(8.dp))
                PrimaryPillButton("保存", enabled = !saving && title.isNotBlank(), onClick = {
                    onSave(TaskEdit(title.trim(), description, projectId, day, deferred))
                })
            }
        }
    }
    if (confirmDelete) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text("このタスクを削除しますか？") },
            text = { Text("一覧から取り消されます。") },
            confirmButton = {
                TextButton(onClick = {
                    confirmDelete = false
                    onDelete()
                }) { Text("削除", color = ChatColor.DestructiveForeground) }
            },
            dismissButton = {
                TextButton(onClick = { confirmDelete = false }) { Text("キャンセル") }
            },
        )
    }
}

@Composable
private fun MonthCalendar(initial: LocalDate?, onSelect: (LocalDate) -> Unit) {
    val today = remember { LocalDate.now(ZoneId.of("Asia/Tokyo")) }
    var month by remember(initial) { mutableStateOf(YearMonth.from(initial ?: today)) }
    val first = month.atDay(1)
    val startOffset = first.dayOfWeek.value % 7 // Sunday-start: Sun=7 -> 0
    val daysInMonth = month.lengthOfMonth()
    val cells = startOffset + daysInMonth
    val weeks = (cells + 6) / 7
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            CalendarStep("‹", "前月") { month = month.minusMonths(1) }
            Text("${month.year}年${month.monthValue}月",
                modifier = Modifier.weight(1f), textAlign = TextAlign.Center,
                style = MaterialTheme.typography.titleSmall, color = ChatColor.Foreground)
            CalendarStep("›", "翌月") { month = month.plusMonths(1) }
        }
        Row(Modifier.fillMaxWidth()) {
            listOf("日", "月", "火", "水", "木", "金", "土").forEach { label ->
                Text(label, modifier = Modifier.weight(1f), textAlign = TextAlign.Center,
                    style = MaterialTheme.typography.bodySmall, color = ChatColor.MutedForeground)
            }
        }
        for (week in 0 until weeks) {
            Row(Modifier.fillMaxWidth()) {
                for (dow in 0 until 7) {
                    val dayNum = week * 7 + dow - startOffset + 1
                    Box(Modifier.weight(1f).aspectRatio(1f), contentAlignment = Alignment.Center) {
                        if (dayNum in 1..daysInMonth) {
                            val date = month.atDay(dayNum)
                            val selected = date == initial
                            val isToday = date == today
                            Box(
                                Modifier.size(36.dp)
                                    .clip(CircleShape)
                                    .then(
                                        when {
                                            selected -> Modifier.background(ChatColor.Accent, CircleShape)
                                            isToday -> Modifier.border(1.dp, ChatColor.BorderStrong, CircleShape)
                                            else -> Modifier
                                        }
                                    )
                                    .clickable { onSelect(date) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    dayNum.toString(),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = if (selected) ChatColor.AccentForeground else ChatColor.Foreground,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CalendarStep(glyph: String, description: String, action: () -> Unit) {
    Box(
        Modifier.size(44.dp).clickable(onClickLabel = description, onClick = action),
        contentAlignment = Alignment.Center,
    ) {
        Text(glyph, style = MaterialTheme.typography.titleLarge, color = ChatColor.MutedForeground)
    }
}
