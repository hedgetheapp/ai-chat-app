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
    suspend fun list(): ApiResult<List<Member>> =
        when (val result = client.getJson("/api/v1/members?include_archived=1")) {
            is ApiResult.Err -> result
            is ApiResult.Ok -> {
                val items = (result.value as? JsonObject)?.get("members") as? JsonArray
                if (items == null) ApiResult.Err(HttpKind.UNKNOWN, result.status, null)
                else ApiResult.Ok(items.mapNotNull(::parseMember), result.status)
            }
        }
}
