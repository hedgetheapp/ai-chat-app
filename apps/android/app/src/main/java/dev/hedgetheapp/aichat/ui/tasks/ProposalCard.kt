package dev.hedgetheapp.aichat.ui.tasks

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import java.time.DayOfWeek
import java.time.LocalDate

@Composable
fun ProposalCard(
    proposal: TaskOrganizeProposal,
    applying: Boolean,
    applied: Boolean,
    error: String?,
    onAdjust: () -> Unit,
    onApply: (selectedItemKeys: Set<String>) -> Unit
) {
    val candidateKeys = proposal.add_user_tasks.map { it.item_key } +
        proposal.delegate_ai_tasks.map { it.item_key }

    var selected by remember(proposal) {
        mutableStateOf(candidateKeys.toSet())
    }

    val autoKeys = proposal.reorder_user_tasks.map { it.item_key } +
        proposal.link_documents.map { it.item_key }

    val selectedCandidateCount = candidateKeys.count { it in selected }
    val applyEnabled = !applying && !applied && selectedCandidateCount > 0

    val applyLabel = when {
        applied -> "追加済み"
        applying -> "追加中"
        else -> "${selectedCandidateCount}件を追加"
    }

    Surface(
        modifier = Modifier.fillMaxWidth(),
        color = ChatColor.Surface,
        border = BorderStroke(1.dp, ChatColor.Border),
        shape = ChatShape.NestedCard
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(
                text = "${formatTargetDate(proposal.target_date)}のタスク整理案",
                style = MaterialTheme.typography.titleSmall,
                color = ChatColor.Foreground
            )

            proposal.add_user_tasks.forEach { item ->
                CandidateRow(
                    checked = item.item_key in selected,
                    onCheckedChange = { checked ->
                        selected = if (checked) {
                            selected + item.item_key
                        } else {
                            selected - item.item_key
                        }
                    },
                    title = item.title,
                    label = "タスク追加"
                )
            }

            proposal.delegate_ai_tasks.forEach { item ->
                CandidateRow(
                    checked = item.item_key in selected,
                    onCheckedChange = { checked ->
                        selected = if (checked) {
                            selected + item.item_key
                        } else {
                            selected - item.item_key
                        }
                    },
                    title = item.title,
                    label = "AIへ依頼"
                )
            }

            if (proposal.reorder_user_tasks.isNotEmpty() || proposal.link_documents.isNotEmpty()) {
                Text(
                    text = "並び替え案・ノート紐づけ案も含まれます（自動で対象になります）",
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.MutedForeground
                )
            }

            if (error != null) {
                Text(
                    text = error,
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.StateFailedForeground
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Surface(
                    onClick = onAdjust,
                    modifier = Modifier.heightIn(min = 44.dp),
                    shape = ChatShape.Pill,
                    color = ChatColor.Surface,
                    contentColor = ChatColor.Foreground,
                    border = BorderStroke(1.dp, ChatColor.BorderStrong)
                ) {
                    Box(
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = "調整",
                            style = MaterialTheme.typography.bodyMedium
                        )
                    }
                }

                Surface(
                    onClick = { onApply(selected + autoKeys) },
                    enabled = applyEnabled,
                    modifier = Modifier.heightIn(min = 44.dp),
                    shape = ChatShape.Pill,
                    color = if (applyEnabled) ChatColor.Accent else ChatColor.Border,
                    contentColor = if (applyEnabled) ChatColor.AccentForeground
                        else ChatColor.ButtonPrimaryDisabledForeground
                ) {
                    Box(
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = applyLabel,
                            style = MaterialTheme.typography.bodyMedium
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun CandidateRow(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    title: String,
    label: String
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Checkbox(
            checked = checked,
            onCheckedChange = onCheckedChange,
            colors = CheckboxDefaults.colors(
                checkedColor = ChatColor.Accent,
                uncheckedColor = ChatColor.BorderStrong,
                checkmarkColor = ChatColor.AccentForeground
            )
        )

        Text(
            text = title,
            modifier = Modifier.weight(1f),
            style = MaterialTheme.typography.bodyMedium,
            color = ChatColor.Foreground
        )

        Text(
            text = label,
            style = MaterialTheme.typography.bodySmall,
            color = ChatColor.MutedForeground
        )
    }
}

private fun formatTargetDate(targetDate: String): String {
    val date = runCatching { LocalDate.parse(targetDate) }.getOrNull() ?: return targetDate
    val dayOfWeek = when (date.dayOfWeek) {
        DayOfWeek.MONDAY -> "月"
        DayOfWeek.TUESDAY -> "火"
        DayOfWeek.WEDNESDAY -> "水"
        DayOfWeek.THURSDAY -> "木"
        DayOfWeek.FRIDAY -> "金"
        DayOfWeek.SATURDAY -> "土"
        DayOfWeek.SUNDAY -> "日"
    }
    return "${date.year}年${date.monthValue}月${date.dayOfMonth}日（${dayOfWeek}）"
}
