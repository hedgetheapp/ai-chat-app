package dev.hedgetheapp.aichat.core.sync

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class FrameCodecTest {
    @Test fun subscriptionUsesExactKeysAndEscapesIds() {
        for ((add, type) in listOf(true to "subscribe", false to "unsubscribe")) {
            val id = "会話\"1"
            val obj = Json.parseToJsonElement(FrameCodec.subscription(add, "r", id)).jsonObject
            assertEquals(setOf("v", "type", "request_id", "conversation_id"), obj.keys)
            assertEquals(JsonPrimitive(1), obj["v"])
            assertEquals(JsonPrimitive(type), obj["type"])
            assertEquals(JsonPrimitive("r"), obj["request_id"])
            assertEquals(JsonPrimitive(id), obj["conversation_id"])
        }
    }

    private val ack = """{"v":1,"type":"subscribed","request_id":"r","conversation_id":"c","subscription_epoch":3,"subscriptions":["c","d","c"]}"""
    @Test fun acceptsValidFrames() {
        assertEquals(Incoming.Pong, FrameCodec.decode("pong"))
        assertEquals(Incoming.Subscribed("r","c",setOf("c","d")), FrameCodec.decode(ack))
        assertEquals(Incoming.Changed("c"), FrameCodec.decode("""{"v":1,"type":"changed","conversation_id":"c","extra":true}"""))
        assertEquals(Incoming.Error("r","bad"), FrameCodec.decode("""{"v":1,"type":"error","request_id":"r","code":"bad"}"""))
    }

    @Test fun ignoresMalformedUnknownAndOutOfScope() {
        for (s in listOf("garbage", "[]", "\"pong\"", """{"type":"changed","conversation_id":"c"}""",
            ack.replace("\"v\":1", "\"v\":\"1\""),
            ack.replace("\"r\"", "null"), ack.replace("\"subscription_epoch\":3", "\"subscription_epoch\":\"3\""),
            ack.replace("\"d\"", "17"), ack.replace("\"subscribed\"", "\"live_progress\""),
            """{"v":1,"type":"unsubscribed"}""", """{"v":1,"type":"error","request_id":"r"}""",
            """{"v":1,"type":"changed","conversation_id":0}""")) {
            assertNull(s, FrameCodec.decode(s))
        }
    }
}
