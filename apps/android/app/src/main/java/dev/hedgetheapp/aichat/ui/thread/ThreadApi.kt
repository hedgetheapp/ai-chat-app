package dev.hedgetheapp.aichat.ui.thread

import dev.hedgetheapp.aichat.core.model.Conversation
import dev.hedgetheapp.aichat.core.model.F3Wire
import dev.hedgetheapp.aichat.core.model.Message
import dev.hedgetheapp.aichat.core.network.ApiClient
import dev.hedgetheapp.aichat.core.network.ApiResult
import dev.hedgetheapp.aichat.core.network.HttpKind
import java.net.URLEncoder
import kotlinx.serialization.json.*

internal data class ThreadMember(val id: String, val name: String, val archived: Boolean)

// Keep this page separate from the sync envelope. Older servers omit has_more.
internal data class ThreadPage(val messages: List<Message>, val has_more: Boolean? = null)

private fun segment(id: String): String {
    require(id.isNotBlank() && id != "." && id != "..")
    return URLEncoder.encode(id, "UTF-8").replace("+", "%20")
}

private inline fun <T> ApiResult<JsonElement>.read(decode: (JsonElement) -> T): ApiResult<T> =
    when (this) {
        is ApiResult.Err -> this
        is ApiResult.Ok -> try {
            ApiResult.Ok(decode(value), status)
        } catch (_: IllegalArgumentException) {
            ApiResult.Err(HttpKind.UNKNOWN, status, null)
        }
    }

internal class ThreadApi(private val client: ApiClient) {
    suspend fun open(parent: String, root: String): ApiResult<Conversation> =
        client.postJson("/api/v1/conversations/" + segment(parent) + "/threads",
            buildJsonObject { put("root_message_id", root) }).read { wire ->
            F3Wire.json.decodeFromJsonElement<Conversation>(wire).also {
                require(it.scope_type == "thread" && it.parent_conversation_id == parent && it.root_message_id == root)
                require(it.id.isNotBlank() && it.id != parent && it.id != "." && it.id != "..")
            }
        }

    suspend fun members(): ApiResult<List<ThreadMember>> = client.getJson("/api/v1/members").read { wire ->
        val rows = (wire as? JsonObject)?.get("members") as? JsonArray ?: errorShape()
        val ids = mutableSetOf<String>()
        rows.map { row ->
            val obj = row as? JsonObject ?: errorShape()
            fun string(k: String) = (obj[k] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: errorShape()
            val id = string("id")
            require(id.isNotBlank() && ids.add(id))
            val flag = obj["is_archived"] as? JsonPrimitive ?: errorShape()
            require(!flag.isString)
            val archived = when (flag.content) {
                "true", "1" -> true
                "false", "0" -> false
                else -> errorShape()
            }
            ThreadMember(id, string("name"), archived)
        }
    }

    suspend fun page(id: String, before: Long? = null): ApiResult<ThreadPage> {
        require(before == null || before > 0)
        val query = if (before == null) "" else "?before_seq=" + before
        return client.getJson("/api/v1/conversations/" + segment(id) + "/messages" + query).read { wire ->
            val obj = wire as? JsonObject ?: throw IllegalArgumentException("Invalid messages page")
            val items = obj["messages"] ?: throw IllegalArgumentException("Missing messages")
            val hasMore = obj["has_more"]?.let { flag ->
                val p = flag as? JsonPrimitive ?: throw IllegalArgumentException("Invalid has_more")
                require(!p.isString)
                p.booleanOrNull ?: throw IllegalArgumentException("Invalid has_more")
            }
            ThreadPage(F3Wire.json.decodeFromJsonElement<List<Message>>(items), hasMore).also { page ->
                require(page.messages.all { it.id.isNotBlank() && it.conversation_id == id &&
                    it.server_seq > 0 && (before == null || it.server_seq < before) })
                require(page.has_more != true || page.messages.isNotEmpty())
            }
        }
    }
}

private fun errorShape(): Nothing = throw IllegalArgumentException("Unexpected member response")
