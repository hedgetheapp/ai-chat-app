package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement

@Serializable
data class ProposalTaskRef(
    val task_id: String? = null,
    val item_key: String? = null,
    val expected_revision: Long? = null
)

@Serializable
data class AddUserTaskItem(
    val item_key: String,
    val title: String,
    val description_md: String? = null,
    val project_id: String? = null,
    val estimated_sec: Long? = null,
    // Required 29 (round 7): whether `project_id` was OMITTED from the
    // proposal JSON, as opposed to present with an explicit null. The
    // Worker treats them differently (resolveItemProjectId in
    // apps/worker/src/tasks/organize.ts): omitted means "the job's
    // default project", explicit null means "unassigned". Plain
    // decoding collapses both to null, so [parseTaskOrganizeProposal]
    // fills this in from the raw JSON. It is @Transient: it describes
    // the wire form, it is not itself a wire field.
    @kotlinx.serialization.Transient
    val project_id_omitted: Boolean = false
)

@Serializable
data class DelegateAiTaskItem(
    val item_key: String,
    val title: String,
    val owner_member_id: String,
    val description_md: String? = null,
    val project_id: String? = null,
    val estimated_sec: Long? = null,
    // Required 29 (round 7): see [AddUserTaskItem.project_id_omitted].
    // For delegates the Worker's default is the conversation's project.
    @kotlinx.serialization.Transient
    val project_id_omitted: Boolean = false
)

/**
 * Required 29 (round 7): the project a proposal candidate will
 * actually be added under, following the Worker's
 * `resolveItemProjectId`: an omitted `project_id` resolves to
 * [defaultProjectId], an explicit null stays unassigned, and a string
 * is used as-is. The result is only KNOWN when the item named its
 * project (or omitted it while the default is known); an omitted
 * project with an unknown default must never be displayed as
 * "unassigned".
 */
fun resolvedProposalProjectId(
    projectId: String?,
    projectIdOmitted: Boolean,
    defaultProjectId: String?,
    defaultKnown: Boolean
): String? = if (projectIdOmitted) defaultProjectId else projectId

fun proposalProjectResolutionKnown(
    projectIdOmitted: Boolean,
    defaultKnown: Boolean
): Boolean = !projectIdOmitted || defaultKnown

@Serializable
data class ReorderProposalItem(
    val item_key: String,
    val ordered_tasks: List<ProposalTaskRef>
)

@Serializable
data class LinkDocumentItem(
    val item_key: String,
    val task: ProposalTaskRef,
    val document_id: String
)

@Serializable
data class TaskOrganizeProposal(
    val target_date: String,
    val base_list_version: Long,
    val add_user_tasks: List<AddUserTaskItem> = emptyList(),
    val reorder_user_tasks: List<ReorderProposalItem> = emptyList(),
    val delegate_ai_tasks: List<DelegateAiTaskItem> = emptyList(),
    val link_documents: List<LinkDocumentItem> = emptyList()
)

private val TARGET_DATE_REGEX = Regex("^\\d{4}-\\d{2}-\\d{2}$")

private val REQUIRED_PROPOSAL_ARRAY_KEYS = listOf(
    "add_user_tasks",
    "reorder_user_tasks",
    "delegate_ai_tasks",
    "link_documents"
)

