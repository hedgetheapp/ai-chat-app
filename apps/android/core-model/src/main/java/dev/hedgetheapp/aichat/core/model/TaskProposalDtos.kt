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
    val estimated_sec: Long? = null
)

@Serializable
data class DelegateAiTaskItem(
    val item_key: String,
    val title: String,
    val owner_member_id: String,
    val description_md: String? = null,
    val project_id: String? = null,
    val estimated_sec: Long? = null
)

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

    return runCatching {
        F3Wire.json.decodeFromJsonElement<TaskOrganizeProposal>(root)
    }.getOrNull()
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
