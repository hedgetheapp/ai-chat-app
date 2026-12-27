package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerializationException
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonPrimitive

object F3Wire {
    val json = Json { ignoreUnknownKeys = true }
}

// Board's flag accepts a JSON boolean or numeric 0/1; not strings.
object BoardFlagSerializer : KSerializer<Boolean> {
    override val descriptor = PrimitiveSerialDescriptor("BoardFlag", PrimitiveKind.BOOLEAN)
    override fun deserialize(decoder: Decoder): Boolean {
        val p = (decoder as JsonDecoder).decodeJsonElement() as? JsonPrimitive
        if (p == null || p.isString) throw SerializationException("Invalid board flag")
        return when (p.content) {
            "true", "1" -> true
            "false", "0" -> false
            else -> throw SerializationException("Invalid board flag")
        }
    }
    override fun serialize(encoder: Encoder, value: Boolean) = encoder.encodeBoolean(value)
}
