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
import dev.hedgetheapp.aichat.core.model.AddUserTaskItem
import dev.hedgetheapp.aichat.core.model.ApplyOrganizationItemResult
import dev.hedgetheapp.aichat.core.model.DelegateAiTaskItem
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
    // S16 「調整」: while true, the approval hint (see
    // [proposalAdjustHint]) is shown above the action row. The flag
    // lives in ProposalApplyStore (message key), not in this composable.
    adjusting: Boolean = false,
    // Today in Asia/Tokyo as ISO yyyy-MM-dd, for the hint's
    // "今日のタスク" wording (the Web compares target_date to its
    // Tokyo clock the same way).
    todayIso: String = "",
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
    taskProjectNames: Map<String, String> = emptyMap(),
    // Project name per project id and member name per member id
    // (required 9, round 5): the ADD / DELEGATE candidate rows themselves
    // carry a project_id / owner_member_id, so same-named candidates are
    // told apart by those names (and by item_key when names cannot).
    projectNames: Map<String, String> = emptyMap(),
    memberNames: Map<String, String> = emptyMap(),
    // Ids of members that actually exist (required 14, round 5); null
    // while the directory is unknown.
    knownMemberIds: Set<String>? = null,
    // Required 29 (round 7): the Worker's default project for an item
    // whose `project_id` is OMITTED. For delegates the Worker resolves
    // against the conversation's project, which the caller supplies
    // here; the add items' default is the organize job's own project,
    // which the client cannot see, so it stays unknown and an omitted
    // add is displayed as unresolved — never as "no project".
    delegateDefaultProjectId: String? = null,
    delegateDefaultProjectKnown: Boolean = false,
    addDefaultProjectId: String? = null,
    addDefaultProjectKnown: Boolean = false
) {
    // While an outcome-unknown operation is pending, the checkboxes show
    // THAT operation's selection and cannot be changed (required 16), so
    // what is checked is exactly what a re-send will send.
    val displaySelection = pendingSelection ?: selection
    val selectionLocked = pendingSelection != null
    // Items this proposal can never resolve are excluded from the send
    // selection (they need a fresh proposal on the latest state).
    val sendSelection = sendableProposalSelection(
        proposal, displaySelection, appliedKeys, failures, knownMemberIds
    )
    val blockedKeys = nonRetryableBlockedKeys(proposal, failures, appliedKeys, knownMemberIds)
    val hasAdjustableItems = hasAdjustableProposalItems(proposal, appliedKeys, blockedKeys)
    val allApplied = proposal.allItemKeys().isNotEmpty() &&
        appliedKeys.containsAll(proposal.allItemKeys().toSet())
    // S16 review (required 1): the apply button and the adjusting hint
    // share ONE copy source ([proposalApprovalCopy]), exactly like the
    // Web's approvalCopy(), so the hint can never name a button that
    // does not exist.
    val approvalCopy = proposalApprovalCopy(proposal, sendSelection, todayIso)
    val applyEnabled = !applying && (pendingSelection != null || sendSelection.isNotEmpty())
    val applyLabel = when {
        applying -> "反映中"
        pendingSelection != null -> "未確定の${pendingSelection.size}件を再送して確認"
        allApplied && failures.isEmpty() -> "反映済み"
        !hasAdjustableItems -> "反映できる項目はありません"
        else -> approvalCopy.action
    }
    // S16 review (required 2): with no adjustable item left (e.g. every
    // item already applied, so every checkbox is locked) 「調整」 is
    // disabled, like the Web (proposal-card.tsx). A user who merely
    // unchecked everything still has adjustable items, so 調整 stays
    // enabled for them.
    val adjustEnabled = !applying && !selectionLocked && hasAdjustableItems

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
                    title = addCandidateTitle(
                        proposal, item, projectNames, memberNames,
                        addDefaultProjectId, addDefaultProjectKnown
                    ),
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
                    title = delegateCandidateTitle(
                        proposal, item, projectNames, memberNames,
                        delegateDefaultProjectId, delegateDefaultProjectKnown
                    ),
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
                    title = reorderItemTitle(
                        proposal, item, taskTitles, taskProjectNames, projectNames, memberNames,
                        addDefaultProjectId, addDefaultProjectKnown,
                        delegateDefaultProjectId, delegateDefaultProjectKnown
                    ),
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
                    title = linkItemTitle(
                        proposal, item, taskTitles, documentTitles, taskProjectNames,
                        projectNames, memberNames,
                        addDefaultProjectId, addDefaultProjectKnown,
                        delegateDefaultProjectId, delegateDefaultProjectKnown
                    ),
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
                        proposalItemDisplayTitle(
                            proposal, itemKey, taskTitles, documentTitles, taskProjectNames,
                            projectNames, memberNames,
                            addDefaultProjectId, addDefaultProjectKnown,
                            delegateDefaultProjectId, delegateDefaultProjectKnown
                        )
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.StateFailedForeground
                )
            }

            if (failures.isNotEmpty()) {
                val retryable = failures.values.any {
                    it.item_key !in blockedKeys && it.item_key !in appliedKeys &&
                        isRetryableApplyFailure(proposal, it, appliedKeys, knownMemberIds)
                }
                val nonRetryable = failures.values.any {
                    isNonRetryableApplyFailure(proposal, it, appliedKeys, knownMemberIds)
                }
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

            if (hasAdjustableItems && shouldShowProposalAdjustHint(adjusting, pendingSelection)) {
                // The Web shows copy.hint in its live region while
                // adjusting; the count follows the current sendable
                // selection, so toggling checkboxes updates the text.
                // The hint text IS approvalCopy.hint, whose action is the
                // same string the apply button below renders.
                Text(
                    text = approvalCopy.hint,
                    style = MaterialTheme.typography.bodySmall,
                    color = ChatColor.MutedForeground
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Surface(
                    onClick = onAdjust,
                    enabled = adjustEnabled,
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
                enabled = enabled && !applied && !blockedByNonRetryable,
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
    taskProjectNames: Map<String, String> = emptyMap(),
    projectNames: Map<String, String> = emptyMap(),
    memberNames: Map<String, String> = emptyMap(),
    addDefaultProjectId: String? = null,
    addDefaultProjectKnown: Boolean = false,
    delegateDefaultProjectId: String? = null,
    delegateDefaultProjectKnown: Boolean = false
): String {
    ref.item_key?.let { itemKey ->
        // Required 9 (round 5): a reference to a new-task candidate uses
        // the SAME labelling as the candidate's own checkbox row
        // (project / assignee names, item_key as the last resort), so a
        // link or reorder target can be matched to its candidate row.
        val candidate = proposalCandidates(
            proposal, addDefaultProjectId, addDefaultProjectKnown,
            delegateDefaultProjectId, delegateDefaultProjectKnown
        ).firstOrNull { it.itemKey == itemKey }
            ?: return "新規タスク（${shortId(itemKey)}）"
        return "「${candidateTitle(
            proposal, candidate, projectNames, memberNames,
            addDefaultProjectId, addDefaultProjectKnown,
            delegateDefaultProjectId, delegateDefaultProjectKnown
        )}」"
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
    taskProjectNames: Map<String, String> = emptyMap(),
    projectNames: Map<String, String> = emptyMap(),
    memberNames: Map<String, String> = emptyMap(),
    addDefaultProjectId: String? = null,
    addDefaultProjectKnown: Boolean = false,
    delegateDefaultProjectId: String? = null,
    delegateDefaultProjectKnown: Boolean = false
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
    return note + "を" + proposalTaskRefLabel(
        proposal, item.task, taskTitles, taskProjectNames, projectNames, memberNames,
        addDefaultProjectId, addDefaultProjectKnown,
        delegateDefaultProjectId, delegateDefaultProjectKnown
    ) + "に紐づけ"
}

/** Reorder rows must show the resulting order, not just a count. */
internal fun reorderItemTitle(
    proposal: TaskOrganizeProposal,
    item: ReorderProposalItem,
    taskTitles: Map<String, String> = emptyMap(),
    taskProjectNames: Map<String, String> = emptyMap(),
    projectNames: Map<String, String> = emptyMap(),
    memberNames: Map<String, String> = emptyMap(),
    addDefaultProjectId: String? = null,
    addDefaultProjectKnown: Boolean = false,
    delegateDefaultProjectId: String? = null,
    delegateDefaultProjectKnown: Boolean = false
): String {
    if (item.ordered_tasks.isEmpty()) return "タスクの並び替え（0件）"
    val order = item.ordered_tasks.joinToString(" → ") {
        proposalTaskRefLabel(
            proposal, it, taskTitles, taskProjectNames, projectNames, memberNames,
            addDefaultProjectId, addDefaultProjectKnown,
            delegateDefaultProjectId, delegateDefaultProjectKnown
        )
    }
    return "並び替え後の順序：$order"
}

/**
 * Required 9 (round 5): the ADD / DELEGATE candidate rows themselves —
 * not only the reorder / link reference labels — must identify WHICH
 * candidate is meant when several candidates share a title. The
 * distinguishing parts come from the candidate's own fields: its
 * project name for adds, its project and assignee (member) name for
 * delegates, and the item_key when names still cannot separate them.
 * The re-send target list goes through the same functions, so a row and
 * its re-send entry always read identically.
 */
private data class CandidateIdentity(
    val itemKey: String,
    val title: String,
    val projectId: String?,
    val ownerMemberId: String?,
    // Required 9 (round 6): ADD (the user's own task) and DELEGATE (an
    // AI's task) are different kinds even when title / project coincide;
    // the kind itself is part of the identity in a mixed group.
    val delegate: Boolean = false,
    // Required 29 (round 7): `project_id` omitted in the proposal JSON
    // (the Worker then uses its default project) vs explicitly null
    // (unassigned), plus the default this candidate's kind resolves
    // against when the caller knows it.
    val projectIdOmitted: Boolean = false,
    val defaultProjectId: String? = null,
    val defaultProjectKnown: Boolean = false
)

private fun proposalCandidates(
    proposal: TaskOrganizeProposal,
    addDefaultProjectId: String? = null,
    addDefaultProjectKnown: Boolean = false,
    delegateDefaultProjectId: String? = null,
    delegateDefaultProjectKnown: Boolean = false
): List<CandidateIdentity> =
    proposal.add_user_tasks.map {
        CandidateIdentity(
            it.item_key, it.title, it.project_id, null, delegate = false,
            projectIdOmitted = it.project_id_omitted,
            defaultProjectId = addDefaultProjectId,
            defaultProjectKnown = addDefaultProjectKnown
        )
    } + proposal.delegate_ai_tasks.map {
        CandidateIdentity(
            it.item_key, it.title, it.project_id, it.owner_member_id, delegate = true,
            projectIdOmitted = it.project_id_omitted,
            defaultProjectId = delegateDefaultProjectId,
            defaultProjectKnown = delegateDefaultProjectKnown
        )
    }

/** The project this candidate will actually land in (Worker semantics). */
private fun CandidateIdentity.effectiveProjectId(): String? =
    dev.hedgetheapp.aichat.core.model.resolvedProposalProjectId(
        projectId, projectIdOmitted, defaultProjectId, defaultProjectKnown
    )

/** False only when `project_id` was omitted AND the default is unknown. */
private fun CandidateIdentity.projectKnown(): Boolean =
    dev.hedgetheapp.aichat.core.model.proposalProjectResolutionKnown(
        projectIdOmitted, defaultProjectKnown
    )

private fun candidateTitle(
    proposal: TaskOrganizeProposal,
    self: CandidateIdentity,
    projectNames: Map<String, String>,
    memberNames: Map<String, String>,
    addDefaultProjectId: String? = null,
    addDefaultProjectKnown: Boolean = false,
    delegateDefaultProjectId: String? = null,
    delegateDefaultProjectKnown: Boolean = false
): String {
    val sameTitle = proposalCandidates(
        proposal, addDefaultProjectId, addDefaultProjectKnown,
        delegateDefaultProjectId, delegateDefaultProjectKnown
    ).filter { it.itemKey != self.itemKey && it.title == self.title }
    if (sameTitle.isEmpty()) return self.title
    val group = sameTitle + self
    // Parts that may separate this candidate from the same-named ones.
    // Required 9 (round 6): EVERY labelling path (candidate rows,
    // reference labels, re-send targets) must compute these parts from
    // the SAME project / member name maps. Round 5 passed an EMPTY
    // member map for ADD rows, so a mixed add+delegate group separated
    // differently on the row than in a link reference to the same
    // candidate. The absence of a project is itself a part when other
    // same-named candidates have one, and an ADD in a mixed group is
    // labelled as the user's own task, so all three candidates of a
    // mixed group can be told apart by names alone.
    fun partsOf(candidate: CandidateIdentity): List<String> {
        val parts = mutableListOf<String>()
        // Required 29 (round 7): the part reflects the RESOLVED
        // project (the Worker's resolveItemProjectId), not the raw
        // field. An omitted project_id with an unknown default is
        // "未確認" — it must never be shown as プロジェクト：なし,
        // because the Worker will file it under its default project.
        if (!candidate.projectKnown()) {
            parts += "プロジェクト：未確認"
        } else if (candidate.effectiveProjectId() != null) {
            projectNames[candidate.effectiveProjectId()]?.let { parts += "プロジェクト：$it" }
        } else if (group.any { !it.projectKnown() || it.effectiveProjectId() != null }) {
            parts += "プロジェクト：なし"
        }
        if (candidate.delegate) {
            candidate.ownerMemberId?.let { memberId ->
                memberNames[memberId]?.let { parts += "担当AI：$it" }
            }
        } else if (group.any { it.delegate }) {
            parts += "担当：本人"
        }
        return parts
    }
    val ownParts = partsOf(self)
    val separated = sameTitle.all { partsOf(it) != ownParts }
    return if (separated && ownParts.isNotEmpty()) {
        self.title + "（" + ownParts.joinToString("、") + "）"
    } else if (ownParts.isNotEmpty()) {
        // Names alone cannot separate them (same project AND same
        // assignee): the item_key is needed too, but the resolved
        // names are shown ALONGSIDE it (round 6), not instead of it.
        self.title + "（" + (ownParts + shortId(self.itemKey)).joinToString("、") + "）"
    } else {
        self.title + "（" + shortId(self.itemKey) + "）"
    }
}

/** Row title for an add candidate (required 9, rounds 5-6). */
internal fun addCandidateTitle(
    proposal: TaskOrganizeProposal,
    item: AddUserTaskItem,
    projectNames: Map<String, String> = emptyMap(),
    memberNames: Map<String, String> = emptyMap(),
    addDefaultProjectId: String? = null,
    addDefaultProjectKnown: Boolean = false,
    delegateDefaultProjectId: String? = null,
    delegateDefaultProjectKnown: Boolean = false
): String = candidateTitle(
    proposal,
    CandidateIdentity(
        item.item_key, item.title, item.project_id, null, delegate = false,
        projectIdOmitted = item.project_id_omitted,
        defaultProjectId = addDefaultProjectId,
        defaultProjectKnown = addDefaultProjectKnown
    ),
    projectNames,
    memberNames,
    addDefaultProjectId, addDefaultProjectKnown,
    delegateDefaultProjectId, delegateDefaultProjectKnown
)

/** Row title for a delegate candidate (required 9, round 5). */
internal fun delegateCandidateTitle(
    proposal: TaskOrganizeProposal,
    item: DelegateAiTaskItem,
    projectNames: Map<String, String> = emptyMap(),
    memberNames: Map<String, String> = emptyMap(),
    delegateDefaultProjectId: String? = null,
    delegateDefaultProjectKnown: Boolean = false,
    addDefaultProjectId: String? = null,
    addDefaultProjectKnown: Boolean = false
): String = candidateTitle(
    proposal,
    CandidateIdentity(
        item.item_key, item.title, item.project_id, item.owner_member_id, delegate = true,
        projectIdOmitted = item.project_id_omitted,
        defaultProjectId = delegateDefaultProjectId,
        defaultProjectKnown = delegateDefaultProjectKnown
    ),
    projectNames,
    memberNames,
    addDefaultProjectId, addDefaultProjectKnown,
    delegateDefaultProjectId, delegateDefaultProjectKnown
)

/** Display title of any proposal item, for per-item lists (e.g. re-send targets). */
internal fun proposalItemDisplayTitle(
    proposal: TaskOrganizeProposal,
    itemKey: String,
    taskTitles: Map<String, String> = emptyMap(),
    documentTitles: Map<String, String> = emptyMap(),
    taskProjectNames: Map<String, String> = emptyMap(),
    projectNames: Map<String, String> = emptyMap(),
    memberNames: Map<String, String> = emptyMap(),
    addDefaultProjectId: String? = null,
    addDefaultProjectKnown: Boolean = false,
    delegateDefaultProjectId: String? = null,
    delegateDefaultProjectKnown: Boolean = false
): String {
    proposal.add_user_tasks.firstOrNull { it.item_key == itemKey }
        ?.let {
            return "タスク追加「${addCandidateTitle(
                proposal, it, projectNames, memberNames,
                addDefaultProjectId, addDefaultProjectKnown,
                delegateDefaultProjectId, delegateDefaultProjectKnown
            )}」"
        }
    proposal.delegate_ai_tasks.firstOrNull { it.item_key == itemKey }
        ?.let {
            return "AIへ依頼「${delegateCandidateTitle(
                proposal, it, projectNames, memberNames,
                delegateDefaultProjectId, delegateDefaultProjectKnown,
                addDefaultProjectId, addDefaultProjectKnown
            )}」"
        }
    proposal.reorder_user_tasks.firstOrNull { it.item_key == itemKey }
        ?.let {
            return reorderItemTitle(
                proposal, it, taskTitles, taskProjectNames, projectNames, memberNames,
                addDefaultProjectId, addDefaultProjectKnown,
                delegateDefaultProjectId, delegateDefaultProjectKnown
            )
        }
    proposal.link_documents.firstOrNull { it.item_key == itemKey }
        ?.let {
            return linkItemTitle(
                proposal, it, taskTitles, documentTitles, taskProjectNames,
                projectNames, memberNames,
                addDefaultProjectId, addDefaultProjectKnown,
                delegateDefaultProjectId, delegateDefaultProjectKnown
            )
        }
    return "項目（${shortId(itemKey)}）"
}

