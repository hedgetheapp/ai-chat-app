package dev.hedgetheapp.aichat.ui.conversation

import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import kotlinx.serialization.json.*

/** Keys are wire metadata, NOT colors. Only a known palette may resolve a key. */
internal sealed interface MemberColor {
    object Unspecified : MemberColor
    object Automatic : MemberColor
    data class UnverifiedKey(val key: String) : MemberColor
}
internal data class Member(
    val id: String, val name: String, val role_title: String, val icon_preset_id: String?,
    val theme_color: MemberColor, val is_archived: Boolean
)
internal data class Assignment(
    val id: String,
    val memberId: String,
    val isActive: Boolean,
    val sortOrder: Int,
    val updatedAt: String,
    val member: Member,
)
private fun JsonElement?.wireString(): String? =
    (this as? JsonPrimitive)?.takeIf { it.isString }?.content

internal fun parseMember(raw: JsonElement): Member? {
    val obj = raw as? JsonObject ?: return null
    val id = obj["id"].wireString()?.takeIf(String::isNotEmpty) ?: return null
    val name = obj["name"].wireString() ?: return null
    val flag = (obj["is_archived"] as? JsonPrimitive)?.takeUnless { it.isString } ?: return null
    val archived = when {
        flag.booleanOrNull != null -> flag.boolean
        flag.doubleOrNull == 0.0 -> false
        flag.doubleOrNull == 1.0 -> true
        else -> return null
    }
    val color = obj["theme_color"]
    return Member(id, name, obj["role_title"].wireString().orEmpty(), obj["icon_preset_id"].wireString(),
        when {
            color === JsonNull -> MemberColor.Automatic
            color.wireString() != null -> MemberColor.UnverifiedKey(color.wireString().orEmpty())
            else -> MemberColor.Unspecified
        }, archived)
}
internal class MembersApi(private val client: ApiClient) {
    private fun encodePathSegment(value: String): String =
        java.net.URLEncoder.encode(value, "UTF-8").replace("+", "%20")

    private fun projectMembersBase(projectId: String): String? {
        if (projectId.isBlank() || projectId == "." || projectId == "..") return null
        return "/api/v1/projects/${encodePathSegment(projectId)}/members"
    }

    // Existing composer/recipient behavior remains tolerant of individual malformed rows.
    suspend fun list(): ApiResult<List<Member>> = read(requireComplete = false)
    // A header labels a total, so a partial or ambiguous list must not look complete.
    suspend fun completeList(): ApiResult<List<Member>> = read(requireComplete = true)

    private suspend fun read(requireComplete: Boolean): ApiResult<List<Member>> =
        when (val result = client.getJson("/api/v1/members?include_archived=1")) {
            is ApiResult.Err -> result
            is ApiResult.Ok -> {
                val items = (result.value as? JsonObject)?.get("members") as? JsonArray
                if (items == null) ApiResult.Err(HttpKind.UNKNOWN, result.status, null)
                else {
                    val parsed = items.mapNotNull(::parseMember)
                    if (requireComplete && (parsed.size != items.size ||
                            parsed.any { it.id.isBlank() } || parsed.distinctBy { it.id }.size != parsed.size))
                        ApiResult.Err(HttpKind.UNKNOWN, result.status, null)
                    else ApiResult.Ok(parsed, result.status)
                }
            }
        }

    // Same GET used by Web. Single path segment, no direct URL, no embedded configuration logged.
    suspend fun projectRoster(projectId: String): ApiResult<List<Member>> {
        val base = projectMembersBase(projectId) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        return when (val result = client.getJson(base)) {
            is ApiResult.Err -> result
            is ApiResult.Ok -> parseProjectRoster(projectId, result.value)?.let { ApiResult.Ok(it, result.status) }
                ?: ApiResult.Err(HttpKind.UNKNOWN, result.status, null)
        }
    }

    suspend fun projectAssignments(projectId: String): ApiResult<List<Assignment>> {
        val base = projectMembersBase(projectId) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        return when (val result = client.getJson(base)) {
            is ApiResult.Err -> result
            is ApiResult.Ok -> parseAssignments(projectId, result.value)?.let { ApiResult.Ok(it, result.status) }
                ?: ApiResult.Err(HttpKind.UNKNOWN, result.status, null)
        }
    }

