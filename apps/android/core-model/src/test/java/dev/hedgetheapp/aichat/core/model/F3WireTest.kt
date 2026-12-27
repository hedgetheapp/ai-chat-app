package dev.hedgetheapp.aichat.core.model

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class F3WireTest {
    private val json = F3Wire.json
    private val message = """{"id":"m1","conversation_id":"c","project_id":null,"server_seq":9007199254740991,"turn_seq":4,"sender_type":"user","sender_member_id":null,"content_md":"hi","delivery_status":"accepted","job_id":null,"created_at":"2026-12-27","updated_at":"2026-12-27","unknown":1}"""
    @Test fun messageRetainsRequiredNullsAndSequence() {
        val m = json.decodeFromString<Message>(message)
        assertEquals(9007199254740991L, m.server_seq)
        assertNull(m.job_id)
        assertNull(m.structured_actions_json)
    }
    @Test fun absentRequiredNullableIsNotAnExplicitNull() {
        val obj = json.parseToJsonElement(message).jsonObject
        assertThrows(SerializationException::class.java) { json.decodeFromJsonElement<Message>(JsonObject(obj - "project_id")) }
    }
    @Test fun syncFiltersThreadEvidenceOnIncompleteBoundary() {
        val raw = """{"conversation_id":"c","boundary_seq":8,"applied_last_seq":null,"has_more":true,"reset_required":false,"messages":[],"job_snapshot":[],"summary":{"needs_attention":false,"auto_progressing":true},"thread_reply_counts":[{"conversation_id":"t","root_message_id":"m","reply_count":2,"thread_kind":"discussion"}]}"""
        val s = json.decodeFromString<Sync>(raw).publicView()
        assertTrue(s.summary.auto_progressing)
        assertNull(s.applied_last_seq)
        assertNull(s.thread_reply_counts.single().thread_kind)
    }
    @Test fun booleanAndNumericFlags() {
        for (flag in listOf("0", "false", "1", "true")) {
            val page = json.decodeFromString<CardsPage>("""{"member_id":"m","group":"working","cards":[],"has_more":$flag}""")
            assertEquals(flag in setOf("1","true"), page.has_more)
            assertNull(page.next_cursor)
        }
        assertThrows(SerializationException::class.java) {
            json.decodeFromString<CardsPage>("""{"member_id":"m","group":"working","cards":[],"has_more":"0"}""")
        }
    }
    @Test fun boardAndActionRequest() {
        val b = json.decodeFromString<Board>("""{"project":{"id":"p","name":"A","status":"active"},"generated_at":"2026-12-27T00:00:00Z","action_required_total":0,"columns":[],"extra":true}""")
        assertEquals("p", b.project.id)
        assertNull(b.commander)
        assertEquals(setOf("operation_id","approval_message_id"), json.encodeToJsonElement(Approval("op","m")).jsonObject.keys)
    }
    @Test fun sessionDropsUnneededCredentials() {
        val u = json.decodeFromString<SessionView>("""{"user":{"id":"u","email":"a@example.com","extra":"x"},"session":{"other":"private"}}""")
        assertEquals(SessionUser("u","a@example.com"), u.user)
        assertEquals(setOf("user"), json.encodeToJsonElement(u).jsonObject.keys)
    }
}