fun parseTaskOrganizeProposal(structuredActionsJson: String?): TaskOrganizeProposal? {
    if (structuredActionsJson.isNullOrBlank()) return null

    val root = runCatching {
        F3Wire.json.parseToJsonElement(structuredActionsJson)
    }.getOrNull() as? JsonObject ?: return null

    val targetDate = (root["target_date"] as? JsonPrimitive)
        ?.takeIf { it.isString }
        ?.content
        ?: return null

    if (!TARGET_DATE_REGEX.matches(targetDate)) return null

    if (REQUIRED_PROPOSAL_ARRAY_KEYS.any { key ->
            val value = root[key]
            key !in root || value !is JsonArray
        }
    ) {
        return null
    }

    val decoded = runCatching {
        F3Wire.json.decodeFromJsonElement<TaskOrganizeProposal>(root)
    }.getOrNull() ?: return null

    // Required 29 (round 7): restore the omitted-vs-null distinction
    // for `project_id` from the raw JSON (decoding collapsed both to
    // null). Items not found in the raw array keep omitted = false.
    fun omittedByItemKey(arrayKey: String): Map<String, Boolean> {
        val array = root[arrayKey] as? JsonArray ?: return emptyMap()
        return array.mapNotNull { element ->
            val obj = element as? JsonObject ?: return@mapNotNull null
            val key = (obj["item_key"] as? JsonPrimitive)
                ?.takeIf { it.isString }?.content ?: return@mapNotNull null
            key to ("project_id" !in obj)
        }.toMap()
    }
    val addOmitted = omittedByItemKey("add_user_tasks")
    val delegateOmitted = omittedByItemKey("delegate_ai_tasks")
    return decoded.copy(
        add_user_tasks = decoded.add_user_tasks.map {
            it.copy(project_id_omitted = addOmitted[it.item_key] ?: false)
        },
        delegate_ai_tasks = decoded.delegate_ai_tasks.map {
            it.copy(project_id_omitted = delegateOmitted[it.item_key] ?: false)
        }
    )
}

fun applyOrganizationSelection(itemKeys: List<String>, selected: Set<String>): JsonElement {
    if (selected.containsAll(itemKeys)) {
        return buildJsonObject {
            put("mode", JsonPrimitive("all"))
        }
    }

    val selectedKeys = selected.intersect(itemKeys.toSet()).sorted()

    return buildJsonObject {
        put("mode", JsonPrimitive("selected"))
        put(
            "item_keys",
            buildJsonArray {
                selectedKeys.forEach { key ->
                    add(JsonPrimitive(key))
                }
            }
        )
    }
}

fun cardApprovalBasis(): JsonElement = buildJsonObject {
    put("kind", JsonPrimitive("card"))
}

// ---------------------------------------------------------------------------
// S16 selection logic (pure; unit-tested).
//
// All four item kinds are selectable. Dependencies between items:
// - a reorder item depends on every add_user_tasks item it references by
//   item_key in ordered_tasks (delegate keys are rejected by the Worker for
//   reorders, but are treated the same here defensively);
// - a link item depends on the add/delegate item it references by item_key.
// Existing-task references (task_id) never create a dependency.
// ---------------------------------------------------------------------------

fun TaskOrganizeProposal.allItemKeys(): List<String> =
    add_user_tasks.map { it.item_key } +
        delegate_ai_tasks.map { it.item_key } +
        reorder_user_tasks.map { it.item_key } +
        link_documents.map { it.item_key }

fun TaskOrganizeProposal.newTaskItemKeys(): Set<String> =
    (add_user_tasks.map { it.item_key } + delegate_ai_tasks.map { it.item_key }).toSet()

/** Direct dependencies of [itemKey] within this proposal (empty for candidates). */
fun TaskOrganizeProposal.dependenciesOf(itemKey: String): Set<String> {
    val newKeys = newTaskItemKeys()
    reorder_user_tasks.firstOrNull { it.item_key == itemKey }?.let { reorder ->
        return reorder.ordered_tasks.mapNotNull { it.item_key }.filter { it in newKeys }.toSet()
    }
    link_documents.firstOrNull { it.item_key == itemKey }?.let { link ->
        val dep = link.task.item_key
        return if (dep != null && dep in newKeys) setOf(dep) else emptySet()
    }
    return emptySet()
}

/** All items that directly or transitively depend on [itemKey]. */
fun TaskOrganizeProposal.dependentsOf(itemKey: String): Set<String> {
    val result = linkedSetOf<String>()
    val queue = ArrayDeque(listOf(itemKey))
    while (queue.isNotEmpty()) {
        val current = queue.removeFirst()
        for (key in allItemKeys()) {
            if (key != itemKey && key !in result && current in dependenciesOf(key)) {
                result += key
                queue.addLast(key)
            }
        }
    }
    return result
}