    suspend fun addProjectMember(projectId: String, memberId: String): ApiResult<JsonElement> {
        if (memberId.isBlank()) return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val base = projectMembersBase(projectId) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val body = JsonObject(mapOf("member_id" to JsonPrimitive(memberId)))
        return client.postJson(base, body)
    }

    suspend fun setProjectAssignmentActive(
        projectId: String, assignmentId: String, active: Boolean,
        expectedActive: Boolean, expectedUpdatedAt: String,
    ): ApiResult<JsonElement> {
        if (assignmentId.isBlank()) return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val base = projectMembersBase(projectId) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val body = JsonObject(mapOf(
            "is_active" to JsonPrimitive(if (active) 1 else 0),
            "expected_is_active" to JsonPrimitive(if (expectedActive) 1 else 0),
            "expected_updated_at" to JsonPrimitive(expectedUpdatedAt),
        ))
        return client.postJson("$base/${encodePathSegment(assignmentId)}/active", body)
    }

    suspend fun reorderProjectAssignments(projectId: String, order: List<String>): ApiResult<JsonElement> {
        if (order.isEmpty() || order.any { it.isBlank() } || order.distinct().size != order.size)
            return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val base = projectMembersBase(projectId) ?: return ApiResult.Err(HttpKind.UNKNOWN, -1, null)
        val body = JsonObject(mapOf("order" to JsonArray(order.map { JsonPrimitive(it) })))
        return client.postJson("$base/reorder", body)
    }
}

// The Worker binds member_id to the nested member before serialization; the nested id is
// normally absent. Verify it if supplied, never join by name or by position in the catalog.
internal fun parseProjectRoster(projectId: String, raw: JsonElement): List<Member>? {
    val rows = (raw as? JsonObject)?.get("assignments") as? JsonArray ?: return null
    val roster = mutableListOf<Member>()
    val seen = mutableSetOf<String>()
    for (item in rows) {
        val row = item as? JsonObject ?: return null
        if (row["id"].wireString().isNullOrBlank() || row["project_id"].wireString() != projectId) return null
        val id = row["member_id"].wireString()?.takeIf { it.isNotBlank() } ?: return null
        val flag = (row["is_active"] as? JsonPrimitive)?.takeUnless { it.isString } ?: return null
        val active = when (flag.content) { "true", "1" -> true; "false", "0" -> false; else -> return null }
        if (!active) continue
        val m = row["member"] as? JsonObject ?: return null
        if ("id" in m && m["id"].wireString() != id) return null
        val member = parseMember(JsonObject(m + ("id" to JsonPrimitive(id)))) ?: return null
        if (!member.is_archived && seen.add(member.id)) roster.add(member)
    }
    return roster
}

internal fun parseAssignments(projectId: String, raw: JsonElement): List<Assignment>? {
    val rows = (raw as? JsonObject)?.get("assignments") as? JsonArray ?: return null
    val assignments = mutableListOf<Assignment>()
    val seenAssignmentIds = mutableSetOf<String>()
    val seenMemberIds = mutableSetOf<String>()
    for (item in rows) {
        val row = item as? JsonObject ?: return null
        val id = row["id"].wireString()?.takeIf { it.isNotBlank() } ?: return null
        if (row["project_id"].wireString() != projectId) return null
        val memberId = row["member_id"].wireString()?.takeIf { it.isNotBlank() } ?: return null
        val activeFlag = (row["is_active"] as? JsonPrimitive)?.takeUnless { it.isString } ?: return null
        val active = when (activeFlag.content) {
            "true", "1" -> true
            "false", "0" -> false
            else -> return null
        }
        val sortPrimitive = (row["sort_order"] as? JsonPrimitive)?.takeUnless { it.isString } ?: return null
        val sortOrder = sortPrimitive.intOrNull ?: return null
        val updatedAt = row["updated_at"].wireString() ?: return null
        val memberObj = row["member"] as? JsonObject ?: return null
        if ("id" in memberObj && memberObj["id"].wireString() != memberId) return null
        val member = parseMember(JsonObject(memberObj + ("id" to JsonPrimitive(memberId)))) ?: return null
        if (!seenAssignmentIds.add(id)) return null
        if (!seenMemberIds.add(memberId)) return null
        assignments.add(Assignment(id, memberId, active, sortOrder, updatedAt, member))
    }
    return assignments
}