/**
 * The approval copy for a proposal card, ported from the Web card's
 * `approvalCopy` (apps/web/src/conversation/proposal-card.tsx): ONE
 * generated [action] feeds BOTH the apply button's label and the
 * adjusting hint (which quotes the action), so the two can never
 * diverge (S16 review, required 1). The wording depends on the target
 * date, whether the target day is today (Asia/Tokyo) with add-only
 * selections, and the selected counts per item kind. [selectedKeys] is
 * the selection the copy describes (the card passes its sendable
 * selection).
 */
internal data class ProposalApprovalCopy(val action: String, val hint: String)

internal fun proposalApprovalCopy(
    proposal: TaskOrganizeProposal,
    selectedKeys: Set<String>,
    todayIso: String
): ProposalApprovalCopy {
    val addCount = proposal.add_user_tasks.count { it.item_key in selectedKeys }
    val delegateCount = proposal.delegate_ai_tasks.count { it.item_key in selectedKeys }
    val orderCount = proposal.reorder_user_tasks.count { it.item_key in selectedKeys }
    val linkCount = proposal.link_documents.count { it.item_key in selectedKeys }
    val total = addCount + delegateCount + orderCount + linkCount
    if (total > 0 && proposal.target_date == todayIso && addCount == total) {
        val action = "今日のタスクへ追加"
        return ProposalApprovalCopy(
            action = action,
            hint = "追加する項目を選び、最後に「${action}」を押してください（選択${total}件）。"
        )
    }
    if (total == 0) {
        return ProposalApprovalCopy(
            action = "反映する項目を選択",
            hint = "反映する項目を選択してください。選択0件のままでは反映できません。"
        )
    }
    val effects = listOfNotNull(
        if (addCount > 0) "本人タスクを追加 ${addCount}件" else null,
        if (delegateCount > 0) "実行依頼を作成 ${delegateCount}件" else null,
        if (orderCount > 0) "並び替え ${orderCount}件" else null,
        if (linkCount > 0) "ノートを紐づけ ${linkCount}件" else null
    ).joinToString("・")
    val action = "${formatTargetDate(proposal.target_date)}の選択${total}件を反映（${effects}）"
    return ProposalApprovalCopy(
        action = action,
        hint = "反映する項目を選び、対象日と効果を確認して「${action}」を押してください。"
    )
}

/** The approval hint shown while adjusting: [proposalApprovalCopy]'s hint. */
internal fun proposalAdjustHint(
    proposal: TaskOrganizeProposal,
    selectedKeys: Set<String>,
    todayIso: String
): String = proposalApprovalCopy(proposal, selectedKeys, todayIso).hint

/**
 * Eligibility does not depend on what is currently checked. An applied
 * item or a non-retryable item (including blocked dependents) cannot be
 * adjusted in this proposal; deselecting an eligible item never locks it.
 */
internal fun hasAdjustableProposalItems(
    proposal: TaskOrganizeProposal,
    appliedKeys: Set<String>,
    blockedKeys: Set<String> = emptySet()
): Boolean = proposal.allItemKeys().any { it !in appliedKeys && it !in blockedKeys }

/** The adjusting hint is never shown while a pending operation exists. */
internal fun shouldShowProposalAdjustHint(
    adjusting: Boolean,
    pendingSelection: Set<String>?
): Boolean = adjusting && pendingSelection == null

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
