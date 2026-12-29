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
import dev.hedgetheapp.aichat.core.model.LinkDocumentItem
import dev.hedgetheapp.aichat.core.model.ProposalTaskRef
import dev.hedgetheapp.aichat.core.model.ReorderProposalItem
import dev.hedgetheapp.aichat.core.model.TaskOrganizeProposal
import dev.hedgetheapp.aichat.core.model.allItemKeys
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
    pendingSelection: Set<String>? = null,
    error: String?,
    onAdjust: () -> Unit,
    onApply: () -> Unit,
    // Resolved display names for existing tasks / notes referenced by id
    // (required 9). Anything unresolved falls back to the FULL id, which
    // always distinguishes items (a UUIDv7 prefix does not).
    taskTitles: Map<String, String> = emptyMap(),
    documentTitles: Map<String, String> = emptyMap(),
    // Project name per existing task id (required 9, round 4): when two
    // referenced tasks share a title, the project name (or, failing that,
    // the full id) is shown alongside so same-named targets stay
    // distinguishable.
    taskProjectNames: Map<String, String> = emptyMap()
) {
    // While an outcome-unknown operation is pending, the checkboxes show
    // THAT operation's selection and cannot be changed (required 16), so
    // what is checked is exactly what a re-send will send.
    val displaySelection = pendingSelection ?: selection
    val selectionLocked = pendingSelection != null
    // Items this proposal can never resolve are excluded from the send
    // selection (they need a fresh proposal on the latest state).
    val sendSelection = sendableProposalSelection(proposal, displaySelection, appliedKeys, failures)
    val blockedKeys = nonRetryableBlockedKeys(proposal, failures, appliedKeys)
    val allApplied = proposal.allItemKeys().isNotEmpty() &&
        appliedKeys.containsAll(proposal.allItemKeys().toSet())
    val applyEnabled = !applying && (pendingSelection != null || sendSelection.isNotEmpty())
    val applyLabel = when {
        applying -> "反映中"
        pendingSelection != null -> "未確定の${pendingSelection.size}件を再送して確認"
        allApplied && failures.isEmpty() -> "反映済み"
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
                    checked = item.item_key in displaySelection,
                    enabled = !applying && !selectionLocked,
                    applied = item.item_key in appliedKeys,
                    failure = failures[item.item_key],
                    blockedByNonRetryable = item.item_key in blockedKeys,
                    onToggle = onToggle,
                    title = item.title,
                    label = "タスク追加"
                )
            }

            proposal.delegate_ai_tasks.forEach { item ->
                ProposalItemRow(
                    itemKey = item.item_key,
                    checked = item.item_key in displaySelection,
                    enabled = !applying && !selectionLocked,
                    applied = item.item_key in appliedKeys,
                    failure = failures[item.item_key],
                    blockedByNonRetryable = item.item_key in blockedKeys,
                    onToggle = onToggle,
                    title = item.title,
                    label = "AIへ依頼"
                )
            }

            proposal.reorder_user_tasks.forEach { item ->
                ProposalItemRow(
                    itemKey = item.item_key,
                    checked = item.item_key in displaySelection,
                    enabled = !applying && !selectionLocked,
                    applied = item.item_key in appliedKeys,
                    failure = failures[item.item_key],
                    blockedByNonRetryable = item.item_key in blockedKeys,
                    onToggle = onToggle,
                    title = reorderItemTitle(proposal, item, taskTitles, taskProjectNames),
                    label = "並び替え"
                )
            }

            proposal.link_documents.forEach { item ->
                ProposalItemRow(
                    itemKey = item.item_key,
                    checked = item.item_key in displaySelection,
                    enabled = !applying && !selectionLocked,
                    applied = item.item_key in appliedKeys,
                    failure = failures[item.item_key],
                    blockedByNonRetryable = item.item_key in blockedKeys,
                    onToggle = onToggle,
                    title = linkItemTitle(proposal, item, taskTitles, documentTitles, taskProjectNames),
                    label = "ノート紐づけ"
                )
            }

            if (pendingSelection != null && !applying) {
                Text(
                    text = "前回の反映（${pendingSelection.size}件）の結果が未確定です。再送すると同じ内容で結果を確認します（内容は変更されません）。",
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.StateFailedForeground
                )
                // The re-send targets, item by item (required 16): the
                // count alone does not say WHAT will be sent.
                Text(
                    text = "再送対象：" + pendingSelection.joinToString("、") { itemKey ->
                        proposalItemDisplayTitle(proposal, itemKey, taskTitles, documentTitles, taskProjectNames)
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.StateFailedForeground
                )
            }

            if (failures.isNotEmpty()) {
                val retryable = failures.values.any { isRetryableApplyFailure(proposal, it, appliedKeys) }
                val nonRetryable = failures.values.any { isNonRetryableApplyFailure(proposal, it, appliedKeys) }
                val guidance = buildString {
                    append("未反映の項目があります。")
                    if (retryable) append("再試行できる項目は、必要な項目だけ選んで再送できます。")
                    if (nonRetryable) append("「再提案が必要」と表示された項目は、この提案では再試行しても解消しません。最新の状態で提案を作り直して再確認してください。")
                }
                Text(
                    text = guidance,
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
    blockedByNonRetryable: Boolean = false,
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
        if (blockedByNonRetryable) {
            // Either this item's own failure is unresolvable for this
            // proposal, or it depends on such an item (required 14).
            Text(
                text = if (failure != null) {
                    "この項目は再提案が必要です（同じ提案の再試行では解消しません）"
                } else {
                    "依存する項目が再提案必要なため、この項目も再提案が必要です"
                },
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

/**
 * Fallback display for an id with no resolved name (required 9): the
 * FULL id. A UUIDv7's first 8 characters are the high bits of its
 * timestamp — every id minted in the same ~65 second window shares
 * them — so a short prefix cannot distinguish approval targets.
 */
internal fun shortId(id: String): String = id

/**
 * Identifiable label for a task reference inside a proposal: a reference
 * to a new-task item resolves to that item's title; an existing task is
 * shown by its resolved title when [taskTitles] has one, and otherwise
 * by its full id.
 *
 * Required 9 (round 4): a resolved NAME alone is not enough when another
 * referenced target carries the SAME name — two different tasks both
 * titled 「日報」 (e.g. in different projects) rendered identically, so
 * the user could not tell which one a reorder / link approval applied
 * to. When the title is shared, the project name is appended, and when
 * that does not separate them either, the full id. The same rule applies
 * to the re-send target list, which goes through these same functions.
 */
internal fun proposalTaskRefLabel(
    proposal: TaskOrganizeProposal,
    ref: ProposalTaskRef,
    taskTitles: Map<String, String> = emptyMap(),
    taskProjectNames: Map<String, String> = emptyMap()
): String {
    ref.item_key?.let { itemKey ->
        val newTaskTitles = proposal.add_user_tasks.map { it.item_key to it.title } +
            proposal.delegate_ai_tasks.map { it.item_key to it.title }
        val title = newTaskTitles.firstOrNull { it.first == itemKey }?.second
            ?: return "新規タスク（${shortId(itemKey)}）"
        // Another new-task item with the same title: the item_key is the
        // only thing that separates them in this proposal.
        return if (newTaskTitles.count { it.second == title } > 1) {
            "「${title}」（${shortId(itemKey)}）"
        } else {
            "「${title}」"
        }
    }
    ref.task_id?.let { taskId ->
        val title = taskTitles[taskId] ?: return "タスク（ID: ${shortId(taskId)}）"
        val sameTitleIds = taskTitles.filterValues { it == title }.keys - taskId
        if (sameTitleIds.isEmpty()) return "タスク「${title}」"
        // Same-named tasks exist: prefer the project name when it
        // separates this task from every same-named one, else the id.
        val project = taskProjectNames[taskId]
        val projectSeparates = project != null &&
            sameTitleIds.all { taskProjectNames[it] != project }
        return if (projectSeparates) {
            "タスク「${title}」（プロジェクト：${project}）"
        } else {
            "タスク「${title}」（ID: ${shortId(taskId)}）"
        }
    }
    return "タスク（参照不明）"
}

/** Link rows must identify BOTH the note and the task it attaches to. */
internal fun linkItemTitle(
    proposal: TaskOrganizeProposal,
    item: LinkDocumentItem,
    taskTitles: Map<String, String> = emptyMap(),
    documentTitles: Map<String, String> = emptyMap(),
    taskProjectNames: Map<String, String> = emptyMap()
): String {
    val noteTitle = documentTitles[item.document_id]
    val note = when {
        noteTitle == null -> "ノート（ID: ${shortId(item.document_id)}）"
        // Required 9 (round 4): same-named notes get their full id
        // alongside, exactly like same-named tasks.
        documentTitles.values.count { it == noteTitle } > 1 ->
            "ノート「${noteTitle}」（ID: ${shortId(item.document_id)}）"
        else -> "ノート「${noteTitle}」"
    }
    return note + "を" + proposalTaskRefLabel(proposal, item.task, taskTitles, taskProjectNames) + "に紐づけ"
}

/** Reorder rows must show the resulting order, not just a count. */
internal fun reorderItemTitle(
    proposal: TaskOrganizeProposal,
    item: ReorderProposalItem,
    taskTitles: Map<String, String> = emptyMap(),
    taskProjectNames: Map<String, String> = emptyMap()
): String {
    if (item.ordered_tasks.isEmpty()) return "タスクの並び替え（0件）"
    val order = item.ordered_tasks.joinToString(" → ") {
        proposalTaskRefLabel(proposal, it, taskTitles, taskProjectNames)
    }
    return "並び替え後の順序：$order"
}

/** Display title of any proposal item, for per-item lists (e.g. re-send targets). */
internal fun proposalItemDisplayTitle(
    proposal: TaskOrganizeProposal,
    itemKey: String,
    taskTitles: Map<String, String> = emptyMap(),
    documentTitles: Map<String, String> = emptyMap(),
    taskProjectNames: Map<String, String> = emptyMap()
): String {
    proposal.add_user_tasks.firstOrNull { it.item_key == itemKey }?.let { return "タスク追加「${it.title}」" }
    proposal.delegate_ai_tasks.firstOrNull { it.item_key == itemKey }?.let { return "AIへ依頼「${it.title}」" }
    proposal.reorder_user_tasks.firstOrNull { it.item_key == itemKey }
        ?.let { return reorderItemTitle(proposal, it, taskTitles, taskProjectNames) }
    proposal.link_documents.firstOrNull { it.item_key == itemKey }
        ?.let { return linkItemTitle(proposal, it, taskTitles, documentTitles, taskProjectNames) }
    return "項目（${shortId(itemKey)}）"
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
