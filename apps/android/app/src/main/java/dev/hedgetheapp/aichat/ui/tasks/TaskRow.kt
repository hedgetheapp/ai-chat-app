package dev.hedgetheapp.aichat.ui.tasks

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.model.LinkedDocument
import dev.hedgetheapp.aichat.core.model.TaskDto
import dev.hedgetheapp.aichat.ui.icons.LucideIcons
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape

private val RunningSurface = Color(0xFFF7FCF8)
private val RunningBorder = Color(0xFFA8DAB5)

@Composable
internal fun TaskRow(
    task: TaskDto,
    projectName: String?,
    projectColor: Color?,
    documents: List<LinkedDocument>,
    draggable: Boolean,
    writing: Boolean,
    dragOffsetPx: Float,
    dragging: Boolean,
    onCycleStatus: () -> Unit,
    onOpenEditor: () -> Unit,
    onOpenDocument: (String) -> Unit,
    onDragStart: () -> Unit,
    onDrag: (Float) -> Unit,
    onDragEnd: () -> Unit,
    onDragCancel: () -> Unit,
    onPositionChanged: (topPx: Int, heightPx: Int) -> Unit,
) {
    // pointerInput(task.id) keeps its first gesture detector alive across
    // recompositions; route every drag callback through the latest lambda
    // so a re-drag never acts on a stale list / revision.
    val latestDragStart by rememberUpdatedState(onDragStart)
    val latestDrag by rememberUpdatedState(onDrag)
    val latestDragEnd by rememberUpdatedState(onDragEnd)
    val latestDragCancel by rememberUpdatedState(onDragCancel)
    val isRunning = task.status == "in_progress"
    val surfaceColor = if (isRunning) RunningSurface else ChatColor.Surface
    val borderColor = if (isRunning) RunningBorder else ChatColor.Border

    val statusLabel = statusLabel(task.status)
    val glyph = statusGlyph(task.status)
    val glyphColor = statusGlyphColor(task.status)
    val badgeFg = statusBadgeForeground(task.status)
    val badgeBg = statusBadgeBackground(task.status)

    val rowModifier = Modifier
        .fillMaxWidth()
        .onGloballyPositioned {
            onPositionChanged(it.positionInRoot().y.toInt(), it.size.height)
        }
        .then(
            if (dragging) {
                Modifier
                    .graphicsLayer { translationY = dragOffsetPx }
                    .shadow(8.dp, ChatShape.Card)
            } else {
                Modifier
            }
        )
        .clickable(enabled = !writing) { onOpenEditor() }

    Surface(
        modifier = rowModifier,
        shape = ChatShape.Card,
        color = surfaceColor,
        border = BorderStroke(1.dp, borderColor),
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .clickable(
                        enabled = !writing,
                        role = Role.Button,
                        onClick = onCycleStatus,
                    )
                    .semantics {
                        contentDescription = "状態を変更：現在は$statusLabel"
                    },
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .size(28.dp)
                        .background(ChatColor.Surface, CircleShape)
                        .border(1.5.dp, ChatColor.Border, CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = glyph,
                        color = glyphColor,
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }

            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = task.title,
                    style = MaterialTheme.typography.titleSmall,
                    color = if (task.status == "done") ChatColor.MutedForeground else ChatColor.Foreground,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (projectColor != null) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .background(projectColor, CircleShape),
                        )
                    }
                    if (projectName != null) {
                        Text(
                            text = projectName,
                            style = MaterialTheme.typography.bodySmall,
                            color = ChatColor.MutedForeground,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Surface(
                        shape = CircleShape,
                        color = badgeBg,
                        contentColor = badgeFg,
                    ) {
                        Text(
                            text = statusLabel,
                            style = MaterialTheme.typography.labelMedium,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }
                }

                if (documents.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        documents.forEach { doc ->
                            Row(
                                // Each linked note has its own tap target:
                                // it opens the note detail instead of falling
                                // through to the row's editor (requirements
                                // v0.6: open a linked note from the task list).
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable(
                                        enabled = !writing,
                                        role = Role.Button,
                                        onClickLabel = "ノートを開く",
                                    ) { onOpenDocument(doc.id) }
                                    .padding(vertical = 4.dp),
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(
                                    imageVector = LucideIcons.FileText,
                                    contentDescription = null,
                                    tint = ChatColor.MutedForeground,
                                    modifier = Modifier.size(12.dp),
                                )
                                Text(
                                    text = doc.title,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = ChatColor.MutedForeground,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }

            if (draggable) {
                Box(
                    modifier = Modifier
                        .size(44.dp)
                        .semantics { contentDescription = "並び替え" }
                        .pointerInput(task.id) {
                            detectDragGesturesAfterLongPress(
                                onDragStart = { latestDragStart() },
                                onDragEnd = { latestDragEnd() },
                                onDragCancel = { latestDragCancel() },
                                onDrag = { change, dragAmount ->
                                    change.consume()
                                    latestDrag(dragAmount.y)
                                },
                            )
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = LucideIcons.GripVertical,
                        contentDescription = null,
                        tint = ChatColor.MutedForeground,
                        modifier = Modifier.size(22.dp),
                    )
                }
            }
        }
    }
}

private fun statusLabel(status: String): String = when (status) {
    "todo" -> "未着手"
    "in_progress" -> "実行中"
    "done" -> "完了"
    "deferred" -> "延期"
    "cancelled" -> "取り消し"
    else -> status
}

private fun statusGlyph(status: String): String = when (status) {
    "todo" -> "○"
    "in_progress" -> "◐"
    "done" -> "✓"
    "deferred" -> "◷"
    "cancelled" -> "⊘"
    else -> "○"
}

private fun statusGlyphColor(status: String): Color = when (status) {
    "todo" -> ChatColor.Foreground
    "in_progress" -> ChatColor.StateWorkingForeground
    "done" -> ChatColor.StateCompleteForeground
    "deferred" -> ChatColor.StateIdleForeground
    "cancelled" -> ChatColor.StateIdleForeground
    else -> ChatColor.Foreground
}

private fun statusBadgeForeground(status: String): Color = when (status) {
    "todo" -> ChatColor.StateIdleForeground
    "in_progress" -> ChatColor.StateWorkingForeground
    "done" -> ChatColor.StateCompleteForeground
    "deferred" -> ChatColor.StateIdleForeground
    "cancelled" -> ChatColor.StateIdleForeground
    else -> ChatColor.StateIdleForeground
}

private fun statusBadgeBackground(status: String): Color = when (status) {
    "todo" -> ChatColor.StateIdleBackground
    "in_progress" -> ChatColor.StateWorkingBackground
    "done" -> ChatColor.StateCompleteBackground
    "deferred" -> ChatColor.StateIdleBackground
    "cancelled" -> ChatColor.StateIdleBackground
    else -> ChatColor.StateIdleBackground
}

