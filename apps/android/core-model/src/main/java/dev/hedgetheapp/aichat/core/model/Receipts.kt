package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonElement

// Unspecified wire bodies: keep caller-provided post fields and exact JSON outcome.
// In particular a 2xx or arbitrary JSON value is not a confirmed Message for an outbox.
@Serializable @JvmInline value class PostMessageRequest(val fields: JsonObject)
@Serializable @JvmInline value class PostMessageReceipt(val payload: JsonElement)
@Serializable object JobActionResponse // Web callers consume only transport success here.
data class MessagePageQuery(val parameters: Map<String, String> = emptyMap())