/**
 * Selection after one checkbox toggle. Checking an item also checks the
 * candidates it depends on; unchecking an item also unchecks everything that
 * depends on it, so the resulting selection is always sendable.
 */
fun proposalSelectionAfterToggle(
    proposal: TaskOrganizeProposal,
    current: Set<String>,
    itemKey: String,
    checked: Boolean
): Set<String> {
    val all = proposal.allItemKeys().toSet()
    if (itemKey !in all) return current intersect all
    return if (checked) {
        val withDeps = linkedSetOf(itemKey)
        val queue = ArrayDeque(listOf(itemKey))
        while (queue.isNotEmpty()) {
            val deps = proposal.dependenciesOf(queue.removeFirst())
            for (dep in deps) if (withDeps.add(dep)) queue.addLast(dep)
        }
        (current intersect all) + withDeps
    } else {
        (current intersect all) - itemKey - proposal.dependentsOf(itemKey)
    }
}

/**
 * The selection that may actually be sent: not-yet-applied items whose
 * dependencies are either also sent or already applied (the Worker resolves
 * previously applied candidates). Items with unmet dependencies are dropped.
 */
fun resolveSendSelection(
    proposal: TaskOrganizeProposal,
    selected: Set<String>,
    alreadyApplied: Set<String> = emptySet()
): Set<String> {
    val all = proposal.allItemKeys().toSet()
    var result = (selected intersect all) - alreadyApplied
    var changed = true
    while (changed) {
        changed = false
        val unmet = result.filter { key ->
            proposal.dependenciesOf(key).any { it !in result && it !in alreadyApplied }
        }
        if (unmet.isNotEmpty()) {
            result = result - unmet.toSet()
            changed = true
        }
    }
    return result
}

// ---------------------------------------------------------------------------
// apply-organization response (Worker: apps/worker organize-write-batch).
// HTTP 200 still carries per-item failures; only applied / already_applied
// count as reflected.
// ---------------------------------------------------------------------------

val APPLY_ORGANIZATION_STATUSES = setOf(
    "applied",
    "already_applied",
    "conflict",
    "requires_reconfirmation",
    "invalid_item",
    "dependency_unmet"
)

@Serializable
data class ApplyOrganizationItemResult(
    val item_key: String,
    val status: String,
    val task_id: String? = null,
    val job_id: String? = null,
    val document_id: String? = null,
    val reason: String? = null
) {
    val isApplied: Boolean get() = status == "applied" || status == "already_applied"
}

@Serializable
data class ApplyOrganizationResponse(
    val proposal_id: String,
    val operation_id: String,
    val target_date: String,
    val list_version: Long,
    val results: List<ApplyOrganizationItemResult>
) {
    fun appliedItemKeys(): Set<String> =
        results.filter { it.isApplied }.map { it.item_key }.toSet()

    fun failedResults(): List<ApplyOrganizationItemResult> =
        results.filter { !it.isApplied }
}

/**
 * Strictly decodes an apply-organization response. Throws
 * [IllegalArgumentException] on shape mismatch, an id mismatch with the
 * request, duplicate item keys, or an unknown per-item status (fail closed:
 * an unrecognised status must never be shown as success).
 */
fun decodeApplyOrganizationResponse(
    raw: JsonElement,
    expectedProposalId: String,
    expectedOperationId: String
): ApplyOrganizationResponse {
    val decoded = F3Wire.json.decodeFromJsonElement<ApplyOrganizationResponse>(raw)
    require(decoded.proposal_id == expectedProposalId) { "proposal_id mismatch" }
    require(decoded.operation_id == expectedOperationId) { "operation_id mismatch" }
    require(decoded.results.map { it.item_key }.distinct().size == decoded.results.size) {
        "duplicate result item_key"
    }
    for (item in decoded.results) {
        require(item.status in APPLY_ORGANIZATION_STATUSES) { "unknown item status" }
    }
    return decoded
}
