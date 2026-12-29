package dev.hedgetheapp.aichat.ui.outbox

import dev.hedgetheapp.aichat.core.outbox.OutboxEntry
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class QuotePayloadTest {
    private val entry = OutboxEntry(messageId = "id", conversationId = "c", contentMd = "本文",
        recipientMemberId = "m", recipientMemberIdsJson = "[\"m\"]", jobType = "chat", targetDate = "2026-12-29",
        crossReferenceProjectId = "p", enqueuedAt = 123L)

    @Test fun unquotedPayloadIsTheLiteralPreviousContract() {
        val expected = Json.parseToJsonElement("""{
            "message_id":"id","content_md":"本文","recipients":[{"member_id":"m"}],
            "job_type":"chat","target_date":"2026-12-29","cross_reference_project_id":"p"
        }""")
        assertEquals(expected, fixedPayload(entry))
        assertFalse("quote_message_id" in fixedPayload(entry))
        val minimal = entry.copy(jobType = null, targetDate = null, crossReferenceProjectId = null)
        assertEquals(Json.parseToJsonElement("""{"message_id":"id","content_md":"本文","recipients":[{"member_id":"m"}]}"""),
            fixedPayload(minimal))
    }

    @Test fun onlyStoredNullableQuoteChangesPayloadAcrossClaimsAndRetries() {
        for (id in listOf("source-a", "source-b")) {
            val quoted = entry.copy(quoteMessageId = id)
            val body = fixedPayload(quoted)
            assertEquals(JsonPrimitive(id), body["quote_message_id"])
            assertEquals(fixedPayload(entry), kotlinx.serialization.json.JsonObject(body.filterKeys { it != "quote_message_id" }))
            assertEquals(body, fixedPayload(quoted.copy(attemptCount = 3L, lastAttemptAt = 400L)))
        }
    }
}
    @Test fun payloadKeepsRecipientOrder() {
        val multi = entry.copy(recipientMemberIdsJson = "[\"m\",\"a\"]")
        val expected = Json.parseToJsonElement("""[{"member_id":"m"},{"member_id":"a"}]""")
        assertEquals(expected, fixedPayload(multi)["recipients"])
    }

