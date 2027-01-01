package dev.hedgetheapp.aichat.core.sync

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.*

internal sealed interface Incoming {
    data object Pong : Incoming
    data class Subscribed(val request: String, val id: String, val subscriptions: Set<String>) : Incoming
    data class Changed(val id: String) : Incoming
    data class Error(val request: String, val code: String) : Incoming
}

internal object FrameCodec {
    fun subscription(add: Boolean, request: String, id: String): String = buildJsonObject {
        put("v", 1)
        put("type", if (add) "subscribe" else "unsubscribe")
        put("request_id", request)
        put("conversation_id", id)
    }.toString()

    private fun JsonElement?.strictString() =
        (this as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun JsonElement?.number() =
        (this as? JsonPrimitive)?.takeUnless { it.isString }?.doubleOrNull

    fun decode(text: String): Incoming? {
        if (text == "pong") return Incoming.Pong
        val f = try {
            Json.parseToJsonElement(text) as? JsonObject ?: return null
        } catch (_: SerializationException) {
            return null
        }
        if (f["v"].number() != 1.0) return null
        return when (f["type"].strictString()) {
            "subscribed" -> {
                val request = f["request_id"].strictString() ?: return null
                val id = f["conversation_id"].strictString() ?: return null
                if (f["subscription_epoch"].number() == null) return null
                val list = f["subscriptions"] as? JsonArray ?: return null
                val ids = linkedSetOf<String>()
                for (item in list) ids.add(item.strictString() ?: return null)
                Incoming.Subscribed(request, id, ids)
            }
            "changed" -> Incoming.Changed(f["conversation_id"].strictString() ?: return null)
            "error" -> Incoming.Error(f["request_id"].strictString() ?: return null,
                f["code"].strictString() ?: return null)
            else -> null // unsubscribed, live_progress, future/unknown
        }
    }
}
