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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationItemResult
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import dev.hedgetheapp.aichat.core.model.resolveSendSelection
import dev.hedgetheapp.aichat.ui.theme.ChatColor
import dev.hedgetheapp.aichat.ui.theme.ChatShape
import java.time.DayOfWeek
import java.time.LocalDate

/**
 * Stateless S16 card: selection and per-item apply state live in
 * [ProposalApplyStore] (keyed by message), so recreating this composable
 * never resets the user's choices. All four item kinds are selectable.
 */
@Composable
fun ProposalCard(
    proposal: TaskOrganizeProposal,
    selection: Set<String>,
    onToggle: (itemKey: String, checked: Boolean) -> Unit,
    applying: Boolean,
    appliedKeys: Set<String>,
    failures: Map<String, ApplyOrganizationItemResult>,
    error: String?,
    onAdjust: () -> Unit,
    onApply: () -> Unit
) {
    val sendSelection = resolveSendSelection(proposal, selection, appliedKeys)
    val applyEnabled = !applying && sendSelection.isNotEmpty()
    val applyLabel = when {
        applying -> "反映中"
        sendSelection.isEmpty() && appliedKeys.isNotEmpty() && failures.isEmpty() -> "反映済み"
        else -> "${sendSelection.size}件を反映"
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
                ProposalItemRow(
                    itemKey = item.item_key,
                    checked = item.item_key in selection,
                    enabled = !applying,
                    applied = item.item_key in appliedKeys,
                    failure = failures[item.item_key],
                    onToggle = onToggle,
                    title = item.title,
                    label = "タスク追加"
                )
            }

            proposal.delegate_ai_tasks.forEach { item ->
                ProposalItemRow(
                    itemKey = item.item_key,
                    checked = item.item_key in selection,
                    enabled = !applying,
                    applied = item.item_key in appliedKeys,
                    failure = failures[item.item_key],
                    onToggle = onToggle,
                    title = item.title,
                    label = "AIへ依頼"
                )
            }

            proposal.reorder_user_tasks.forEach { item ->
                ProposalItemRow(
                    itemKey = item.item_key,
                    checked = item.item_key in selection,
                    enabled = !applying,
                    applied = item.item_key in appliedKeys,
                    failure = failures[item.item_key],
                    onToggle = onToggle,
                    title = "タスクの並び替え（${item.ordered_tasks.size}件の順序）",
                    label = "並び替え"
                )
            }

            proposal.link_documents.forEach { item ->
                ProposalItemRow(
                    itemKey = item.item_key,
                    checked = item.item_key in selection,
                    enabled = !applying,
                    applied = item.item_key in appliedKeys,
                    failure = failures[item.item_key],
                    onToggle = onToggle,
                    title = "ノートをタスクに紐づけ",
                    label = "ノート紐づけ"
                )
            }

            if (failures.isNotEmpty()) {
                Text(
                    text = "未反映の項目があります。理由を確認して、必要な項目だけ再試行できます。",
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.StateFailedForeground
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
                    onClick = onApply,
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
private fun ProposalItemRow(
    itemKey: String,
    checked: Boolean,
    enabled: Boolean,
    applied: Boolean,
    failure: ApplyOrganizationItemResult?,
    onToggle: (itemKey: String, checked: Boolean) -> Unit,
    title: String,
    label: String
) {
    Column(modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Checkbox(
                checked = checked || applied,
                onCheckedChange = { onToggle(itemKey, it) },
                enabled = enabled && !applied,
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
                text = if (applied) "反映済み" else label,
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.MutedForeground
            )
        }
        if (failure != null) {
            Text(
                text = "未反映：" + applyFailureLabel(failure),
                modifier = Modifier.padding(start = 12.dp),
                style = MaterialTheme.typography.bodySmall,
                color = ChatColor.StateFailedForeground
            )
        }
    }
}

private fun applyFailureLabel(failure: ApplyOrganizationItemResult): String {
    val status = when (failure.status) {
        "conflict" -> "競合しました"
        "invalid_item" -> "項目が無効です"
        "dependency_unmet" -> "依存する項目が未反映です"
        "requires_reconfirmation" -> "再確認が必要です"
        else -> failure.status
    }
    return if (failure.reason != null) status + "（" + failure.reason + "）" else status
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
